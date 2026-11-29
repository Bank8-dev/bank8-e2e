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
  seedCustomerIdentity,
  seedLedgerCustomer,
} from '../../fixtures/seed.js';
import { tenantAuthOrigin } from '../../fixtures/tenant.js';
import { getJson, postJson } from '../../fixtures/api.js';

test.describe.configure({ mode: 'serial' });

test.describe('ACC-01..09 accounting', () => {
  test('ACC-01 the chart of accounts is a tree and protects history', async ({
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
    const root = await postJson(request, `${accounting}/v1/gl-accounts`, {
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
    const child = await postJson(request, `${accounting}/v1/gl-accounts`, {
      code: `${rootCode}.01`,
      name: 'E2E Current Accounts',
      account_type: 'asset',
      parent_id: rootId,
    }, adminHeaders);
    expect(child.status, 'adding a child account must be accepted').toBeLessThan(300);

    const coa = await getJson(request, `${accounting}/v1/gl-accounts`, adminHeaders);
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
    const after = await getJson(request, `${accounting}/v1/gl-accounts`, adminHeaders);
    const stillThere = asArray<Record<string, unknown>>(after.body).some(
      (a) => String(a.id) === String(childRow?.id),
    );
    expect(stillThere, 'a deactivated account must remain readable, not vanish').toBe(true);

    await admin.close();
  });

  // BLOCKED at the service: `bank8-accounting` declares
  // `project_journal_entry` on `bank8:ledger:posting:created` and
  // `seed_chart_of_accounts` on `sentin8:sys:service:updated` in
  // `service-registration.json`, but the crate contains NO Bus consumer at all
  // (`src/` has no subscribe/consume path and no such action handler), and no
  // consumer group is registered in Bus. So a committed ledger posting is
  // accepted and then never projects: the journal, trial balance and the
  // statements stay empty no matter how long a client waits. This is a product
  // gap, not a timing one - the scenario is executable once the projector
  // exists.
  test.fixme('ACC-03/04 a posting projects to exactly one balanced journal entry', async ({
    meta,
    staffContext,
  }) => {
    const admin = await openAdminSession(staffContext, meta);
    const accounting = admin.proxy('bank8-accounting');
    const ledger = admin.proxy('bank8-ledger');
    const request = staffContext.request;

    // Make a real money movement so there is something to project.
    await seedCustomerIdentity(request, tenantAuthOrigin(meta), {
      email: meta.aliceEmail,
      password: Personas.alice.password!,
      firstName: Personas.alice.firstName,
      lastName: Personas.alice.lastName,
    });
    // Every seed call is a BFF MUTATION, so it needs the CSRF header too.
    const seedHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const customerId = await seedLedgerCustomer(
      request, ledger, 'Alice Customer', meta.aliceEmail, seedHeaders,
    );
    await ensureRetailProducts(request, ledger, seedHeaders);
    const checking = await findProduct(request, ledger, 'iBank Checking', seedHeaders);
    const savings = await findProduct(request, ledger, 'iBank Savings', seedHeaders);
    const from = await openAccount(request, ledger, customerId, checking.id, 'Acc Checking', seedHeaders);
    const to = await openAccount(request, ledger, customerId, savings.id, 'Acc Savings', seedHeaders);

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
      const journal = await getJson(request, `${accounting}/v1/journal-entries`);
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

    await admin.close();
  });

  // BLOCKED at the service: `bank8-accounting` declares
  // `project_journal_entry` on `bank8:ledger:posting:created` and
  // `seed_chart_of_accounts` on `sentin8:sys:service:updated` in
  // `service-registration.json`, but the crate contains NO Bus consumer at all
  // (`src/` has no subscribe/consume path and no such action handler), and no
  // consumer group is registered in Bus. So a committed ledger posting is
  // accepted and then never projects: the journal, trial balance and the
  // statements stay empty no matter how long a client waits. This is a product
  // gap, not a timing one - the scenario is executable once the projector
  // exists.
  test.fixme('ACC-06 the trial balance proves debits equal credits', async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const accounting = admin.proxy('bank8-accounting');

    const tb = await getJson(staffContext.request, `${accounting}/v1/trial-balance`);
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

    await admin.close();
  });

  test('ACC-09 the period-close endpoint is absent (documented gap)', async ({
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
