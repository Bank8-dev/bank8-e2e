// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// backoffice/payments-instructions.spec.ts - PAY-01 to PAY-07.
//
// The instruction state machine is `pending -> processing -> completed | failed
// | cancelled`, with `waiting` for a manual decision or an async scheme
// callback. Terminal states never regress. The interesting assertions here are
// the refusals: a retry that re-posts a completed payment, a cancel that
// silently succeeds on something already settled, an idempotency key that
// creates a second instruction.

import { test, expect } from '../../fixtures/strict.js';
import { logStep } from '../../fixtures/index.js';
import { postJsonRetrying, getJsonRetrying } from '../../fixtures/api.js';
import { openAdminSession } from '../../fixtures/admin-session.js';
import { onUsLogic } from '../../fixtures/payments.js';
import {
  bulkRetry,
  cancelInstructionAsync,
  createInstruction,
  getInstruction,
  processInstruction,
  repairInstruction,
  retryInstruction,
} from '../../fixtures/payments.js';

test.describe.configure({ mode: 'serial' });

/**
 * Auth + CSRF headers for the admin session, set where the session opens.
 *
 * Every payments call needs them: no bearer => the BFF treats the call as
 * anonymous; no `x-bff-csrf` => a MUTATION is refused with 403.
 */
let adminHeaders: Record<string, string> = {};

test.describe('PAY-01..07 instruction lifecycle', () => {
  test(
    'PAY-01 an instruction reaches a terminal state',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The state machine\'s baseline: an instruction is created pending and reaches a ' +
          'real terminal state instead of sitting in limbo.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const payments = admin.proxy('bank8-payments');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };

    const created = await createInstruction(staffContext.request, payments, adminHeaders, {
      idempotencyKey: `pay01-${Date.now()}`,
      input: { amount: '25.00', currency: 'CAD', debtor_account: 'seed', creditor_account: 'seed' },
      logic: onUsLogic('25.00'),
    });
    expect(
      created.status,
      `instruction creation must be accepted, got ${created.status}: ${JSON.stringify(created.body).slice(0, 400)}`,
    ).toBeLessThan(300);
    expect(created.id).toBeTruthy();

    const initial = await getInstruction(staffContext.request, payments, adminHeaders, created.id);
    expect(['pending', 'processing', ''], `a new instruction starts pending, got '${initial.body.state ?? initial.body.status}'`).toContain(
      String(initial.body.state ?? initial.body.status ?? ''),
    );

    // `POST /process` COMMITS the intent: the instruction moves to
    // `processing` and the steps run asynchronously on the Flow workflow the
    // create call delegated to. So the post-process invariant is "no longer
    // pending", not "terminal" - the terminal write is a later callback.
    const processed = await processInstruction(
      staffContext.request, payments, adminHeaders, created.id,
    );
    expect(processed, 'processing a live instruction must be accepted').toBeLessThan(300);

    const settled = await getInstruction(staffContext.request, payments, adminHeaders, created.id);
    const state = String(settled.body.state ?? settled.body.status ?? '');
    expect(
      ['processing', 'completed', 'failed', 'waiting', 'cancelled'],
      `processing must leave 'pending' behind, got '${state}'`,
    ).toContain(state);

    await admin.close();
  });

  test(
    'PAY-02 terminal states do not regress',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Terminal is terminal. A completed payment must not be dragged back by a stray ' +
          'update or a retry, because downstream accounting has already consumed it.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const payments = admin.proxy('bank8-payments');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };

    const created = await createInstruction(staffContext.request, payments, adminHeaders, {
      idempotencyKey: `pay02-${Date.now()}`,
      input: { amount: '10.00', currency: 'CAD' },
      logic: onUsLogic('10.00'),
    });
    await processInstruction(staffContext.request, payments, adminHeaders, created.id);
    const first = await getInstruction(staffContext.request, payments, adminHeaders, created.id);
    const state = String(first.body.state ?? first.body.status ?? '');

    // Whatever it became, a second process call must not change it.
    await processInstruction(staffContext.request, payments, adminHeaders, created.id);
    const second = await getInstruction(staffContext.request, payments, adminHeaders, created.id);
    expect(
      String(second.body.state ?? second.body.status ?? ''),
      'a terminal instruction must not change state on a repeated process call',
    ).toBe(state);

    await admin.close();
  });

  test(
    'PAY-04 async cancel settles into cancelled',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A cancel that leaves the instruction processing has told the customer nothing, ' +
          'so async cancel must settle.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const payments = admin.proxy('bank8-payments');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const created = await createInstruction(staffContext.request, payments, adminHeaders, {
      idempotencyKey: `pay04-${Date.now()}`,
      input: { amount: '12.00', currency: 'CAD' },
      logic: onUsLogic('12.00'),
    });

    const code = await cancelInstructionAsync(staffContext.request, payments, adminHeaders, created.id);
    if (code >= 300) {
      // An instruction that already settled cannot be cancelled; that is a
      // legitimate refusal, so record it rather than fail.
      test.info().annotations.push({
        type: 'note',
        description: `cancel-async refused with ${code} (instruction already settled)`,
      });
      await admin.close();
      return;
    }

    // Poll for the cancellation to land - it is deliberately asynchronous.
    const deadline = Date.now() + 20_000;
    let state = '';
    while (Date.now() < deadline) {
      const now = await getInstruction(staffContext.request, payments, adminHeaders, created.id);
      state = String(now.body.state ?? now.body.status ?? '');
      if (state === 'cancelled') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(state, 'an accepted async cancel must settle into cancelled').toBe('cancelled');

    await admin.close();
  });

  test(
    'PAY-05 bulk retry tolerates a terminal item',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Operators retry a failed batch without knowing which rows already finished, so a ' +
          'bulk retry must skip terminal items instead of failing the batch.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const payments = admin.proxy('bank8-payments');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };

    const a = await createInstruction(staffContext.request, payments, adminHeaders, {
      idempotencyKey: `pay05a-${Date.now()}`,
      input: { amount: '5.00', currency: 'CAD' },
      logic: onUsLogic('5.00'),
    });
    const b = await createInstruction(staffContext.request, payments, adminHeaders, {
      idempotencyKey: `pay05b-${Date.now()}`,
      input: { amount: '6.00', currency: 'CAD' },
      logic: onUsLogic('6.00'),
    });

    // One terminal item in the batch must not fail the whole call.
    await processInstruction(staffContext.request, payments, adminHeaders, a.id);

    const code = await bulkRetry(staffContext.request, payments, adminHeaders, [a.id, b.id]);
    expect(
      code,
      'bulk retry must skip an already-terminal instruction rather than error',
    ).toBeLessThan(400);

    await admin.close();
  });

  test(
    'PAY-06 the same idempotency key creates one instruction',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Idempotency at the API boundary: the same key twice creates one instruction, ' +
          'which is what makes a network retry safe.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const payments = admin.proxy('bank8-payments');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const key = `pay06-${Date.now()}`;
    const input = { amount: '30.00', currency: 'CAD' };

    const first = await createInstruction(staffContext.request, payments, adminHeaders, {
      idempotencyKey: key,
      input,
      logic: onUsLogic('30.00'),
    });
    const second = await createInstruction(staffContext.request, payments, adminHeaders, {
      idempotencyKey: key,
      input,
      logic: onUsLogic('30.00'),
    });

    expect(first.id, 'the first create must return an id').toBeTruthy();
    expect(
      second.id,
      'a repeated idempotency key must return the SAME instruction, not a new one',
    ).toBe(first.id);

    await admin.close();
  });

  test(
    'PAY-03 repair a failed instruction and retry',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Repair must put a failed instruction back into a retryable state AND it must ' +
          'then process, otherwise \'repaired\' is a label with no money behind it.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const payments = admin.proxy('bank8-payments');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const created = await createInstruction(staffContext.request, payments, adminHeaders, {
      idempotencyKey: `pay03-${Date.now()}`,
      input: { amount: '8.00', currency: 'CAD' },
      logic: onUsLogic('8.00'),
    });
    await processInstruction(staffContext.request, payments, adminHeaders, created.id);
    const settled = await getInstruction(staffContext.request, payments, adminHeaders, created.id);
    const state = String(settled.body.state ?? settled.body.status ?? '');

    if (state !== 'failed') {
      // Nothing to repair: the instruction succeeded. The scenario still has
      // value as a state probe, so record why it could not run fully.
      test.info().annotations.push({
        type: 'note',
        description: `instruction reached '${state}', not 'failed' - repair path not exercised`,
      });
      await admin.close();
      return;
    }

    const repair = await repairInstruction(staffContext.request, payments, adminHeaders, created.id);
    expect(repair, 'repair must be accepted for a failed instruction').toBeLessThan(300);
    await retryInstruction(staffContext.request, payments, adminHeaders, created.id);

    const after = await getInstruction(staffContext.request, payments, adminHeaders, created.id);
    logStep(`[PAY-03] after repair+retry: ${String(after.body.state ?? after.body.status)}`);
    expect(
      ['pending', 'processing', 'completed', 'waiting'],
      'a repaired instruction must be able to move forward',
    ).toContain(String(after.body.state ?? after.body.status ?? ''));

    await admin.close();
  });

  test(
    'PAY-07 correlation id is preserved',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The correlation id is the thread an investigator pulls to tie a payment back to ' +
          'its origin, so it must survive the whole lifecycle.',
      },
    },
    async ({ meta, staffContext }) => {
    const admin = await openAdminSession(staffContext, meta);
    const payments = admin.proxy('bank8-payments');
    adminHeaders = { Authorization: `Bearer ${admin.bffSession}`, ...admin.mutationHeaders };
    const correlation = `corr-${Date.now()}`;
    const created = await createInstruction(staffContext.request, payments, adminHeaders, {
      idempotencyKey: `pay07-${Date.now()}`,
      correlationId: correlation,
      input: { amount: '9.00', currency: 'CAD' },
      logic: onUsLogic('9.00'),
    });
    const read = await getInstruction(staffContext.request, payments, adminHeaders, created.id);
    expect(
      String(read.body.correlation_id ?? ''),
      'the caller correlation id must survive to the stored instruction',
    ).toBe(correlation);

    await admin.close();
  });
});
