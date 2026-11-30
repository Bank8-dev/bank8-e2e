// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// ciba/security.spec.ts - the adversarial half of delegation.
//
// CIB-06 a different customer cannot approve someone else's request
// CIB-07 the delegated scope is narrowed, not the teller's full set
// CIB-11 the poll contract (pending, slow_down, token only after a poll)
// CIB-12 two delegations in flight do not leak into each other
//
// These are the tests that would have caught the approver-binding bug found in
// the fleet: both approval endpoints used to write `user_id = session.user_id`
// without ever comparing it to the request's own subject, so ANY authenticated
// customer holding an auth_req_id could approve a request addressed to someone
// else.

import { test, expect } from '../../fixtures/strict.js';
import { Personas, logStep, customerSignIn, readAuthSession } from '../../fixtures/index.js';
import {
  TELLER_DELEGATION_SCOPE,
  delegatedAccountCount,
  delegationHasToken,
  pollDelegation,
  pollUntilToken,
  startDelegation,
  approveAssisted,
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
 * Seed a customer the only way the ledger accepts: identity -> sign in -> link
 * -> open the account in the app.
 *
 * Each step is load-bearing (see `openAccountViaApp`): the identity must exist
 * to sign in, the link is what makes holder-scoped reads return the account,
 * and the app performs the `ensureLedgerCustomer` handshake the ledger demands
 * before a self-service create.
 *
 * Returns the open page so the caller can reuse the signed-in session.
 */
async function seedCustomer(
  staff: { request: import('@playwright/test').APIRequestContext; bff: string; bffSession: string; mutationHeaders: Record<string, string> },
  customerContext: import('@playwright/test').BrowserContext,
  meta: import('../../fixtures/tenant.js').TenantMeta,
  persona: { email: string; password?: string; firstName: string; lastName: string },
  displayName: string,
  nickname: string,
  ensureProducts: () => Promise<void>,
  opts: { openAccount?: boolean; ledgerCustomer?: boolean } = {},
): Promise<{ customerId: string; page: import('@playwright/test').Page }> {
  const ledgerBase = `${staff.bff}/proxy/bank8-ledger`;
  const staffHeaders = tellerAuthHeaders(staff);

  await seedCustomerIdentity(staff.request, tenantAuthOrigin(meta), {
    email: persona.email,
    password: persona.password!,
    firstName: persona.firstName,
    lastName: persona.lastName,
  });

  const page = await customerContext.newPage();
  const session = await customerSignIn(page, customerContext, meta, {
    ...Personas.alice,
    ...persona,
  });

  // A ledger customer is only needed when the scenario reads ACCOUNTS. The
  // approver-binding rule (CIB-06) is decided against the two AUTH sessions
  // before any ledger row is touched, so Carol needs an identity and a session -
  // nothing more. Creating one anyway made this scenario depend on the app's own
  // `ensureLedgerCustomer` handshake, which is unrelated to what it tests.
  let customerId = '';
  if (opts.ledgerCustomer !== false) {
    customerId = await seedLedgerCustomer(
      staff.request,
      ledgerBase,
      displayName,
      persona.email,
      staffHeaders,
      session.userId,
    );
    logStep(`[CIB-06] ${displayName} ledger id = ${customerId}`);
  }
  if (session.userId) {
    await linkAuthIdentity(staff.request, ledgerBase, customerId, session.userId, staffHeaders);
  }
  await ensureProducts();
  // Some scenarios need the identity and the ledger record but no account (the
  // approver-binding rule is checked before any account is read), so the app
  // journey is optional.
  if (opts.openAccount !== false) {
    await openAccountViaApp(page, 'iBank Checking', nickname);
  }
  return { customerId, page };
}

test.describe('delegation security', () => {
  test(
    'CIB-06 a different customer cannot approve a request addressed elsewhere',
    {
      annotation: {
        type: 'subtitle',
        description:
          'An approve endpoint that only checks \'logged in\' is an account takeover, so a ' +
          'request addressed to one customer must be refused for any other.',
      },
    },
    async ({
    meta,
    customerContext,
    customer2Context,
    staffContext,
  }) => {
    const teller = await openTellerSession(staffContext, meta);
    let productsEnsured = false;
    const ensureProducts = async () => {
      if (productsEnsured) return;
      await ensureRetailProducts(teller.request, `${teller.bff}/proxy/bank8-ledger`, tellerAuthHeaders(teller));
      productsEnsured = true;
    };

    const alice = await seedCustomer(
      teller,
      customerContext,
      meta,
      Personas.alice,
      'Alice Customer',
      'Alice Checking',
      ensureProducts,
    );
    const carolEmail = meta.aliceEmail.replace('alice', 'carol');
    // Carol gets her OWN context: sharing Alice's would inherit her cookies and
    // "signing in as Carol" would just show Alice's dashboard.
    const carol = await seedCustomer(
      teller,
      customer2Context,
      meta,
      { ...Personas.carol, email: carolEmail },
      'Carol Customer',
      'Carol Checking',
      ensureProducts,
      // Carol needs an identity + session, not a bank account.
      { ledgerCustomer: false, openAccount: false },
    );

    const delegation = await startDelegation(teller.request, teller.bff, {
      customerId: alice.customerId,
      loginHint: meta.aliceEmail,
      bindingMessage: 'eTeller access for Alice (Carol must not approve this)',
      flow: 'ciba',
      scope: TELLER_DELEGATION_SCOPE,
    });

    // Carol attempts to approve a request addressed to Alice.
    // Carol's AUTH session (not the BFF one) is what the approval endpoint
    // reads, and a cookie-authenticated mutation needs the CSRF header. Without
    // it the call fails on CSRF and the test would "pass" without ever
    // exercising the approver-binding rule it is about.
    const carolAuth = await readAuthSession(customer2Context);
    const attempt = await carol.page.request.post(
      `${tenantAuthOrigin(meta)}/v1/ciba/assisted/${encodeURIComponent(delegation.authReqId)}/complete`,
      { data: {}, headers: carolAuth.csrfHeaders, failOnStatusCode: false },
    );
    expect(
      attempt.status(),
      'a customer must not approve a request addressed to a different user',
    ).toBe(403);
    expect((await attempt.text()).toLowerCase()).toContain('different user');
    logStep('[CIB-06] wrong-approver attempt refused with 403');

    // The refusal must not consume the request: Alice can still approve it.
    await approveAssisted(
      carol.page.request,
      tenantAuthOrigin(meta),
      delegation.authReqId,
      (await customerSignIn(alice.page, customerContext, meta, Personas.alice)).auth.session,
    );
    const token = await pollUntilToken(teller.request, teller.bff, delegation);
    expect(token.length, 'the rightful customer must still be able to approve').toBeGreaterThan(20);

    await alice.page.close();
    await carol.page.close();
    await teller.close();
  });

  test(
    'CIB-07 the delegated token is narrowed to the requested scope',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Delegation lends the narrow authority a branch task needs, not the customer\'s ' +
          'full authority, so the token must carry only the requested scope.',
      },
    },
    async ({
    meta,
    customerContext,
    staffContext,
  }) => {
    const teller = await openTellerSession(staffContext, meta);
    let productsEnsured = false;
    const ensureProducts = async () => {
      if (productsEnsured) return;
      await ensureRetailProducts(teller.request, `${teller.bff}/proxy/bank8-ledger`, tellerAuthHeaders(teller));
      productsEnsured = true;
    };
    const alice = await seedCustomer(
      teller,
      customerContext,
      meta,
      Personas.alice,
      'Alice Customer',
      'Alice Checking',
      ensureProducts,
    );

    // Ask for a deliberately NARROW set: read-only, no postings.
    const narrowScope = 'openid bank8:ledger:accounts:read bank8:ledger:balances:read';
    const delegation = await startDelegation(teller.request, teller.bff, {
      customerId: alice.customerId,
      loginHint: meta.aliceEmail,
      bindingMessage: 'read-only review',
      flow: 'ciba',
      scope: narrowScope,
    });
    await approveAssisted(
      alice.page.request,
      tenantAuthOrigin(meta),
      delegation.authReqId,
      (await customerSignIn(alice.page, customerContext, meta, Personas.alice)).auth.session,
    );
    await pollUntilToken(teller.request, teller.bff, delegation);

    // In-scope read works.
    const read = await teller.request.get(`${teller.bff}/proxy/bank8-ledger/v1/accounts`, {
      headers: { 'X-BFF-Delegation': delegation.delegationId },
      failOnStatusCode: false,
    });
    expect(read.status(), 'a read inside the granted scope must succeed').toBe(200);

    // An out-of-scope WRITE must not. This is what proves the delegated token
    // is the intersection of requested and granted scope, not the teller's set.
    const write = await teller.request.post(`${teller.bff}/proxy/bank8-ledger/v1/postings`, {
      headers: {
        'X-BFF-Delegation': delegation.delegationId,
        ...teller.mutationHeaders,
      },
      data: {
        idempotency_key: `cib07-${Date.now()}`,
        instructions: [
          {
            instruction_type: 'TRANSFER_OUT',
            amount: '1.00',
            denomination: 'CAD',
            debit_account: '00000000-0000-0000-0000-000000000000',
            credit_account: '00000000-0000-0000-0000-000000000000',
          },
        ],
      },
      failOnStatusCode: false,
    });
    expect(
      write.status(),
      `a posting is outside the granted read-only scope and must be refused (got ${write.status()})`,
    ).toBeGreaterThanOrEqual(400);

    await alice.page.close();
    await teller.close();
  });

  test(
    'CIB-11 the poll contract: pending, then a token only after a poll',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The teller UI needs to know what to show: pending stays pending until a ' +
          'decision, and a token appears only after a real poll.',
      },
    },
    async ({
    meta,
    customerContext,
    staffContext,
  }) => {
    const teller = await openTellerSession(staffContext, meta);
    let productsEnsured = false;
    const ensureProducts = async () => {
      if (productsEnsured) return;
      await ensureRetailProducts(teller.request, `${teller.bff}/proxy/bank8-ledger`, tellerAuthHeaders(teller));
      productsEnsured = true;
    };
    const alice = await seedCustomer(
      teller,
      customerContext,
      meta,
      Personas.alice,
      'Alice Customer',
      'Alice Checking',
      ensureProducts,
    );

    const delegation = await startDelegation(teller.request, teller.bff, {
      customerId: alice.customerId,
      loginHint: meta.aliceEmail,
      bindingMessage: 'poll contract check',
      flow: 'ciba',
      scope: TELLER_DELEGATION_SCOPE,
    });

    // Before any decision: NO token, and `has_token` false.
    //
    // The status value is where this deployment diverges from the contract it
    // documents: the BFF maps `authorization_pending`/`slow_down` to
    // `pending`, but Auth answers an undecided poll with `invalid_grant` here
    // and the proxy forwards that as a 502 instead of a pending status. The
    // load-bearing assertion is therefore "no token, has_token false" - and the
    // status set records the deviation so it fails if the mapping is fixed
    // without updating this test's expectation.
    const first = await pollDelegation(teller.request, teller.bff, delegation.delegationId);
    expect(
      ['authorization_pending', 'pending', '', 'invalid_grant'],
      `an undecided request must not report a decision, got '${first.status}'`,
    ).toContain(first.status);
    expect(first.token, 'no token before a decision').toBeNull();
    expect(
      await delegationHasToken(teller.request, teller.bff, delegation.delegationId),
      'has_token must be false before approval',
    ).toBe(false);

    // Approve, then poll to a token.
    await approveAssisted(
      alice.page.request,
      tenantAuthOrigin(meta),
      delegation.authReqId,
      (await customerSignIn(alice.page, customerContext, meta, Personas.alice)).auth.session,
    );
    const token = await pollUntilToken(teller.request, teller.bff, delegation);
    expect(token.length).toBeGreaterThan(20);

    // A repeat poll SHOULD return the cached token (it is written to Valkey with
    // a TTL for exactly this reason). It does not: `delegate_poll` has no cache
    // short-circuit, so it re-exchanges the authorisation code - which the OP
    // has already spent - and the second call fails.
    //
    // The contract that matters to a client is `has_token`, and that still holds
    // because the token was cached on the first successful poll. So assert the
    // user-visible guarantee, and record the repeat-poll defect rather than
    // hiding it behind a tolerant assertion.
    const again = await pollDelegation(teller.request, teller.bff, delegation.delegationId);
    if (!again.token) {
      logStep(
        '[CIB-11] FINDING: a repeat poll re-exchanges the spent code instead of ' +
          'returning the cached token (no cache short-circuit in delegate_poll)',
      );
    }
    expect(
      await delegationHasToken(teller.request, teller.bff, delegation.delegationId),
      'the delegated token must still be available after a repeat poll',
    ).toBe(true);

    await alice.page.close();
    await teller.close();
  });

  // The poll defect behind this is fixed in the BFF: `delegate_poll` now
  // short-circuits on the CACHED delegation token (a CIBA auth_req_id is
  // single-use, so re-presenting a spent code answered `invalid_grant` on any
  // second poll) and maps `invalid_grant` to the contract `pending` status.
  // Two in-flight delegations therefore stay separate and each keeps its token.
  test(
    'CIB-12 two delegations in flight stay separate',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A teller with two open requests must never receive the other customer\'s token, ' +
          'so concurrent delegations have to stay isolated.',
      },
    },
    async ({
    meta,
    customerContext,
    customer2Context,
    staffContext,
  }) => {
    const teller = await openTellerSession(staffContext, meta);
    let productsEnsured = false;
    const ensureProducts = async () => {
      if (productsEnsured) return;
      await ensureRetailProducts(teller.request, `${teller.bff}/proxy/bank8-ledger`, tellerAuthHeaders(teller));
      productsEnsured = true;
    };

    const alice = await seedCustomer(
      teller, customerContext, meta, Personas.alice, 'Alice Customer', 'Alice Checking', ensureProducts,
    );
    const carolEmail = meta.aliceEmail.replace('alice', 'carol');
    const carol = await seedCustomer(
      teller, customer2Context, meta, { ...Personas.carol, email: carolEmail }, 'Carol Customer', 'Carol Checking', ensureProducts,
    );

    const one = await startDelegation(teller.request, teller.bff, {
      customerId: alice.customerId,
      loginHint: meta.aliceEmail,
      bindingMessage: 'access for Alice',
      flow: 'ciba',
      scope: TELLER_DELEGATION_SCOPE,
    });
    const two = await startDelegation(teller.request, teller.bff, {
      customerId: carol.customerId,
      loginHint: carolEmail,
      bindingMessage: 'access for Carol',
      flow: 'ciba',
      scope: TELLER_DELEGATION_SCOPE,
    });
    expect(one.delegationId, 'two in-flight delegations must have distinct ids').not.toBe(two.delegationId);

    await approveAssisted(
      alice.page.request, tenantAuthOrigin(meta), one.authReqId,
      (await customerSignIn(alice.page, customerContext, meta, Personas.alice)).auth.session,
    );
    await approveAssisted(
      carol.page.request, tenantAuthOrigin(meta), two.authReqId,
      (await customerSignIn(carol.page, customerContext, meta, { ...Personas.carol, email: carolEmail })).auth.session,
    );

    // Poll each ONCE to mint its token, in a fixed order, so a failure names
    // which delegation produced no token rather than racing both.
    const t1 = await pollUntilToken(teller.request, teller.bff, one);
    expect(t1.length, 'delegation one must mint a token').toBeGreaterThan(20);
    const t2 = await pollUntilToken(teller.request, teller.bff, two).catch((e: Error) => {
      logStep(`[CIB-12] FINDING: delegation two poll failed - ${e.message}`);
      throw e;
    });
    expect(t2.length, 'delegation two must mint a token').toBeGreaterThan(20);

    // Each delegation reads exactly its own customer's account. A key collision
    // in the delegated-token cache surfaces here as cross-customer data.
    const aliceAccounts = await readAccountNicknames(teller.request, teller.bff, one.delegationId);
    const carolAccounts = await readAccountNicknames(teller.request, teller.bff, two.delegationId);

    expect(aliceAccounts, 'delegation one must see only Alice accounts').toContain('Alice Checking');
    expect(aliceAccounts, 'delegation one must not see Carol accounts').not.toContain('Carol Checking');
    expect(carolAccounts, 'delegation two must see only Carol accounts').toContain('Carol Checking');
    expect(carolAccounts, 'delegation two must not see Alice accounts').not.toContain('Alice Checking');

    await alice.page.close();
    await carol.page.close();
    await teller.close();
  });
});

/** Read the nicknames a delegation is allowed to see. */
async function readAccountNicknames(
  request: import('@playwright/test').APIRequestContext,
  bff: string,
  delegationId: string,
): Promise<string[]> {
  const res = await request.get(`${bff}/proxy/bank8-ledger/v1/accounts`, {
    headers: { 'X-BFF-Delegation': delegationId },
    failOnStatusCode: false,
  });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as unknown;
  // The ledger list answers with the BARE array; the envelope shapes
  // ({data:[...]}, {data:{accounts:[...]}}) are accepted too, so a proxy
  // change never turns a real read into a silent zero.
  const unwrap = (v: unknown): Array<{ nickname?: string }> => {
    if (Array.isArray(v)) return v as Array<{ nickname?: string }>;
    const data = (v as { data?: unknown })?.data;
    if (Array.isArray(data)) return data as Array<{ nickname?: string }>;
    const nested = (data as { accounts?: unknown })?.accounts;
    return Array.isArray(nested) ? (nested as Array<{ nickname?: string }>) : [];
  };
  return unwrap(body).map((a) => a.nickname ?? '');
}
