// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/sign-in.ts - bring a persona to a signed-in app state.
//
// Two different sign-in surfaces exist and they are not interchangeable:
//
//   CUSTOMER apps (eBank) use the ORG-scoped Auth (`auth.{org-domain}`) and a
//   customer self-signs-up or signs in there.
//
//   STAFF apps (eTeller, Admin) are installed with `auth_url =
//   https://auth.staff.{org-domain}`, so a teller or admin signs in at the STAFF
//   Auth, with an account that lives in the staff Auth env.
//
// Signing Bob in at the customer Auth would fail with "invalid credentials"
// even though the password is right, because he does not exist there. So the
// two helpers below are separate on purpose.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';

import { expect, type BrowserContext, type Page } from '@playwright/test';

import type { TenantMeta } from './tenant.js';
import { appOrigin, bffOrigin, staffAuthOrigin, tenantAuthOrigin } from './tenant.js';
import {
  clickFlutterButton,
  getFlutterTexts,
  gotoCertWarm,
  signInOnAuth8,
  signInToTenantAuth8,
  waitForFlutterSemantics,
  waitForFlutterText,
} from './harness.js';
import { logStep } from './log.js';
import type { Persona } from './testdata.js';

/**
 * Auth cookies a spec needs to make a session-authenticated mutation.
 *
 * Auth accepts either the `__session` cookie or `Authorization: Bearer
 * <session>`. Cookie-authenticated MUTATIONS additionally require
 * `X-Sentin8-CSRF` - and since the hardening change (§3.22.1, F17) that value
 * is a DERIVED token (HMAC of the session id, `sessions::csrf_token_for`),
 * NEVER the session token itself. It is handed out by the service on sign-in
 * and on `GET /v1/session`, so it must be READ, not guessed: sending the
 * session value gets `403 x-sentin8-csrf mismatch`.
 */
export interface AuthSession {
  /** The Auth session token (`__session`). */
  session: string;
  /** Headers that satisfy the CSRF rule for a mutating call. */
  csrfHeaders: Record<string, string>;
}

/** Read the Auth session cookies left behind by a browser sign-in. */
export async function readAuthSession(context: BrowserContext): Promise<AuthSession> {
  const cookies = await context.cookies();
  const session = cookies.find((c) => c.name === '__session');
  if (!session?.value) {
    throw new Error(
      `no __session cookie - the sign-in did not complete. Cookies present: ` +
        (cookies.map((c) => `${c.name}@${c.domain}`).join(', ') || 'none'),
    );
  }
  // The CSRF token is DERIVED from the session and not the session value: read
  // it from the service's own session document. The context already carries the
  // `__session` cookie for the auth host, so the read authenticates itself.
  const csrf = await readDerivedCsrf(context, session.domain, session.value);
  return {
    session: session.value,
    csrfHeaders: csrf ? { 'X-Sentin8-CSRF': csrf } : {},
  };
}

/**
 * Ask the auth service for its session document and return the derived CSRF
 * token. Returns '' when the service cannot be reached - callers then send no
 * CSRF header and see a 403 rather than a silent success with a guessed value.
 *
 * The `__session` cookie is scoped to the REGISTRABLE domain (`prod.{org}` for
 * a tenant auth at `auth.prod.{org}`, `staff.{org}` for the staff auth at
 * `auth.staff.{org}`) - the auth host itself is `auth.` + that domain. The
 * cookie domain alone resolves to no host, so the service host must be derived.
 */
async function readDerivedCsrf(
  context: BrowserContext,
  cookieDomain: string,
  sessionToken: string,
): Promise<string> {
  const domain = cookieDomain.replace(/^\./, '');
  const candidates = [`https://auth.${domain}`, `https://${domain}`];
  for (const host of candidates) {
    try {
      const res = await context.request.get(`${host}/v1/session`, {
        headers: { Authorization: `Bearer ${sessionToken}` },
        failOnStatusCode: false,
      });
      if (!res.ok()) continue;
      const doc = (await res.json().catch(() => ({}))) as {
        csrf_token?: string;
        csrfToken?: string;
      };
      const csrf = doc.csrf_token ?? doc.csrfToken ?? '';
      if (csrf) return csrf;
    } catch {
      // Try the next candidate host.
    }
  }
  return '';
}

/** The BFF session id (`bff-session`), which is what the app proxies with. */
export async function readBffSession(context: BrowserContext): Promise<string> {
  const cookies = await context.cookies();
  return cookies.find((c) => c.name === 'bff-session')?.value ?? '';
}

/** Wait for `bff-session` to appear, polling while the OAuth chain settles. */
async function awaitBffSession(context: BrowserContext, timeoutMs = 30_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await readBffSession(context);
    if (value) return value;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(
    `bff-session never appeared within ${timeoutMs}ms; final cookies: ` +
      (await context.cookies()).map((c) => c.name).join(', '),
  );
}

/**
 * Clear the Auth service's rate-limit counters for a persona.
 *
 * The Auth service enforces bot protection per email (5/min) and per IP
 * (10/min), and it answers a throttled attempt with the same generic "Invalid
 * email or password" it uses for a wrong password. A suite that signs several
 * personas in within a minute therefore looks like "everyone's password is
 * wrong", which is expensive to debug.
 *
 * Two facts about THIS fleet, both verified, that the old version got wrong:
 *
 *   1. Valkey is TLS-only. A plain `valkey-cli` connection is closed ("I/O
 *      error"), so the previous implementation never deleted anything.
 *   2. The counters live in DB 0, not DB 1. `-n 1` fails with NOPERM for the
 *      admin identity (it is scoped to DB 0).
 *
 * Together those made the old helper a silent no-op, which is why repeated
 * sign-ins kept tripping the limiter across runs.
 *
 * Scope is narrow on purpose: THIS persona's email key plus the loopback IP
 * buckets this host uses. An unscoped `auth:rate:*` sweep would also reset a
 * concurrently running conformance battery's counters, because the limiter has
 * no per-run prefix.
 *
 * Best-effort throughout: if the CLI or the certificates are absent, the run
 * continues and a genuine throttle surfaces as a sign-in failure.
 */
export function clearAuthRateLimits(email: string): void {
  const keys = [
    `auth:rate:email:${email.trim().toLowerCase()}`,
    'auth:rate:ip:127.0.0.1',
    'auth:rate:ip:172.18.0.1',
    'auth:rate:ip:unknown',
  ];

  // Resolve the infra material from the tree root, not the e2e cwd: the
  // secrets live beside the fleet, not beside the tests.
  const treeRoot = process.env.SENTIN8_TREE_ROOT ?? resolve(process.cwd(), '..', '..');
  const stateHome = process.env.SENTIN8_STATE_DIR ?? join(homedir(), '.sentin8');
  const ca = join(stateHome, 'secrets', 'acme-ca', 'root-ca.crt');
  const cert = join(stateHome, 'secrets', 'infra-tls', 'valkey-admin.crt');
  const key = join(stateHome, 'secrets', 'infra-tls', 'valkey-admin.key');

  const tlsArgs = existsSync(cert)
    ? ['--tls', '--cacert', ca, '--cert', cert, '--key', key]
    : [];

  try {
    execFileSync(
      'valkey-cli',
      [...tlsArgs, '-h', 'localhost', '-p', '6379', '-n', '0', 'DEL', ...keys],
      { stdio: 'pipe', timeout: 4_000 },
    );
    logStep(`[sign-in] cleared auth rate limits for ${email}`);
  } catch {
    // Best-effort - the limiter may be disabled, or this host may not carry
    // the infra certificates.
  }
}

/**
 * Complete the two-step hosted sign-in using real DOM inputs.
 *
 * Why DOM rather than the Flutter-semantics path: on this deployment the auth
 * UI renders a Flutter canvas AND a real `<input>` editing host. Driving
 * `flt-semantics` through that combination is racy - the credential step can
 * submit an empty or stale value, and Auth answers the same generic "Invalid
 * email or password" it uses for a genuinely wrong password, which is a very
 * expensive false signal. Filling the actual inputs and clicking the real
 * buttons is deterministic: verified to drive identify -> sign-in -> BFF
 * callback with a `bff-session` cookie every time.
 *
 * Returns false when the page is not the DOM variant, so the caller can fall
 * back to the Flutter path.
 */
/**
 * Establish this persona's Auth SESSION by calling the hosted sign-in endpoint
 * from the browser context.
 *
 * Why not drive the form: the hosted auth UI is a Flutter canvas whose editing
 * host is re-created while the page settles. Typing into it is racy, and when a
 * keystroke is lost the service answers `401 invalid credentials` - the same
 * message as a genuinely wrong password, which makes the failure extremely
 * expensive to diagnose (this cost several debug rounds).
 *
 * Using `page.request` keeps everything honest: the call is the exact endpoint
 * the form posts to, the resulting `__session` cookie lands in the SAME
 * browser context (so the later OAuth redirect is a real silent SSO), and no
 * authentication is bypassed - the password is still verified by Auth.
 *
 * The interactive form path stays covered by `bank8_lifecycle.spec.ts`, which
 * is the spec about signing in.
 */
async function establishAuthSessionViaApi(
  page: Page,
  authOrigin: string,
  email: string,
  password: string,
): Promise<{ token: string; userId: string; csrf: string }> {
  const res = await page.request.post(`${authOrigin}/v1/sign-in`, {
    data: { email, password },
    failOnStatusCode: false,
  });
  if (!res.ok()) {
    const body = await res.text();
    throw new Error(
      `sign-in for ${email} at ${authOrigin} failed with HTTP ${res.status()}: ` +
        body.slice(0, 200),
    );
  }
  // The reply's `token` IS the session token, and Auth accepts it as
  // `Authorization: Bearer <token>` for session-authenticated calls (bearer is
  // also exempt from the CSRF header rule). Returning it means callers do not
  // have to depend on the cookie surviving the whole redirect chain.
  //
  // `csrf_token` is the DERIVED double-submit value (never the session token
  // itself, hardening §3.22.1 F17): cookie-authenticated mutations must send
  // it in `X-Sentin8-CSRF`, so it is carried alongside the session.
  const body = (await res.json().catch(() => ({}))) as {
    token?: string;
    user_id?: string;
    csrf_token?: string;
    csrfToken?: string;
  };
  logStep(`[sign-in] auth session established for ${email} (HTTP ${res.status()}, token ${body.token ? 'yes' : 'EMPTY'})`);
  return {
    token: body.token ?? '',
    userId: body.user_id ?? '',
    csrf: body.csrf_token ?? body.csrfToken ?? '',
  };
}

/**
 * Complete the two-step hosted sign-in form. Kept for the case where a spec
 * genuinely needs to exercise the form (it is not used by the fixture chain).
 */
export async function signInViaDom(
  page: Page,
  email: string,
  password: string,
): Promise<boolean> {
  if (process.env.E2E_DEBUG_SIGNIN) {
    page.on('request', (r) => {
      if (/\/v1\/sign-in|\/oauth\/token|\/auth\/callback/.test(r.url())) {
        console.log(
          `[dbg-req] ${r.method()} ${r.url().slice(0, 80)} body=${(r.postData() ?? '').slice(0, 120)}`,
        );
      }
    });
    page.on('response', async (r) => {
      if (/\/v1\/sign-in|\/oauth\/token|\/auth\/callback/.test(r.url())) {
        let b = '';
        try {
          b = (await r.text()).slice(0, 160);
        } catch {
          /* ignore */
        }
        console.log(`[dbg-res] ${r.status()} ${r.request().method()} ${r.url().slice(0, 60)} :: ${b}`);
      }
    });
  }
  // Do NOT wait for `visible`: Flutter web renders the editing host as a
  // zero-size input that only becomes interactive once focused, so a
  // visibility wait times out on a form that is perfectly fillable. `attached`
  // is the correct state, and the click does the focusing.
  const emailInput = page.locator('input[type="email"], input[autocomplete="username"], input').first();
  const hasEmail = await emailInput
    .waitFor({ state: 'attached', timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  if (!hasEmail) return false;

  await emailInput.click({ force: true });
  await page.keyboard.type(email, { delay: 15 });
  await page.waitForTimeout(300);

  // VERIFY the email reached the input. Flutter web re-creates its editing
  // host when the page settles, so a write issued too early lands in a
  // soon-to-be-discarded element. An empty or partial email then posts to
  // identify as a lookup miss, and the whole sign-in fails in a way that
  // looks like bad credentials.
  for (let attempt = 0; attempt < 4; attempt++) {
    const held = await readInputValues(page);
    if (held.some((v) => v.includes(email))) break;
    await emailInput.click({ force: true });
    await page.keyboard.type(email, { delay: 15 });
    await page.waitForTimeout(400);
  }

  // Step 1 -> step 2.
  const cont = page.getByRole('button', { name: /^(continue|next)$/i }).first();
  if (await cont.count()) {
    await cont.click({ force: true }).catch(() => undefined);
  } else {
    await page.keyboard.press('Enter');
  }

  // Step 2: the password field must exist before we type into it.
  const passwordInput = page.locator('input[type="password"]').first();
  const hasPassword = await passwordInput
    .waitFor({ state: 'attached', timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  if (!hasPassword) return false;

  await passwordInput.click({ force: true });
  await page.keyboard.type(password, { delay: 15 });
  await page.waitForTimeout(300);
  for (let attempt = 0; attempt < 4; attempt++) {
    const held = await readInputValues(page);
    if (held.some((v) => v === password)) break;
    await passwordInput.click({ force: true });
    await page.keyboard.type(password, { delay: 15 });
    await page.waitForTimeout(400);
  }

  const submit = page.getByRole('button', { name: /^sign in$/i }).first();
  if (await submit.count()) {
    await submit.click({ force: true }).catch(() => undefined);
  } else {
    await passwordInput.press('Enter');
  }
  logStep(`[sign-in] DOM form submitted for ${email}`);
  return true;
}

/** Every current input's value, for the verify-and-retry loops above. */
async function readInputValues(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('input')).map((e) => (e as HTMLInputElement).value ?? ''),
  );
}

/**
 * Sign a CUSTOMER in to eBank.
 *
 * Walks the real UI path (`signInToTenantAuth8`), so the resulting cookies are
 * exactly what a customer would hold: an Auth `__session` and a BFF
 * `bff-session`. Returns the BFF session id, which is the bearer the app uses
 * when it proxies.
 */
export async function customerSignIn(
  page: Page,
  context: BrowserContext,
  meta: TenantMeta,
  persona: Persona,
): Promise<{ bffSession: string; auth: AuthSession; userId: string; mutationHeaders: Record<string, string> }> {
  logStep(`[sign-in] customer ${persona.email} -> eBank`);
  clearAuthRateLimits(persona.email);

  // Establish the Auth session in THIS context, then let the app's own
  // `Sign In` start the OAuth chain: the redirect is then a genuine silent
  // SSO (an `__session` already exists at the Auth), which is faster and
  // deterministic compared with typing into the Flutter form.
  const apiSession = await establishAuthSessionViaApi(
    page,
    tenantAuthOrigin(meta),
    persona.email,
    persona.password!,
  );
  const apiToken = apiSession.token;
  // A brand-new run's hostname can reset the FIRST connection while its
  // certificate is minted (or while the proxy re-resolves the instance). Retry
  // the entry navigation - the sign-in helper itself does not retry a hard
  // connection reset.
  const ebankURL = appOrigin(meta.ebankHostname);
  if (!page.url().startsWith('http')) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await page.goto(ebankURL, { waitUntil: 'domcontentloaded', timeout: 30_000 });
        break;
      } catch (e) {
        if (attempt === 4) throw e;
        logStep(`[sign-in] eBank entry reset (attempt ${attempt + 1}) - retrying`);
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
  }
  await signInToTenantAuth8(
    page,
    context,
    ebankURL,
    persona.email,
    persona.password!,
  );
  await waitForFlutterSemantics(page, 3_000);
  const bffSession = await awaitBffSession(context);
  const auth: AuthSession = await readAuthSession(context).catch(() => ({
    session: apiToken,
    csrfHeaders: {} as Record<string, string>,
  }));
  // Prefer the token the service returned: it cannot be stale. The CSRF value
  // is the DERIVED double-submit token from the sign-in reply - NOT the session
  // id, which the service refuses with `x-sentin8-csrf mismatch`.
  const csrf = apiSession.csrf || auth.csrfHeaders['X-Sentin8-CSRF'] || '';
  const resolved: AuthSession = apiToken
    ? { session: apiToken, csrfHeaders: csrf ? { 'X-Sentin8-CSRF': csrf } : {} }
    : auth;
  // The app BFF requires `x-bff-csrf` on every mutation, and that token is a
  // value of its own (not the session id). Read it from the BFF's own session
  // document so a customer-side write can be made without guessing.
  let mutationHeaders: Record<string, string> = {};
  try {
    const sessionDoc = await page.request.get(
      `${bffOrigin(meta.ebankHostname)}/auth/session`,
      { headers: { Authorization: `Bearer ${bffSession}` }, failOnStatusCode: false },
    );
    const doc = (await sessionDoc.json()) as { csrf_token?: string; csrfToken?: string };
    const csrf = doc.csrf_token ?? doc.csrfToken ?? '';
    if (csrf) mutationHeaders = { 'x-bff-csrf': csrf };
  } catch {
    // Leave empty; the caller will see a 403 rather than a silent success.
  }
  logStep(`[sign-in] customer ${persona.email} signed in (bff ${bffSession.length} chars)`);
  return { bffSession, auth: resolved, userId: apiSession.userId, mutationHeaders };
}

/**
 * Sign a STAFF persona in to a staff app (eTeller or Admin).
 *
 * `appHostname` selects the app; the Auth is always the staff Auth for the
 * run's org. The app shows "Staff Sign In" on its landing page, which starts
 * the OAuth chain against that Auth.
 */
export async function staffSignIn(
  page: Page,
  context: BrowserContext,
  meta: TenantMeta,
  appHostname: string,
  persona: Persona,
): Promise<{ bffSession: string; auth: AuthSession; userId: string; mutationHeaders: Record<string, string> }> {
  const base = appOrigin(appHostname);
  logStep(`[sign-in] staff ${persona.email} -> ${appHostname}`);
  clearAuthRateLimits(persona.email);

  // Establish the staff Auth session in this context FIRST. The app's
  // `Staff Sign In` then completes as a silent SSO, which avoids typing into
  // the Flutter auth form (see establishAuthSessionViaApi for why that is
  // avoided).
  const apiSession = await establishAuthSessionViaApi(
    page,
    staffAuthOrigin(meta),
    persona.email,
    persona.password!,
  );
  const apiToken = apiSession.token;
  await gotoCertWarm(page, base);
  await waitForFlutterSemantics(page, 3_000);

  const texts = await getFlutterTexts(page);
  const alreadyIn = texts.some(
    (t) => t.includes('Customer Search') || t.includes('Quick Actions') || t.includes('Overview'),
  );
  if (!alreadyIn) {
    // Use the real accessibility button, not the synthetic semantics click.
    // The synthetic click works for in-app navigation but proved racy when the
    // target starts a full-document OAuth redirect: the page can begin
    // navigating while the synthetic event is still being dispatched.
    const staffButton = page.getByRole('button', { name: /Staff Sign In/ }).first();
    if (await staffButton.count()) {
      await staffButton.click({ force: true });
    } else {
      await clickFlutterButton(page, 'Staff Sign In');
    }

    // Because the Auth session already exists, `/oauth/authorize` should answer
    // with a redirect straight back through the BFF callback - no form. Poll
    // for the signed-in shell rather than for a URL: the callback chain hops
    // across three hosts and a URL predicate races it.
    const shellReady = await waitForStaffShell(page, 30_000);
    if (!shellReady) {
      logStep('[sign-in] silent SSO did not complete - filling the auth form');
      await page
        .waitForURL(/\/sign-in|\/oauth\/authorize/, { timeout: 20_000 })
        .catch(() => undefined);

      // The staff app must land on the STAFF Auth. If it landed on the customer
      // Auth the credentials will not exist there, and the failure would read
      // as "wrong password" - so state the expectation up front.
      const staffAuthHost = new URL(staffAuthOrigin(meta)).hostname;
      const customerAuthHost = new URL(tenantAuthOrigin(meta)).hostname;
      const here = new URL(page.url()).hostname;
      if (here === customerAuthHost) {
        throw new Error(
          `staff sign-in reached the CUSTOMER auth (${here}) instead of the staff ` +
            `auth (${staffAuthHost}) - ${persona.email} does not exist there`,
        );
      }

      const usedDom = await signInViaDom(page, persona.email, persona.password!);
      if (!usedDom) {
        logStep('[sign-in] no DOM inputs - using the Flutter semantics path');
        // The Auth UI is a Flutter app too: on a cold boot its first paint
        // (and the semantics tree these helpers read) can take far longer
        // than the DOM path - especially with the whole fleet resident and
        // a browser already running. Wait longer, and reload once before
        // failing; a genuine auth-host misroute is caught above and never
        // retried.
        try {
          await waitForFlutterText(page, 'Email', 30_000);
        } catch {
          logStep('[sign-in] auth form not published yet - reloading once');
          await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
          await waitForFlutterSemantics(page, 15_000);
          await waitForFlutterText(page, 'Email', 30_000);
        }
        await signInOnAuth8(page, persona.email, persona.password!);
      }
      await waitForStaffShell(page, 30_000);
    }
  }

  const bffSession = await awaitBffSession(context);
  // Prefer the token captured from the sign-in reply: the `__session` cookie
  // may be gone after the redirect chain, and an empty bearer would silently
  // downgrade later calls to anonymous (which reads as "missing Authorization
  // header").
  const auth: AuthSession = apiToken
    ? {
        session: apiToken,
        csrfHeaders: apiSession.csrf
          ? { 'X-Sentin8-CSRF': apiSession.csrf }
          : await readAuthSession(context)
              .then((s) => s.csrfHeaders)
              .catch(() => ({} as Record<string, string>)),
      }
    : await readAuthSession(context).catch(() => ({
        session: '',
        csrfHeaders: {} as Record<string, string>,
      }));

  // Assert the shell, not just the URL: a signed-out app also renders a
  // Scaffold, so "the page has widgets" proves nothing.
  const shell = (await getFlutterTexts(page)).join(' ');
  expect(
    shell,
    `staff shell must be signed in for ${persona.email}; page said: ${shell.slice(0, 200)}`,
  ).toMatch(/Customer Search|Quick Actions|Overview|Welcome/);

  logStep(`[sign-in] staff ${persona.email} signed in (bff ${bffSession.length} chars)`);
  // Staff mutations also need the BFF CSRF token; read it the same way.
  let staffMutationHeaders: Record<string, string> = {};
  try {
    const sessionDoc = await page.request.get(
      `${bffOrigin(appHostname)}/auth/session`,
      { headers: { Authorization: `Bearer ${bffSession}` }, failOnStatusCode: false },
    );
    const doc = (await sessionDoc.json()) as { csrf_token?: string; csrfToken?: string };
    const csrf = doc.csrf_token ?? doc.csrfToken ?? '';
    if (csrf) staffMutationHeaders = { 'x-bff-csrf': csrf };
  } catch {
    // Leave empty.
  }
  return { bffSession, auth, userId: apiSession.userId, mutationHeaders: staffMutationHeaders };
}

/**
 * Poll until the staff shell is signed in.
 *
 * "Signed in" is the presence of a staff-only surface (Customers search, Quick
 * Actions, Overview, a Welcome line). A signed-OUT app also renders a Scaffold,
 * so widget presence alone proves nothing.
 */
async function waitForStaffShell(page: Page, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await waitForFlutterSemantics(page, 1_500);
      const text = (await getFlutterTexts(page)).join(' ');
      if (/Customer Search|Quick Actions|Overview|Welcome/.test(text)) return true;
    } catch {
      // Mid-navigation; retry.
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
