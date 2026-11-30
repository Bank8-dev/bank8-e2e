// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-License-Identifier: Apache-2.0

// ciba.spec.ts - the two-device CIBA journey.
//
// WHAT MAKES THIS DIFFERENT FROM THE WEB LIFECYCLE TEST
// -----------------------------------------------------
// `tests/bank8_lifecycle.spec.ts` test 4 runs CIBA with one browser playing both
// roles: Bob opens the assisted link in the same tab Alice "approves" in. That
// exercises the protocol but not the decoupling.
//
// This test separates them for real:
//
//   Bob (staff, host)                       Alice (customer, DEVICE)
//   ------------------                      -----------------------
//   POST /delegate/start  ──► OP ──► Post notification
//                                              │
//                                        inbox in the app
//                                              │
//                                        taps Approve
//                                              │
//   poll /delegate/status ◄──────────── POST /v1/ciba/approve
//
// The staff half is Playwright (it is a browser concern). The customer half is
// Patrol on the phone, because that is where the customer actually is.
//
// WHY THIS RATHER THAN DRIVING CHROME ON THE DEVICE
// -------------------------------------------------
// CIBA's premise is that the request reaches the customer's device. Making Alice
// approve in a browser on the phone is not how CIBA works, and it was also
// impractical: a Flutter app publishes no accessibility text to Android, so adb
// cannot tap it, and Chrome's WebView content is equally opaque on this image.
// The app's own approve action is both correct and testable.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { test, expect } from '../../fixtures/observer.js';

import { isAndroid, androidDeviceId } from '../../fixtures/target';
import { logStep } from '../../fixtures/log';
import { Personas } from '../../fixtures/testdata';
import { gotoCertWarm, signInToTenantAuth8 } from '../../fixtures/harness';

const HERE = dirname(new URL(import.meta.url).pathname);
const E2E_ROOT = resolve(HERE, '..', '..');
const GROUP_ROOT = resolve(E2E_ROOT, '..');
const EBANK = join(GROUP_ROOT, 'bank8-ebank');
const ADB =
  process.env.ADB_BIN ??
  join(process.env.HOME ?? '', 'Android', 'Sdk', 'platform-tools', 'adb');

interface Meta {
  runId: string;
  ebankHostname: string;
  etellerHostname: string;
  aliceEmail: string;
}

test.skip(!isAndroid(), 'android-only journey');

test.describe('CIBA - customer approves on their device', () => {
  test(
    'Alice approves on the phone; the staff poll flips to approved',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The decoupled case that matters in production: the customer is nowhere near the ' +
          'teller, so the teller screen may only change state when the phone really ' +
          'approves.',
      },
    },
    async ({ page }) => {
    const meta = readMeta();
    const device = androidDeviceId();
    const origin = `https://${meta.ebankHostname}`;

    logStep(`[ciba] run=${meta.runId} alice=${meta.aliceEmail} device=${device}`);

    // ── 0. Make sure Alice EXISTS ────────────────────────────────────────
    //
    // Each Playwright spec is its own process, so it gets its own RUN_ID and
    // its own freshly-provisioned org. ONLY `alice_banking.spec.ts` used to
    // create Alice, which made this file silently depend on that spec having
    // run first IN THE SAME PROCESS - impossible when it is invoked alone
    // (`make test-android-ciba`).
    //
    // Without her row the OP's CIBA user lookup matches nothing, so no
    // notification is queued and the device waits 40 s for an inbox message
    // that was never sent. The symptom reads as a delivery bug; the cause is
    // a missing fixture. Seeding here makes the leg self-contained and
    // idempotent (409 = already there).
    await seedAlice(page, meta);
    logStep('[ciba] Alice exists (seeded via the auth API)');

    // ── 0b. Establish Alice's BFF session ───────────────────────────────
    //
    // The device leg must read ALICE's inbox, and the inbox endpoint is
    // session-authenticated. There is no in-app sign-in path an automated run
    // can drive: native sign-in is the system-browser handoff, which needs a
    // human tapping in Chrome. So the host signs her in over the app's OWN BFF
    // - the same `/auth/login` -> Auth UI -> `/auth/callback` chain the app
    // triggers - and reuses the resulting session id.
    //
    // A BFF session id is transport-agnostic (`sentin8-bff/src/session.rs`:
    // "Two transports carry the same opaque Valkey session id"), so the id
    // the browser holds in the HttpOnly cookie is the same value the app can
    // send as `Authorization: Bearer`. The device leg writes it through the
    // app's own persistence seam.
    const aliceToken = await establishAliceSession(page, meta);
    logStep(`[ciba] Alice session established (${aliceToken.length} chars)`);

    // ── 1. Seed a CIBA request through the OP ───────────────────────────
    // Seeding via the instance BFF keeps staff sign-in out of this test: what
    // we care about here is the CUSTOMER's decision, and staff auth is already
    // covered by the web lifecycle test.
    const seeded = seedCibaRequest({
      loginHint: meta.aliceEmail,
      bindingMessage: `Teller access requested (run ${meta.runId})`,
    });
    logStep(`[ciba] auth_req_id=${seeded.authReqId}`);
    expect(seeded.authReqId, 'the OP must mint an auth_req_id').toBeTruthy();

    // ── 2. Alice's device approves ─────────────────────────────────────
    const patrol = resolvePatrolCLI();
    if (!patrol) throw new Error('patrol CLI not found');
    // `androidDeviceId()` is optional by design (it reports "not set" rather
    // than guessing), but Patrol cannot be launched without it.
    if (!device) {
      throw new Error('ANDROID_DEVICE_ID is not set - the on-device leg needs a target');
    }

    logStep('[ciba] running the on-device approval');
    const res = spawnSync(
      patrol,
      [
        'test',
        '-t',
        'patrol_test/ciba_device_test.dart',
        '-d',
        device,
        '--no-uninstall',
        `--dart-define=E2E_APP_ORIGIN=${origin}`,
        `--dart-define=E2E_AUTH_REQ_ID=${seeded.authReqId}`,
        `--dart-define=E2E_BINDING_MESSAGE=${seeded.bindingMessage}`,
        // The host-minted session. Without it the device leg has no customer
        // session, so it cannot read the inbox at all - the reason this leg
        // could never pass.
        `--dart-define=E2E_SESSION_TOKEN=${aliceToken}`,
      ],
      {
        cwd: EBANK,
        stdio: 'inherit',
        env: {
          ...process.env,
          ANDROID_HOME:
            process.env.ANDROID_HOME ?? join(process.env.HOME ?? '', 'Android', 'Sdk'),
          // Gradle needs Java; without JAVA_HOME Patrol dies with the opaque
          // "Failed to read Java version" before it ever reaches the device.
          JAVA_HOME: process.env.JAVA_HOME ?? '/opt/android-studio/jbr',
          PATH:
            `${process.env.JAVA_HOME ?? '/opt/android-studio/jbr'}/bin:` +
            `${process.env.ANDROID_HOME ?? join(process.env.HOME ?? '', 'Android', 'Sdk')}/platform-tools:` +
            `${process.env.PATH ?? ''}`,
        },
      },
    );
    expect(res.status, 'the on-device CIBA approval must pass').toBe(0);

    // ── 2a. The hand-off actually reached a browser ─────────────────────
    //
    // The device leg can only assert that the app survived tapping Approve;
    // whether a browser actually came to the foreground is an OS fact Patrol
    // cannot see. Assert it here, from the OS.
    //
    // This is the assertion that would have caught the whole
    // "button does nothing" class of bug: with the old in-app call the app
    // stayed foregrounded and the request 403'd, so nothing appeared to happen.
    const fg = foregroundPackage(device!);
    logStep(`[ciba] foreground after Approve = ${fg || '<none>'}`);
    expect(
      fg,
      'Approve must open the Auth-hosted approval page in a browser ' +
        `(foreground was "${fg || '<none>'}")`,
    ).toMatch(/chrome|browser|webview/i);

    // ── 2b. Complete the approval on the Auth-hosted page ──────────────
    //
    // This is the SECOND half of the device flow and it is deliberate: the app
    // cannot approve in-process. `/v1/ciba/approve` lives on Sentin8:Auth and
    // derives the approver from the AUTH session, and an app BFF hard-rejects
    // `/proxy/auth/*` (sentin8-bff/src/proxy.rs:120). So Approve on the phone
    // opens `verification_uri`, and the customer finishes against their real
    // Auth session there - which is also what binds the approval to THEM
    // (CIBA §7.1, enforced server-side).
    //
    // Playwright drives that hop because it is a browser concern; the DEVICE
    // half above proves the request arrived and the app showed what is being
    // approved.
    const approved = await completeAssistedApproval(page, meta, seeded.authReqId);
    logStep(`[ciba] assisted approval completed: ${approved}`);

    // ── 3. The staff side exchanges the approval for a token ───────────
    //
    // `/delegate/status` reads the CACHED token; it never fetches one. The
    // exchange happens in `/delegate/poll`, which is what the staff app calls
    // on its poll timer. Nothing else triggers it, so without this call the
    // approval is recorded at the OP and the token simply never exists -
    // `has_token` stays false forever.
    //
    // Doing the poll here reproduces the staff app's own behaviour (it polls
    // until the customer answers) without needing a browser open on eTeller.
    let hasToken = false;
    let lastStatus = '';
    for (let i = 0; i < 30; i++) {
      const polled = bffCall('POST', '/delegate/poll', {
        delegation_id: seeded.delegationId,
      });
      lastStatus = String(polled.status ?? '');
      const s = delegationState(seeded.delegationId);
      hasToken = s.hasToken;
      if (hasToken) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    logStep(
      `[ciba] delegation: has_token=${hasToken} ` +
        `poll_status=${lastStatus || '<none>'} ` +
        `status=${delegationState(seeded.delegationId).status || '<none>'}`,
    );
    expect(
      hasToken,
      'the CIBA approval must produce a delegated token for the staff app - ' +
        'that token is the thing eTeller uses to act for the customer',
    ).toBe(true);
  });
});

/**
 * Complete the CIBA decision on Auth's assisted page.
 *
 * Signs in as the SAME customer the request was addressed to, then posts the
 * completion. Signing in is essential, not incidental: the approval is bound to
 * the Auth session's user, and the server now refuses an approval from anyone
 * else (403 "this request belongs to a different user").
 *
 * Returns the resulting status so the caller can log it.
 */
async function completeAssistedApproval(
  page: import('@playwright/test').Page,
  meta: Meta,
  authReqId: string,
): Promise<string> {
  const authOrigin = tenantAuthOrigin(meta);
  // A fresh cookie jar: a session left by the CIBA setup steps could belong to
  // a different persona, and the approval would then be refused (correctly).
  await page.context().clearCookies();

  const res = await page.request.post(`${authOrigin}/v1/sign-in`, {
    data: { email: meta.aliceEmail, password: Personas.alice.password },
  });
  if (!res.ok()) {
    throw new Error(
      `sign-in for the approval failed: HTTP ${res.status()} ` +
        (await res.text()).slice(0, 200),
    );
  }
  // The session token IS the CSRF value for cookie clients
  // (`auth::handlers::check_csrf` compares X-Sentin8-CSRF to the session
  // token). Sending it as a bearer header is simpler AND exempt from CSRF.
  const body = (await res.json()) as { token?: string };
  const token = body.token;
  if (!token) throw new Error('sign-in returned no session token');

  const complete = await page.request.post(
    `${authOrigin}/v1/ciba/assisted/${authReqId}/complete`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  const payload = (await complete.json().catch(() => ({}))) as {
    status?: string;
  };
  if (!complete.ok()) {
    throw new Error(
      `assisted complete failed: HTTP ${complete.status()} ` +
        JSON.stringify(payload).slice(0, 200),
    );
  }
  return payload.status ?? 'unknown';
}

/**
 * Mint a CIBA request against the eTeller instance's own BFF.
 *
 * WHY NOT `sentin8-cli call bff`.
 * ------------------------------
 * `/delegate/start` signs the CIBA request object with the APP INSTANCE's
 * registered key, so the BFF has to resolve WHICH instance it is serving. It
 * reads that from the `x-sentin8-hostname` header, which the proxy injects from
 * the TLS SNI - and the proxy strips every client-supplied `X-Sentin8-*` header
 * first (`sentin8-proxy/src/header_injector.rs`), so a caller cannot forge it.
 *
 * Called through the platform BFF there is no instance to resolve, so the
 * endpoint falls back to the platform `dash` client. That client is registered
 * with no JWKS, so Sentin8:Auth has no key to verify the signed object against
 * and rejects it with
 *   invalid_request_object: request object signature verification failed
 * which reads like a key-rotation bug and is really a wrong-endpoint bug.
 *
 * Addressing `bff.{instance_hostname}` makes the SNI carry the instance, which
 * is exactly what the staff app's `runtimeContext.bffBaseUrl` does.
 */
function seedCibaRequest({
  loginHint,
  bindingMessage,
}: {
  loginHint: string;
  bindingMessage: string;
}): { authReqId: string; delegationId: string; bindingMessage: string } {
  const json = bffCall('POST', '/delegate/start', {
    customer_id: '',
    flow: 'ciba',
    scope: 'openid accounts',
    binding_message: bindingMessage,
    login_hint: loginHint,
  });
  return {
    authReqId: String(json.auth_req_id ?? ''),
    delegationId: String(json.delegation_id ?? ''),
    bindingMessage,
  };
}

/** Read the current delegation status from the instance BFF. */
function pollDelegationStatus(delegationId: string): string {
  return delegationState(delegationId).status;
}

/**
 * Full `/delegate/status` reply.
 *
 * `has_token` is the load-bearing field: the delegated token only exists once
 * the customer's approval reached the OP. `status` is reported alongside it, so
 * a caller polling `status` alone reads "" and cannot tell "not yet" from
 * "never".
 */
function delegationState(delegationId: string): {
  hasToken: boolean;
  status: string;
} {
  const json = bffCall(
    'GET',
    `/delegate/status?delegation_id=${encodeURIComponent(delegationId)}`,
  );
  return {
    hasToken: Boolean(json.has_token),
    status: String(json.status ?? ''),
  };
}

/**
 * The eTeller instance's own BFF base URL.
 *
 * eTeller is the staff application, so it is the one that starts delegations.
 */
function staffBffBaseUrl(): string {
  return `https://bff.${readMeta().etellerHostname}`;
}

/**
 * Call the instance BFF and parse the JSON reply.
 *
 * Shells out to curl rather than using `fetch` so this file needs no CA-plumbing
 * of its own: the fleet's ACME is internal-only, so the instance certificate
 * chains to the platform root CA, which curl is given via `--cacert`.
 */
function bffCall(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
): Record<string, any> {
  const args = [
    '--silent',
    '--show-error',
    '--fail-with-body',
    '--max-time',
    '30',
    '--cacert',
    fleetRootCa(),
    '--request',
    method,
    `${staffBffBaseUrl()}${path}`,
  ];
  if (body) {
    args.push('--header', 'content-type: application/json', '--data', JSON.stringify(body));
  }
  try {
    return parseFirstJson(
      execFileSync('curl', args, {
        encoding: 'utf8',
        stdio: 'pipe',
        env: { ...process.env, SENTIN8_DOMAIN: requireDomain() },
      }),
    );
  } catch (e) {
    const stderr = (e as { stderr?: string }).stderr ?? String(e);
    throw new Error(`BFF ${method} ${path} failed: ${stderr.slice(0, 400)}`);
  }
}

/**
 * The platform root CA that signs every instance certificate in internal-ACME
 * mode. `SENTIN8_TLS_CA_PEM` is what the fleet itself runs with; the `~/.sentin8`
 * path is the ACME data-dir default.
 */
function fleetRootCa(): string {
  const configured = process.env.SENTIN8_TLS_CA_PEM;
  if (configured && existsSync(configured)) return configured;
  const fallback = join(
    process.env.HOME ?? '',
    '.sentin8',
    'acme',
    'classical',
    'ca',
    'root-ca.crt',
  );
  if (!existsSync(fallback)) {
    throw new Error(
      `no fleet root CA found (set SENTIN8_TLS_CA_PEM or install ${fallback})`,
    );
  }
  return fallback;
}

function requireDomain(): string {
  const domain = process.env.SENTIN8_DOMAIN;
  if (!domain) {
    throw new Error(
      'SENTIN8_DOMAIN is not set - source the tree-root .env (make test-android does)',
    );
  }
  return domain;
}

function parseFirstJson(s: string): Record<string, any> {
  // The CLI may print a version banner before the payload.
  const start = s.indexOf('{');
  if (start === -1) throw new Error(`no JSON in CLI output: ${s.slice(0, 200)}`);
  return JSON.parse(s.slice(start));
}

/**
 * The tenant Auth host this run's instance uses.
 *
 * The app instance host is `{app}.{env}.{org}.{domain}` (here
 * `bank8-ebank.prod.ibank1234.local.sentin8.dev`). Swapping the `{app}` label
 * for `auth` yields the env-scoped Auth host the BFF redirects to:
 * `auth.{env}.{org}.{domain}`. That exact host is the ONE Alice must be
 * seeded into, because it is where the OAuth sign-in will look her up.
 *
 * Two wrong versions came before this one:
 *   * inserting an extra `prod.` produced `auth.prod.prod.ibank1234...`;
 *   * dropping the env label produced `auth.ibank1234...`.
 * Both resolve (wildcard DNS) and both are DIFFERENT tenants, so Alice was
 * created in a tenant the sign-in never queried and Auth answered
 * "Invalid email or password" - indistinguishable from a wrong password.
 */
function tenantAuthOrigin(meta: Meta): string {
  const envScoped = meta.ebankHostname.replace(/^bank8-ebank\./, '');
  return `https://auth.${envScoped}`;
}

/**
 * Sign Alice in through the app's OWN BFF and return her session id.
 *
 * Walks exactly the chain the app triggers when a customer taps Sign In:
 * `/auth/login` (BFF) -> Auth UI -> `/auth/callback` (BFF) -> `bff-session`
 * cookie. The id inside that cookie is the credential the device leg needs:
 * a BFF session id is transport-agnostic, so the app can present the same
 * value as `Authorization: Bearer` instead of a cookie.
 *
 * Doing it here rather than on the device is a deliberate split: the browser
 * half is a browser concern (and is already proven by `alice_banking.spec.ts`),
 * while the DEVICE half - receiving the CIBA request and deciding on it - is
 * what this leg exists to verify.
 */
async function establishAliceSession(
  page: import('@playwright/test').Page,
  meta: Meta,
): Promise<string> {
  const appURL = `https://${meta.ebankHostname}`;
  // Clear cookies first: a session left from another spec in this same
  // process would be signed in as a DIFFERENT persona, and the inbox query
  // would then legitimately return nothing for Alice.
  await page.context().clearCookies();

  await gotoCertWarm(page, appURL);
  await signInToTenantAuth8(
    page,
    page.context(),
    appURL,
    meta.aliceEmail,
    Personas.alice.password!,
  );

  // The BFF session cookie is HttpOnly but still readable from
  // `context.cookies()` - the browser attaches it; Playwright can inspect it.
  //
  // Read WITHOUT the URL filter: the BFF sets the cookie on `Domain=.{app
  // host}` (session::app_cookie_domain_for_host strips the leading `bff.`
  // label), so a URL-scoped lookup can miss it while the browser is still on
  // an intermediate auth host. The name is unique enough to identify it.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const cookies = await page.context().cookies();
    const session = cookies.find((c) => c.name === 'bff-session' && c.value);
    if (session) return session.value;
    await new Promise((r) => setTimeout(r, 500));
  }
  const all = await page.context().cookies();
  throw new Error(
    `Alice's BFF session never materialised - sign-in did not reach ` +
      `/auth/callback. Final URL: ${page.url()} :: cookies: ` +
      (all.map((c) => `${c.name}@${c.domain}`).join(', ') || 'none'),
  );
}

function readMeta(): Meta {
  const p = join(E2E_ROOT, '.tmp', 'test-meta.json');
  if (!existsSync(p)) {
    throw new Error(`missing ${p} - run globalSetup first`);
  }
  return JSON.parse(readFileSync(p, 'utf8')) as Meta;
}

/**
 * The package of the current foreground activity, or '' when none.
 *
 * Patrol cannot see this: it lives inside the Flutter app, and the launcher /
 * browser are outside its world. Reading it from `dumpsys` is what proves an
 * external navigation really happened rather than the app silently doing
 * nothing - the exact failure that made an in-app 403 look like "no feedback".
 */
function foregroundPackage(device: string): string {
  const out = execFileSync(
    ADB,
    ['-s', device, 'shell', 'dumpsys', 'activity', 'activities'],
    { encoding: 'utf8', stdio: 'pipe' },
  );
  const m = out.match(/topResumedActivity=ActivityRecord\{\S+ u\d+ ([^/\s]+)/);
  return m ? m[1] : '';
}

/**
 * Create Alice in THIS run's tenant env (idempotent).
 *
 * The CIBA request is addressed to a real customer by login hint, and the OP
 * resolves that hint to a user row before it queues the approval notification.
 * No row means no notification: the device then waits 40s for an inbox message
 * that was never sent, which reads as a delivery bug rather than a missing
 * fixture. Only `alice_banking.spec.ts` used to create her, so running this
 * file alone (`make test-android-ciba`) could never pass.
 *
 * Same hosted auth API the sign-up UI posts, so the seed cannot drift.
 */
async function seedAlice(
  page: import('@playwright/test').Page,
  meta: Meta,
): Promise<void> {
  const authBase = tenantAuthOrigin(meta);
  const res = await page.request.post(`${authBase}/v1/sign-up`, {
    data: {
      email: meta.aliceEmail,
      password: Personas.alice.password,
      first_name: Personas.alice.firstName,
      last_name: Personas.alice.lastName,
    },
  });
  if (res.status() !== 201 && res.status() !== 409) {
    throw new Error(
      `seed sign-up for ${meta.aliceEmail} failed with HTTP ${res.status()}: ` +
        (await res.text()).slice(0, 200),
    );
  }
}

function resolvePatrolCLI(): string | null {
  if (process.env.PATROL_BIN && existsSync(process.env.PATROL_BIN)) {
    return process.env.PATROL_BIN;
  }
  const p = join(process.env.HOME ?? '', '.pub-cache', 'bin', 'patrol');
  return existsSync(p) ? p : null;
}

// adb is required by the device leg; fail fast if it is missing.
if (!existsSync(ADB)) {
  test.skip(true, `adb not found at ${ADB}`);
}
