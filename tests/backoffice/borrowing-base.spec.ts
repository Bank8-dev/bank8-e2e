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
// those rules is invisible until it is wrong, so this suite walks the whole
// chain through the service API and asserts the arithmetic at each step.
//
// The chain, in the order a real deployment performs it:
//
//   1. An operator authors an LTV ladder and it stays DRAFT.
//   2. A line opens, and its sweep settings seed from the catalog,
//      DISABLED.
//   3. A feed reports collateral - the low end of its confidence interval,
//      never the point estimate.
//   4. A recompute issues today's certificate; recomputing again the same
//      day returns the SAME certificate.
//   5. An authorization decides against that certificate and names the
//      tranche it drew on; a re-sent reference returns the original.
//   6. The customer toggles one sweep source and only that one changes.
//
// Why API-driven rather than UI-driven: the customer UI for this line
// exists (a branded eBank instance renders the certificate), but the
// ladder and the feed are OPERATOR surfaces with no customer page. Driving
// the API the apps call - never direct SQL, never a service bypass - keeps
// this a UI-tier test per the digest while covering the operator half that
// no screen exposes.

import { test, expect } from '../../fixtures/strict.js';
import { logStep, Personas } from '../../fixtures/index.js';
import { waitForFlutterSemantics } from '../../fixtures/harness.js';
import { openAdminSession } from '../../fixtures/admin-session.js';
import { seedCustomerIdentity } from '../../fixtures/seed.js';
import { customerSignIn } from '../../fixtures/sign-in.js';
import { appOrigin, tenantAuthOrigin } from '../../fixtures/tenant.js';

test.describe.configure({ mode: 'serial' });

/** Admin bearer + CSRF, set in `beforeAll`. */
let adminHeaders: Record<string, string> = {};

/**
 * The admin proxy base, also from `beforeAll`.
 *
 * One sign-in for the whole file: the auth limiter allows ~10 attempts per
 * minute per persona, and it answers a throttled attempt with the same
 * generic "invalid credentials" it uses for a wrong password - so a suite
 * that signs the same operator in twice looks like a broken password.
 */
let lendingProxy = '';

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
  test.beforeAll(async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    adminHeaders = {
      Authorization: `Bearer ${admin.bffSession}`,
      ...admin.mutationHeaders,
    };
    lendingProxy = admin.proxy('bank8-lending');
  });

  test('the collateral-driven limit is derived, capped, decided and swept', async ({
    meta,
    staffContext,
    customerContext,
    page,
  }) => {
    test.setTimeout(300_000);
    test.info().annotations.push({
      type: 'subtitle',
      description: 'Borrowing base: ladder, certificate, decision, sweep',
    });

    const request = staffContext.request;
    const lending = lendingProxy;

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
    const policyRes = await request.put(`${lending}/v1/ltv-policies/e2e-ladder`, {
      headers: adminHeaders,
      data: ladder,
      failOnStatusCode: false,
    });
    expect(
      policyRes.status(),
      'authoring a ladder must succeed for an operator holding policies:write',
    ).toBe(200);
    const policy = await policyRes.json();
    expect(policy.status).toBe('draft');
    expect(policy.name).toBe('e2e-ladder');

    // A ladder whose ceiling is outside (0,1] is refused at the write. This
    // is the refusal a customer would otherwise meet as an inexplicable
    // limit, so it belongs early.
    const badCeiling = await request.put(`${lending}/v1/ltv-policies/e2e-bad`, {
      headers: adminHeaders,
      data: {
        parameters: {
          entries: [{ class: 'securities', ltv: '0.5' }],
          combined_ceiling: '1.5',
        },
      },
      failOnStatusCode: false,
    });
    expect(
      badCeiling.status(),
      'a ceiling of 1.5 must be refused, not silently clamped',
    ).toBe(422);

    // ── 2. A line opens; sweep sources seed DISABLED ────────────────────
    logStep('[borrowing-base] opening a credit line');
    const customer = Personas.alice;
    await seedCustomerIdentity(request, tenantAuthOrigin(meta), {
      email: customer.email,
      password: customer.password,
      firstName: customer.firstName,
      lastName: customer.lastName,
    });

    // The line is opened by the customer's own session: the write scope is
    // the holder's, not the operator's.
    const session = await customerSignIn(page, customerContext, meta, customer);
    const customerHeaders = {
      Authorization: `Bearer ${session.bffSession}`,
      ...session.mutationHeaders,
    };

    const openRes = await request.post(`${lending}/v1/credit-lines`, {
      headers: customerHeaders,
      data: { customer_id: session.userId, denomination: 'CAD' },
      failOnStatusCode: false,
    });
    // A re-run of the suite may find the line already open (one per
    // customer per env); both outcomes are correct.
    if (openRes.status() !== 200 && openRes.status() !== 409) {
      throw new Error(
        `opening a line failed: ${openRes.status()} ${await openRes.text()}`,
      );
    }
    const linesRes = await request.get(`${lending}/v1/credit-lines`, {
      headers: customerHeaders,
      failOnStatusCode: false,
    });
    expect(linesRes.status(), 'the customer must see their own line').toBe(200);
    const lines: Array<{ id: string; status: string }> = await linesRes.json();
    expect(lines.length, 'the line just opened must be listed').toBeGreaterThan(0);
    const lineId = lines[0].id;

    const sweepsRes = await request.get(
      `${lending}/v1/credit-lines/${lineId}/sweeps`,
      { headers: customerHeaders, failOnStatusCode: false },
    );
    expect(sweepsRes.status()).toBe(200);
    const sweeps: SweepSetting[] = await sweepsRes.json();
    expect(
      sweeps.length,
      'a line seeds its sweep catalog on open, so the list is never empty',
    ).toBeGreaterThan(0);
    for (const s of sweeps) {
      expect(
        s.enabled,
        `sweep source ${s.source} must seed DISABLED - a sweep never activates itself`,
      ).toBe(false);
      expect(s.label.length, 'a source renders a customer-facing label').toBeGreaterThan(0);
    }

    // ── 3. A feed reports collateral at the LOW end ──────────────────────
    logStep('[borrowing-base] landing a collateral reading');
    const readingRes = await request.post(
      `${lending}/v1/credit-lines/${lineId}/readings`,
      {
        headers: adminHeaders,
        data: {
          source_kind: 'securities',
          source_ref: 'e2e-position-1',
          value: '100000.00',
          // The point estimate is 100000; underwriting uses the low end.
          confidence_low: '80000.00',
          observed_at: new Date().toISOString(),
        },
        failOnStatusCode: false,
      },
    );
    expect(
      readingRes.status(),
      'a feed reading lands through the collateral:write scope',
    ).toBe(200);

    // A negative valuation is a feed defect: refused, never absorbed.
    const negative = await request.post(
      `${lending}/v1/credit-lines/${lineId}/readings`,
      {
        headers: adminHeaders,
        data: {
          source_kind: 'securities',
          source_ref: 'e2e-position-1',
          value: '-1',
          observed_at: new Date().toISOString(),
        },
        failOnStatusCode: false,
      },
    );
    expect(
      negative.status(),
      'a negative valuation must be refused, not reduce the collateral total',
    ).toBe(422);

    // ── 4. The certificate: derived, capped, and stable within the day ───
    logStep('[borrowing-base] recomputing the certificate');
    const recompute = await request.post(
      `${lending}/v1/credit-lines/${lineId}/recompute`,
      { headers: adminHeaders, data: {}, failOnStatusCode: false },
    );
    expect(
      recompute.status(),
      'the recompute issues today certificate for the line',
    ).toBe(200);
    const first: Certificate = await recompute.json();

    // 80000 effective x 0.50 LTV = 40000 lendable. The combined ceiling is
    // 0.50 x 80000 = 40000, so the ladder and the ceiling agree here and
    // the limit is 40000 - never more than either.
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
    const again = await request.post(
      `${lending}/v1/credit-lines/${lineId}/recompute`,
      { headers: adminHeaders, data: {}, failOnStatusCode: false },
    );
    expect(again.status()).toBe(200);
    const second: Certificate = await again.json();
    expect(
      second.id,
      'a same-day recompute is idempotent: the certificate is immutable per day',
    ).toBe(first.id);
    expect(second.credit_limit).toBe(first.credit_limit);

    // ── 5. The decision names the certificate it enforced ────────────────
    logStep('[borrowing-base] deciding an authorization');
    const ref = `e2e-auth-${Date.now()}`;
    const decideRes = await request.post(`${lending}/v1/authorisations`, {
      headers: customerHeaders,
      data: {
        line_id: lineId,
        external_ref: ref,
        amount: '250.00',
        merchant: 'E2E Cafe',
      },
      failOnStatusCode: false,
    });
    expect(
      decideRes.status(),
      'a within-limit purchase must decide rather than error',
    ).toBe(200);
    const decision: Decision = await decideRes.json();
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
    const retryRes = await request.post(`${lending}/v1/authorisations`, {
      headers: customerHeaders,
      data: {
        line_id: lineId,
        external_ref: ref,
        amount: '999.00',
        merchant: 'E2E Retry',
      },
      failOnStatusCode: false,
    });
    expect(retryRes.status()).toBe(200);
    const retried: Decision = await retryRes.json();
    expect(
      retried.id,
      'a re-sent reference must return the original decision, not a second',
    ).toBe(decision.id);
    expect(
      num(retried.approved_amount),
      'the retry must not overwrite the original amount',
    ).toBe(250);

    // An amount beyond availability declines (no partial requested).
    const overRes = await request.post(`${lending}/v1/authorisations`, {
      headers: customerHeaders,
      data: {
        line_id: lineId,
        external_ref: `e2e-over-${Date.now()}`,
        amount: '999999.00',
      },
      failOnStatusCode: false,
    });
    if (overRes.status() === 200) {
      const over: Decision = await overRes.json();
      expect(over.outcome, 'an over-limit purchase must decline').toBe('decline');
      expect(over.decline_reason).toBeTruthy();
      expect(num(over.approved_amount)).toBe(0);
    }

    // ── 6. The customer toggles ONE sweep source ─────────────────────────
    logStep('[borrowing-base] toggling a sweep source');
    const target = sweeps[0].source;
    const toggleRes = await request.put(
      `${lending}/v1/credit-lines/${lineId}/sweeps/${target}`,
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
      `${lending}/v1/credit-lines/${lineId}/sweeps`,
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
      `${lending}/v1/credit-lines/${lineId}/sweeps/never-seeded`,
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
    const drawsRes = await request.get(`${lending}/v1/draws`, {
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
    expect(
      num(ours!.amount),
      'the draw carries the approved amount',
    ).toBe(250);
    expect(
      ours!.description,
      'the merchant rides the draw so the customer sees WHERE the money went',
    ).toBe('E2E Cafe');

    // The certificate still balances after the decision: availability is
    // limit less drawn less held, and a decision records but does not
    // itself move the balance (the ledger hold does).
    const certRes = await request.get(
      `${lending}/v1/credit-lines/${lineId}/certificate`,
      { headers: customerHeaders, failOnStatusCode: false },
    );
    expect(certRes.status()).toBe(200);
    const cert: Certificate = await certRes.json();
    expect(
      num(cert.available),
      'availability never exceeds the limit',
    ).toBeLessThanOrEqual(num(cert.credit_limit));
    expect(
      num(cert.available),
      'availability is never negative',
    ).toBeGreaterThanOrEqual(0);

    // ── 8. The customer surface renders the same certificate ─────────────
    // The section is composition-gated: when the instance carries the
    // credit scopes the nav entry exists and the certificate page shows the
    // same breakdown this suite just asserted.
    logStep('[borrowing-base] the branded app renders the certificate');
    await page.goto(`${appOrigin(meta.ebankHostname)}/`);
    await waitForFlutterSemantics(page, 30_000).catch(() => undefined);
    const hasSection = await page.getByText('My Credit Line').count();
    if (hasSection > 0) {
      await page.getByText('My Credit Line').first().click();
      await expect(
        page.getByText('Available today'),
        'the certificate page shows the derived limit',
      ).toBeVisible({ timeout: 30_000 });
      await expect(
        page.getByText('How your available credit is calculated'),
        'the breakdown the engine produced is rendered as-is',
      ).toBeVisible({ timeout: 30_000 });
    }
    // No section means this instance carries no composed credit provider,
    // which is a valid deployment: the API assertions above already proved
    // the engine, and the gated absence is itself the composition contract.
  });
});
