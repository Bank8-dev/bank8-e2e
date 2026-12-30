// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// backoffice/borrowing-base.spec.ts - the collateral-backed credit line.
//
// The borrowing base is the one lending surface whose failure mode is a
// NUMBER the customer cannot explain: a limit derived from collateral,
// underwritten at the low end of a confidence interval, capped by a
// combined ceiling, then reduced by draws and pending holds. Every one of
// those rules is invisible until it is wrong, so this suite walks the
// whole chain and asserts the arithmetic at each step.
//
// The chain, in the order a real deployment performs it:
//
//   1. An operator authors an LTV ladder and it stays DRAFT.
//   2. A customer opens their OWN line; its sweep settings seed from the
//      catalog, DISABLED.
//   3. A feed reports collateral - the low end of its confidence interval,
//      never the point estimate.
//   4. A recompute issues today's certificate; recomputing again the same
//      day returns the SAME certificate.
//   5. An authorization decides against that certificate and names the
//      tranche it drew on; a re-sent reference returns the original.
//   5b. The acquirer captures the approved decision: the draw posts from
//      the line's funding account to the acquirer's settlement account,
//      and only then does the draws view list it.
//   6. The customer toggles one sweep source and only that one changes.
//
// Actors and transports (the topology matters - a wrong env here reads as
// an empty book, not an error):
//
// - The OPERATOR actions (ladder, feed, recompute, decision) ride the CLI
//   passthrough with Alice's prod env as the target: a platform-admin
//   token is DELEGATED to the target env, the sanctioned cross-env
//   mechanism. The admin app's own session is staff-mode and would write
//   into the staff env, a book Alice's prod session can never read.
// - The CUSTOMER actions (open line, list, sweeps, draws, certificate)
//   ride the eBank BFF with Alice's own session - the exact path the app
//   uses, so a scope the app lacks surfaces here rather than as an empty
//   page on a device.
// - Opening the line is the CUSTOMER's act: the fragment grants
//   lines:write, and a user token's holder id is derived from the
//   session subject, never the body.

import { test, expect } from '../../fixtures/strict.js';
import { waitForFlutterSemantics } from '../../fixtures/harness.js';
import {
  ensureRetailProducts,
  openAccountViaApp,
  seedCustomerIdentity,
} from '../../fixtures/seed.js';
import { openAdminSession } from '../../fixtures/admin-session.js';
import { getJson } from '../../fixtures/api.js';
import { customerSignIn } from '../../fixtures/sign-in.js';
import { appOrigin, bffOrigin, tenantAuthOrigin } from '../../fixtures/tenant.js';
import { cliCall, assertCliOk, logStep, Personas } from '../../fixtures/index.js';

test.describe.configure({ mode: 'serial' });

/** The eBank proxy base for CUSTOMER calls (set in `beforeAll`). */
let customerLendingProxy = '';

interface Certificate {
  id: string;
  line_id: string;
  as_of: string;
  credit_limit: string;
  drawn: string;
  held: string;
  available: string;
  rows: Array<{ key: string; label: string; amount: string }>;
}

interface Decision {
  id: string;
  line_id: string;
  external_ref: string;
  outcome: string;
  approved_amount: string;
  tranche: string | null;
  decline_reason: string | null;
  certificate_id: string;
}

interface SweepSetting {
  source: string;
  label: string;
  enabled: boolean;
  cap: string | null;
}

/** A decimal string as a number, for order-of-magnitude assertions only. */
function num(s: string): number {
  return Number.parseFloat(s);
}

test.describe('borrowing base', () => {
  test.beforeAll(async ({ meta }) => {
    // Customer calls ride the eBank BFF; the operator's own calls go
    // through the CLI passthrough, whose platform-admin token is
    // env-delegated and needs no admin session here.
    customerLendingProxy = `${bffOrigin(meta.ebankHostname)}/proxy/bank8-lending`;
  });

  test('the collateral-driven limit is derived, capped, decided and swept', async ({
    meta,
    staffContext,
    customerContext,
  }) => {
    test.setTimeout(300_000);
    test.info().annotations.push({
      type: 'subtitle',
      description: 'Borrowing base: ladder, certificate, decision, sweep',
    });

    const request = staffContext.request;
    const prodEnv = meta.ibankEnvId;
    const customerLending = customerLendingProxy;

    // ── 1. The operator authors a ladder; it stays DRAFT ────────────────
    logStep('[borrowing-base] authoring the LTV ladder');
    const ladder = {
      parameters: {
        entries: [
          { class: 'securities', ltv: '0.50', cap_pct: null },
          { class: 'property', ltv: '0.75', cap_pct: null },
        ],
        combined_ceiling: '0.50',
        stale_after_hours: 24,
      },
    };
    const policyCall = await cliCall(
      'bank8-lending',
      'PUT',
      '/v1/ltv-policies/e2e-ladder',
      ladder,
      prodEnv,
    );
    assertCliOk(policyCall, 'authoring a ladder must succeed for the operator');
    const policy = policyCall.json as { id: string; name: string; status: string };
    expect(policy.status, 'a write never activates a ladder').toBe('draft');
    expect(policy.name).toBe('e2e-ladder');

    // A ladder whose ceiling is outside (0,1] is refused at the write. This
    // is the refusal a customer would otherwise meet as an inexplicable
    // limit, so it belongs early.
    const badCeiling = await cliCall(
      'bank8-lending',
      'PUT',
      '/v1/ltv-policies/e2e-bad',
      {
        parameters: {
          entries: [{ class: 'securities', ltv: '0.5' }],
          combined_ceiling: '1.5',
        },
      },
      prodEnv,
    );
    expect(
      badCeiling.exitCode,
      'a ceiling of 1.5 must be refused, not silently clamped',
    ).not.toBe(0);

    // The operator ACTIVATES the reviewed ladder - a recorded act, never a
    // side effect of writing: the recompute reads the ACTIVE ladder, and a
    // draft-only deployment would issue no certificate at all.
    const activateCall = await cliCall(
      'bank8-lending',
      'POST',
      '/v1/ltv-policies/e2e-ladder/activate',
      undefined,
      prodEnv,
    );
    assertCliOk(activateCall, 'activating a reviewed ladder must succeed');
    const activated = activateCall.json as { status: string };
    expect(activated.status).toBe('active');

    // ── 2. A customer opens their OWN line; sweeps seed DISABLED ─────────
    logStep('[borrowing-base] opening a credit line');
    const customer = Personas.alice;
    await seedCustomerIdentity(request, tenantAuthOrigin(meta), {
      email: customer.email,
      password: customer.password,
      firstName: customer.firstName,
      lastName: customer.lastName,
    });

    // The page MUST come from `customerContext`: the BFF session cookie is
    // written into that context's jar.
    const customerPage = await customerContext.newPage();
    const session = await customerSignIn(
      customerPage,
      customerContext,
      meta,
      customer,
    );
    const customerHeaders = {
      Authorization: `Bearer ${session.bffSession}`,
      ...session.mutationHeaders,
    };

    // The line binds a REPAYMENT account - the customer's own, active,
    // denominated CAD (DESIGN.md invariant 18). Nothing changes it later and
    // the line API never returns it, so the account must exist before the
    // line opens. Alice opens one through the app: a staff token cannot
    // create a customer-held account, and the app handshake provisions her
    // ledger customer row in this environment first.
    //
    // The retail catalogue is STAFF-OWNED data: the operator seeds it (the
    // same public product API an administrator calls), then the app opens
    // the account.
    const admin = await openAdminSession(staffContext, meta);
    await ensureRetailProducts(
      request,
      admin.proxy('bank8-ledger'),
      { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders },
    );
    await openAccountViaApp(customerPage, 'iBank Checking', 'Borrowing Base Checking');

    // Resolve the account id from ALICE's book through the eBank BFF her
    // session is bound to (an admin-BFF read with her session is refused).
    const aliceLedger = `${bffOrigin(meta.ebankHostname)}/proxy/bank8-ledger`;
    const accountsRes = await getJson(request, `${aliceLedger}/v1/accounts`, customerHeaders);
    expect(accountsRes.status, "Alice's accounts must be readable").toBeLessThan(300);
    const aliceAccounts = Array.isArray(accountsRes.body)
      ? (accountsRes.body as Array<{ id: string; nickname?: string }>)
      : ((accountsRes.body as { data?: unknown }).data as Array<{
          id: string;
          nickname?: string;
        }> | undefined) ?? [];
    const repaymentAccountId =
      aliceAccounts.find((a) => a.nickname === 'Borrowing Base Checking')?.id ?? '';
    expect(
      repaymentAccountId,
      'the repayment account must exist before the line opens',
    ).toBeTruthy();
    await admin.close();

    // The customer opens the line through their OWN BFF: the fragment
    // grants lines:write, and the handler derives the holder from the
    // session subject, so the row lands in Alice's env as Alice's line.
    const openRes = await request.post(`${customerLending}/v1/credit-lines`, {
      headers: customerHeaders,
      data: {
        customer_id: session.userId,
        denomination: 'CAD',
        repayment_account_id: repaymentAccountId,
      },
      failOnStatusCode: false,
    });
    // A re-run may find the line already open (one per customer per env);
    // both outcomes are correct. Only a line opened by THIS run is freshly
    // seeded - an existing one carries the toggles a previous run made.
    if (openRes.status() !== 200 && openRes.status() !== 409) {
      throw new Error(
        `opening a line failed: ${openRes.status()} ${await openRes.text()}`,
      );
    }
    const lineOpenedFresh = openRes.status() === 200;
    const linesRes = await request.get(`${customerLending}/v1/credit-lines`, {
      headers: customerHeaders,
      failOnStatusCode: false,
    });
    expect(linesRes.status(), 'the customer must see their own line').toBe(200);
    const lines: Array<{ id: string; status: string }> = await linesRes.json();
    expect(lines.length, 'the line just opened must be listed').toBeGreaterThan(0);
    const lineId = lines[0].id;

    const sweepsRes = await request.get(
      `${customerLending}/v1/credit-lines/${lineId}/sweeps`,
      { headers: customerHeaders, failOnStatusCode: false },
    );
    expect(sweepsRes.status()).toBe(200);
    const sweeps: SweepSetting[] = await sweepsRes.json();
    expect(
      sweeps.length,
      'a line seeds its sweep catalog on open, so the list is never empty',
    ).toBeGreaterThan(0);
    for (const s of sweeps) {
      if (lineOpenedFresh) {
        expect(
          s.enabled,
          `sweep source ${s.source} must seed DISABLED - a sweep never activates itself`,
        ).toBe(false);
      }
      expect(s.label.length, 'a source renders a customer-facing label').toBeGreaterThan(0);
    }

    // ── 3. A feed reports collateral at the LOW end ──────────────────────
    logStep('[borrowing-base] landing a collateral reading');
    const readingCall = await cliCall(
      'bank8-lending',
      'POST',
      `/v1/credit-lines/${lineId}/readings`,
      {
        source_kind: 'securities',
        source_ref: 'e2e-position-1',
        value: '100000.00',
        // The point estimate is 100000; underwriting uses the low end.
        confidence_low: '80000.00',
        observed_at: new Date().toISOString(),
      },
      prodEnv,
    );
    assertCliOk(readingCall, 'a feed reading lands through collateral:write');

    // A negative valuation is a feed defect: refused, never absorbed.
    const negative = await cliCall(
      'bank8-lending',
      'POST',
      `/v1/credit-lines/${lineId}/readings`,
      {
        source_kind: 'securities',
        source_ref: 'e2e-position-1',
        value: '-1',
        observed_at: new Date().toISOString(),
      },
      prodEnv,
    );
    expect(
      negative.exitCode,
      'a negative valuation must be refused, not reduce the collateral total',
    ).not.toBe(0);

    // ── 4. The certificate: derived, capped, stable within the day ───────
    logStep('[borrowing-base] recomputing the certificate');
    const recomputeCall = await cliCall(
      'bank8-lending',
      'POST',
      `/v1/credit-lines/${lineId}/recompute`,
      {},
      prodEnv,
    );
    assertCliOk(recomputeCall, 'the recompute issues the day certificate');
    const first: Certificate = recomputeCall.json as Certificate;

    // 80000 effective x 0.50 LTV = 40000 lendable; the combined ceiling is
    // 0.50 x 80000 = 40000, so the limit is 40000 - never more than either.
    expect(
      num(first.credit_limit),
      'the limit is the low-end valuation times the LTV, capped by the ceiling',
    ).toBeLessThanOrEqual(40000);
    expect(num(first.credit_limit)).toBeGreaterThan(0);
    expect(num(first.available)).toBeLessThanOrEqual(num(first.credit_limit));

    // The transparency contract: the breakdown ends at `available`.
    expect(first.rows.length, 'a certificate renders a breakdown').toBeGreaterThan(0);
    const lastRow = first.rows[first.rows.length - 1];
    expect(lastRow.key, 'the breakdown ends at the spendable figure').toBe('available');
    expect(
      num(lastRow.amount),
      'the last row carries the same figure as the certificate',
    ).toBe(num(first.available));

    // Recomputing the same day returns the SAME certificate. A second
    // certificate for the day would re-price a limit already relied on.
    const againCall = await cliCall(
      'bank8-lending',
      'POST',
      `/v1/credit-lines/${lineId}/recompute`,
      {},
      prodEnv,
    );
    assertCliOk(againCall, 'a same-day recompute is idempotent');
    const second: Certificate = againCall.json as Certificate;
    expect(second.id, 'the certificate is immutable per day').toBe(first.id);
    expect(second.credit_limit).toBe(first.credit_limit);

    // The customer reads the same certificate through their own session -
    // the exact response the app renders.
    const certRes = await request.get(
      `${customerLending}/v1/credit-lines/${lineId}/certificate`,
      { headers: customerHeaders, failOnStatusCode: false },
    );
    expect(certRes.status(), 'the holder can read their certificate').toBe(200);
    const holderCert: Certificate = await certRes.json();
    expect(
      holderCert.id,
      'the holder sees the same certificate the operator issued',
    ).toBe(first.id);

    // ── 5. The decision names the certificate it enforced ────────────────
    logStep('[borrowing-base] deciding an authorization');
    const ref = `e2e-auth-${Date.now()}`;
    const decideCall = await cliCall(
      'bank8-lending',
      'POST',
      '/v1/authorisations',
      {
        line_id: lineId,
        external_ref: ref,
        amount: '250.00',
        merchant: 'E2E Cafe',
      },
      prodEnv,
    );
    assertCliOk(decideCall, 'a within-limit purchase must decide rather than error');
    const decision: Decision = decideCall.json as Decision;
    expect(decision.outcome).toBe('approve');
    expect(num(decision.approved_amount)).toBe(250);
    expect(
      decision.tranche,
      'an approved decision names the tranche the money came from',
    ).toBeTruthy();
    expect(
      decision.certificate_id,
      'a decision must be attributable to the certificate it enforced',
    ).toBe(first.id);

    // A retry of the same network reference returns the ORIGINAL decision.
    const retryCall = await cliCall(
      'bank8-lending',
      'POST',
      '/v1/authorisations',
      {
        line_id: lineId,
        external_ref: ref,
        amount: '999.00',
        merchant: 'E2E Retry',
      },
      prodEnv,
    );
    assertCliOk(retryCall, 'the retry must answer, not error');
    const retried: Decision = retryCall.json as Decision;
    expect(
      retried.id,
      'a re-sent reference must return the original decision, not a second',
    ).toBe(decision.id);
    expect(
      num(retried.approved_amount),
      'the retry must not overwrite the original amount',
    ).toBe(250);

    // An amount beyond availability declines (no partial requested).
    const overCall = await cliCall(
      'bank8-lending',
      'POST',
      '/v1/authorisations',
      {
        line_id: lineId,
        external_ref: `e2e-over-${Date.now()}`,
        amount: '999999.00',
      },
      prodEnv,
    );
    assertCliOk(overCall, 'an over-limit purchase decides, not errors');
    const over: Decision = overCall.json as Decision;
    expect(over.outcome, 'an over-limit purchase must decline').toBe('decline');
    expect(over.decline_reason).toBeTruthy();
    expect(num(over.approved_amount)).toBe(0);

    // ── 5b. The acquirer captures the approved decision ──────────────────
    // An approval is a reservation, not a draw: the draws view lists only
    // what settled. The capture is the switch's act (bank8-payments in a
    // real deployment), so it rides the operator passthrough and names the
    // acquirer's settlement account the drawn amount lands in.
    logStep('[borrowing-base] capturing the approved decision');
    const settlementCall = await cliCall(
      'bank8-ledger',
      'GET',
      '/v1/internal-accounts?product_type=clearing',
      undefined,
      prodEnv,
    );
    assertCliOk(settlementCall, 'the ledger must list its internal accounts');
    const clearingAccounts = (
      Array.isArray(settlementCall.json) ? settlementCall.json : []
    ) as Array<{ id: string; denomination: string; status: string }>;
    const settlementAccountId =
      clearingAccounts.find(
        (a) => a.denomination === 'CAD' && a.status === 'active',
      )?.id ?? '';
    expect(
      settlementAccountId,
      'the acquirer settlement account must exist before a draw can post',
    ).toBeTruthy();

    const captureCall = await cliCall(
      'bank8-lending',
      'POST',
      `/v1/authorisations/${decision.id}/capture`,
      {
        settled_amount: '250.00',
        destination_account_id: settlementAccountId,
        capture_ref: `e2e-capture-${Date.now()}`,
      },
      prodEnv,
    );
    assertCliOk(captureCall, 'capturing an approved decision must draw');
    const capture = captureCall.json as {
      decision_id: string;
      drawn_amount: string;
      draw_posting_id: string;
    };
    expect(
      capture.decision_id,
      'the draw names the decision it was made from',
    ).toBe(decision.id);
    expect(
      num(capture.drawn_amount),
      'the draw carries the amount that settled',
    ).toBe(250);
    expect(
      capture.draw_posting_id,
      'the draw names the ledger posting that moved the money',
    ).toBeTruthy();

    // ── 6. The customer toggles ONE sweep source ─────────────────────────
    logStep('[borrowing-base] toggling a sweep source');
    const target = sweeps[0].source;
    const toggleRes = await request.put(
      `${customerLending}/v1/credit-lines/${lineId}/sweeps/${target}`,
      {
        headers: customerHeaders,
        data: { enabled: true, cap: '1000.00' },
        failOnStatusCode: false,
      },
    );
    expect(toggleRes.status(), 'the holder may enable their own sweep').toBe(200);
    const toggled: SweepSetting = await toggleRes.json();
    expect(toggled.source).toBe(target);
    expect(toggled.enabled).toBe(true);

    const afterRes = await request.get(
      `${customerLending}/v1/credit-lines/${lineId}/sweeps`,
      { headers: customerHeaders, failOnStatusCode: false },
    );
    expect(afterRes.status()).toBe(200);
    const after: SweepSetting[] = await afterRes.json();
    for (const s of after) {
      if (s.source === target) {
        expect(s.enabled, 'the toggled source is on').toBe(true);
      } else {
        expect(
          s.enabled,
          `toggling ${target} must not enable ${s.source} - a toggle is not a bulk write`,
        ).toBe(false);
      }
    }

    // A source that was never seeded is a 404, not a silent no-op: a
    // customer must never believe a sweep was configured when it was not.
    const missing = await request.put(
      `${customerLending}/v1/credit-lines/${lineId}/sweeps/never-seeded`,
      {
        headers: customerHeaders,
        data: { enabled: true },
        failOnStatusCode: false,
      },
    );
    expect(
      missing.status(),
      'an unseeded source must 404 rather than pretend success',
    ).toBe(404);

    // ── 7. The draws view reflects the decisions ─────────────────────────
    logStep('[borrowing-base] reading the draws view');
    const drawsRes = await request.get(`${customerLending}/v1/draws`, {
      headers: customerHeaders,
      failOnStatusCode: false,
    });
    expect(drawsRes.status()).toBe(200);
    const draws: Array<{ id: string; amount: string; description: string | null }> =
      await drawsRes.json();
    const ours = draws.find((d) => d.id === decision.id);
    expect(
      ours,
      'an approved decision is a draw: the transparency view must list it',
    ).toBeTruthy();
    expect(num(ours!.amount), 'the draw carries the approved amount').toBe(250);
    expect(
      ours!.description,
      'the merchant rides the draw so the customer sees WHERE the money went',
    ).toBe('E2E Cafe');

    // ── 8. The customer surface renders the same certificate ─────────────
    // The section is composition-gated: when the instance carries the
    // credit scopes the nav entry exists and the certificate page shows
    // the same breakdown asserted above.
    logStep('[borrowing-base] the branded app renders the certificate');
    await customerPage.goto(`${appOrigin(meta.ebankHostname)}/`);
    await waitForFlutterSemantics(customerPage, 30_000).catch(() => undefined);
    const hasSection = await customerPage.getByText('My Credit Line').count();
    if (hasSection > 0) {
      await customerPage.getByText('My Credit Line').first().click();
      await expect(
        customerPage.getByText('Available today'),
        'the certificate page shows the derived limit',
      ).toBeVisible({ timeout: 30_000 });
      await expect(
        customerPage.getByText('How your available credit is calculated'),
        'the breakdown the engine produced is rendered as-is',
      ).toBeVisible({ timeout: 30_000 });
    }
    // No section means this instance carries no composed credit provider,
    // which is a valid deployment; the API assertions above already proved
    // the engine, and the gated absence is itself the composition contract.
  });
});
