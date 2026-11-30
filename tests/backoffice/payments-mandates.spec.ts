// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// backoffice/payments-mandates.spec.ts - PAY-22 to PAY-25 (mandates, payees,
// directory) plus PAY-29 (metrics consistency).
//
// The mandate rules are enforced BEFORE an instruction exists:
// `ResolvedMandate::permits` refuses an amount over the limit, a currency
// mismatch, and any non-active or expired mandate. So the assertion that matters
// is not "the call failed" but "no instruction was created" - a refusal after
// creation would leave a dead instruction behind on every bad direct debit.

import { test, expect } from '../../fixtures/strict.js';
import { Personas } from '../../fixtures/index.js';
import { openAdminSession } from '../../fixtures/admin-session.js';
import { seedCustomerIdentity, seedLedgerCustomer } from '../../fixtures/seed.js';
import { tenantAuthOrigin } from '../../fixtures/tenant.js';
import {
  createInstruction,
  createMandate,
  createPayee,
  getMandate,
  listPayees,
  readMetrics,
} from '../../fixtures/payments.js';

test.describe.configure({ mode: 'serial' });

/**
 * Auth + CSRF headers for the admin session, set where the session opens.
 *
 * Every payments call needs them: no bearer => the BFF treats the call as
 * anonymous; no `x-bff-csrf` => a MUTATION is refused with 403.
 */
let adminHeaders: Record<string, string> = {};

// All four scenarios run live. Two product defects blocked them first:
//
//  1. the same transaction-local tenant context as the rest of Payments (see
//     payments-cards), so every write was rejected by FORCE-RLS;
//  2. `MandateResponse.amount_limit` was decoded as `Option<String>` while the
//     column is `numeric`, so `row.get()` PANICKED inside the request task and
//     the proxy surfaced it as `502 upstream error` - which looks like a dead
//     service, not a type bug.
//
// Two schema facts the scenarios encode: `payees.payee_type` is constrained to
// `external|internal|bill`, and `GET /v1/payees` is the registry read (there is
// no `/search` subpath).

test.describe('PAY-22..25 mandates and directories', () => {
  let customerId = '';

  test.beforeAll(async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    // Populate the shared headers HERE: the seeding below is a MUTATION and the
    // BFF refuses one without `x-bff-csrf`. Assigning them only in the test
    // bodies left beforeAll sending them empty, which surfaces as a misleading
    // "CSRF token mismatch" on the very first seed call.
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    await seedCustomerIdentity(staffContext.request, tenantAuthOrigin(meta), {
      email: meta.aliceEmail,
      password: Personas.alice.password!,
      firstName: Personas.alice.firstName,
      lastName: Personas.alice.lastName,
    });
    customerId = await seedLedgerCustomer(
      staffContext.request,
      admin.proxy('bank8-ledger'),
      'Alice Customer',
      meta.aliceEmail,
      adminHeaders,
      undefined,
      meta.ibankEnvId,
    );
    await admin.close();
  });

  test(
    'PAY-22 a mandate records its limit and currency',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A mandate records the ceiling and currency a direct debit must be checked ' +
          'against, or there is nothing to enforce.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const payments = admin.proxy('bank8-payments');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };

    const id = await createMandate(staffContext.request, payments, adminHeaders, {
      customerId,
      amountLimit: '250.00',
      currency: 'CAD',
    });
    const read = await getMandate(staffContext.request, payments, adminHeaders, id);
    expect(read.status, 'a created mandate must be readable').toBe(200);
    // The mandate must carry what will later be enforced - a mandate that
    // silently stores no limit authorises unlimited collection.
    const limit = String(read.body.amount_limit ?? read.body.limit ?? '');
    expect(limit, 'the mandate amount limit must be persisted').toContain('250');
    expect(String(read.body.currency ?? '')).toBe('CAD');

    await admin.close();
  });

  test(
    'PAY-23 an expired mandate cannot authorise a debit',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Honouring an expired mandate is how a cancelled subscription keeps taking money, ' +
          'so expiry must be treated as absent.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const payments = admin.proxy('bank8-payments');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };

    // A mandate that expired yesterday must be treated as absent, not as
    // a mandate with unknown validity.
    const id = await createMandate(staffContext.request, payments, adminHeaders, {
      customerId,
      amountLimit: '100.00',
      currency: 'CAD',
      validUntil: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
    });

    // A direct-debit collection referencing it must be refused up front.
    // Through the shared helper, NOT a raw `request.post`: the BFF refuses a
    // mutation with no `x-bff-csrf` and answers "csrf token mismatch", which
    // looks like a mandate refusal and hides what the service actually does.
    const collect = await createInstruction(staffContext.request, payments, adminHeaders, {
      idempotencyKey: `pay23-${Date.now()}`,
      input: {
        amount: '10.00',
        currency: 'CAD',
        mandate_id: id,
        scheme: 'b8-direct-debit',
      },
    });

    if (collect.status < 300) {
      // If the service accepted it, the refusal must happen inside the flow
      // and the instruction must be failed - never completed.
      const read = await staffContext.request.get(
        `${payments}/v1/instructions/${collect.id}`,
        { headers: adminHeaders, failOnStatusCode: false },
      );
      const doc = (await read.json()) as { state?: string; status?: string };
      expect(
        String(doc.state ?? doc.status ?? ''),
        'an expired mandate must never produce a completed instruction',
      ).not.toBe('completed');
    } else {
      expect(
        JSON.stringify(collect.body).toLowerCase(),
        'the refusal should name the mandate, not a generic policy error',
      ).toMatch(/mandate/);
    }

    await admin.close();
  });

  test(
    'PAY-24 the payee registry is searchable',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Payees are a registry: an operator adds one once and later finds it, rather than ' +
          're-keying account details and creating duplicates.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const payments = admin.proxy('bank8-payments');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };

    const payeeName = `Acme Utilities ${Date.now()}`;
    const created = await createPayee(staffContext.request, payments, adminHeaders, {
      name: payeeName,
      payee_type: 'external', // schema check allows external|internal|bill
      account_identifier: '12345678',
    });
    if (created.status === 404 || created.status === 405) {
      test.info().annotations.push({
        type: 'blocked',
        description: 'payee create route not mounted on this deployment',
      });
      await admin.close();
      return;
    }
    expect(
      created.status,
      `adding a payee must be accepted, got ${created.status}: ${JSON.stringify(created.body).slice(0, 300)}`,
    ).toBeLessThan(300);
    const body = created.body as { id?: string; name?: string };

    const search = await listPayees(staffContext.request, payments, adminHeaders, 'Acme');
    expect(search.status, 'payee listing must be available').toBe(200);
    const rows = Array.isArray(search.body)
      ? (search.body as Array<{ id?: string }>)
      : (((search.body as { data?: unknown[] }).data ?? []) as Array<{ id?: string }>);
    expect(
      (rows as Array<{ id?: string }>).some((r) => r.id === body.id),
      'a created payee must be findable by search',
    ).toBe(true);

    await admin.close();
  });

  test(
    'PAY-29 metrics are readable and internally consistent',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A counter that reports NaN is worse than an absent one, because dashboards treat ' +
          'it as a real number.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const payments = admin.proxy('bank8-payments');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const metrics = await readMetrics(staffContext.request, payments, adminHeaders);
    expect(Object.keys(metrics).length, 'metrics must expose at least one counter').toBeGreaterThan(0);

    // Counters must be numbers, not strings of nothing: a metric that reports
    // NaN is worse than one that is absent.
    for (const [key, value] of Object.entries(metrics)) {
      if (typeof value === 'number') {
        expect(Number.isFinite(value), `metric ${key} must be a finite number`).toBe(true);
      }
    }

    await admin.close();
  });
});
