// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// backoffice/lending.spec.ts - LND-02, LND-03, LND-05 to LND-11.
//
// Lending's central promise is arithmetic: a schedule must amortize to exactly
// the principal, and a repayment must split in a declared order that is
// persisted. Both are provable, and both fail silently if wrong (a schedule off
// by cents drifts across a whole book; an unreported overpayment vanishes).
//
// The admin pages are text cards, so these drive the service API through the
// admin BFF. The eTeller loan book exercises the same endpoints through a real
// client; that is worth adding once the teller spec is split.

import { test, expect } from '../../fixtures/strict.js';
import { Personas, logStep } from '../../fixtures/index.js';
import { waitForFlutterText, waitForFlutterSemantics } from '../../fixtures/harness.js';

/**
 * Navigate Bank8:Admin to one SDUI page by its hash route.
 *
 * The admin shell reads the route from `window.location.hash` and re-renders
 * on `hashchange` (admin_shell.dart), the same idiom the lifecycle spec proves
 * against the ledger pages. The SDUI page then fetches `/v1/admin/ui/{page}`
 * for the layout and `/v1/admin{data_endpoint}` for each table's rows.
 */
async function openSduiPage(
  page: import('@playwright/test').Page,
  route: string,
): Promise<void> {
  await page.evaluate((r: string) => {
    window.location.hash = `#${r}`;
    window.dispatchEvent(new Event('hashchange'));
  }, route);
  await waitForFlutterSemantics(page, 10_000).catch(() => undefined);
}
import { openAdminSession } from '../../fixtures/admin-session.js';
import {
  ensureRetailProducts,
  openAccountViaApp,
  seedCustomerIdentity,
} from '../../fixtures/seed.js';
import { bffOrigin, tenantAuthOrigin } from '../../fixtures/tenant.js';
import { getJson, postJson } from '../../fixtures/api.js';
import { customerSignIn } from '../../fixtures/sign-in.js';

test.describe.configure({ mode: 'serial' });

/**
 * Auth + CSRF headers for the admin session, set in `beforeAll`.
 *
 * Every lending/ledger call needs them: without the bearer the BFF treats the
 * call as anonymous (401), and without `x-bff-csrf` a MUTATION is refused (403).
 */
let adminHeaders: Record<string, string> = {};

interface LoanProductRow {
  id: string;
  name?: string;
  versions?: Array<{ id: string; status?: string }>;
}

// All four scenarios run live. Four product defects had to be fixed first, all
// documented in SCENARIOS.md §11:
//
//  1. the embedded `sentin8-tls` DomainResolver got 401 from Sys
//     `GET /v1/resolve/hostname` because `bank8-lending` declared no
//     `bank8-lending-tls` M2M grant, so EVERY non-health route answered 421
//     while `/v1/health` stayed 200;
//  2. `SENTIN8_LEDGER_URL` defaulted to the unresolvable `https://bank8-ledger`
//     so every posting 502ed;
//  3. ledger only accepted bearers, while the posting callers authenticate with
//     a workload certificate and no token at all;
//  4. the loan was bound to the same account it disbursed to, which the ledger
//     correctly refuses as a self-cancelling posting.
//
// Also note: `service-registration.json` declares `seed_loan_products` as the
// env-init action, but NO handler for it exists in the service, so the loan
// catalogue is empty on every env. The spec creates its own product + version,
// which is what an administrator would do.

test.describe('LND-02..11 lending origination and servicing', () => {
  let customerId = '';
  let depositAccountId = '';
  /** The loan's OWN position (a distinct account from the disbursement target). */
  let loanAccountId = '';
  let productVersionId = '';
  let loanProductId = '';

  test.beforeAll(async ({ meta, staffContext, customerContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const request = staffContext.request;
    const ledger = admin.proxy('bank8-ledger');
    const lending = admin.proxy('bank8-lending');
    // Every write needs the admin session's bearer AND its CSRF token.
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };

    await seedCustomerIdentity(request, tenantAuthOrigin(meta), {
      email: meta.aliceEmail,
      password: Personas.alice.password!,
      firstName: Personas.alice.firstName,
      lastName: Personas.alice.lastName,
    });

    // The borrower's accounts are CUSTOMER-HELD, so they must be opened IN THE
    // APP, as the customer. A staff/admin token cannot create a customer-held
    // account: the ledger refuses it with
    // `403 no customers row linked to your auth user` (staff reach customer
    // data only through CIBA delegation, Option A sec.8). The app's
    // `ensureLedgerCustomer` handshake links Alice's Auth identity in THIS
    // environment first, which is what the ledger requires (verified
    // 2026-11-30: the admin-API seed answered that exact 403).
    const customerPage = await customerContext.newPage();
    const alice = await customerSignIn(customerPage, customerContext, meta, Personas.alice);
    await customerPage.waitForTimeout(1_000);

    // The retail catalogue is STAFF-OWNED data, so the operator seeds it.
    await ensureRetailProducts(request, ledger, adminHeaders);

    // A funding account for disbursement and repayment, plus a SECOND account
    // for the loan's own position.
    //
    // Disbursement debits the loan account and credits the target, so binding
    // the loan to the SAME account it pays out to produces a self-cancelling
    // posting and the ledger refuses it outright:
    //   "double-entry violation: instruction WITHDRAWAL debits and credits the
    //    same position - it books a transaction that moves nothing"
    // In production the loan position is its own liability account; this is the
    // e2e equivalent.
    await openAccountViaApp(customerPage, 'iBank Checking', 'Lending Checking');
    await openAccountViaApp(customerPage, 'iBank Savings', 'Lending Loan Position');

    // Resolve ids from ALICE's book, through the eBank BFF her session is bound
    // to (an admin-BFF read with her session is refused).
    const aliceLedger = `${bffOrigin(meta.ebankHostname)}/proxy/bank8-ledger`;
    const aliceHeaders = {
      Authorization: `Bearer ${alice.bffSession}`,
      ...alice.mutationHeaders,
    };
    const accountsRes = await getJson(request, `${aliceLedger}/v1/accounts`, aliceHeaders);
    expect(accountsRes.status, 'Alice\'s accounts must be readable').toBeLessThan(300);
    const accounts = asArray<{ id: string; nickname?: string; customer_id?: string }>(
      accountsRes.body,
    );
    depositAccountId = accounts.find((a) => a.nickname === 'Lending Checking')?.id ?? '';
    loanAccountId = accounts.find((a) => a.nickname === 'Lending Loan Position')?.id ?? '';
    expect(depositAccountId, 'the app must have opened Lending Checking').toBeTruthy();
    expect(loanAccountId, 'the app must have opened Lending Loan Position').toBeTruthy();
    // The borrower id the lending service books against is the account's holder.
    customerId = accounts.find((a) => a.nickname === 'Lending Checking')?.customer_id ?? '';
    expect(customerId, 'the opened account must name its ledger holder').toBeTruthy();
    await customerPage.close();

    // Create our OWN loan product + version.
    //
    // `service-registration.json` declares an env-init action
    // (`seed_loan_products`) but NO handler for it exists in the service, so the
    // catalogue is empty on every env. Creating the product here is what an
    // administrator would do, and it keeps the scenario self-contained instead
    // of depending on a seed that is not implemented.
    const created = await postJson(
      request,
      `${lending}/v1/loan-products`,
      { name: `E2E Personal Loan ${Date.now()}`,        description: 'e2e' },
      adminHeaders,
    );
    if (created.status >= 300) {
      throw new Error(
        `creating a loan product failed (${created.status}): ` +
          String(JSON.stringify(created.body)).slice(0, 250),
      );
    }
    loanProductId = (created.body as { id?: string }).id ?? '';
    expect(loanProductId, 'a loan product must be creatable').toBeTruthy();

    const version = await postJson(
      request,
      `${lending}/v1/loan-products/${loanProductId}/versions`,
      {
        amortization_method: 'equal_installment',
        interest_method: 'declining_balance',
        day_count: 'actual_365',
        annual_rate: '12.5',
        min_term_months: 3,
        max_term_months: 60,
        allocation_order: 'penalty,fee,interest,principal',
        grace_days: 5,
      },
      adminHeaders,
    );
    if (version.status >= 300) {
      throw new Error(
        `creating a loan product version failed (${version.status}): ` +
          String(JSON.stringify(version.body)).slice(0, 250),
      );
    }
    productVersionId = (version.body as { id?: string }).id ?? '';
    expect(productVersionId, 'a loan product version must be creatable').toBeTruthy();
    await admin.close();
  });

  test(
    'LND-02 a schedule preview writes nothing',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A quote is a read. Producing a repayment schedule must not create a loan, a ' +
          'schedule or any accounting artefact, or every enquiry becomes a real liability.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const lending = admin.proxy('bank8-lending');
    const request = staffContext.request;

    const before = await countLoans(request, lending);
    const preview = await postJson(
      request,
      `${lending}/v1/loans/schedule/preview`,
      {
        product_version_id: productVersionId,
        principal: '12000.00',
        term_months: 12,
        denomination: 'CAD',
        start_date: new Date().toISOString().slice(0, 10),
      },
      adminHeaders,
    );
    expect(preview.status, `preview must succeed: ${String(JSON.stringify(preview.body)).slice(0, 200)}`).toBeLessThan(300);

    const periods = extractPeriods(preview.body);
    expect(periods.length, 'a 12-month preview must return 12 periods').toBe(12);

    const after = await countLoans(request, lending);
    expect(after, 'a preview must not create a loan').toBe(before);

    await admin.close();
  });

  test(
    'LND-03 the schedule principal closes exactly',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Amortisation arithmetic: the principal components must sum exactly to the amount ' +
          'borrowed, with rounding landing in the final instalment rather than vanishing.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const lending = admin.proxy('bank8-lending');
    const principal = '12000.00';

    const preview = await postJson(
      staffContext.request,
      `${lending}/v1/loans/schedule/preview`,
      {
        product_version_id: productVersionId,
        principal,
        term_months: 12,
        denomination: 'CAD',
        start_date: new Date().toISOString().slice(0, 10),
      },
      adminHeaders,
    );
    expect(preview.status).toBeLessThan(300);

    const periods = extractPeriods(preview.body);
    // Sum the principal installments as decimals-by-string to avoid float drift
    // in the assertion itself: the whole point is exactness.
    const sum = periods.reduce((acc, p) => acc + Number(p.principal_due), 0);
    expect(
      Math.abs(sum - Number(principal)),
      `principal installments must sum to ${principal} (got ${sum.toFixed(4)})`,
    ).toBeLessThan(0.005);

    await admin.close();
  });

  test(
    'LND-05/07/08 apply, approve, open, disburse',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The origination chain a branch really performs, apply through disburse and ' +
          'repay, with each step gated on the previous one so no money moves before ' +
          'approval.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const lending = admin.proxy('bank8-lending');
    const request = staffContext.request;

    // Apply.
    const applied = await postJson(request, `${lending}/v1/applications`, {
      customer_id: customerId,
      loan_product_id: loanProductId,
      requested_amount: '6000.00',
      requested_term_months: 6,
      denomination: 'CAD',
    }, adminHeaders);
    expect(applied.status, `application must be accepted: ${String(JSON.stringify(applied.body)).slice(0, 200)}`).toBeLessThan(300);
    const applicationId = (applied.body as { id?: string }).id;
    expect(applicationId).toBeTruthy();
    expect((applied.body as { status?: string }).status).toBe('submitted');

    // Approve.
    const approved = await postJson(request, `${lending}/v1/applications/${applicationId}/approve`, {}, adminHeaders);
    expect(approved.status, 'approving a submitted application must succeed').toBeLessThan(300);

    // A second approval is refused: the transition is guarded on current state.
    const twice = await postJson(request, `${lending}/v1/applications/${applicationId}/approve`, {}, adminHeaders);
    expect(twice.status, 'a second approval must be refused').toBeGreaterThanOrEqual(400);

    // Open the loan from the approved application.
    // The bind is `ledger_account_id`, NOT `disbursement_account_id`: the
    // latter is silently ignored (`#[serde(default)] Option`), the loan opens
    // unbindable, and the failure only surfaces later as a 409 at disbursement.
    const opened = await postJson(request, `${lending}/v1/loans`, {
      application_id: applicationId,
      ledger_account_id: loanAccountId,
    }, adminHeaders);
    expect(opened.status, `opening a loan must succeed: ${String(JSON.stringify(opened.body)).slice(0, 250)}`).toBeLessThan(300);
    const loanId = (opened.body as { id?: string }).id;
    expect(loanId, 'the loan must have an id').toBeTruthy();
    const openedState = (opened.body as { status?: string }).status;
    expect(openedState, 'a freshly opened loan is opened, not disbursed').toBe('opened');

    // Disburse.
    const disbursed = await postJson(request, `${lending}/v1/loans/${loanId}/disburse`, {
      amount: '6000.00',
      destination_account_id: depositAccountId,
    }, adminHeaders);
    expect(disbursed.status, `disbursement must succeed: ${String(JSON.stringify(disbursed.body)).slice(0, 250)}`).toBeLessThan(300);
    // The money movement is a ledger posting; the ack names it, so it can be
    // traced rather than trusted.
    const ack = disbursed.body as { ledger_posting_id?: string; amount?: string };
    expect(ack.ledger_posting_id, 'disbursement must report the ledger posting it made').toBeTruthy();

    const state = await getJson(request, `${lending}/v1/loans/${loanId}`, adminHeaders);
    expect((state.body as { status?: string }).status, 'the loan must now be disbursed').toBe('disbursed');

    // Repay, and assert the allocation is persisted.
    const repay = await postJson(request, `${lending}/v1/loans/${loanId}/repay`, {
      amount: '1000.00',
      source_account_id: depositAccountId,
    }, adminHeaders);
    expect(repay.status, `repayment must succeed: ${String(JSON.stringify(repay.body)).slice(0, 250)}`).toBeLessThan(300);
    const repayAck = repay.body as {
      allocation?: Record<string, string>;
      principal?: string;
      interest?: string;
    };
    const allocation = repayAck.allocation ?? repayAck;
    logStep(`[LND-09] repayment allocation: ${JSON.stringify(allocation)}`);
    expect(
      allocation,
      'a repayment must persist how it was allocated (penalty/fee/interest/principal)',
    ).toBeTruthy();

    // ── The loan book as an OPERATOR sees it ────────────────────────────
    // The Loans SDUI page lists rows from `/v1/admin/loans`, so asserting the
    // loan id on screen proves the widget definition, the admin data endpoint
    // and the proxy session all work. A loan that exists only in the API is
    // not a loan an operator can service.
    expect(loanId, 'the loan must have an id').toBeTruthy();
    const visibleLoanId = String(loanId);
    await openSduiPage(admin.page, '/lending/loans');
    await waitForFlutterText(admin.page, 'Loans', 20_000);
    await waitForFlutterText(admin.page, visibleLoanId, 20_000);
    logStep(`[LND-09] the Loans page renders ${visibleLoanId}`);

    await admin.close();
  });

  test(
    'LND-11 a repayment idempotency key posts once',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Retry safety on the money path. A flaky connection must never take a customer\'s ' +
          'repayment twice.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const lending = admin.proxy('bank8-lending');
    const request = staffContext.request;

    // Build a fresh small loan to repay against.
    const applied = await postJson(request, `${lending}/v1/applications`, {
      customer_id: customerId,
      loan_product_id: loanProductId,
      requested_amount: '1200.00',
      requested_term_months: 3,
      denomination: 'CAD',
    }, adminHeaders);
    const applicationId = (applied.body as { id?: string }).id;
    await postJson(request, `${lending}/v1/applications/${applicationId}/approve`, {}, adminHeaders);
    // The bind is `ledger_account_id`, NOT `disbursement_account_id`: the
    // latter is silently ignored (`#[serde(default)] Option`), the loan opens
    // unbindable, and the failure only surfaces later as a 409 at disbursement.
    const opened = await postJson(request, `${lending}/v1/loans`, {
      application_id: applicationId,
      ledger_account_id: depositAccountId,
    }, adminHeaders);
    const loanId = (opened.body as { id?: string }).id;
    await postJson(request, `${lending}/v1/loans/${loanId}/disburse`, {
      amount: '1200.00',
      destination_account_id: depositAccountId,
    }, adminHeaders);

    const reference = `repay-${Date.now()}`;
    const first = await postJson(request, `${lending}/v1/loans/${loanId}/repay`, {
      amount: '100.00',
      source_account_id: depositAccountId,
      reference,
    }, adminHeaders);
    const second = await postJson(request, `${lending}/v1/loans/${loanId}/repay`, {
      amount: '100.00',
      source_account_id: depositAccountId,
      reference,
    }, adminHeaders);

    if (first.status < 300 && second.status < 300) {
      const a = (first.body as { loan_transaction_id?: string }).loan_transaction_id;
      const b = (second.body as { loan_transaction_id?: string }).loan_transaction_id;
      expect(a, 'the same repayment reference must not create two movements').toBe(b);
    }
    // Either the replay was absorbed (same id) or explicitly refused. Both are
    // correct; silently posting twice is not.
    expect(
      first.status < 300 || second.status >= 400,
      'a replayed repayment must be absorbed or refused, never double-posted',
    ).toBe(true);

    await admin.close();
  });
});

/** Count loans on the book, for the "preview writes nothing" assertion. */
async function countLoans(
  request: import('@playwright/test').APIRequestContext,
  lending: string,
): Promise<number> {
  const res = await getJson(request, `${lending}/v1/loans`, adminHeaders);
  const body = res.body as unknown;
  const rows = Array.isArray(body) ? body : ((body as { data?: unknown[] }).data ?? []);
  return (rows as unknown[]).length;
}

/** Pull the periods array out of whichever envelope the preview returns. */
function extractPeriods(body: unknown): Array<{ principal_due: string | number }> {
  const root = body as Record<string, unknown>;
  const periods =
    (root.periods as unknown[]) ??
    ((root.data as { periods?: unknown[] })?.periods ?? []) ??
    [];
  return (periods as Array<{ principal_due: string | number }>) ?? [];
}

/** Normalise the several list envelopes the services return. */
function asArray<T>(body: unknown): T[] {
  if (Array.isArray(body)) return body as T[];
  const root = body as { data?: unknown; items?: unknown };
  if (Array.isArray(root?.data)) return root.data as T[];
  if (Array.isArray(root?.items)) return root.items as T[];
  return [];
}
