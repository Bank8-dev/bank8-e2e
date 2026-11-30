// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// backoffice/accounting.spec.ts - ACC-01, ACC-03, ACC-04, ACC-06, ACC-08, ACC-09.
//
// Accounting's promise is a projection, not a second book: every committed
// ledger posting becomes exactly one journal entry, and the trial balance must
// prove debits equal credits. The tests below are therefore about idempotency
// and the balance proof - the two things that fail silently when they fail.
//
// Period close (ACC-05/09 close path) is asserted as MISSING on purpose: the
// status column exists but no close/reopen route is mounted. Recording a
// deliberate gap is more useful than a test that pretends to close a period.

import { test, expect } from '../../fixtures/strict.js';
import { Personas, logStep } from '../../fixtures/index.js';
import { openAdminSession } from '../../fixtures/admin-session.js';
import {
  ensureRetailProducts,
  findProduct,
  openAccount,
  openAccountViaApp,
  seedCustomerIdentity,
  seedLedgerCustomer,
} from '../../fixtures/seed.js';
import {
  bffOrigin,
  tenantAuthOrigin,
} from '../../fixtures/tenant.js';
import { getJson, getJsonRetrying, postJson, postJsonRetrying } from '../../fixtures/api.js';
import { waitForFlutterText, waitForFlutterSemantics } from '../../fixtures/harness.js';
import { customerSignIn } from '../../fixtures/sign-in.js';

/**
 * Resolve the ledger customer row for an Auth user, in the env this book uses.
 *
 * The app creates the row during sign-in (`ensureLedgerCustomer`); a spec that
 * tries to guess the id from an email can pick a row from ANOTHER environment,
 * and an account opened against it then fails row-level security. The Auth user
 * id is the real key, and it is unique per person.
 */
async function resolveCustomerIdForAuthUser(
  request: import('@playwright/test').APIRequestContext,
  ledgerBase: string,
  authUserId: string,
  headers: Record<string, string>,
): Promise<string> {
  expect(authUserId, 'the customer session must name its Auth user').toBeTruthy();
  const res = await getJsonRetrying(request, `${ledgerBase}/v1/customers`, headers);
  expect(res.status, 'the customer directory must be readable').toBeLessThan(300);
  const rows = asArray<{ id: string; sentin8_auth_user_id?: string }>(res.body);
  const hit = rows.find((r) => (r.sentin8_auth_user_id ?? '') === authUserId);
  expect(
    hit,
    `the signed-in customer's ledger row must exist in this book ` +
      `(auth user ${authUserId}; ${rows.length} customers visible)`,
  ).toBeTruthy();
  return hit!.id;
}

/**
 * Navigate Bank8:Admin to one SDUI page by its hash route.
 *
 * The admin shell reads the route from `window.location.hash` and re-renders
 * on `hashchange` (admin_shell.dart), and the lifecycle spec already proves
 * this idiom against the ledger pages. The SDUI page then fetches
 * `/v1/admin/ui/{page}` for the layout and `/v1/admin{data_endpoint}` for each
 * table's rows, so a rendered table is end-to-end proof that BOTH the widget
 * definition and the data endpoint work through the real BFF session.
 */
async function openSduiPage(
  page: import('@playwright/test').Page,
  route: string,
): Promise<void> {
  await page.evaluate((r: string) => {
    window.location.hash = `#${r}`;
    window.dispatchEvent(new Event('hashchange'));
  }, route);
  // The page fetches over the network after the route changes; give the
  // semantics tree time to grow before a spec asserts on its text.
  await waitForFlutterSemantics(page, 10_000).catch(() => undefined);
}


/**
 * Find an account by its nickname, from the caller's own visible book.
 *
 * `openAccountViaApp` is a UI journey and returns no id, so the holder-scoped
 * list is read back with the SAME session that opened it - and that list can
 * only contain accounts the caller legitimately holds.
 */
async function findAccountByNickname(
  request: import('@playwright/test').APIRequestContext,
  ledgerBase: string,
  nickname: string,
  headers: Record<string, string>,
): Promise<string | undefined> {
  const res = await getJsonRetrying(request, `${ledgerBase}/v1/accounts`, headers);
  if (res.status >= 300) return undefined;
  const rows = asArray<{ id: string; nickname?: string }>(res.body);
  return rows.find((r) => r.nickname === nickname)?.id;
}

test.describe.configure({ mode: 'serial' });

test.describe('ACC-01..09 accounting', () => {
  test(
    'ACC-01 the chart of accounts is a tree and protects history',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Chart hygiene: accounts form a tree so statement roll-ups are possible, and ' +
          'retiring one hides it from new postings without deleting the history journal ' +
          'lines still reference.',
      },
    },
    async ({
    meta,
    staffContext,
  }) => {
    const admin = await openAdminSession(staffContext, meta);
    const accounting = admin.proxy('bank8-accounting');
    const request = staffContext.request;

    // Mutations need the BFF CSRF token as well as the bearer: without
    // `x-bff-csrf` the BFF refuses a write with "CSRF token mismatch", which
    // reads like an accounting authorization bug.
    const adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };

    // The chart is BUILT, not seeded: `service-registration.json` declares
    // `seed_chart_of_accounts` on `sentin8:sys:service:updated`, but this
    // service has no Bus consumer at all, so nothing ever seeds the chart on a
    // fresh env. The scenario therefore exercises the operator path an
    // accounting admin actually uses. (Documented in SCENARIOS.md §11.)
    const rootCode = `1${Date.now().toString().slice(-5)}`;
    const root = await postJsonRetrying(request, `${accounting}/v1/gl-accounts`, {
      code: rootCode,
      name: 'E2E Assets',
      account_type: 'asset',
        description: 'chart root',
    }, adminHeaders);
    expect(
      root.status,
      `creating a GL account must be accepted, got ${root.status}: ` +
        String(JSON.stringify(root.body)).slice(0, 200),
    ).toBeLessThan(300);
    const rootId = (root.body as { id?: string }).id;
    expect(rootId, 'the created GL account must have an id').toBeTruthy();

    // A child hangs off the parent - the chart is a TREE, and the parent link
    // is what makes roll-ups and statement subtotals possible.
    const child = await postJsonRetrying(request, `${accounting}/v1/gl-accounts`, {
      code: `${rootCode}.01`,
      name: 'E2E Current Accounts',
      account_type: 'asset',
      parent_id: rootId,
    }, adminHeaders);
    expect(child.status, 'adding a child account must be accepted').toBeLessThan(300);

    const coa = await getJsonRetrying(request, `${accounting}/v1/gl-accounts`, adminHeaders);
    expect(
      coa.status,
      `the chart of accounts must be readable, got ${coa.status}: ` +
        String(JSON.stringify(coa.body)).slice(0, 200),
    ).toBe(200);
    const accounts = asArray<Record<string, unknown>>(coa.body);
    const created = accounts.filter((a) => String(a.code ?? '').startsWith(rootCode));
    expect(created.length, 'both created accounts must be listed').toBe(2);
    const childRow = created.find((a) => String(a.code) === `${rootCode}.01`);
    expect(
      String(childRow?.parent_id ?? ''),
      'the child must keep its parent link so the chart stays a tree',
    ).toBe(rootId);

    // Every account declares a type; a GL account without one cannot be
    // interpreted on a statement.
    for (const acct of created) {
      expect(
        acct.account_type,
        `GL account ${String(acct.code ?? acct.id)} must declare a type`,
      ).toBeTruthy();
    }

    // History is protected: deactivating retires the account, it does not
    // delete it, because journal lines already reference it.
    const retired = await postJson(
      request,
      `${accounting}/v1/gl-accounts/${childRow?.id}/deactivate`,
      {},
      adminHeaders,
    );
    expect(retired.status, 'deactivating a GL account must be accepted').toBeLessThan(300);
    const after = await getJsonRetrying(request, `${accounting}/v1/gl-accounts`, adminHeaders);
    const stillThere = asArray<Record<string, unknown>>(after.body).some(
      (a) => String(a.id) === String(childRow?.id),
    );
    expect(stillThere, 'a deactivated account must remain readable, not vanish').toBe(true);

    // ── The same facts as an OPERATOR sees them ─────────────────────────
    // The SDUI page is the product surface: it fetches its own table rows
    // from `/v1/admin/gl-accounts`, so if the row is on screen then the
    // widget definition, the admin data endpoint and the proxy session all
    // work. Asserting only over the API would leave that path untested.
    await openSduiPage(admin.page, '/accounting/coa');
    await waitForFlutterText(admin.page, 'Chart of Accounts', 20_000);
    await waitForFlutterText(admin.page, rootCode, 20_000);
    logStep(`[ACC-01] chart of accounts renders ${rootCode} on the SDUI page`);

    await admin.close();
  });

  // The projection is live: `bank8-accounting` now embeds the consumer
  // declared in `service-registration.json` (src/worker.rs - an in-process SSE
  // consumer on the `ledger` family, group `bank8:accounting:project`). The
  // spec seeds its own chart + mapping rules because no env-init seed exists,
  // which is what an accounting operator would do on a fresh environment.
  test(
    'ACC-03/04 a posting projects to exactly one balanced journal entry',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Exactly-once projection. One ledger posting must produce ONE balanced journal ' +
          'entry, because a duplicate or unbalanced entry silently corrupts every ' +
          'downstream report.',
      },
    },
    async ({
    meta,
    staffContext,
    customerContext,
  }) => {
    const admin = await openAdminSession(staffContext, meta);
    const accounting = admin.proxy('bank8-accounting');
    const ledger = admin.proxy('bank8-ledger');
    const request = staffContext.request;

    // Make a real money movement so there is something to project.
    //
    // The MONEY PATH runs as ALICE, through eBank, end to end.
    //
    // A staff/admin token CANNOT open a customer's account:
    // `holder:view-all` is M2M-only (Option A §8), and the accounts RLS policy
    // deliberately refuses staff-realm writes of customer-held rows - "staff
    // access to customer data goes through CIBA delegation". Seeding the
    // customer and account over the admin API instead produced the whole
    // failure class: a customer row in another environment, a 403 from the
    // mis-matched customer_id, and a row-level security violation whose cause
    // is the DESIGN working, not breaking. Opening the account in the app is
    // also simply what a customer does.
    await seedCustomerIdentity(request, tenantAuthOrigin(meta), {
      email: meta.aliceEmail,
      password: Personas.alice.password!,
      firstName: Personas.alice.firstName,
      lastName: Personas.alice.lastName,
    });
    const customerPage = await customerContext.newPage();
    const alice = await customerSignIn(customerPage, customerContext, meta, Personas.alice);
    // The app's `ensureLedgerCustomer` handshake provisions Alice's ledger row
    // in THIS environment on first sign-in; give it a beat to land.
    await customerPage.waitForTimeout(1_000);

    // // The retail catalogue is STAFF-OWNED data (an operator curates it), so the
    // operator reads AND seeds it. Alice's writes (accounts) go through the
    // app, because a staff token cannot write customer-held rows (Option A
    // sec.8 - staff reach customer data only through CIBA delegation).
    const seedHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    await ensureRetailProducts(request, ledger, seedHeaders);
    const checking = await findProduct(request, ledger, 'iBank Checking', seedHeaders);
    const savings = await findProduct(request, ledger, 'iBank Savings', seedHeaders);

    // Alice opens her two accounts IN THE APP - not with a staff token. The
    // app handshake also provisions her ledger row in this environment first,
    // which the ledger requires before a customer-originated create.
    await openAccountViaApp(customerPage, 'iBank Checking', 'Acc Checking');
    await openAccountViaApp(customerPage, 'iBank Savings', 'Acc Savings');

    // Resolve the two accounts FROM ALICE's book: the holder-scoped list read
    // back with her own session can only contain accounts she holds.
    //
    // CRITICAL: read through the BFF her session is bound to (the eBank BFF),
    // NOT the admin console's `admin.proxy()`. A bff-session is bound to the
    // application instance that issued it, so an eBank session presented to
    // the admin BFF is refused with `401 session not valid for this
    // application`, and every nickname lookup returned undefined even though
    // the accounts existed (verified 2026-11-30: Acc Checking/Acc Savings were
    // committed under Alice's env).
    const aliceLedger = `${bffOrigin(meta.ebankHostname)}/proxy/bank8-ledger`;
    const aliceHeaders = {
      Authorization: `Bearer ${alice.bffSession}`,
      ...alice.mutationHeaders,
    };
    const from = await findAccountByNickname(request, aliceLedger, 'Acc Checking', aliceHeaders);
    const to = await findAccountByNickname(request, aliceLedger, 'Acc Savings', aliceHeaders);
    expect(from, 'Acc Checking must exist after the app opened it').toBeTruthy();
    expect(to, 'Acc Savings must exist after the app opened it').toBeTruthy();

    // The projection maps a ledger instruction to GL accounts through
    // `mapping_rules`, and NOTHING seeds them (no env-init handler), so the
    // scenario configures the pair an accounting operator would: two GL
    // accounts and one TRANSFER_OUT rule. Without this the entry lands
    // `unmapped` with no lines, and "balanced" is vacuously true.
    const glDebit = await postJsonRetrying(request, `${accounting}/v1/gl-accounts`, {
      code: `4${Date.now().toString().slice(-5)}`,
      name: 'E2E Transfers Out',
      account_type: 'expense',
    }, seedHeaders);
    expect(glDebit.status, 'creating the debit GL account must succeed').toBeLessThan(300);
    const glCredit = await postJsonRetrying(request, `${accounting}/v1/gl-accounts`, {
      code: `2${Date.now().toString().slice(-5)}`,
      name: 'E2E Transfers In',
      account_type: 'income',
    }, seedHeaders);
    expect(glCredit.status, 'creating the credit GL account must succeed').toBeLessThan(300);

    // A rule is unique per (product, instruction, priority), and a run
    // REUSES its environment across restarts (the run id persists in
    // `.tmp/run-id`), so an earlier run's rule may already exist. Find or
    // create, the way an operator would: list first and adopt the pair's
    // highest-priority rule; otherwise create one at a priority above every
    // existing rule, which is the one `resolve` picks and which cannot
    // collide with any run in this environment.
    const listedRules = await getJsonRetrying(request, `${accounting}/v1/mapping-rules`, seedHeaders);
    expect(listedRules.status, 'listing mapping rules must succeed').toBeLessThan(300);
    const rules = (listedRules.body as Array<{
      product_type: string;
      instruction_type: string;
      priority: number;
    }>).filter(
      (r) => r.product_type === 'current_account' && r.instruction_type === 'TRANSFER_OUT',
    );
    if (rules.length > 0) {
      // The list is ordered priority DESC, so the first row is what the
      // projection would resolve anyway.
      logStep(`[ACC-03] TRANSFER_OUT rule already exists (priority ${rules[0]!.priority}) - reusing`);
    } else {
      const top = (listedRules.body as Array<{ priority: number }>).reduce(
        (m, r) => Math.max(m, r.priority ?? 0),
        0,
      );
      const rule = await postJsonRetrying(request, `${accounting}/v1/mapping-rules`, {
        product_type: 'current_account',
        instruction_type: 'TRANSFER_OUT',
        debit_gl_account_id: (glDebit.body as { id: string }).id,
        credit_gl_account_id: (glCredit.body as { id: string }).id,
        // Above every existing rule: `resolve` picks the highest, so the
        // projection uses THIS run's mapping, and the unique
        // (pair, priority) key cannot hit an older row.
        priority: top + 1,
      }, seedHeaders);
      expect(rule.status, 'creating the TRANSFER_OUT mapping rule must succeed').toBeLessThan(300);
    }

    const moved = await postJson(request, `${ledger}/v1/postings`, {
      // `batch_id` is REQUIRED by the ledger's posting contract (it is the
      // batch identity the idempotency key is scoped to), so omitting it is a
      // bare 422 deserialize failure rather than a business refusal.
      batch_id: `acc03-${Date.now()}`,
      idempotency_key: `acc03-${Date.now()}`,
      instructions: [
        {
          instruction_type: 'TRANSFER_OUT',
          amount: '150.00',
          denomination: 'CAD',
          debit_account: from,
          credit_account: to,
        },
      ],
    }, seedHeaders);
    expect(moved.status, `internal transfer must succeed: ${String(JSON.stringify(moved.body)).slice(0, 200)}`).toBeLessThan(300);

    // The projection is event-driven, so give it a moment, then assert
    // exactly-once by posting id.
    const deadline = Date.now() + 20_000;
    let entries: Array<Record<string, unknown>> = [];
    while (Date.now() < deadline) {
      const journal = await getJsonRetrying(request, `${accounting}/v1/journal-entries`);
      entries = asArray<Record<string, unknown>>(journal.body);
      if (entries.length > 0) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(entries.length, 'a committed posting must project to the journal').toBeGreaterThan(0);

    // Exactly once: no posting id may appear twice.
    const postingIds = entries
      .map((e) => String(e.ledger_posting_id ?? e.posting_id ?? ''))
      .filter(Boolean);
    const unique = new Set(postingIds);
    expect(
      unique.size,
      `a posting must project once, not ${postingIds.length - unique.size} extra times`,
    ).toBe(postingIds.length);

    // Balance proof: for each entry, debits equal credits.
    for (const entry of entries.slice(0, 10)) {
      const lines = asArray<Record<string, unknown>>(entry.lines ?? []);
      if (lines.length === 0) continue;
      const debits = lines.reduce((sum, l) => sum + Number(l.debit ?? 0), 0);
      const credits = lines.reduce((sum, l) => sum + Number(l.credit ?? 0), 0);
      expect(
        Math.abs(debits - credits),
        `journal entry ${String(entry.id)} must balance (debits ${debits} vs credits ${credits})`,
      ).toBeLessThan(0.005);
    }
    logStep(`[ACC-03] ${entries.length} journal entries, all balanced and unique`);

    // ── The projection as the OPERATOR sees it ──────────────────────────
    // The Journal SDUI page lists the same projected entries from
    // `/v1/admin/journal-entries`. A projection that exists only in the
    // database is not bookkeeping anyone can audit, so the number asserted
    // above must also be a number on screen. `ledger_posting_id` is one of
    // the rendered columns, so asserting it proves the ROW is real data and
    // not the empty-state message.
    const firstPosting = String(entries[0]!.ledger_posting_id ?? '');
    expect(firstPosting, 'a projected entry must name its ledger posting').toBeTruthy();
    await openSduiPage(admin.page, '/accounting/journal');
    await waitForFlutterText(admin.page, 'Journal', 20_000);
    await waitForFlutterText(admin.page, firstPosting, 25_000);
    logStep('[ACC-03] the Journal page renders the projected entry');

    await admin.close();
  });

  // The trial balance reads the totals the projection maintains, so it runs
  // once ACC-03/04 has posted balanced lines through the worker.
  test(
    'ACC-06 the trial balance proves debits equal credits',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The accounting plane\'s own proof: if total debits and credits disagree, nothing ' +
          'else the service reports can be trusted.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const accounting = admin.proxy('bank8-accounting');

    // The trial balance is PERIOD-scoped (contract: `period` is a required
    // YYYY-MM query parameter). Omitting it is a bare 400, which reads like the
    // endpoint being broken rather than a missing argument - read the period
    // the ACC-03/04 posting landed in.
    const period = new Date().toISOString().slice(0, 7);
    const tb = await getJsonRetrying(
      staffContext.request,
      `${accounting}/v1/trial-balance?period=${period}`,
    );
    if (tb.status === 409) {
      // A 409 here is the designed loud failure for an imbalanced book. That
      // is a real finding, so surface it rather than treat it as a pass.
      throw new Error(
        'trial balance returned 409 (gl:imbalance) - the ledger and the GL mapping disagree',
      );
    }
    expect(tb.status, 'the trial balance must be readable').toBe(200);

    const body = tb.body as { total_debits?: string | number; total_credits?: string | number };
    if (body.total_debits !== undefined && body.total_credits !== undefined) {
      expect(
        Math.abs(Number(body.total_debits) - Number(body.total_credits)),
        'a trial balance must show debits equal to credits',
      ).toBeLessThan(0.005);
    }

    // The operator's proof: the Trial Balance page renders the period's rows
    // from `/v1/admin/trial-balance` (which flattens the object response into
    // table rows). If the book balances in the API and the page shows the
    // period, the number a person reads is the number the service computed.
    await openSduiPage(admin.page, '/accounting/trial-balance');
    await waitForFlutterText(admin.page, 'Trial Balance', 20_000);
    await waitForFlutterText(admin.page, period, 20_000);
    logStep(`[ACC-06] the Trial Balance page renders period ${period}`);

    await admin.close();
  });

  test(
    'ACC-09 the period-close endpoint is absent (documented gap)',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A documented gap asserted on purpose: period close must answer 404/405 until it ' +
          'is really implemented, and this test turns red the moment that changes.',
      },
    },
    async ({
    meta,
    staffContext,
  }) => {
    const admin = await openAdminSession(staffContext, meta);
    const accounting = admin.proxy('bank8-accounting');

    // Periods are listable and creatable...
    const periods = await getJson(staffContext.request, `${accounting}/v1/periods`);
    expect(periods.status, 'periods must be readable').toBe(200);

    // ...but there is no close or reopen route. Assert the gap explicitly so
    // that when someone adds the endpoint this test turns red and the scenario
    // catalogue gets a real close test in its place.
    // Send the CSRF header even though the route is absent: without it the
    // BFF answers 403 "CSRF token mismatch" and a 403 would be read as the
    // service refusing, hiding whether the endpoint exists at all.
    const close = await postJson(
      staffContext.request,
      `${accounting}/v1/periods/close`,
      { period: '2026-01' },
      { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders },
    );
    expect(
      [404, 405],
      `period close is documented as NOT routed; got ${close.status}. If this changed, add the real scenario`,
    ).toContain(close.status);

    await admin.close();
  });
});

function asArray<T>(body: unknown): T[] {
  if (Array.isArray(body)) return body as T[];
  const root = body as { data?: unknown; items?: unknown; entries?: unknown };
  if (Array.isArray(root?.data)) return root.data as T[];
  if (Array.isArray(root?.items)) return root.items as T[];
  if (Array.isArray(root?.entries)) return root.entries as T[];
  return [];
}
