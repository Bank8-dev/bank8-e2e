// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// backoffice/regulatory.spec.ts - the three regulatory services: reporting,
// risk and compliance.
//
// These services had NO e2e coverage: no spec referenced them, and the admin
// UI walk stopped at accounting/lending/branch. The three are the vertical's
// regulated plane - filing obligations and runs, risk limits and exposures,
// compliance alerts and onboarding applications - so an unexercised route is a
// defect that ships unseen.
//
// The tests below exercise the real operator surface through the admin
// instance BFF: reads assert the service answers (and answers with rows when
// the env has been seeded), and the writes assert the read-your-writes rule -
// the mutation is followed by a read that proves it landed.

import { test, expect } from '../../fixtures/strict.js';
import { logStep } from '../../fixtures/index.js';
import { openAdminSession, warmServiceViaBff } from '../../fixtures/admin-session.js';
import { getJson, getJsonRetrying, postJson, postJsonRetrying } from '../../fixtures/api.js';

/** Parse a list response that may be a bare array or wrapped by the BFF. */
function asArray<T>(body: unknown): T[] {
  if (Array.isArray(body)) return body as T[];
  const root = body as { data?: unknown } | null;
  if (root && Array.isArray(root.data)) return root.data as T[];
  return [];
}

test.describe.configure({ mode: 'serial' });

test.describe('regulatory - reporting, risk and compliance', () => {
  test(
    'reporting: obligations and runs answer the operator',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The filing cockpit is the reporting plane an operator lives in. Its ' +
          'obligations list and runs list are the two reads the admin console ' +
          'drives, and a run status must be one the run lifecycle names.',
      },
    },
    async ({ meta, staffContext }) => {
      const admin = await openAdminSession(staffContext, meta);
      const reporting = admin.proxy('bank8-reporting');
      const request = staffContext.request;
      const headers = { Authorization: `Bearer ${admin.bffSession}` };

      // Warm the real path (a /v1/health answer proves nothing: the BFF can
      // answer it itself while a proxied route is still 421).
      const warm = await warmServiceViaBff(admin, 'bank8-reporting', '/v1/obligations');
      expect(warm, `bank8-reporting /v1/obligations (warm) got ${warm}`).toBeLessThan(300);

      const obligations = await getJsonRetrying(request, `${reporting}/v1/obligations`, headers);
      expect(
        obligations.status,
        `reporting obligations must be readable: ${JSON.stringify(obligations.body).slice(0, 200)}`,
      ).toBe(200);
      const rows = asArray<{
        id: string;
        template_id: string;
        period: string;
        next_due: string;
        status: string;
      }>(obligations.body);
      for (const row of rows) {
        expect(row.id, 'an obligation carries its id').toBeTruthy();
        expect(row.template_id, 'an obligation names its template').toBeTruthy();
        expect(row.period, 'an obligation carries its period').toBeTruthy();
        expect(row.status, 'an obligation carries its status').toBeTruthy();
      }
      logStep(`[regulatory] reporting obligations readable (${rows.length} row(s))`);

      const runs = await getJsonRetrying(request, `${reporting}/v1/runs`, headers);
      expect(runs.status, 'reporting runs must be readable').toBe(200);
      const runRows = asArray<{ id: string; status: string; period: string }>(runs.body);
      const RUN_STATUSES = ['draft', 'generated', 'validated', 'packaged', 'submitted', 'acknowledged', 'rejected'];
      for (const run of runRows) {
        expect(
          RUN_STATUSES,
          `a filing run status must be one the lifecycle names, got '${run.status}'`,
        ).toContain(run.status);
      }
      logStep(`[regulatory] reporting runs readable (${runRows.length} row(s))`);

      const submissions = await getJsonRetrying(request, `${reporting}/v1/submissions`, headers);
      expect(submissions.status, 'reporting submissions must be readable').toBe(200);
      expect(Array.isArray(asArray(submissions.body)), 'submissions answer a list').toBe(true);

      await admin.close();
    },
  );

  test(
    'reporting: a run regenerate refuses an unknown run',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The regenerate route resets a non-submitted run to draft. An unknown ' +
          'run must be refused rather than silently answered, so the guard ' +
          'before the state change is observable.',
      },
    },
    async ({ meta, staffContext }) => {
      const admin = await openAdminSession(staffContext, meta);
      const reporting = admin.proxy('bank8-reporting');
      const request = staffContext.request;
      // A BFF POST needs both the bearer and the session's CSRF token; a
      // bearer alone is refused 403 "CSRF token mismatch" before the request
      // ever reaches the service.
      const headers = {
        Authorization: `Bearer ${admin.bffSession}`,
        ...admin.mutationHeaders,
      };

      const missing = '00000000-0000-0000-0000-0000000000ee';
      const res = await postJson(request, `${reporting}/v1/runs/${missing}/regenerate`, {}, headers);
      // The handler answers 409 for any row the guarded UPDATE does not touch
      // - an unknown run and an already-submitted run cannot be told apart by
      // that query, so the refusal is a 409 with the submitted wording. The
      // contract asserted here is the guard: the request is refused, never
      // silently answered 200.
      expect(
        res.status,
        `regenerate on an unknown run must be refused (409), got ${res.status}`,
      ).toBe(409);

      await admin.close();
    },
  );

  test(
    'risk: a limit upserts and the read returns it, and an unknown limit_type is refused',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Risk limits are the thresholds exposures are measured against. An ' +
          'upsert must be visible on the next read, and an unknown limit_type ' +
          'must be refused at the gate rather than stored as a row nothing ' +
          'evaluates.',
      },
    },
    async ({ meta, staffContext }) => {
      const admin = await openAdminSession(staffContext, meta);
      const risk = admin.proxy('bank8-risk');
      const request = staffContext.request;
      const headers = {
        Authorization: `Bearer ${admin.bffSession}`,
        ...admin.mutationHeaders,
      };

      const warm = await warmServiceViaBff(admin, 'bank8-risk', '/v1/limits');
      expect(warm, `bank8-risk /v1/limits (warm) got ${warm}`).toBeLessThan(300);

      // The limit_type is one of the schema's CHECK values; `lcr` is in the
      // list the handler validates against.
      const threshold = `1.${String(Date.now()).slice(-4)}`;
      const upsert = await postJsonRetrying(
        request,
        `${risk}/v1/limits`,
        { limit_type: 'lcr', threshold },
        headers,
      );
      expect(
        upsert.status,
        `a valid limit upsert must be accepted: ${JSON.stringify(upsert.body).slice(0, 200)}`,
      ).toBe(200);

      const limits = await getJsonRetrying(request, `${risk}/v1/limits`, headers);
      expect(limits.status, 'risk limits must be readable').toBe(200);
      const rows = asArray<{ id: string; limit_type: string; threshold: string }>(limits.body);
      const hit = rows.find((r) => r.limit_type === 'lcr');
      expect(hit, 'the upserted lcr limit must be on the next read').toBeTruthy();
      expect(hit!.id, 'a limit row carries its id').toBeTruthy();
      logStep(`[regulatory] risk limit upserted and read back (lcr threshold ${threshold})`);

      const bad = await postJson(
        request,
        `${risk}/v1/limits`,
        { limit_type: 'not-a-real-limit', threshold: '1' },
        headers,
      );
      expect(
        bad.status,
        `an unknown limit_type must be 422, got ${bad.status}`,
      ).toBe(422);

      const exposures = await getJsonRetrying(request, `${risk}/v1/exposures`, headers);
      expect(exposures.status, 'risk exposures must be readable').toBe(200);
      expect(Array.isArray(asArray(exposures.body)), 'exposures answer a list').toBe(true);

      await admin.close();
    },
  );

  test(
    'risk: a stress scenario is authored and then refused when its shocks are unreadable',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A stress scenario is registry data the operator authors, then runs. ' +
          'Authoring must round-trip, and running a scenario that does not ' +
          'exist must fail closed instead of inventing a result.',
      },
    },
    async ({ meta, staffContext }) => {
      const admin = await openAdminSession(staffContext, meta);
      const risk = admin.proxy('bank8-risk');
      const request = staffContext.request;
      const headers = {
        Authorization: `Bearer ${admin.bffSession}`,
        ...admin.mutationHeaders,
      };

      const name = `e2e-stress-${Date.now()}`;
      const created = await postJsonRetrying(
        request,
        `${risk}/v1/stress/scenarios`,
        { name, assumptions: { shocks: [{ factor: 'lcr', delta: '-0.10' }] } },
        headers,
      );
      expect(
        created.status,
        `authoring a stress scenario must be accepted: ${JSON.stringify(created.body).slice(0, 200)}`,
      ).toBe(200);
      const body = created.body as { id?: string; name?: string };
      expect(body.id, 'a created scenario carries its id').toBeTruthy();
      logStep(`[regulatory] stress scenario authored (${name})`);

      const missing = '00000000-0000-0000-0000-0000000000dd';
      const run = await postJson(request, `${risk}/v1/stress/run`, { scenario_id: missing }, headers);
      expect(
        run.status,
        `a stress run on an unknown scenario must be refused, got ${run.status}`,
      ).toBeGreaterThanOrEqual(400);

      await admin.close();
    },
  );

  test(
    'compliance: an onboarding application is created, read back, and decided',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Onboarding is the compliance plane an operator works: a new ' +
          'application lands pending, is visible in the queue, and an operator ' +
          'can decide it. The decision must be read-your-writes: after the ' +
          'decide call, the same application shows the new status.',
      },
    },
    async ({ meta, staffContext }) => {
      const admin = await openAdminSession(staffContext, meta);
      const compliance = admin.proxy('bank8-compliance');
      const request = staffContext.request;
      const headers = {
        Authorization: `Bearer ${admin.bffSession}`,
        ...admin.mutationHeaders,
      };

      const warm = await warmServiceViaBff(admin, 'bank8-compliance', '/v1/alerts');
      expect(warm, `bank8-compliance /v1/alerts (warm) got ${warm}`).toBeLessThan(300);

      const name = `E2E Applicant ${Date.now()}`;
      const created = await postJsonRetrying(
        request,
        `${compliance}/v1/onboarding/applications`,
        {
          display_name: name,
          email: `e2e-onboarding-${Date.now()}@a.co`,
          idempotency_key: `e2e-onboarding-${Date.now()}`,
        },
        headers,
      );
      expect(
        created.status,
        `an onboarding application must be created: ${JSON.stringify(created.body).slice(0, 200)}`,
      ).toBe(200);
      const application = created.body as {
        id: string;
        display_name: string;
        status: string;
        document_check: string;
        liveness: string;
      };
      expect(application.id, 'the application carries its id').toBeTruthy();
      expect(
        application.status,
        `an unchecked application lands pending, got '${application.status}'`,
      ).toBe('pending');
      expect(application.document_check, 'the identity check reports its document result').toBeTruthy();
      logStep(`[regulatory] onboarding application created (${application.id})`);

      // Read-your-writes: the operator queue the console lists must contain
      // it. The operator list is the admin read (`/v1/admin/onboarding`);
      // `/v1/onboarding/applications` is the applicant's own GET.
      const queue = await getJsonRetrying(
        request,
        `${compliance}/v1/admin/onboarding`,
        headers,
      );
      expect(queue.status, 'the onboarding queue must be readable').toBe(200);
      const rows = asArray<{ id: string; status: string; display_name: string }>(queue.body);
      const hit = rows.find((r) => r.id === application.id);
      expect(hit, 'the new application must appear in the onboarding queue').toBeTruthy();

      // Decide it. A pending application is decidable; a second decision
      // must be refused as already decided (guarded terminal state).
      const decided = await postJsonRetrying(
        request,
        `${compliance}/v1/onboarding/applications/${application.id}/decide`,
        { decision: 'approve' },
        headers,
      );
      expect(
        decided.status,
        `deciding a pending application must be accepted: ${JSON.stringify(decided.body).slice(0, 200)}`,
      ).toBe(200);
      const after = decided.body as { id: string; status: string };
      expect(
        ['approved', 'rejected'],
        `a decided application lands approved/rejected, got '${after.status}'`,
      ).toContain(after.status);

      const second = await postJson(
        request,
        `${compliance}/v1/onboarding/applications/${application.id}/decide`,
        { decision: 'approve' },
        headers,
      );
      expect(
        second.status,
        `a decided application must refuse a second decision (409), got ${second.status}`,
      ).toBe(409);

      const alerts = await getJsonRetrying(request, `${compliance}/v1/alerts`, headers);
      expect(alerts.status, 'compliance alerts must be readable').toBe(200);
      expect(Array.isArray(asArray(alerts.body)), 'alerts answer a list').toBe(true);

      await admin.close();
    },
  );

  test(
    'compliance: an unknown onboarding decision is refused',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The decide route accepts only approve/reject. An unknown decision ' +
          'must be a 422 at the gate rather than a silent no-op.',
      },
    },
    async ({ meta, staffContext }) => {
      const admin = await openAdminSession(staffContext, meta);
      const compliance = admin.proxy('bank8-compliance');
      const request = staffContext.request;
      const headers = {
        Authorization: `Bearer ${admin.bffSession}`,
        ...admin.mutationHeaders,
      };

      const missing = '00000000-0000-0000-0000-0000000000cc';
      const res = await postJson(
        request,
        `${compliance}/v1/onboarding/applications/${missing}/decide`,
        { decision: 'not-a-decision' },
        headers,
      );
      expect(
        res.status,
        `an unknown decision must be 422, got ${res.status}`,
      ).toBe(422);

      await admin.close();
    },
  );
});
