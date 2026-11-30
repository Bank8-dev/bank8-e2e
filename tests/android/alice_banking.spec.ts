// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// Android - Alice's SIGNED-IN banking journey.
//
// WHAT THE EARLIER VERSION GOT WRONG
// ----------------------------------
// This spec used to write a "scenario" JSON nobody read, invoke the Patrol
// suite, and pass as long as the PATROL process exited 0. The Patrol suite it
// invoked only asserted enrollment and the landing page, so the run was green
// while Alice never signed in, never saw the dashboard, her accounts, or a
// transaction. The spec's own header even claimed "Patrol asserts Alice's
// accounts render" - no such assertion existed.
//
// WHAT THIS ONE DOES
// ------------------
// The native handoff is a real browser flow, and only the device can redeem it
// (the flow is bound to the device key's challenge). So the two legs overlap
// in time and rendezvous through the device's media dir over `adb`:
//
//   1. Patrol (device) starts the handoff with its real device key and writes
//      `handoff-url.json`.
//   2. THIS file pulls that file, opens the authorize_url in a real browser,
//      signs Alice in with her real password through the hosted Auth UI, and
//      captures the 302 to `com.bank8.ebank:/oauth2redirect?handoff=<code>`.
//   3. THIS file pushes `handoff-code.json` to the device.
//   4. Patrol exchanges the code for a session, then asserts the actual
//      banking UI: the dashboard and total balance, HER accounts by name, and
//      a transactions section on one of them.
//
// The banking assertions are in Patrol, not here, because the point is what
// the APP renders - the same reason the whole leg exists.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { test, expect } from '../../fixtures/observer.js';

import { isAndroid, androidDeviceId } from '../../fixtures/target';
import { openDeviceBrowser, openDeviceBrowserAt } from '../../fixtures/device-browser.mjs';
import { Personas } from '../../fixtures/testdata';
import { logStep } from '../../fixtures/log';
import {
  signInOnAuth8,
  clickFlutterButton,
  gotoCertWarm,
  waitForAuthSignInForm,
  waitForFlutterSemantics,
  waitForFlutterText,
  getFlutterTexts,
} from '../../fixtures/harness';

const HERE = dirname(new URL(import.meta.url).pathname);
const E2E_ROOT = resolve(HERE, '..', '..');
const GROUP_ROOT = resolve(E2E_ROOT, '..');
const EBANK = join(GROUP_ROOT, 'bank8-ebank');
const ADB =
  process.env.ADB_BIN ??
  join(process.env.HOME ?? '', 'Android', 'Sdk', 'platform-tools', 'adb');

// The device-side half of the file rendezvous (see alice_banking_test.dart).
// The app's EXTERNAL FILES dir - the one location both the app process and
// `adb` can see. (The `Android/media` artefact dir is shell-only under scoped
// storage: `adb` lists it, the app's File I/O gets nothing.)
// The rendezvous is a directory the APP owns, named here (not an absolute
// device path). The app resolves it under its own private data dir because
// scoped storage denies it any access to
// /storage/emulated/0/Android/data/<pkg> on this emulator image
// ("Creation failed ... Permission denied"). The host reaches the same tree
// with `adb shell run-as com.bank8.ebank`.
const DEVICE_RENDEZVOUS_DIR = 'e2e-rendezvous';
const APP_PACKAGE = 'com.bank8.ebank';

// Same tree, seen from `run-as`: the app's private files dir, relative to the
// package data dir that `run-as` starts in.
const APP_REL_DIR = `files/${DEVICE_RENDEZVOUS_DIR}`;

interface Meta {
  runId: string;
  ebankHostname: string;
  adminAppHostname: string;
  benEmail: string;
  aliceEmail: string;
}

test.skip(!isAndroid(), 'android-only journey');

test.describe('Android - Alice signed-in banking journey', () => {
  test(
    'Alice signs in on the device and sees her banking home, accounts, and transactions',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The customer journey as it actually ships: a real Android build against the same ' +
          'tenant, proving the mobile client is not a mock and reads the ledger the branch ' +
          'already sees.',
      },
    },
    async ({
    page,
  }) => {
    const meta = readMeta();
    const device = androidDeviceId();
    if (!device) {
      throw new Error('ANDROID_DEVICE_ID is not set - the on-device leg needs a target');
    }
    logStep(`[android-banking] Alice = ${meta.aliceEmail} on ${device}`);

    // ── 0. Seed the users Alice needs (API, no browser) ──────────────
    //
    // ORDER MATTERS: the ANDROID app leads this journey. It enrolls, shows its
    // landing page, and its own Sign In tap starts the native handoff; the
    // browser leg that follows is the same one a real customer is sent to. The
    // previous order (sign up + open accounts in a HOST browser first, device
    // later) started the journey in the browser, which misrepresents the
    // product and made the device leg an afterthought.
    //
    // Alice therefore only needs to EXIST before the device taps Sign In - her
    // account rows are opened through the app's own UI by the Dart leg after the
    // sign-in lands (it owns the device and the assertions). Sign-up rides the
    // hosted auth API directly: exactly what the hosted UI posts, so the seed
    // cannot drift from reality, and idempotent (409 = already there).
    await signUpViaApi(page, meta, meta.aliceEmail);
    logStep('[android-banking] Alice exists (seeded via the auth API)');

    const appURL = `https://${meta.ebankHostname}`;
    const ctx = page.context();

    // ── 0a. Ben seeds the product catalog through Bank8:Admin ─────────
    //
    // The products Alice opens accounts on must exist; they are created by
    // staff, exactly as in the web lifecycle's test 1. Signing Ben in via
    // the real admin UI and creating products through its BFF proxy is the
    // same path production uses, so this seed cannot drift from reality.
    {
      const ben = { email: meta.benEmail, password: Personas.ben.password! };
      const adminURL = `https://${meta.adminAppHostname}`;
      await gotoCertWarm(page, adminURL);
      await staffSignIn(page, adminURL, ben.email, ben.password);
      logStep('[android-banking] Ben signed in to Bank8:Admin');

      // `product_type` is the ledger's wire field (CreateProductRequest) -
      // `type` alone 422s with "missing field `product_type`".
      const products = [
        { product_type: 'current_account', name: 'iBank Checking' },
        { product_type: 'savings_account', name: 'iBank Savings' },
        { product_type: 'credit_card', name: 'iBank Credit Card' },
      ];
      // The app's service calls go to the instance BFF
      // (`bff.{app_host}/proxy/{service}/...`) with the session cookie - the
      // app origin only serves the SPA bundle, so a POST there is answered
      // by the index.html fallback (an instant, misleading 200). Mutating
      // calls additionally require the CSRF token the BFF mints per session
      // (proxy.rs rejects a mismatch with 403 "CSRF token mismatch").
      const bffBase = `https://bff.${meta.adminAppHostname}`;
      const csrf = await page.evaluate(async (bff) => {
        const r = await fetch(`${bff}/auth/session`, { credentials: 'include' });
        const j = (await r.json()) as { csrfToken?: string; csrf_token?: string };
        return j.csrfToken ?? j.csrf_token ?? '';
      }, bffBase);
      if (!csrf) throw new Error('no CSRF token from the admin BFF session');
      for (const p of products) {
        // Idempotent: a re-run against the same env finds the product
        // already there and moves on (409 is success for seeding).
        const seeded = await page.evaluate(
          async ({ bff, product, csrfToken }) => {
            const r = await fetch(`${bff}/proxy/bank8-ledger/v1/products`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-bff-csrf': csrfToken,
              },
              credentials: 'include',
              body: JSON.stringify(product),
            });
            return { status: r.status, body: (await r.text()).slice(0, 300) };
          },
          { bff: bffBase, product: p, csrfToken: csrf },
        );
        let status = seeded.status;
        let body = seeded.body;
        // A cold proxy/ledger connection can answer the FIRST proxied POST with
        // 502 "error sending request" while the backend pool warms up. That is
        // infrastructure warm-up, not a product failure, so retry briefly
        // instead of failing the journey on it (the POST is idempotent: a
        // product is unique by name per env).
        for (let attempt = 0; attempt < 4 && status === 502; attempt++) {
          await new Promise((r) => setTimeout(r, 1_500));
          const again = await page.evaluate(
            async ({ bff, product, csrfToken }) => {
              const r = await fetch(`${bff}/proxy/bank8-ledger/v1/products`, {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  'x-bff-csrf': csrfToken,
                },
                credentials: 'include',
                body: JSON.stringify(product),
              });
              return { status: r.status, body: (await r.text()).slice(0, 300) };
            },
            { bff: bffBase, product: p, csrfToken: csrf },
          );
          status = again.status;
          body = again.body;
          logStep(`[android-banking] product "${p.name}" retry -> HTTP ${status}`);
        }
        logStep(`[android-banking] product "${p.name}" -> HTTP ${status} ${body}`);
        if (status !== 201 && status !== 200 && status !== 409) {
          throw new Error(
            `seeding product "${p.name}" failed with HTTP ${status}: ${body}`,
          );
        }
      }
      logStep('[android-banking] product catalog seeded (3 products)');
      await ctx.clearCookies();
    }

    // ── 1. Start the Patrol leg in the background ────────────────────
    //
    // It owns the flow: only the device can start the handoff, and only it
    // can redeem the code. It will block waiting for this file's step 3.
    const patrol = resolvePatrolCLI();
    if (!patrol) {
      throw new Error('patrol CLI not found - `dart pub global activate patrol_cli`');
    }
    logStep('[android-banking] starting the device leg (it waits for us)');
    // ASYNC, deliberately: the device leg blocks waiting for the handoff
    // code, and the code only exists after THIS file drives the browser leg
    // below - a synchronous spawn would deadlock the two against each other.
    const deviceLeg = spawn(
      patrol,
      [
        'test',
        '-t',
        'patrol_test/alice_banking_test.dart',
        '-d',
        device,
        '--no-uninstall',
        `--dart-define=E2E_APP_ORIGIN=https://${meta.ebankHostname}`,
        // The app publishes its own authorize URL here when it starts the
        // handoff. The host cannot mint that URL (it is bound to THIS
        // install's device key), so the app must be the one to write it.
        `--dart-define=E2E_RENDEZVOUS_DIR=${DEVICE_RENDEZVOUS_DIR}`,
      ],
      {
        cwd: EBANK,
        stdio: 'inherit',
        env: {
          ...process.env,
          ANDROID_HOME:
            process.env.ANDROID_HOME ?? join(process.env.HOME ?? '', 'Android', 'Sdk'),
          // Gradle needs Java; without JAVA_HOME patrol dies with the
          // opaque "Failed to read Java version" (observed when the spec ran
          // under a bare Playwright env).
          JAVA_HOME: process.env.JAVA_HOME ?? '/opt/android-studio/jbr',
          PATH:
            `${process.env.JAVA_HOME ?? '/opt/android-studio/jbr'}/bin:` +
            `${process.env.ANDROID_HOME ?? join(process.env.HOME ?? '', 'Android', 'Sdk')}/platform-tools:` +
            `${process.env.PATH ?? ''}`,
        },
      },
    );
    const deviceResult = new Promise<{ code: number | null; err?: Error }>(
      (resolve) => {
        deviceLeg.on('error', (err) => resolve({ code: null, err }));
        deviceLeg.on('close', (code) => resolve({ code }));
      },
    );

    // ── 2. Pull the authorize_url the device published ────────────────
    //
    // Chrome must be DEAD before the device leg taps Sign In.
    //
    // Two independent reasons:
    //   * Android silently drops the app's VIEW intent when Chrome is ALREADY
    //     the foreground activity, so the authorize tab never appears;
    //   * Chrome keeps tabs from EARLIER runs, and after the authorize redirect
    //     every one of them is on an `auth.prod.<run>` host - so attaching can
    //     land on a stale run's page, whose tenant env does not contain this
    //     run's Alice (auth then answers 401 without checking the password).
    // A force-stop removes the tabs and puts the app back in front, so the tap
    // genuinely opens ONE tab, on this run.
    adbSafe(['-s', device, 'shell', 'am', 'force-stop', 'com.android.chrome']);
    await new Promise((r) => setTimeout(r, 1_500));
    //
    // Run-scoped, and the device's stale generations are removed first: the
    // device's files dir persists across app reinstalls, and reading an
    // earlier run's authorize_url sends this leg at that run's auth (the
    // exact failure that produced "Invalid email or password" against a user
    // who existed).
    adbSafe(['-s', device, 'shell', 'run-as', APP_PACKAGE, 'sh', '-c',
      `rm -f ${APP_REL_DIR}/handoff-url.json ${APP_REL_DIR}/handoff-code.json`,
    ]);
    const remoteUrl = `${APP_REL_DIR}/handoff-url.json`;
    const authorizeUrl = await waitForHandoffUrl(device, remoteUrl, meta.runId);
    logStep(`[android-banking] authorize_url captured (${authorizeUrl.length} chars)`);
    // The published URL MUST belong to this run. The device's rendezvous file is
    // written by the app, and a file left by the PREVIOUS run can be read before
    // the app rewrites it - which sends the whole leg at the previous run's
    // tenant env, where Alice's row does not exist and auth answers 401 without
    // even checking the password (indistinguishable from a wrong password).
    const urlRunToken = new URL(authorizeUrl).host.match(/ibank(\d+)/)?.[1];
    if (urlRunToken !== meta.runId) {
      throw new Error(
        `the device published an authorize URL for run ${urlRunToken ?? '<none>'}, ` +
          `but this run is ${meta.runId} - the rendezvous file is stale`,
      );
    }

    // ── 3. Complete the sign-in in the DEVICE's browser ──────────────
    //
    // The DEVICE browser, not the host's. The handoff exists so a native app
    // can hand authentication to the system browser and get it back as a
    // custom-scheme redirect - which only works on the same device that
    // started the flow. Driving a host-side Chromium tested a flow the
    // product never runs, and could never receive the deep link at all.
    //
    // The fixture opens its OWN tab and this spec navigates it here. That is the
    // configuration that worked: a new Chrome tab comes to the foreground, and
    // CDP synthetic input is only delivered to a tab the device is DISPLAYING -
    // a background tab accepts clicks and inserts while reporting success, yet
    // Flutter never receives a single one (the "password was missed" failure).
    // The cert-ignore is set on the session BEFORE this navigation, which is
    // what gets past the private-CA interstitial on a device without the fleet
    // CA in its user store.
    // ATTACH to the tab the APP opened.
    //
    // The app's VIEW intent is what raises Chrome on the DEVICE, on a tab at the
    // authorize URL - the only state in which synthetic input reaches Flutter
    // (a background tab swallows it while reporting success). So the harness
    // attaches to that tab and drives it; it does NOT open, raise, or close any
    // tab of its own. The session's cert-ignore is applied before the reload,
    // which is what gets past the private-CA interstitial.
    const authorizePath = authorizeUrl.split('?')[0];
    const attached = await openDeviceBrowserAt(device, authorizePath, 30_000, authorizeUrl);
    const browser = attached ?? (await openDeviceBrowser(device));
    // ALWAYS drive this run's authorize URL, even when we attached to the tab
    // the app opened: Chrome re-focuses the page it last showed, so that tab may
    // still be on an EARLIER run's auth page. Signing in there resolves the
    // PREVIOUS run's tenant env, the user row is not in it, and auth answers 401
    // without even checking the password - which reads as "wrong password" and
    // is not. Navigating here is also what the product does on every sign-in.
    let onCurrentFlow = false;
    if (attached) {
      // The app's intent may have surfaced a tab from an EARLIER run (Chrome
      // keeps its tabs, and the intent re-focuses whatever it last showed). A
      // tab on a stale run's host signs in against THAT run's Alice and the
      // server legitimately answers "Invalid email or password" - which looks
      // like a test bug and is not. Confirm the tab is on THIS run's host.
      // Compare the RUN TOKEN, not the full URL: the tab has already followed
      // the authorize redirect to the auth host, so its URL never equals the
      // BFF's /auth/login URL. Every instance hostname embeds the run id
      // (`...ibank<runId>.local...`), so the token is the reliable marker of
      // "this page belongs to THIS run".
      const runToken = new URL(authorizeUrl).host.match(/ibank(\d+)/)?.[1] ?? '';
      const currentUrl = await browser.url().catch(() => '');
      onCurrentFlow = runToken !== '' && currentUrl.includes(`ibank${runToken}`);
      if (!onCurrentFlow) {
        logStep(
          `[android-banking] attached tab was on a STALE flow (${currentUrl.slice(0, 60)}); navigating to this run`,
        );
      }
    }
    if (!onCurrentFlow) await browser.goto(authorizeUrl);
    let handoffCode = null;
    try {
      // Start listening BEFORE the sign-in: the handoff is minted by the
      // callback's 302, and a listener attached afterwards would miss the
      // only occurrence of it.
      const codeReady = browser.handoffCode().catch(() => null);

      await signInInDeviceBrowser(browser, device, meta.aliceEmail, Personas.alice.password!);
      logStep('[android-banking] signed in via the device browser');

      handoffCode = await codeReady;
    } finally {
      browser.close();
    }
    expect(handoffCode, 'the BFF must mint a handoff code').toBeTruthy();
    logStep(`[android-banking] handoff code: ${handoffCode!.slice(0, 16)}...`);

    // Fire the deep link ourselves.
    //
    // A Chrome tab under DevTools control does NOT hand a custom scheme to the
    // OS: the 302 is issued, Chrome holds the navigation, and no intent is
    // ever sent (verified - the tab stays on /auth/callback and the app never
    // hears about it). This `am start` is exactly the intent a user-facing
    // Chrome fires, so the app's real deep-link path runs unchanged: parse the
    // URI, redeem it at /auth/native/exchange, apply the session.
    //
    // `-W` blocks until the intent is handed over, and the explicit component
    // makes the target unambiguous: without it the launch can race the
    // activity being resumed from the background, and the intent is dropped.
    adbSafe(['-s', device, 'shell', 'am', 'start', '-W',
      '-a', 'android.intent.action.VIEW',
      '-n', 'com.bank8.ebank/.MainActivity',
      '-d', `com.bank8.ebank:/oauth2redirect?handoff=${handoffCode}`]);
    logStep('[android-banking] fired the handoff deep link at the app');

    // Also deliver it through the rendezvous the app watches.
    //
    // `am start` delivers the intent to the app's ACTIVITY. Under `patrol test`
    // the activity belongs to the INSTRUMENTATION process, so the code lands in
    // a different isolate than the one running the test body, and its pending
    // handoff never completes (verified: the test process waits out its full
    // timeout while the app redeems the code fine). A real install has one
    // process, so this is a harness gap, not a product path. The app still
    // redeems the code itself - only the delivery differs.
    pushJson(device, `${APP_REL_DIR}/handoff-code.json`, {
      handoff: handoffCode,
    });
    logStep('[android-banking] published the handoff code to the rendezvous');

    // ── 4. The device leg finishes the journey and owns the assertions ──
    //
    // It already holds the flow: the deep link the device browser emitted
    // went straight back to the app, which redeems it itself. Nothing needs
    // to be handed over - which is precisely how a real customer signs in.
    logStep('[android-banking] waiting for the device leg to finish');
    const result = await deviceResult;
    if (result.err) throw result.err;
    expect(
      result.code,
      'the on-device banking journey (dashboard, accounts, transactions) ' +
      'must pass',
    ).toBe(0);
  });
});

/**
 * Sign in inside the DEVICE's browser.
 *
 * The hosted Auth UI is identifier-first: email + Continue, then password +
 * Sign in. Both are driven through [DeviceBrowser], which handles the Flutter
 * web bundle's semantics nodes and real CDP input.
 *
 * Tolerant of an already-signed-in session: the browser may hold a session
 * cookie from an earlier sign-up, in which case the authorize URL goes
 * straight back to the app and there is nothing to fill.
 */
async function signInInDeviceBrowser(
  browser: import('../../fixtures/device-browser.mjs').DeviceBrowser,
  device: string,
  email: string,
  password: string,
): Promise<void> {
  const deadline = Date.now() + 45_000;
  let onForm = false;
  while (Date.now() < deadline) {
    const url = await browser.url();
    // "Already back at the app" must mean the CUSTOM SCHEME, not merely "not
    // the sign-in path".
    //
    // The authorize URL we were handed is the BFF's /auth/login, which is an
    // intermediate page that 302s to the Auth host, and the auth host's own
    // paths (/sign-in, /sign-up, /callback...) vary. Treating any other path as
    // "the flow already finished" made this helper return before typing a
    // single character: the BFF then never minted a handoff, and the failure
    // surfaced much later as "the BFF must mint a handoff code".
    if (url.startsWith('com.bank8.ebank:')) {
      return;
    }
    const typed = await browser.typeInto('Email', email).catch(() => false);
    if (typed) {
      onForm = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 750));
  }
  if (!onForm) {
    const seen = await browser
      .eval('(document.body.innerText||"").replace(/\s+/g," ").slice(0,180)')
      .catch(() => 'unreadable');
    throw new Error(
      `the device browser never reached the hosted sign-in form. At ${await browser.url()} :: ${seen}`,
    );
  }

  // Submit with REAL mouse clicks via `clickReal` (measured CDP click). Enter
  // does NOT advance this form - both variants (plain and text-bearing) leave
  // pw=0 in a live A/B/C probe - while clickReal advanced it every time. Enter
  // remains available as pressEnter() for fallback.
  // Advance the identify step until the credential step actually renders.
  //
  // A synthetic tap is delivered INTERMITTENTLY on this device (the same tap
  // works one run and is swallowed the next), so one click is not enough: tap,
  // press Enter in the focused email field (it carries onSubmitted), then wait
  // for the password field to exist.
  let clickedContinue = false;
  let credentialReady = false;
  for (let attempt = 0; attempt < 6 && !credentialReady; attempt++) {
    clickedContinue = await browser.clickReal('Continue').catch(() => false);
    await browser.pressEnter().catch(() => undefined);
    for (let wait = 0; wait < 8; wait++) {
      await new Promise((r) => setTimeout(r, 400));
      const hasPassword = await browser
        .eval('document.querySelectorAll("input[type=password]").length > 0')
        .catch(() => false);
      if (hasPassword) {
        credentialReady = true;
        break;
      }
    }
  }
  expect(
    credentialReady,
    'the credential step must render after the email step',
  ).toBe(true);

  const passwordTyped = await browser.typeInto('Password', password).catch(() => false);
  // Submit, and retry until the page LEAVES the credential step - and say which
  // of the two outcomes happened.
  //
  // This is an SPA: a REJECTED sign-in renders an inline error and keeps the
  // same /sign-in URL, so "URL changed" alone cannot tell "not submitted" from
  // "submitted and refused". Both are checked here, because they need opposite
  // fixes.
  let outcome: 'unknown' | 'accepted' | 'rejected' = 'unknown';
  for (let attempt = 0; attempt < 5 && outcome === 'unknown'; attempt++) {
    // TAP the button AND press Enter in the still-focused password field. On
    // this device a synthetic tap is delivered intermittently (the same tap
    // advances one run and is swallowed the next), while the field carries
    // `onSubmitted` - so trying both, repeatedly, is what makes the submit
    // deterministic. Neither is a shortcut: both call the page's own _signIn().
    await browser.clickReal('Sign in').catch(() => undefined);
    await browser.pressEnter().catch(() => undefined);
    for (let wait = 0; wait < 12; wait++) {
      await new Promise((r) => setTimeout(r, 500));
      const url = await browser.url().catch(() => '');
      if (!url.includes('/sign-in')) {
        outcome = 'accepted';
        break;
      }
      const text = await browser
        .eval('(document.body.innerText||"").slice(0,400)')
        .catch(() => '');
      if (/invalid email or password|incorrect|not recognised|not recognized/i.test(text)) {
        outcome = 'rejected';
        break;
      }
      if (/too many|locked|rate limit/i.test(text)) {
        throw new Error(`the auth host throttled the device sign-in: ${text.slice(0, 160)}`);
      }
    }
  }
  if (outcome === 'rejected') {
    const host = await browser.url().catch(() => '');
    logStep(`[android-banking] rejected on ${host}`);
    const fieldState = await browser
      .eval(
        'JSON.stringify(Array.from(document.querySelectorAll("input"))' +
          '.map(i => i.type + "=" + (i.value ? i.value.length : 0)))',
      )
      .catch(() => 'unreadable');
    throw new Error(
      'the device browser submitted the form and the SERVER REFUSED the ' +
        `credentials (field lengths: ${fieldState}) - a value with a wrong ` +
        'length means the typing appended instead of replacing',
    );
  }
  logStep(`[android-banking] device sign-in outcome=${outcome}`);
  // Deliberately logged: a half-filled form is indistinguishable from "the bank
  // never signed me in" - the hardest version of this failure to diagnose.
  logStep(
    `[android-banking] device form: continue=${clickedContinue} ` +
      `password=${passwordTyped} outcome=${outcome}`,
  );

  // Wait for the redirect chain to finish and land on the custom scheme, so a
  // caller that inspects the capture does not race the callback.
  const settleDeadline = Date.now() + 20_000;
  while (Date.now() < settleDeadline) {
    const url = await browser.url().catch(() => '');
    if (url.startsWith('com.bank8.ebank:')) return;
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * Poll for the device's handoff-url.json and return the authorize_url.
 *
 * The device writes it right after POST /auth/native/start, which is also
 * when the 60s flow TTL starts - so this poll is short and the sign-in that
 * follows must be prompt.
 */
async function waitForHandoffUrl(
  device: string,
  remotePath: string,
  expectedRunId: string,
): Promise<string> {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const local = `/tmp/handoff-url-${Date.now()}.json`;
    try {
      // `run-as` executes as the app's uid, which is the only identity allowed
      // into its private data dir.
      const cat = spawnSync(
        ADB,
        ['-s', device, 'shell', 'run-as', APP_PACKAGE, 'cat', remotePath],
        { encoding: 'utf8', stdio: 'pipe' },
      );
      if (cat.status !== 0 || !cat.stdout || !cat.stdout.trim()) {
        throw new Error('not written yet');
      }
      writeFileSync(local, cat.stdout);
      const json = JSON.parse(readFileSync(local, 'utf8')) as {
        authorize_url?: string;
        run_id?: string;
      };
      // The app writes only `authorize_url`; an older harness generation also
      // wrote `run_id`. Accept either, but never a stale file whose run_id is
      // explicitly a DIFFERENT run.
      // The URL must belong to THIS run. The app writes the file each time it
      // starts a handoff, but the PREVIOUS run's file can still be on disk when
      // this leg starts - and using it aims the whole browser leg at the old
      // tenant env, where this run's Alice does not exist (auth answers 401
      // without checking the password). KEEP POLLING in that case: the app
      // rewrites the file moments later.
      const urlRunToken = json.authorize_url
        ? (new URL(json.authorize_url).host.match(/ibank(\d+)/)?.[1] ?? '')
        : '';
      const runMatches =
        (!json.run_id || json.run_id === expectedRunId) &&
        urlRunToken === expectedRunId;
      if (
        json.authorize_url &&
        json.authorize_url.startsWith('https://') &&
        runMatches
      ) {
        return json.authorize_url;
      }
      if (json.run_id && json.run_id !== expectedRunId) {
        // A previous run's file: never use it. Clean it so the poll cannot
        // keep re-reading it either.
        adbSafe([
          '-s', device, 'shell', 'run-as', APP_PACKAGE, 'rm', '-f', remotePath,
        ]);
      }
    } catch {
      // Not written yet - the device leg is still starting the flow.
    }
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error(
    `the device never published a handoff url within 90s (${remotePath})`,
  );
}

/**
 * Sign Alice in through the hosted Auth UI and capture the deep-link code.
 *
 * The form itself is the SAME hosted auth surface as every other sign-in in
 * this suite (the Flutter auth-ui bundle with the identifier-first two-step
 * fill), so the typing is delegated to the harness's `signInOnAuth8` - a
 * second copy of that logic here would drift. What this wrapper adds is the
 * one thing the harness does not do: catching the BFF's native-flow reply,
 * a `302 com.bank8.ebank:/oauth2redirect?handoff=<code>` that no browser can
 * navigate, extracted from the intercepted response headers.
 */
async function signInAndCaptureHandoff(
  page: import('@playwright/test').Page,
  authorizeUrl: string,
  email: string,
  password: string,
): Promise<string> {
  // Catch the handoff redirect at the RESPONSE level. The BFF's callback
  // answers the native flow with
  // `302 Location: com.bank8.ebank:/oauth2redirect?handoff=<code>`, and the
  // browser never navigates there (no handler for the scheme) - so there is
  // no REQUEST to intercept either. The 302's Location header is the
  // observable, read off the callback response itself.
  const captured: { location: string | null } = { location: null };
  const responsePromise = page
    .waitForResponse(
      (res) => {
        const loc = res.headers()['location'] ?? '';
        if (loc.startsWith('com.bank8.ebank:/oauth2redirect')) {
          captured.location = loc;
          return true;
        }
        return false;
      },
      { timeout: 90_000 },
    )
    .catch(() => null);

  await page.goto(authorizeUrl, { waitUntil: 'domcontentloaded' });
  await signInOnAuth8(page, email, password);

  await responsePromise;
  if (captured.location === null) {
    throw new Error(
      `no deep-link redirect arrived. The sign-in may have failed or the flow ` +
      `expired (60s TTL). Current URL: ${page.url()}`,
    );
  }
  const url = new URL(
    captured.location.replace('com.bank8.ebank:/', 'https://placeholder.invalid/'),
  );
  const handoff = url.searchParams.get('handoff');
  if (!handoff) {
    throw new Error(`the redirect carried no handoff code: ${captured.location}`);
  }
  return handoff;
}

/**
 * Write a file INTO the app's private data dir.
 *
 * `adb push` cannot: scoped storage denies the host any write access under
 * /storage/emulated/0/Android/data/<pkg>. `run-as` runs as the app's uid, so it
 * can create the file in the sandbox the app itself reads.
 */
function pushJson(device: string, remotePath: string, payload: unknown): void {
  // Avoid shell redirection in the DEVICE shell.
  //
  // `adb shell <cmd>` hands the whole line to the device's shell, which claims
  // any `>` or `|` BEFORE `run-as` runs - the command then fails with a
  // confusing "sh -c echo ... | base64 -d > ..." error. Passing the line as
  // SEPARATE argv words after `run-as` keeps a single metacharacter-free command:
  // toybox's `base64` writes to stdout, so the bytes are captured on the HOST and
  // written by `adb push` to a staging path the app can read, then moved inside
  // the app's sandbox by `run-as`.
  const json = JSON.stringify(payload);
  const b64 = Buffer.from(json, 'utf8').toString('base64');
  const staging = `/data/local/tmp/e2e-${Date.now()}.b64`;
  writeFileSync('/tmp/push-staging.b64', b64);
  adb(['-s', device, 'push', '/tmp/push-staging.b64', staging]);
  // Move it into the app's private dir as the app uid, decoding in one `sh -c`
  // whose redirection is protected by nested single quotes.
  adb([
    '-s', device, 'shell',
    `run-as ${APP_PACKAGE} sh -c 'base64 -d ${staging} > ${remotePath}'`,
  ]);
  adbSafe(['-s', device, 'shell', 'rm', '-f', staging]);
}


function adb(args: string[]): string {
  return execFileSync(ADB, args, { encoding: 'utf8', stdio: 'pipe' });
}

/** Best-effort adb: cleanup calls must never fail a run whose real work
 *  already succeeded. */
function adbSafe(args: string[]): void {
  try {
    adb(args);
  } catch {
    // The file may already be gone, or the device may be mid-cleanup.
  }
}

/**
 * Create a user by POSTing the hosted auth API directly.
 *
 * The ANDROID leg of this journey leads: the app's own Sign In tap starts the
 * handoff, so the user only needs to exist before that tap - NOT a browser
 * session. The auth endpoint here is the same one the hosted UI posts to, so
 * the seed cannot drift from reality; 409 means the user is already there and
 * is success for seeding.
 */
async function signUpViaApi(page: import('@playwright/test').Page, meta: Meta, email: string): Promise<void> {
  // Same domain tree as the app instance: auth.prod.<run-domain>.
  const authBase = `https://auth.prod.${meta.ebankHostname.replace(/^bank8-ebank\./, '')}`;
  const res = await page.request.post(`${authBase}/v1/sign-up`, {
    // snake_case: the auth API's SignUpRequest is `first_name` / `last_name`.
    data: {
      email,
      password: Personas.alice.password,
      first_name: Personas.alice.firstName,
      last_name: Personas.alice.lastName,
    },
  });
  if (res.status() !== 201 && res.status() !== 409) {
    throw new Error(
      `seed sign-up for ${email} failed with HTTP ${res.status()}: ` +
        (await res.text()).slice(0, 200),
    );
  }
}

function readMeta(): Meta {
  const p = join(E2E_ROOT, '.tmp', 'test-meta.json');
  if (!existsSync(p)) {
    throw new Error(
      `missing ${p} - run globalSetup first (any Playwright test does it)`,
    );
  }
  return JSON.parse(readFileSync(p, 'utf8')) as Meta;
}

function resolvePatrolCLI(): string | null {
  if (process.env.PATROL_BIN && existsSync(process.env.PATROL_BIN)) {
    return process.env.PATROL_BIN;
  }
  const p = join(process.env.HOME ?? '', '.pub-cache', 'bin', 'patrol');
  return existsSync(p) ? p : null;
}

/**
 * Open a ledger account through the app's Products UI.
 *
 * Mirrors the lifecycle spec's private `openLedgerAccountViaUI`, minus the
 * page-specific logging: this spec opens accounts only to seed the journey,
 * so the flow is kept to its essentials (navigate, open, confirm).
 *
 * The catalog list is re-fetched on each navigation, so after an open the
 * next product search RETRIES: a single-shot wait races the list load and
 * failed on the third product in a real run (the page was still showing the
 * previous product's detail when the name was probed).
 */
async function openAccountViaUi(
  page: import('@playwright/test').Page,
  productName: string,
): Promise<void> {
  // Reach the catalog: the app may be on a product detail page from the
  // previous open, so navigate via the nav rail every time and give the
  // list a moment to load before probing.
  await clickFlutterButton(page, 'Products', true).catch(() => undefined);
  await waitForFlutterSemantics(page, 2_000);
  await waitForFlutterText(page, 'Products', 2_000);

  const productDeadline = Date.now() + 15_000;
  let found = false;
  while (Date.now() < productDeadline && !found) {
    try {
      await waitForFlutterText(page, productName, 2_000);
      found = true;
    } catch {
      await clickFlutterButton(page, 'Products', true).catch(() => undefined);
      await page.waitForTimeout(750);
    }
  }
  if (!found) {
    const texts = await getFlutterTexts(page);
    throw new Error(
      `product "${productName}" never appeared on the Products page. ` +
      `Visible: ${texts.slice(0, 10).join(' | ')}`,
    );
  }

  await clickFlutterButton(page, productName);
  await page.waitForTimeout(500);
  await waitForFlutterText(page, 'Nickname', 2_000);
  await clickFlutterButton(page, 'Open Account', true);
  // Either an explicit success line or the form being dismissed counts;
  // staying ON the form is the failure.
  await page.waitForTimeout(500);
  try {
    await waitForFlutterText(page, 'successfully', 3_000);
  } catch {
    const after = await getFlutterTexts(page);
    if (after.some((t) => t.includes('Nickname'))) {
      throw new Error(
        `Open Account submit for ${productName} did not confirm - still on the form`,
      );
    }
  }
}

/**
 * Sign a staff member into a Bank8 app through the hosted staff auth.
 *
 * Uses the harness's `signInOnAuth8`, which already handles BOTH hosted-auth
 * shapes (the Flutter auth-ui bundle and the server-rendered HTML page) with
 * the identifier-first two-step fill. This wrapper only owns the two
 * app-side concerns: waiting for the app to boot to its sign-in surface, and
 * waiting for the OAuth callback to land back on the app.
 */
async function staffSignIn(
  page: import('@playwright/test').Page,
  appURL: string,
  email: string,
  password: string,
): Promise<void> {
  const bootDeadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < bootDeadline && !ready) {
    // Flutter semantics is the primary surface, but the text may also be
    // plain DOM (the hosted auth page) - and a cold run can spend its first
    // seconds minting TLS certs before any text renders, so the budget is
    // generous and BOTH surfaces are probed each pass.
    const texts = await getFlutterTexts(page).catch(() => [] as string[]);
    if (texts.some((t) => t.includes('Staff Sign In') || t.includes('Overview'))) {
      ready = true;
      break;
    }
    const atAuth = await page.evaluate(() => {
      const hasEmail = document.querySelector(
        'input[type="email"], input[name="email"], input[autocomplete="username"]',
      ) !== null;
      const body = document.body?.innerText ?? '';
      return (
        hasEmail ||
        /\\bStaff Sign In\\b/.test(body) ||
        /\\bSign In\\b/.test(body) ||
        /\\bContinue\\b/.test(body)
      );
    });
    if (atAuth) { ready = true; break; }
    await page.waitForTimeout(750);
  }
  if (!ready) throw new Error(`admin app never finished booting at ${page.url()}`);

  if ((await getFlutterTexts(page)).some((t) => t.includes('Staff Sign In'))) {
    await clickFlutterButton(page, 'Staff Sign In');
    await page.waitForTimeout(800);
  }

  await signInOnAuth8(page, email, password);

  // Back to the app once the callback lands.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (page.url().startsWith(appURL)) return;
    const texts = await getFlutterTexts(page).catch(() => [] as string[]);
    if (texts.some((t) => t.includes('Overview') || t.includes('Ledger'))) return;
    await page.waitForTimeout(750);
  }
  throw new Error(`staff sign-in never returned to the app (at ${page.url()})`);
}


