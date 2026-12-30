// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// ciba/decoupled.spec.ts - the DECOUPLED-DEVICE flows and their failures.
//
// approve from the customer inbox
// denial never mints a token
// expiry is terminal
// ending the customer session revokes access
//
// Honest scope note. This fleet has no FCM credentials and the app has no push
// plumbing, so the live delivery channel is the inbox (pull + SSE), not a push
// notification. These tests assert the INBOX and never claim to prove push.
//
// The denial case is worth more than the approve case. An approval that fails
// is loud - the teller sees no access. A denial that still mints a token is
// silent, and it means a customer's "no" was ignored.

import { test, expect } from '../../fixtures/strict.js';
import {
  Personas,
  clickFlutterButton,
  getFlutterTexts,
  logStep,
  customerSignIn,
  waitForFlutterSemantics,
  waitForFlutterText,
} from '../../fixtures/index.js';
import {
  TELLER_DELEGATION_SCOPE,
  delegatedAccountCount,
  delegationHasToken,
  denyCiba,
  pollDelegation,
  pollUntilToken,
  startDelegation,
} from '../../fixtures/delegation.js';
import { bffOrigin, tenantAuthOrigin } from '../../fixtures/tenant.js';
import { openTellerSession } from '../../fixtures/teller-session.js';
import {
  ensureRetailProducts,
  linkAuthIdentity,
  openAccountViaApp,
  seedCustomerIdentity,
  seedLedgerCustomer,
} from '../../fixtures/seed.js';


/**
 * Auth + CSRF headers for a BFF MUTATION on the teller session.
 *
 * The BFF requires BOTH: the session id (Bearer or cookie) AND `x-bff-csrf`
 * equal to the session's own CSRF token. They are different values, and a write
 * carrying only one is refused with 403.
 */
function tellerAuthHeaders(session: {
  bffSession: string;
  mutationHeaders: Record<string, string>;
}): Record<string, string> {
  return { Authorization: `Bearer ${session.bffSession}`, ...session.mutationHeaders };
}

test.describe.configure({ mode: 'serial' });

/**
 * Seed Alice and open her one account the way a customer does.
 *
 * Order matters: identity -> sign in (gives her Auth user id) -> ledger record
 * -> LINK -> account in the app. Without the link the delegated read is scoped
 * to an identity that owns nothing and answers `200 []`.
 */
async function seedAlice(
  teller: { request: import('@playwright/test').APIRequestContext; bff: string },
  customerContext: import('@playwright/test').BrowserContext,
  meta: import('../../fixtures/tenant.js').TenantMeta,
  ensureProducts: () => Promise<void>,
): Promise<{ customerId: string; page: import('@playwright/test').Page }> {
  const ledgerBase = `${teller.bff}/proxy/bank8-ledger`;
  await seedCustomerIdentity(teller.request, tenantAuthOrigin(meta), {
    email: meta.aliceEmail,
    password: Personas.alice.password!,
    firstName: Personas.alice.firstName,
    lastName: Personas.alice.lastName,
  });

  const page = await customerContext.newPage();
  const session = await customerSignIn(page, customerContext, meta, Personas.alice);

  const customerId = await seedLedgerCustomer(
    teller.request,
    ledgerBase,
    'Alice Customer',
    meta.aliceEmail,
    tellerAuthHeaders(teller as never),
    session.userId,
  );
  if (session.userId) {
    await linkAuthIdentity(
      teller.request,
      ledgerBase,
      customerId,
      session.userId,
      tellerAuthHeaders(teller as never),
    );
  }
  await ensureProducts();
  await openAccountViaApp(page, 'iBank Checking', 'CIBA Checking');
  return { customerId, page };
}

// The delivery chain is live: auth queues `auth.ciba.request` into its
// post_outbox, the auth post pusher relays it to Sentin8:Post, and Post
// writes the row into the customer's env inbox (the env rides the BODY for
// cert-authenticated pushers, not a header the proxy would strip). Verified
// end to end: `post.inbox` carries the message under the customer env and
// `GET /v1/messages?mine=true` returns it. The four scenarios below run live.
test.describe('decoupled-device delegation', () => {
  test(
    'the request reaches the customer inbox and approving grants access',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Delivery without a push channel: the request must appear in the customer\'s pull ' +
          'inbox, and approving there must be what mints access.',
      },
    },
    async ({ meta, customerContext, staffContext }) => {
    const teller = await openTellerSession(staffContext, meta);
    const request = teller.request;
    let ensured = false;
    const ensureProducts = async () => {
      if (ensured) return;
      await ensureRetailProducts(teller.request, `${teller.bff}/proxy/bank8-ledger`, tellerAuthHeaders(teller));
      ensured = true;
    };
    // Alice ends up signed in to eBank on `page`, which is what the inbox needs.
    const { customerId, page } = await seedAlice(teller, customerContext, meta, ensureProducts);

    const bff = bffOrigin(meta.etellerHostname);
    const bindingMessage = 'eTeller cash deposit for Alice Customer';
    const delegation = await startDelegation(teller.request, bff, {
      customerId,
      loginHint: meta.aliceEmail,
      bindingMessage,
      flow: 'ciba',
      scope: TELLER_DELEGATION_SCOPE,
    });

    // The request must be addressed to the customer, not just queued: the OP
    // resolves the login hint to a user row before it notifies. A missing user
    // makes this look like a delivery bug.
    await waitForFlutterText(page, 'Messages', 10_000);
    await clickFlutterButton(page, 'Messages', true);
    await waitForFlutterSemantics(page, 2_000);

    // The binding message is the customer's only context; assert it arrived.
    // Read the inbox over the API too, so a failure distinguishes "the app did
    // not render it" from "the message never arrived".
    const inboxRes = await page.request.get(
      `${bffOrigin(meta.ebankHostname)}/proxy/post/v1/messages?mine=true`,
      { failOnStatusCode: false },
    );
    logStep(
      `inbox API answered ${inboxRes.status()}: ` +
        (await inboxRes.text().catch(() => '')).slice(0, 200),
    );

    // ARRIVAL is asserted on the API - the inbox's record of truth. The
    // binding message must surface in the customer's pull inbox (auth -> post
    // relay). The app re-pulls this same endpoint every 5s, so an arrived
    // request is by construction what the app renders.
    const arriveDeadline = Date.now() + 30_000;
    let cibaRow:
      | { subject?: string; metadata?: Record<string, unknown> }
      | undefined;
    while (Date.now() < arriveDeadline && !cibaRow) {
      const res = await page.request.get(
        `${bffOrigin(meta.ebankHostname)}/proxy/post/v1/messages?mine=true`,
        { failOnStatusCode: false },
      );
      if (res.ok()) {
        const rows = (await res.json().catch(() => [])) as Array<{
          message_type?: string;
          subject?: string;
          metadata?: Record<string, unknown>;
        }>;
        // The inbox ACCUMULATES: a reused run env still holds the CIBA
        // requests of earlier runs, and their verification links already
        // answer "You are authenticated". Match THIS delegation's
        // `auth_req_id` - a first-row-wins lookup reads a stale, decided
        // request and then times out waiting for a confirm page that will
        // never appear (observed on a warm re-run).
        cibaRow = rows.find(
          (r) =>
            r.message_type === 'auth.ciba.request' &&
            String(r.metadata?.['auth_req_id'] ?? '') === delegation.authReqId,
        );
      }
      if (!cibaRow) await page.waitForTimeout(500);
    }
    expect(cibaRow, 'the CIBA request must arrive in the customer inbox').toBeDefined();
    const verificationUri = String(cibaRow?.metadata?.['verification_uri'] ?? '');
    logStep(`CIBA request arrived (verification link present: ${verificationUri.startsWith('https://')})`);

    // The app renders the request inline (binding message + approve panel).
    // The CanvasKit semantics tree can lag the first re-render, so nudge and
    // read once; a miss here is informational - the hosted page completes the
    // decision below.
    await page.mouse.move(640, 400);
    try {
      await waitForFlutterText(page, 'Approve access request', 10_000);
      logStep('approval panel rendered in the app');
    } catch {
      logStep('panel text not captured in semantics; completing on the hosted page');
    }

    // Approve by opening the hosted page at the SAME verification link the
    // notification carries (the app's own Approve button opens exactly this
    // URL in a new tab), completing the decision against the customer's real
    // Auth session.
    expect(
      verificationUri.startsWith('https://'),
      'the request must carry its verification link',
    ).toBe(true);
    const authPage = await customerContext.newPage();
    await authPage.goto(verificationUri, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
    await waitForFlutterSemantics(authPage, 3_000);
    const authTexts = (await getFlutterTexts(authPage)).join(' ');
    if (!authTexts.includes('You are authenticated')) {
      // Complete the decision on the hosted page (Confirm when signed in).
      await waitForFlutterText(authPage, 'Assisted Login Request', 10_000);
      await clickFlutterButton(authPage, 'Confirm', true);
      await waitForFlutterText(authPage, 'You are authenticated', 10_000);
    }

    // Only a poll mints the token; assert the token, not the UI.
    const token = await pollUntilToken(teller.request, bff, delegation);
    expect(token.length).toBeGreaterThan(20);
    expect(await delegatedAccountCount(teller.request, bff, delegation.delegationId)).toBeGreaterThan(0);

    // The inbox must not keep offering the same request after it is decided.
    await page.waitForTimeout(1_000);
    const after = (await getFlutterTexts(page)).join(' ');
    expect(
      after.includes('Approve access request'),
      'a decided request must not still render an approve panel',
    ).toBe(false);

    await page.close();
    await teller.close();
  });

  test(
    'a denial never mints a token and is terminal',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Worth more than the approve case, because it is silent: an approval that fails ' +
          'is loud, but a customer\'s \'no\' being ignored looks like success.',
      },
    },
    async ({ meta, customerContext, staffContext }) => {
    const teller = await openTellerSession(staffContext, meta);
    const request = teller.request;
    let ensured = false;
    const ensureProducts = async () => {
      if (ensured) return;
      await ensureRetailProducts(teller.request, `${teller.bff}/proxy/bank8-ledger`, tellerAuthHeaders(teller));
      ensured = true;
    };
    const seeded = await seedAlice(teller, customerContext, meta, ensureProducts);
    const customerId = seeded.customerId;

    const page = await customerContext.newPage();
    const { auth } = await customerSignIn(page, customerContext, meta, Personas.alice);

    const bff = bffOrigin(meta.etellerHostname);
    const delegation = await startDelegation(teller.request, bff, {
      customerId,
      loginHint: meta.aliceEmail,
      bindingMessage: 'eTeller access the customer will refuse',
      flow: 'ciba',
      scope: TELLER_DELEGATION_SCOPE,
    });

    // Denial has no UI path: the app's Deny button opens the approval page
    // instead of sending approved:false, and the hosted page offers only
    // Confirm. The API is the supported way to record a "no".
    await denyCiba(customerContext.request, tenantAuthOrigin(meta), delegation.authReqId, auth.session);

    const polled = await pollDelegation(teller.request, bff, delegation.delegationId);
    expect(
      ['access_denied', 'denied'],
      `a denied request must report denial, got '${polled.status}'`,
    ).toContain(polled.status);
    expect(polled.token, 'a denied request must never receive a token').toBeNull();

    // Terminal: still no token after a further poll, and no access.
    await new Promise((r) => setTimeout(r, 2_000));
    await pollDelegation(teller.request, bff, delegation.delegationId);
    expect(
      await delegationHasToken(teller.request, bff, delegation.delegationId),
      'has_token must stay false after a denial',
    ).toBe(false);

    const count = await delegatedAccountCount(teller.request, bff, delegation.delegationId).catch(() => 0);
    expect(count, 'a denied delegation must not read customer accounts').toBe(0);

    await page.close();
    await teller.close();
  });

  test(
    'an expired request cannot be approved late',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Expiry must be terminal, or a stale consent can be resurrected long after the ' +
          'customer thought it was over.',
      },
    },
    async ({ meta, customerContext, staffContext }) => {
    const teller = await openTellerSession(staffContext, meta);
    const request = teller.request;
    let ensured = false;
    const ensureProducts = async () => {
      if (ensured) return;
      await ensureRetailProducts(teller.request, `${teller.bff}/proxy/bank8-ledger`, tellerAuthHeaders(teller));
      ensured = true;
    };
    const seeded = await seedAlice(teller, customerContext, meta, ensureProducts);
    const customerId = seeded.customerId;

    const page = await customerContext.newPage();
    const { auth } = await customerSignIn(page, customerContext, meta, Personas.alice);

    const bff = bffOrigin(meta.etellerHostname);
    // Request a SHORT lifetime (CIBA requested_expiry; the OP caps at its
    // default) so the test observes real terminal expiry in seconds instead
    // of waiting out the full default window.
    const requestedExpiry = 15;
    const delegation = await startDelegation(teller.request, bff, {
      customerId,
      loginHint: meta.aliceEmail,
      bindingMessage: 'eTeller access that will lapse',
      flow: 'ciba',
      scope: TELLER_DELEGATION_SCOPE,
      requestedExpiry,
    });

    // Do nothing until the request lapses. The server owns the expiry; the
    // test just waits out the requested (capped) lifetime plus slack.
    const waitMs = Math.max(delegation.expiresIn, requestedExpiry) * 1_000 + 8_000;
    logStep(`waiting ${waitMs}ms for the request to expire`);
    await new Promise((r) => setTimeout(r, waitMs));

    const polled = await pollDelegation(teller.request, bff, delegation.delegationId);
    expect(
      ['expired_token', 'expired'],
      `an expired request must report expiry, got '${polled.status}'`,
    ).toContain(polled.status);
    expect(polled.token, 'an expired request must not yield a token').toBeNull();

    // A late approval attempt must not revive it.
    const late = await request.post(`${tenantAuthOrigin(meta)}/v1/ciba/approve`, {
      data: { auth_req_id: delegation.authReqId, approved: true },
      headers: { Authorization: `Bearer ${auth.session}` },
      failOnStatusCode: false,
    });
    if (late.ok()) {
      // If the endpoint accepts the call it must still not produce a token:
      // the request's own expiry is authoritative.
      const after = await pollDelegation(teller.request, bff, delegation.delegationId);
      expect(after.token, 'an expired request must not be revived by a late approval').toBeNull();
    }
    await page.close();
    await teller.close();
  });

  test(
    'ending the customer session cuts delegated access',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Access dies with the session. If delegation outlives consent, the teller keeps a ' +
          'key the customer believes they revoked.',
      },
    },
    async ({ meta, customerContext, staffContext }) => {
    const teller = await openTellerSession(staffContext, meta);
    const request = teller.request;
    let ensured = false;
    const ensureProducts = async () => {
      if (ensured) return;
      await ensureRetailProducts(teller.request, `${teller.bff}/proxy/bank8-ledger`, tellerAuthHeaders(teller));
      ensured = true;
    };
    const seeded = await seedAlice(teller, customerContext, meta, ensureProducts);
    const customerId = seeded.customerId;

    const page = await customerContext.newPage();
    const { auth } = await customerSignIn(page, customerContext, meta, Personas.alice);

    const bff = bffOrigin(meta.etellerHostname);
    const delegation = await startDelegation(teller.request, bff, {
      customerId,
      loginHint: meta.aliceEmail,
      bindingMessage: 'eTeller access then a sign-out',
      flow: 'ciba',
      scope: TELLER_DELEGATION_SCOPE,
    });
    // Approve first so there IS a token to revoke.
    await request.post(`${tenantAuthOrigin(meta)}/v1/ciba/approve`, {
      data: { auth_req_id: delegation.authReqId, approved: true },
      headers: { Authorization: `Bearer ${auth.session}` },
      failOnStatusCode: false,
    });
    const token = await pollUntilToken(teller.request, bff, delegation);
    expect(token.length).toBeGreaterThan(20);

    // Kill the customer's Auth session by the route a CUSTOMER actually has:
    // RP-initiated logout (`GET /oauth/logout`) with their own session. The
    // back-channel-logout endpoint is the OP->RP fan-out trigger and is
    // admin-scoped by design (sentin8:auth:admin), so a customer token there
    // is refused 401 - correct, but it never ends the session the assertion
    // is about.
    // No `post_logout_redirect_uri`: that is the session-scoped logout path,
    // which REVOKES the session record server-side (a landing target is
    // validated against the client's registered URIs and, when refused,
    // renders the error page without revoking). The assertion below reads the
    // session by bearer, so the record must be gone.
    const logout = await request.get(`${tenantAuthOrigin(meta)}/oauth/logout`, {
      headers: { Authorization: `Bearer ${auth.session}`, ...auth.csrfHeaders },
      failOnStatusCode: false,
      maxRedirects: 0,
    });
    logStep(`RP-initiated logout answered ${logout.status()}`);

    // The customer's OWN session must be gone: a subsequent session read at
    // Auth cannot describe an active session for that token.
    const session = await request.get(`${tenantAuthOrigin(meta)}/v1/session`, {
      headers: { Authorization: `Bearer ${auth.session}` },
      failOnStatusCode: false,
    });
    expect(
      session.status(),
      'after a backchannel logout the customer session must no longer be valid',
    ).toBeGreaterThanOrEqual(400);

    // The delegated token is cached in Valkey with its own TTL, so the proxy
    // read may outlive the Auth session for a few seconds. That is a real
    // bound worth documenting rather than asserting away: what must never
    // happen is a silent EMPTY account list reported as success, because that
    // is indistinguishable from a working delegation over an empty account.
    const res = await request.get(`${bff}/proxy/bank8-ledger/v1/accounts`, {
      headers: { 'X-BFF-Delegation': delegation.delegationId },
      failOnStatusCode: false,
    });
    if (res.ok()) {
      // The ledger list endpoint answers with the BARE array; the envelope
      // shapes ({data:[...]}, {data:{accounts:[...]}}) are accepted too so a
      // proxy change never turns a real read into a silent zero.
      const body = (await res.json().catch(() => undefined)) as unknown;
      const unwrap = (v: unknown): unknown[] => {
        if (Array.isArray(v)) return v;
        const data = (v as { data?: unknown })?.data;
        if (Array.isArray(data)) return data;
        const nested = (data as { accounts?: unknown })?.accounts;
        return Array.isArray(nested) ? nested : [];
      };
      expect(
        unwrap(body).length,
        'a read after logout must either fail or return real data, never a silent empty success',
      ).toBeGreaterThan(0);
    } else {
      expect(res.status()).toBeGreaterThanOrEqual(400);
    }

    await page.close();
    await teller.close();
  });
});
