// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/delegation.ts - the customer-access (CIBA) primitives every
// delegation scenario reuses.
//
// A delegation is how staff reach a customer's money. There is no other path:
// a teller session sees no customer accounts until the customer approves. That
// makes these helpers the most load-bearing code in the suite, so they encode
// the two traps that cost real debugging time:
//
//   1. `/delegate/status` NEVER mints a token. Only `/delegate/poll` does. A
//      spec that polls status forever waits for a token that cannot exist.
//   2. `status` is only reported alongside a token, so polling `status` alone
//      reads "" and cannot tell "not yet" from "never". Assert on `has_token`.
//
// The staff session must already be established on the browser context (sign
// in to eTeller through the UI, or post the BFF login chain). These helpers do
// not sign anyone in; they drive the protocol.

import { type APIRequestContext, type BrowserContext, expect } from '@playwright/test';

import { getJson, postJson } from './api.js';
import { logStep } from './log.js';

/** Which of the two CIBA delivery flows to request. */
export type DelegationFlow = 'ciba' | 'assisted_login';

/**
 * The scope set eTeller actually asks for.
 *
 * Mirrors `delegation_choice_page.dart`: a delegated token is only useful if it
 * covers the reads and writes the teller screens make. Keeping the list here
 * means a scope change is one edit, and a spec that needs a narrower set can
 * pass its own.
 */
export const TELLER_DELEGATION_SCOPE = [
  'openid',
  'bank8:ledger:accounts:read',
  'bank8:ledger:accounts:write',
  'bank8:ledger:postings:read',
  'bank8:ledger:postings:write',
  'bank8:ledger:balances:read',
  'bank8:ledger:customers:read',
  'bank8:payments:instructions:read',
  'bank8:payments:instructions:write',
].join(' ');

/** The `POST /delegate/start` reply. */
export interface Delegation {
  delegationId: string;
  authReqId: string;
  expiresIn: number;
  interval: number;
  /** Present for assisted-login: the link to hand the customer. */
  verificationUriComplete?: string;
  /** Short human code the customer compares against the teller's screen. */
  shortCode?: string;
}

export interface StartDelegationOptions {
  customerId: string;
  loginHint: string;
  bindingMessage: string;
  flow?: DelegationFlow;
  scope?: string;
  reason?: string;
  /** Requested CIBA lifetime (seconds) - the OP caps it at its default. */
  requestedExpiry?: number;
}

/**
 * The `Origin` header a browser would send for a BFF host.
 *
 * The BFF's origin gate (sentin8-bff `origin.rs`, DESIGN.md §5) refuses any
 * COOKIE-authenticated mutation that carries no `Origin` - a same-origin
 * browser POST always carries one, so its absence is what a hostile page
 * cannot forge. The suite's `/delegate/*` calls ride the teller PAGE's
 * request context (it carries the `bff-session` cookie), so they are exactly
 * that shape: the gate answers `403 origin required` unless the test sends
 * the origin the app itself would (`https://{app-host}`, i.e. the BFF host
 * with the leading `bff.` stripped).
 */
function originFor(bffBase: string): string {
  const u = new URL(bffBase);
  const host = u.hostname.startsWith('bff.') ? u.hostname.slice(4) : u.hostname;
  return `${u.protocol}//${host}${u.port ? `:${u.port}` : ''}`;
}

/**
 * Start a delegation from the staff BFF.
 *
 * `bffBase` is the eTeller instance BFF (`https://bff.{eteller-host}`). It must
 * be the INSTANCE BFF, not the platform one: the request object is signed with
 * the instance's CIBA key, and the platform client has no JWKS registered at
 * Auth, so a platform-BFF call fails signature verification with a message
 * that reads like a key-rotation bug.
 */
export async function startDelegation(
  request: APIRequestContext,
  bffBase: string,
  opts: StartDelegationOptions,
): Promise<Delegation> {
  // A brand-new run env mints the customer auth's TLS certificate on the
  // FIRST connection; the BFF's bc-authorize call can lose that race and
  // answer 502 "error sending request". Retry ONLY that transport shape - a
  // validation or scope failure is never retried.
  const origin = originFor(bffBase);
  let res = await postJson(
    request,
    `${bffBase}/delegate/start`,
    {
      customer_id: opts.customerId,
      flow: opts.flow ?? 'assisted_login',
      scope: opts.scope ?? TELLER_DELEGATION_SCOPE,
      binding_message: opts.bindingMessage,
      login_hint: opts.loginHint,
      reason: opts.reason ?? 'e2e teller session',
      ...(opts.requestedExpiry !== undefined
        ? { requested_expiry: opts.requestedExpiry }
        : {}),
    },
    { Origin: origin },
  );
  for (let attempt = 0; attempt < 3 && res.status === 502; attempt++) {
    const detail = JSON.stringify(res.body ?? '');
    if (!/error sending request|connection|tls|certificate/i.test(detail)) break;
    logStep(`[delegation] bc-authorize transport race (attempt ${attempt + 1}) - retrying`);
    await new Promise((r) => setTimeout(r, 2_000));
    res = await postJson(
      request,
      `${bffBase}/delegate/start`,
      {
        customer_id: opts.customerId,
        flow: opts.flow ?? 'assisted_login',
        scope: opts.scope ?? TELLER_DELEGATION_SCOPE,
        binding_message: opts.bindingMessage,
        login_hint: opts.loginHint,
        reason: opts.reason ?? 'e2e teller session',
        ...(opts.requestedExpiry !== undefined
          ? { requested_expiry: opts.requestedExpiry }
          : {}),
      },
      { Origin: origin },
    );
  }
  if (res.status >= 300) {
    throw new Error(
      `POST /delegate/start failed with HTTP ${res.status}: ` +
        String(JSON.stringify(res.body)).slice(0, 400),
    );
  }
  const body = res.body as {
    delegation_id?: string;
    auth_req_id?: string;
    expires_in?: number;
    interval?: number;
    verification_uri_complete?: string;
    short_code?: string;
  };
  expect(body?.delegation_id, 'delegation must return a delegation_id').toBeTruthy();
  expect(body?.auth_req_id, 'delegation must return an auth_req_id').toBeTruthy();
  logStep(
    `[delegation] started flow=${opts.flow ?? 'assisted_login'} id=${body.delegation_id} ` +
      `expires_in=${body.expires_in}s`,
  );
  return {
    delegationId: body.delegation_id as string,
    authReqId: body.auth_req_id as string,
    expiresIn: body.expires_in ?? 0,
    interval: body.interval ?? 5,
    verificationUriComplete: body.verification_uri_complete,
    shortCode: body.short_code,
  };
}

/**
 * Poll once. The ONLY call that mints a delegated token.
 *
 * Returns the raw status string and the token when one was issued. Callers
 * should treat `approved` without a token as a defect, not as "keep polling".
 */
export async function pollDelegation(
  request: APIRequestContext,
  bffBase: string,
  delegationId: string,
): Promise<{ status: string; token: string | null }> {
  const res = await postJson(
    request,
    `${bffBase}/delegate/poll`,
    { delegation_id: delegationId },
    { Origin: originFor(bffBase) },
  );
  // A 502 with `invalid_grant` is a KNOWN BFF defect, not a test problem: the
  // proxy maps `authorization_pending` and `slow_down` to `status: "pending"`
  // but passes every other CIBA error straight through as `502`. Auth answers
  // an undecided request with `invalid_grant` in this deployment, so a poll
  // BEFORE a decision throws instead of reporting "pending".
  //
  // Surfacing it as a distinguishable value (rather than throwing) lets a spec
  // assert the documented contract and record the gap precisely, instead of
  // either failing opaquely or silently tolerating it.
  if (res.status === 502) {
    const text = String(JSON.stringify(res.body));
    if (/invalid_grant/.test(text)) {
      logStep('[delegation] poll answered 502 invalid_grant (BFF does not map it to pending)');
      return { status: 'invalid_grant', token: null };
    }
  }
  if (res.status >= 300) {
    throw new Error(
      `POST /delegate/poll failed with HTTP ${res.status}: ` +
        String(JSON.stringify(res.body)).slice(0, 400),
    );
  }
  const body = res.body as { status?: string; delegation_token?: string };
  return { status: body?.status ?? '', token: body?.delegation_token ?? null };
}

/**
 * Read `has_token` without minting anything.
 *
 * Use this to prove a delegation is terminal (denied, expired) or to make a
 * negative assertion. It will be `false` until a successful `pollDelegation`
 * ran, even for an approved request.
 */
export async function delegationHasToken(
  request: APIRequestContext,
  bffBase: string,
  delegationId: string,
): Promise<boolean> {
  const res = await getJson(
    request,
    `${bffBase}/delegate/status?delegation_id=${encodeURIComponent(delegationId)}`,
  );
  if (res.status >= 300) {
    throw new Error(
      `GET /delegate/status failed with HTTP ${res.status}: ` +
        String(JSON.stringify(res.body)).slice(0, 300),
    );
  }
  return Boolean((res.body as { has_token?: boolean })?.has_token);
}

/**
 * Poll until the delegation yields a token.
 *
 * Polls at the server's own `interval` rather than a fixed cadence, so the
 * test does not trip `slow_down`. Throws with the last status when the budget
 * runs out, which is the useful thing to see: "still pending after 60s" and
 * "approved but no token" are different defects.
 */
export async function pollUntilToken(
  request: APIRequestContext,
  bffBase: string,
  delegation: Pick<Delegation, 'delegationId' | 'interval'>,
  timeoutMs = 60_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = '';
  while (Date.now() < deadline) {
    const { status, token } = await pollDelegation(request, bffBase, delegation.delegationId);
    lastStatus = status;
    if (token) {
      logStep(`[delegation] token issued for ${delegation.delegationId} (status=${status})`);
      return token;
    }
    if (status === 'access_denied' || status === 'denied') {
      throw new Error(`delegation ${delegation.delegationId} was denied`);
    }
    if (status === 'expired_token' || status === 'expired') {
      throw new Error(`delegation ${delegation.delegationId} expired before approval`);
    }
    await sleep(Math.max(1, delegation.interval) * 1_000);
  }
  throw new Error(
    `delegation ${delegation.delegationId} produced no token within ${timeoutMs}ms ` +
      `(last status: '${lastStatus}')`,
  );
}

/**
 * Approve an ASSISTED-LINK delegation by completing it at Auth.
 *
 * The customer half of the assisted flow is a decision made against the
 * customer's AUTH session, not the BFF session. This posts
 * `/v1/ciba/assisted/{id}/complete` with that session, which is exactly what
 * the hosted page does when the customer presses Confirm.
 *
 * `authBase` is the customer Auth origin. `bearerToken` is the customer's Auth
 * session token; a bearer is used rather than a cookie because bearer calls are
 * exempt from the CSRF rule (cookie mutations need `X-Sentin8-CSRF` equal to the
 * session token, which the browser flow handles but a seed does not).
 */
export async function approveAssisted(
  request: APIRequestContext,
  authBase: string,
  authReqId: string,
  bearerToken: string,
): Promise<void> {
  const res = await postJson(
    request,
    `${authBase}/v1/ciba/assisted/${encodeURIComponent(authReqId)}/complete`,
    {},
    { Authorization: `Bearer ${bearerToken}` },
  );
  if (res.status >= 300) {
    throw new Error(
      `assisted complete for ${authReqId} failed with HTTP ${res.status}: ` +
        String(JSON.stringify(res.body)).slice(0, 300),
    );
  }
  logStep(`[delegation] assisted request ${authReqId} approved`);
}

/**
 * Deny a CIBA request over the API.
 *
 * Denial has no UI in the customer app: the Messages panel's Deny button calls
 * the same code path as Approve and never sends `approved:false` (it opens the
 * approval page instead), and the Auth-hosted assisted page offers only
 * Confirm. `POST /v1/ciba/approve` with `approved:false` is the only way to
 * record a denial, so a denial scenario must use it. It needs the customer's
 * AUTH session bearer.
 */
export async function denyCiba(
  request: APIRequestContext,
  authBase: string,
  authReqId: string,
  bearerToken: string,
): Promise<void> {
  const res = await postJson(
    request,
    `${authBase}/v1/ciba/approve`,
    { auth_req_id: authReqId, approved: false },
    { Authorization: `Bearer ${bearerToken}` },
  );
  if (res.status >= 300) {
    throw new Error(
      `CIBA deny for ${authReqId} failed with HTTP ${res.status}: ` +
        String(JSON.stringify(res.body)).slice(0, 300),
    );
  }
  logStep(`[delegation] CIBA request ${authReqId} denied`);
}

/**
 * Assert that a customer-scoped read is possible with a delegated token.
 *
 * `bffBase` is the eTeller BFF; `X-BFF-Delegation` is what makes the proxy
 * stamp the delegated token instead of the staff one. Without that header the
 * call falls through to the staff token, which sees no customer accounts, so a
 * "success" without the header means nothing.
 */
export async function delegatedAccountCount(
  request: APIRequestContext,
  bffBase: string,
  delegationId: string,
): Promise<number> {
  const res = await getJson(request, `${bffBase}/proxy/bank8-ledger/v1/accounts`, {
    'X-BFF-Delegation': delegationId,
  });
  if (res.status >= 300) {
    throw new Error(
      `delegated account read failed with HTTP ${res.status}: ` +
        String(JSON.stringify(res.body)).slice(0, 300),
    );
  }
  const body = res.body as unknown;
  // The proxy may return `{data:[...]}`, `{data:{accounts:[...]}}`, or the bare
  // array. All three are normal; only the count matters to the caller.
  const root =
    (body as { data?: unknown })?.data !== undefined
      ? (body as { data?: unknown }).data
      : body;
  const rows = Array.isArray(root)
    ? root
    : (((root as { accounts?: unknown })?.accounts ??
        (root as { data?: unknown })?.data ??
        []) as unknown);
  return Array.isArray(rows) ? rows.length : 0;
}

/**
 * The delegation id the eTeller shell persisted, or ''.
 *
 * The shell writes `eteller.delegation_id` to sessionStorage when a delegation
 * starts, which is how it survives a reload. A spec that reloaded the page
 * needs this to keep making delegated calls.
 */
export async function persistedDelegationId(
  context: BrowserContext,
): Promise<string> {
  const pages = context.pages();
  if (pages.length === 0) return '';
  return (await pages[0].evaluate(() => sessionStorage.getItem('eteller.delegation_id'))) ?? '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
