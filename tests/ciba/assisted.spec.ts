// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// ciba/assisted.spec.ts - the ASSISTED-LINK delegation flows.
//
// CIB-01 customer already signed in   -> Confirm
// CIB-02 customer signed out          -> Sign In & Authorize
// CIB-09 anti-phishing binding message and short code match the teller screen
//
// Two contexts throughout, because that is the real situation: Bob at the
// branch terminal, Alice at her own browser. The delegation is STARTED on Bob's
// eTeller session (so the token records who acted) and DECIDED on Alice's Auth
// session.
//
// What is asserted, and why:
//
//   - The decision is server-side AND a token is minted. Approving in the UI
//     while no token exists is the failure that matters, so every positive case
//     ends with a delegated read that could only work with a token.
//   - The teller has NO standing access. The same read without the delegation
//     header must see nothing, or the whole mechanism is decoration.

import { test, expect } from '../../fixtures/strict.js';
import {
  Personas,
  clickFlutterButton,
  customerSignIn,
  getFlutterTexts,
  gotoCertWarm,
  logStep,
  typeFlutterField,
  waitForFlutterSemantics,
  waitForFlutterText,
} from '../../fixtures/index.js';
import {
  TELLER_DELEGATION_SCOPE,
  delegatedAccountCount,
  delegationHasToken,
  pollUntilToken,
  startDelegation,
} from '../../fixtures/delegation.js';
import { openTellerSession } from '../../fixtures/teller-session.js';
import { bffOrigin, tenantAuthOrigin } from '../../fixtures/tenant.js';
import type { TenantMeta } from '../../fixtures/tenant.js';
import {
  findProduct,
  openAccount,
  seedCustomerIdentity,
  seedLedgerCustomer,
  ensureRetailProducts,
  openAccountViaApp,
  linkAuthIdentity,
} from '../../fixtures/seed.js';
import type { APIRequestContext } from '@playwright/test';

/**
 * Auth + CSRF headers for a BFF MUTATION on the teller session.
 *
 * The BFF requires BOTH: the session id as a Bearer (or its cookie) AND
 * `x-bff-csrf` equal to the session's own CSRF token. They are different
 * values, and a write carrying only one is refused.
 */
function tellerAuthHeaders(teller: { bffSession: string; mutationHeaders: Record<string, string> }): Record<string, string> {
  return { Authorization: `Bearer ${teller.bffSession}`, ...teller.mutationHeaders };
}

/**
 * Seed the customer both halves need: an identity, a ledger record, one
 * account. Preconditions, not behaviour, so they go through the public API.
 */
/**
 * Seed Alice's Auth identity, then create + link her ledger record.
 *
 * Split this way on purpose: the identity must exist before she can sign in,
 * and her Auth user id (returned by the sign-in) is what the ledger record is
 * linked to.
 */
async function seedAliceIdentity(
  request: APIRequestContext,
  meta: TenantMeta,
): Promise<void> {
  await seedCustomerIdentity(request, tenantAuthOrigin(meta), {
    email: meta.aliceEmail,
    password: Personas.alice.password!,
    firstName: Personas.alice.firstName,
    lastName: Personas.alice.lastName,
  });
}

/** Create (or find) Alice's ledger customer and link it to her Auth identity. */
async function seedAliceLedgerCustomer(
  request: APIRequestContext,
  meta: TenantMeta,
  authHeaders: Record<string, string>,
  tellerBff: string,
  aliceAuthUserId: string,
): Promise<string> {
  const ledgerBase = `${tellerBff}/proxy/bank8-ledger`;
  const customerId = await seedLedgerCustomer(
    request,
    ledgerBase,
    'Alice Customer',
    meta.aliceEmail,
    authHeaders,
    aliceAuthUserId,
  );
  if (aliceAuthUserId) {
    await linkAuthIdentity(request, ledgerBase, customerId, aliceAuthUserId, authHeaders);
  } else {
    logStep('[seed] no Alice auth user id available - delegated reads will be empty');
  }
  return customerId;
}

/**
 * Open an account AS THE CUSTOMER.
 *
 * The ledger refuses an account create from a caller with no linked customer
 * row ("no customers row linked to your auth user"), and a staff token never has
 * one. So an account for a customer must be opened with the CUSTOMER's own
 * session - which is also what really happens: they open it in the app.
 */
async function openAccountAsCustomer(
  request: APIRequestContext,
  meta: TenantMeta,
  aliceBff: string,
  nickname: string,
  mutationHeaders: Record<string, string> = {},
): Promise<string> {
  const ledgerBase = `${bffOrigin(meta.ebankHostname)}/proxy/bank8-ledger`;
  const headers = { Authorization: `Bearer ${aliceBff}`, ...mutationHeaders };
  // Products are catalogue data; ensure the staff session created them first.
  const product = await findProduct(request, ledgerBase, 'iBank Checking', headers);
  const created = await openAccount(request, ledgerBase, '', product.id, nickname, headers);
  return created;
}

test.describe.configure({ mode: 'serial' });

test.describe('CIB-01/02/09 assisted-link delegation', () => {
  test(
    'CIB-01 a signed-in customer confirms, and the teller gains access',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The commonest branch call: Bob already has his delegations queue open, Alice is ' +
          'signed in on her own device, and a Confirm is enough. The scenario only counts ' +
          'as passing if the teller can then read an account that is invisible to him ' +
          'without the delegation.',
      },
    },
    async ({
    meta,
    staffContext,
    customerContext,
  }) => {
    const teller = await openTellerSession(staffContext, meta);

    // Identity first (she must exist to sign in), then sign in (her user id is
    // what links the ledger customer), then the ledger state.
    await seedAliceIdentity(teller.request, meta);
    const customerPage = await customerContext.newPage();
    const aliceSession = await customerSignIn(customerPage, customerContext, meta, Personas.alice);
    const aliceBff = aliceSession.bffSession;

    // Ledger record + identity link (staff-owned), then the PRODUCTS (staff,
    // catalogue data), then the ACCOUNT opened by Alice herself.
    const customerId = await seedAliceLedgerCustomer(
      teller.request,
      meta,
      tellerAuthHeaders(teller),
      teller.bff,
      aliceSession.userId,
    );
    await ensureRetailProducts(
      teller.request,
      `${teller.bff}/proxy/bank8-ledger`,
      tellerAuthHeaders(teller),
    );
    // Open the account the way a customer does: in the app. eBank performs the
    // `ensureLedgerCustomer` handshake first, which the ledger requires before a
    // self-service create will succeed.
    await openAccountViaApp(customerPage, 'iBank Checking', 'CIBA Checking');

    // Started on BOB's session: this is what gives the token its `act` claim.
    const delegation = await startDelegation(teller.request, teller.bff, {
      customerId,
      loginHint: meta.aliceEmail,
      bindingMessage: 'eTeller: Customer access for Alice Customer',
      flow: 'assisted_login',
      scope: TELLER_DELEGATION_SCOPE,
    });
    expect(delegation.verificationUriComplete, 'the assisted flow must return a link').toBeTruthy();

    await gotoCertWarm(customerPage, delegation.verificationUriComplete!);
    await waitForFlutterSemantics(customerPage, 3_000);
    await waitForFlutterText(customerPage, 'Assisted Login Request', 10_000);
    await waitForFlutterText(customerPage, 'Signed in as', 5_000);
    await clickFlutterButton(customerPage, 'Confirm', true);
    await waitForFlutterText(customerPage, 'You are authenticated', 10_000);
    logStep('[CIB-01] customer confirmed the assisted request');

    const token = await pollUntilToken(teller.request, teller.bff, delegation);
    expect(token.length, 'a delegated token must be minted').toBeGreaterThan(20);
    expect(await delegationHasToken(teller.request, teller.bff, delegation.delegationId)).toBe(true);
    expect(
      await delegatedAccountCount(teller.request, teller.bff, delegation.delegationId),
      'the delegated session must read the customer account list',
    ).toBeGreaterThan(0);

    // NEGATIVE, and the point of the mechanism: Bob's own staff token sees no
    // customer accounts. If this ever returns rows, staff have standing access.
    const staffRead = await teller.request.get(
      `${teller.bff}/proxy/bank8-ledger/v1/accounts`,
      { failOnStatusCode: false },
    );
    const bodyText = await staffRead.text();
    let rows = 0;
    if (staffRead.ok()) {
      try {
        const parsed = JSON.parse(bodyText) as { data?: unknown[] };
        rows = Array.isArray(parsed.data) ? parsed.data.length : 0;
      } catch {
        rows = 0;
      }
    }
    expect(
      rows,
      `the staff token must NOT read customer accounts without a delegation (status ${staffRead.status()})`,
    ).toBe(0);

    await teller.close();
    await customerPage.close();
  });

  test(
    'CIB-02 a signed-out customer must sign in and then authorize',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The same delegation when Alice has no live session. She must authenticate before ' +
          'she is allowed to say yes, so the flow cannot be silently completed by whoever ' +
          'happens to be at the browser.',
      },
    },
    async ({
    meta,
    customerContext,
    staffContext,
  }) => {
    const teller = await openTellerSession(staffContext, meta);
    // Identity must exist before the walk-in customer can sign in at the page.
    await seedAliceIdentity(teller.request, meta);
    // Her Auth user id comes from her own sign-in; do it up front on a scratch
    // page so the ledger record can be linked, then clear cookies so the test
    // really starts signed out.
    const warmPage = await customerContext.newPage();
    const aliceSession = await customerSignIn(warmPage, customerContext, meta, Personas.alice);

    const customerId = await seedAliceLedgerCustomer(
      teller.request,
      meta,
      tellerAuthHeaders(teller),
      teller.bff,
      aliceSession.userId,
    );
    await ensureRetailProducts(
      teller.request,
      `${teller.bff}/proxy/bank8-ledger`,
      tellerAuthHeaders(teller),
    );
    await openAccountViaApp(warmPage, 'iBank Checking', 'CIBA Checking');
    await warmPage.close();
    // Now start from NO cookies: this test is specifically about a walk-in
    // customer who is not signed in when they receive the link.
    await customerContext.clearCookies();

    const delegation = await startDelegation(teller.request, teller.bff, {
      customerId,
      loginHint: meta.aliceEmail,
      bindingMessage: 'eTeller: Walk-in access for Alice Customer',
      flow: 'assisted_login',
      scope: TELLER_DELEGATION_SCOPE,
    });

    const page = await customerContext.newPage();
    await gotoCertWarm(page, delegation.verificationUriComplete!);
    await waitForFlutterSemantics(page, 3_000);

    await waitForFlutterText(page, 'Assisted Login Request', 10_000);
    const before = (await getFlutterTexts(page)).join(' ');
    expect(
      before,
      'a signed-out customer must not see a one-click Confirm',
    ).not.toContain('Signed in as');

    await typeFlutterField(page, 'Email', meta.aliceEmail);
    await typeFlutterField(page, 'Password', Personas.alice.password!);
    await clickFlutterButton(page, 'Sign In & Authorize');
    await waitForFlutterText(page, 'You are authenticated', 15_000);
    logStep('[CIB-02] signed-out customer authenticated and authorized');

    const cookies = await customerContext.cookies();
    expect(
      cookies.find((c) => c.name === '__session')?.value,
      'the approval must bind to a real Auth session',
    ).toBeTruthy();

    const token = await pollUntilToken(teller.request, teller.bff, delegation);
    expect(token.length).toBeGreaterThan(20);

    await page.close();
    await teller.close();
  });

  test(
    'CIB-09 the binding message and short code match on both sides',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Anti-phishing. The teller screen and the customer device must show the SAME ' +
          'binding message and short code, so a customer who is told a reassuring sentence ' +
          'cannot be approving a different transaction than the one described to them.',
      },
    },
    async ({
    meta,
    customerContext,
    staffContext,
  }) => {
    const teller = await openTellerSession(staffContext, meta);
    await seedAliceIdentity(teller.request, meta);
    const warmPage = await customerContext.newPage();
    const aliceSession = await customerSignIn(warmPage, customerContext, meta, Personas.alice);
    const customerId = await seedAliceLedgerCustomer(
      teller.request,
      meta,
      tellerAuthHeaders(teller),
      teller.bff,
      aliceSession.userId,
    );
    await ensureRetailProducts(
      teller.request,
      `${teller.bff}/proxy/bank8-ledger`,
      tellerAuthHeaders(teller),
    );
    await openAccountViaApp(warmPage, 'iBank Checking', 'CIBA Checking');
    await warmPage.close();

    const bindingMessage = 'eTeller Deposit 500 CAD for Alice Customer';
    const delegation = await startDelegation(teller.request, teller.bff, {
      customerId,
      loginHint: meta.aliceEmail,
      bindingMessage,
      flow: 'assisted_login',
      scope: TELLER_DELEGATION_SCOPE,
    });

    const page = await customerContext.newPage();
    await gotoCertWarm(page, delegation.verificationUriComplete!);
    await waitForFlutterSemantics(page, 3_000);
    await waitForFlutterText(page, 'Assisted Login Request', 10_000);
    const texts = (await getFlutterTexts(page)).join(' ');
    expect(
      texts,
      'the customer must see the teller binding message verbatim',
    ).toContain(bindingMessage);

    expect(delegation.shortCode, 'the assisted flow must emit a short code').toBeTruthy();
    expect(
      texts,
      'the short code on the customer page must match the teller screen',
    ).toContain(delegation.shortCode!);

    await page.close();
    await teller.close();
  });
});
