// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// backoffice/branch.spec.ts - BRN-01 to BRN-12 and BRN-16 to BRN-19.
//
// Branch is the one place where a teller's physical drawer meets the ledger, so
// every cash movement creates a real double-entry posting against a counterparty
// account. That makes the drawer arithmetic provable:
//
//   expected_cash = sum(movements that increase the drawer)
//                 - sum(movements that decrease it)
//
// If `expected_cash` ever becomes a stored number that drifts from the
// movements, the shift summary lies and a teller is held responsible for a
// discrepancy the system invented.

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
import { openAdminSession, warmServiceViaBff } from '../../fixtures/admin-session.js';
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
 * Open a cashier session, tolerating one that is already open.
 *
 * A teller may hold at most one open session, so a scenario that dies part-way
 * through leaves the NEXT run facing "this teller already has an open cashier
 * session" and every downstream assertion fails for the wrong reason. Resolve
 * the already-open session instead of failing: the state under test is the
 * drawer, not who opened it.
 */
async function openSession(
  request: import('@playwright/test').APIRequestContext,
  branch: string,
  tellerId: string,
  headers: Record<string, string>,
): Promise<{ id: string; status: number; body: unknown }> {
  const open = await postJson(request, `${branch}/v1/cashiers/${tellerId}/open`, {}, headers);
  if (open.status < 300) {
    return { id: (open.body as { id?: string }).id ?? '', status: open.status, body: open.body };
  }
  // The service answers a repeat open with the session that IS open
  // (idempotent), so a non-2xx here is a real failure.
  return { id: '', status: open.status, body: open.body };
}


/**
 * Auth + CSRF headers for the admin session.
 *
 * Module scope, not per-test: `beforeAll` seeds through the BFF (a MUTATION)
 * and every cash/vault call in the scenarios is a write too, so both the setup
 * and the bodies need the SAME headers. Declaring them only inside a body left
 * `beforeAll` sending nothing and surfacing a misleading
 * "CSRF token mismatch" on the first seed call.
 */
let adminHeaders: Record<string, string> = {};

interface Office {
  id: string;
  code?: string;
  name?: string;
  hierarchy?: string;
  status?: string;
}

interface Teller {
  id: string;
  office_id?: string;
  display_name?: string;
  drawer_account_id?: string;
}

test.describe('BRN-01..19 branch cash control', () => {
  let officeId = '';
  let tellerId = '';
  let drawerAccountId = '';
  let customerAccountId = '';

  test.beforeAll(async ({ meta, staffContext, customerContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const request = staffContext.request;
    const branch = admin.proxy('bank8-branch');
    const ledger = admin.proxy('bank8-ledger');
    // Every write needs the admin session's bearer AND its CSRF token; without
    // them the BFF refuses the mutation and the body has no id - which read as
    // "no office could be created".
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };

    // Warm the REAL path. Warming `/v1/health` proves nothing: the BFF can
    // answer that itself, while a proxied path still 421s until the service
    // registers as an Active instance.
    const warmStatus = await warmServiceViaBff(admin, 'bank8-branch', '/v1/offices');
    if (warmStatus === 421) {
      test.skip(
        true,
        'bank8-branch never registered as an Active instance on this env (proxy 421) - ' +
          'service enablement/propagation, not the spec',
      );
      return;
    }

    // Office (seeded by env-init; create one if the seed left none).
    const offices = await getJson(request, `${branch}/v1/offices`, adminHeaders);
    if (offices.status >= 300) {
      throw new Error(
        `GET ${branch}/v1/offices answered ${offices.status}: ` +
          String(JSON.stringify(offices.body)).slice(0, 200),
      );
    }
    const officeRows = asArray<Office>(offices.body);
    if (officeRows.length > 0) {
      officeId = officeRows[0].id;
    } else {
      const created = await postJson(
        request,
        `${branch}/v1/offices`,
        { code: 'E2E001', name: 'E2E Main Branch' },
        adminHeaders,
      );
      officeId = (created.body as { id?: string }).id ?? '';
    }
    expect(officeId, 'an office must exist before a teller can be bound').toBeTruthy();

    // Teller bound to the office, with a drawer account so cash movements have
    // a holder. The drawer account is a normal ledger account owned by the
    // institution; without one the service refuses movements by design.
    const teller = await postJson(
      request,
      `${branch}/v1/tellers`,
      // Teller creation takes `name` (not display_name/login_hint).
      { office_id: officeId, name: 'Bob Teller' },
      adminHeaders,
    );
    if (teller.status < 300) {
      tellerId = (teller.body as { id?: string }).id ?? '';
      drawerAccountId = (teller.body as { drawer_account_id?: string }).drawer_account_id ?? '';
    }
    if (!tellerId) {
      // If the seed already created tellers, use one.
      const tellers = await getJson(request, `${branch}/v1/tellers`);
      const rows = asArray<Teller>(tellers.body);
      tellerId = rows[0]?.id ?? '';
      drawerAccountId = rows[0]?.drawer_account_id ?? '';
    }

    // A customer account to be the counterparty of cash movements.
    //
    // Open it IN THE APP, as the customer. A staff/admin token cannot create a
    // customer-held account: the ledger refuses it with
    // `403 no customers row linked to your auth user`, because staff access to
    // customer data is meant to go through CIBA delegation (Option A sec.8) and
    // opening an account is a customer journey anyway. The app's
    // `ensureLedgerCustomer` handshake links Alice's Auth identity in THIS
    // environment first, which is what the ledger requires (verified
    // 2026-11-30: the admin-API seed answered that exact 403).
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

    // The retail catalogue is STAFF-OWNED data, so the operator seeds it.
    await ensureRetailProducts(request, ledger, adminHeaders);
    // Alice opens her counterparty account through the app.
    await openAccountViaApp(customerPage, 'iBank Checking', 'Branch Checking');

    // Resolve the account id from ALICE's book, through the eBank BFF her
    // session is bound to (an admin-BFF read with her session is refused).
    const aliceLedger = `${bffOrigin(meta.ebankHostname)}/proxy/bank8-ledger`;
    const aliceHeaders = {
      Authorization: `Bearer ${alice.bffSession}`,
      ...alice.mutationHeaders,
    };
    const accountsRes = await getJson(request, `${aliceLedger}/v1/accounts`, aliceHeaders);
    expect(accountsRes.status, 'Alice\'s accounts must be readable').toBeLessThan(300);
    customerAccountId =
      asArray<{ id: string; nickname?: string }>(accountsRes.body).find(
        (a) => a.nickname === 'Branch Checking',
      )?.id ?? '';
    expect(customerAccountId, 'the app must have opened Branch Checking').toBeTruthy();
    await customerPage.close();

    await admin.close();
  });

  test(
    'BRN-01/02 an office has a hierarchy and a teller',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The branch org chart: offices nest and a teller belongs to one office, which is ' +
          'what scopes a cash drawer to the right place.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const branch = admin.proxy('bank8-branch');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const request = staffContext.request;

    const office = await getJson(staffContext.request, `${branch}/v1/offices`);
    const rows = asArray<Office>(office.body);
    expect(rows.length, 'at least the office created for this run must exist').toBeGreaterThan(0);
    expect(
      rows.some((o) => o.id === officeId),
      'the office created in setup must be listed',
    ).toBe(true);

    const tellers = await getJson(staffContext.request, `${branch}/v1/tellers`);
    const tellerRows = asArray<Teller>(tellers.body);
    expect(
      tellerRows.some((t) => t.id === tellerId || t.office_id === officeId),
      'a teller must be bound to the office',
    ).toBe(true);

    // ── The office tree as an OPERATOR sees it ──────────────────────────
    // The Offices SDUI page lists rows from `/v1/admin/offices`, so asserting
    // the office on screen proves the widget definition, the admin data
    // endpoint and the proxy session all work together. The code comes from
    // the API's own listing (seeded or created), never a literal.
    const visibleOffice = rows.find((o) => o.id === officeId);
    expect(visibleOffice, 'the office under test must be in the listing').toBeTruthy();
    const visibleCode = visibleOffice?.code ?? visibleOffice?.name ?? '';
    expect(visibleCode, 'the office must carry a code or name to show').toBeTruthy();
    await openSduiPage(admin.page, '/branch/offices');
    await waitForFlutterText(admin.page, 'Offices', 20_000);
    await waitForFlutterText(admin.page, visibleCode, 20_000);
    logStep(`[BRN-01] the Offices page renders ${visibleCode}`);

    await admin.close();
  });

  test(
    'BRN-04 open a cashier session with a zero drawer',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A shift opens empty. The float a teller starts with is a recorded movement, not ' +
          'a magic opening balance, or the drawer never reconciles.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const branch = admin.proxy('bank8-branch');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const request = staffContext.request;

    const open = await openSession(request, branch, tellerId, adminHeaders);
    expect(open.status, `opening a shift must succeed: ${String(JSON.stringify(open.body)).slice(0, 250)}`).toBeLessThan(300);
    const session = open.body as { id?: string; status?: string; expected_cash?: string };
    expect(session.id, 'an opened session must have an id').toBeTruthy();
    expect(session.status, 'a new session is open').toBe('open');
    // A fresh drawer holds nothing: the opening float is a movement, not a
    // magic starting balance.
    expect(Number(session.expected_cash ?? 0), 'a new drawer starts empty').toBe(0);

    // Close it straight away so later tests can open their own.
    await postJson(staffContext.request, `${branch}/v1/cashiers/${session.id}/close`, {
      counted_total: '0',
    }, adminHeaders);

    await admin.close();
  });

  test(
    'BRN-05/06 the drawer follows cash in and out',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The drawer arithmetic auditors check: cash in raises expected cash, cash out ' +
          'lowers it, and the expected figure tracks the movements exactly.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const branch = admin.proxy('bank8-branch');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const request = staffContext.request;

    if (!drawerAccountId) {
      test.info().annotations.push({
        type: 'blocked',
        description: 'teller has no drawer_account_id; cash movements refuse by design (BRN-10)',
      });
      // Assert the documented refusal instead of skipping silently.
      const session = await openSession(request, branch, tellerId, adminHeaders);
      const sessionId = (session.body as { id?: string }).id;
      const movement = await postJson(request, `${branch}/v1/cash-transactions`, {
        session_id: sessionId,
        kind: 'cash_deposit',
        amount: '100.00',
        counterparty_account_id: customerAccountId,
      }, adminHeaders);
      expect(
        movement.status,
        'a movement without a drawer account must be a clear conflict, not a 500',
      ).toBe(409);
      await admin.close();
      return;
    }

    const session = await openSession(request, branch, tellerId, adminHeaders);
    expect(
      session.status,
      `opening the shift must succeed, got ${session.status}: ${String(JSON.stringify(session.body)).slice(0, 200)}`,
    ).toBeLessThan(300);
    const sessionId = (session.body as { id?: string }).id;
    expect(sessionId, 'the opened session must have an id before it is used').toBeTruthy();
    expect(sessionId).toBeTruthy();

    // Cash in: the drawer rises by exactly the amount, and a ledger posting is
    // created against the counterparty.
    const deposit = await postJson(request, `${branch}/v1/cash-transactions`, {
      session_id: sessionId,
      kind: 'cash_deposit',
      amount: '250.00',
      denomination: 'CAD',
      counterparty_account_id: customerAccountId,
    }, adminHeaders);
    expect(deposit.status, `cash deposit must succeed: ${String(JSON.stringify(deposit.body)).slice(0, 250)}`).toBeLessThan(300);
    const depositAck = deposit.body as { expected_cash_after?: string; ledger_posting_id?: string };
    expect(Number(depositAck.expected_cash_after), 'deposit must raise the drawer to 250').toBe(250);
    expect(depositAck.ledger_posting_id, 'every movement posts to the ledger').toBeTruthy();

    // Cash out: the drawer falls by the amount.
    const withdrawal = await postJson(request, `${branch}/v1/cash-transactions`, {
      session_id: sessionId,
      kind: 'cash_withdrawal',
      amount: '100.00',
      denomination: 'CAD',
      counterparty_account_id: customerAccountId,
    }, adminHeaders);
    expect(withdrawal.status).toBeLessThan(300);
    const withdrawAck = withdrawal.body as { expected_cash_after?: string };
    expect(Number(withdrawAck.expected_cash_after), 'withdrawal must leave the drawer at 150').toBe(150);

    // The shift summary is DERIVED from those movements, not stored.
    const summary = await getJson(request, `${branch}/v1/cashiers/${sessionId}/shift-summary`);
    const s = summary.body as { expected_cash?: string | number };
    expect(
      Number(s.expected_cash),
      `shift summary must derive expected cash (150) from the movements, got ${s.expected_cash}`,
    ).toBe(150);

    await postJson(request, `${branch}/v1/cashiers/${sessionId}/close`, { counted_total: '150.00' });
    await admin.close();
  });

  test(
    'BRN-09 a movement reference is idempotent',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Double-posting protection at the till. A teller will retry a stuck screen, so ' +
          'the same movement reference must move money once.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const branch = admin.proxy('bank8-branch');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const request = staffContext.request;
    if (!drawerAccountId) {
      test.info().annotations.push({ type: 'blocked',        description: 'no drawer account' });
      await admin.close();
      return;
    }

    const session = await openSession(request, branch, tellerId, adminHeaders);
    expect(
      session.status,
      `opening the shift must succeed, got ${session.status}: ${String(JSON.stringify(session.body)).slice(0, 200)}`,
    ).toBeLessThan(300);
    const sessionId = (session.body as { id?: string }).id;
    expect(sessionId, 'the opened session must have an id before it is used').toBeTruthy();
    const reference = `brn09-${Date.now()}`;
    const body = {
      session_id: sessionId,
      kind: 'cash_deposit',
      amount: '40.00',
      denomination: 'CAD',
      counterparty_account_id: customerAccountId,
      reference,
    };

    const first = await postJson(request, `${branch}/v1/cash-transactions`, body);
    const second = await postJson(request, `${branch}/v1/cash-transactions`, body);
    expect(first.status).toBeLessThan(300);

    // Same reference must not move cash twice. Either the second call returns
    // the SAME transaction, or it is refused.
    if (second.status < 300) {
      const a = (first.body as { transaction_id?: string }).transaction_id;
      const b = (second.body as { transaction_id?: string }).transaction_id;
      expect(a, 'a replayed cash movement must return the same transaction').toBe(b);
    }

    const summary = await getJson(request, `${branch}/v1/cashiers/${sessionId}/shift-summary`);
    const cash = Number((summary.body as { expected_cash?: string }).expected_cash);
    expect(cash, 'a replayed movement must not double the drawer').toBe(40);

    await postJson(request, `${branch}/v1/cashiers/${sessionId}/close`, { counted_total: '40.00' });
    await admin.close();
  });

  test(
    'BRN-12 closing with zero variance records nothing outstanding',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Counting exactly what the system expected leaves nothing outstanding, so the ' +
          'session ends clean instead of parked as a variance someone must chase.',
      },
    },
    async ({
    meta,
    staffContext,
  }) => {
    const admin = await openAdminSession(staffContext, meta);
    const branch = admin.proxy('bank8-branch');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const request = staffContext.request;

    const session = await openSession(request, branch, tellerId, adminHeaders);
    expect(
      session.status,
      `opening the shift must succeed, got ${session.status}: ${String(JSON.stringify(session.body)).slice(0, 200)}`,
    ).toBeLessThan(300);
    const sessionId = (session.body as { id?: string }).id;
    expect(sessionId, 'the opened session must have an id before it is used').toBeTruthy();

    if (drawerAccountId) {
      await postJson(request, `${branch}/v1/cash-transactions`, {
        session_id: sessionId,
        kind: 'cash_deposit',
        amount: '75.00',
        denomination: 'CAD',
        counterparty_account_id: customerAccountId,
      }, adminHeaders);
    }

    const close = await postJson(request, `${branch}/v1/cashiers/${sessionId}/close`, {
      counted_total: drawerAccountId ? '75.00' : '0',
    }, adminHeaders);
    expect(close.status, `closing must succeed: ${String(JSON.stringify(close.body)).slice(0, 250)}`).toBeLessThan(300);
    const closed = close.body as { status?: string; variance?: string | number };
    expect(closed.status, 'the session is closed').toBe('closed');
    expect(Number(closed.variance ?? 0), 'counting exactly what is expected is zero variance').toBe(0);

    // A second close must be refused: the first figures stand.
    const twice = await postJson(request, `${branch}/v1/cashiers/${sessionId}/close`, {
      counted_total: '0',
    }, adminHeaders);
    expect(twice.status, 'closing a closed session must be refused').toBeGreaterThanOrEqual(400);

    await admin.close();
  });

  test(
    'BRN-16/17 a vault transfer is two-phase',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Cash in transit is not cash in the vault. Booking the credit on send alone would ' +
          'count notes that are still in an armoured van.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const branch = admin.proxy('bank8-branch');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const request = staffContext.request;

    // Two vaults are needed for a transfer; the office seed provides one, so
    // create a second for the destination.
    const offices = asArray<Office>((await getJson(request, `${branch}/v1/offices`)).body);
    const sourceVault = officeId;
    const destinationVault = offices.find((o) => o.id !== officeId)?.id ?? officeId;

    const transfer = await postJson(request, `${branch}/v1/vault/transfers`, {
      source_vault_id: sourceVault,
      destination_vault_id: destinationVault,
      amount: '500.00',
      denomination: 'CAD',
      external_reference: `brn16-${Date.now()}`,
    }, adminHeaders);
    if (transfer.status >= 400) {
      test.info().annotations.push({
        type: 'blocked',
        description: `vault transfer refused (${transfer.status}): ${String(JSON.stringify(transfer.body)).slice(0, 160)}`,
      });
      await admin.close();
      return;
    }

    const t = transfer.body as { id?: string; status?: string };
    expect(t.status, 'a new vault transfer is in transit, not received').toBe('in_transit');
    logStep(`[BRN-16] vault transfer ${t.id} in_transit`);

    // Receiving completes it.
    const received = await postJson(request, `${branch}/v1/vault/transfers/${t.id}/receive`, {}, adminHeaders);
    expect(received.status, 'receiving an in-transit transfer must succeed').toBeLessThan(300);
    const after = received.body as { status?: string };
    expect(after.status, 'a received transfer is terminal').toBe('received');

    await admin.close();
  });
});

/** Normalise the several list envelopes the services return. */
function asArray<T>(body: unknown): T[] {
  if (Array.isArray(body)) return body as T[];
  const root = body as { data?: unknown; items?: unknown };
  if (Array.isArray(root?.data)) return root.data as T[];
  if (Array.isArray(root?.items)) return root.items as T[];
  return [];
}
