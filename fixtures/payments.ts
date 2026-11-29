// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/payments.ts - payments-service helpers for the PAY scenarios.
//
// Every helper takes the caller's headers. That is not noise: the admin BFF
// treats a call with no bearer as ANONYMOUS (401) and refuses a mutation
// without `x-bff-csrf` (403), and both failures read like a service bug the
// first time they appear. Making headers an explicit parameter means a spec
// cannot accidentally call without them and then spend an hour debugging it.

import { type APIRequestContext, expect } from '@playwright/test';

import { getJson, getJsonRetrying, postJson, postJsonRetrying } from './api.js';
import { logStep } from './log.js';

/** Headers for a service call: the session bearer plus, for writes, CSRF. */
export type CallHeaders = Record<string, string>;

/** Build the proxy base for a service behind an app BFF. */
export function proxyBase(bffBase: string, service: string): string {
  return `${bffBase}/proxy/${service}`;
}

/**
 * A minimal inline logic in the shape `POST /v1/instructions` accepts.
 *
 * The request field is `Option<LogicVersion>`, so it deserialises as a Flow
 * logic version. The intuitive `{name, steps:[{type}]}` shape is rejected by
 * axum's JSON extractor with a bare 422 before any handler runs, which reads
 * like a validation bug rather than a schema mismatch.
 *
 * `InstructionFileStep` is the lightest REAL step: it groups instructions into
 * a file plus batch, so it needs no ledger accounts and no scheme counterparty.
 */
export function onUsLogic(amount: string): unknown {
  return {
    logic_id: `e2e-onus-${amount.replace('.', '')}`,
    version: 1,
    steps: [
      {
        name: 'group_instructions',
        kind: 'InstructionFileStep',
        next_step: null,
        config: { file_name: `e2e-${amount}.txt`, direction: 'outbound' },
        on_error: null,
      },
    ],
    correlation_id_func: null,
    expected_parameters: null,
  };
}

// ── Payees ──────────────────────────────────────────────────────────────

export async function createPayee(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  opts: { name: string; payee_type?: string; account_identifier?: string },
): Promise<{ id: string; status: number; body: unknown }> {
  const res = await postJsonRetrying(
    request,
    `${paymentsBase}/v1/payees`,
    {
      name: opts.name,
      // Schema check: payees_payee_type_check allows external|internal|bill.
      payee_type: opts.payee_type ?? 'external',
      account_identifier: opts.account_identifier,
    },
    headers,
  );
  return { id: (res.body as { id?: string })?.id ?? '', status: res.status, body: res.body };
}

/**
 * List payees, optionally filtered.
 *
 * `GET /v1/payees` is the registry read; there is no `/search` subpath, so the
 * filter is the documented query parameter rather than a different route.
 */
export async function listPayees(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  q?: string,
): Promise<{ status: number; body: unknown }> {
  const url = `${paymentsBase}/v1/payees${q ? `?q=${encodeURIComponent(q)}` : ''}`;
  const res = await getJsonRetrying(request, url, headers);
  return { status: res.status, body: res.body };
}

// ── Instructions ────────────────────────────────────────────────────────

export async function createInstruction(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  opts: { idempotencyKey?: string; correlationId?: string; input: Record<string, unknown>; logic?: unknown },
): Promise<{ id: string; status: number; body: unknown }> {
  const res = await postJsonRetrying(
    request,
    `${paymentsBase}/v1/instructions`,
    {
      idempotency_key: opts.idempotencyKey,
      correlation_id: opts.correlationId,
      input: opts.input,
      ...(opts.logic ? { logic: opts.logic } : {}),
    },
    headers,
  );
  const id = (res.body as { id?: string })?.id ?? '';
  logStep(`[payments] create instruction -> ${res.status} ${id}`);
  return { id, status: res.status, body: res.body };
}

export async function getInstruction(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  id: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await getJson(request, `${paymentsBase}/v1/instructions/${id}`, headers);
  return { status: res.status, body: (res.body ?? {}) as Record<string, unknown> };
}

export async function processInstruction(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  id: string,
): Promise<number> {
  const res = await postJsonRetrying(request, `${paymentsBase}/v1/instructions/${id}/process`, {}, headers);
  logStep(`[payments] process ${id} -> ${res.status}`);
  return res.status;
}

export async function retryInstruction(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  id: string,
): Promise<number> {
  const res = await postJson(request, `${paymentsBase}/v1/instructions/${id}/retry`, {}, headers);
  return res.status;
}

export async function cancelInstructionAsync(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  id: string,
): Promise<number> {
  const res = await postJson(request, `${paymentsBase}/v1/instructions/${id}/cancel-async`, {}, headers);
  return res.status;
}

export async function repairInstruction(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  id: string,
): Promise<number> {
  const res = await postJson(request, `${paymentsBase}/v1/instructions/${id}/repair`, {}, headers);
  return res.status;
}

export async function bulkRetry(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  ids: string[],
): Promise<number> {
  const res = await postJson(
    request,
    `${paymentsBase}/v1/instructions/bulk-retry`,
    { instruction_ids: ids },
    headers,
  );
  return res.status;
}

// ── Cards ───────────────────────────────────────────────────────────────

/** Create a cardholder bound to a ledger customer. */
export async function createCardholder(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  customerId: string,
  firstName = 'Alice',
  lastName = 'Customer',
): Promise<string> {
  const res = await postJson(
    request,
    `${paymentsBase}/v1/cardholders`,
    { customer_id: customerId, first_name: firstName, last_name: lastName },
    headers,
  );
  const body = res.body as unknown;
  const rows = Array.isArray(body) ? body : ((body as { data?: unknown })?.data ?? body);
  const first = Array.isArray(rows) ? rows[0] : rows;
  const id = (first as { id?: string })?.id ?? '';
  if (res.status >= 300 || !id) {
    throw new Error(
      `create cardholder failed (${res.status}): ${String(JSON.stringify(body)).slice(0, 300)}`,
    );
  }
  logStep(`[payments] cardholder -> ${id}`);
  return id;
}

export async function createCard(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  cardholderId: string,
  pan = '4000000000000002',
): Promise<{ id: string; panLastDigits: string }> {
  const res = await postJson(
    request,
    `${paymentsBase}/v1/cards`,
    { cardholder_id: cardholderId, pan, expiry_date: '2030-12', card_type: 'debit' },
    headers,
  );
  expect(
    res.status,
    `create card must succeed: ${String(JSON.stringify(res.body)).slice(0, 200)}`,
  ).toBeLessThan(300);
  const body = res.body as { id?: string; pan_last_digits?: string };
  expect(body?.id, 'card must have an id').toBeTruthy();
  logStep(`[payments] card -> ${body.id} (last4 ${body.pan_last_digits ?? '?'})`);
  return { id: body.id as string, panLastDigits: body.pan_last_digits ?? '' };
}

export async function getCard(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  id: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await getJson(request, `${paymentsBase}/v1/cards/${id}`, headers);
  return { status: res.status, body: (res.body ?? {}) as Record<string, unknown> };
}

export async function cardAction(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  id: string,
  action: 'activate' | 'freeze' | 'unfreeze' | 'replace',
  // `replace` is the only lifecycle action with a body: it requires the new
  // card's PAN (`new_pan`). Sending `{}` is a 422 deserialisation error.
  newPan = '4000000000000099',
): Promise<number> {
  const body = action === 'replace' ? { new_pan: newPan } : {};
  const res = await postJson(request, `${paymentsBase}/v1/cards/${id}/${action}`, body, headers);
  logStep(`[payments] card ${id} ${action} -> ${res.status}`);
  return res.status;
}

export async function changePin(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  id: string,
  pinHash: string,
  oldPinHash = '',
): Promise<number> {
  // The API takes PRE-HASHED PINs (`old_pin_hash` / `new_pin_hash`); sending a
  // plain `pin` is a 422 deserialisation error.
  const res = await postJson(
    request,
    `${paymentsBase}/v1/cards/${id}/pin/change`,
    { old_pin_hash: oldPinHash, new_pin_hash: pinHash },
    headers,
  );
  return res.status;
}

/**
 * Verify a PIN and report the OUTCOME, not just the status code.
 *
 * A wrong PIN is a successful request with `verified: false` (and an
 * incremented attempt counter) - not an HTTP error. Asserting a 4xx here would
 * be wrong; the meaningful assertion is the `verified` flag.
 */
export async function verifyPin(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  id: string,
  pinHash: string,
): Promise<{ status: number; verified: boolean }> {
  const res = await postJson(
    request,
    `${paymentsBase}/v1/cards/${id}/pin/verify`,
    { pin_hash: pinHash },
    headers,
  );
  return { status: res.status, verified: Boolean((res.body as { verified?: boolean })?.verified) };
}

export async function listCards(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
): Promise<Array<Record<string, unknown>>> {
  const res = await getJson(request, `${paymentsBase}/v1/cards`, headers);
  expect(res.status).toBe(200);
  const body = res.body as unknown;
  const rows = Array.isArray(body) ? body : ((body as { data?: unknown[] })?.data ?? []);
  return (Array.isArray(rows) ? rows : []) as Array<Record<string, unknown>>;
}

// ── Mandates and metrics ────────────────────────────────────────────────

export async function createMandate(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  opts: { customerId: string; amountLimit?: string; currency?: string; validUntil?: string },
): Promise<string> {
  const res = await postJson(
    request,
    `${paymentsBase}/v1/mandates`,
    {
      customer_id: opts.customerId,
      amount_limit: opts.amountLimit,
      currency: opts.currency ?? 'CAD',
      valid_until: opts.validUntil,
      scheme: 'b8-direct-debit',
    },
    headers,
  );
  const id = (res.body as { id?: string })?.id ?? '';
  if (res.status >= 300 || !id) {
    throw new Error(
      `create mandate failed (${res.status}): ${String(JSON.stringify(res.body)).slice(0, 300)}`,
    );
  }
  logStep(`[payments] mandate -> ${id}`);
  return id;
}

export async function getMandate(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
  id: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await getJson(request, `${paymentsBase}/v1/mandates/${id}`, headers);
  return { status: res.status, body: (res.body ?? {}) as Record<string, unknown> };
}

export async function readMetrics(
  request: APIRequestContext,
  paymentsBase: string,
  headers: CallHeaders,
): Promise<Record<string, unknown>> {
  const res = await getJson(request, `${paymentsBase}/v1/metrics`, headers);
  expect(res.status, 'metrics must be readable').toBe(200);
  return (res.body ?? {}) as Record<string, unknown>;
}
