// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-License-Identifier: Apache-2.0

// fixtures/seed.ts - precondition seeding through supported APIs.
//
// A scenario should spend its assertions on the behaviour under test, not on
// the eight screens needed to reach it. These helpers create the minimum state
// a scenario needs, through the SAME public APIs the apps call.
//
// Two rules they must respect:
//
//   - Never the database. A state that cannot be reached through an API is a
//     product gap.
//   - Never a bypass of authorization. A sign-up goes to the hosted `/v1/sign-up`
//     that the sign-up UI posts; a customer goes through the ledger API as the
//     tenant's own caller.
//
// Anything requiring staff authority uses the caller's session, not a
// platform-operator token: operator tokens are env-locked out of tenant
// customer data by design.

import { type APIRequestContext, expect } from '@playwright/test';

import { postJson, type JsonResponse } from './api.js';
import { logStep } from './log.js';

/** The persona fields a sign-up needs. */
export interface SignupFields {
  email: string;
  password: string;
  firstName: string;
  lastName: string;
}

/**
 * Create a customer identity at the hosted Auth, idempotently.
 *
 * This is the endpoint the app's Sign Up screen posts to, so a seed cannot
 * drift from the real flow. A 409 means the identity already exists, which is
 * success for our purposes: a spec re-run in the same org must not fail here.
 */
export async function seedCustomerIdentity(
  request: APIRequestContext,
  authOrigin: string,
  fields: SignupFields,
): Promise<void> {
  const res = await postJson(request, `${authOrigin}/v1/sign-up`, {
    email: fields.email,
    password: fields.password,
    first_name: fields.firstName,
    last_name: fields.lastName,
  });
  if (res.status !== 201 && res.status !== 409) {
    throw new Error(
      `seed sign-up for ${fields.email} failed with HTTP ${res.status}: ` +
        String(JSON.stringify(res.body)).slice(0, 300),
    );
  }
  logStep(
    `[seed] identity ${fields.email} ${res.status === 409 ? 'already exists' : 'created'}`,
  );
}

/**
 * Create a ledger customer record.
 *
 * A ledger customer is the banking party; the Auth identity is only the
 * credential. Opening an account needs the former, and the ledger links an
 * Auth identity to it separately (`link-auth`), which the app does on first
 * sign-in.
 */
export async function seedLedgerCustomer(
  request: APIRequestContext,
  ledgerBase: string,
  displayName: string,
  email?: string,
): Promise<string> {
  const res: JsonResponse = await postJson(request, `${ledgerBase}/v1/customers`, {
    display_name: displayName,
    ...(email ? { email } : {}),
  });
  // 409 = already present; the list lookup below resolves the id in that case.
  if (res.status !== 201 && res.status !== 200 && res.status !== 409) {
    throw new Error(
      `seed ledger customer ${displayName} failed with HTTP ${res.status}: ` +
        String(JSON.stringify(res.body)).slice(0, 300),
    );
  }
  if (res.status !== 409) {
    const created = res.body as { id?: string };
    if (created?.id) {
      logStep(`[seed] ledger customer ${displayName} -> ${created.id}`);
      return created.id;
    }
  }
  const id = await findCustomerId(request, ledgerBase, email ?? displayName);
  expect(id, `ledger customer ${displayName} must exist after seeding`).toBeTruthy();
  logStep(`[seed] ledger customer ${displayName} already exists -> ${id}`);
  return id;
}

/** Resolve an existing customer id by email (preferred) or display name. */
export async function findCustomerId(
  request: APIRequestContext,
  ledgerBase: string,
  search: string,
): Promise<string> {
  const res = await request.get(
    `${ledgerBase}/v1/customers?search=${encodeURIComponent(search)}`,
    { failOnStatusCode: false },
  );
  const body = (await res.json().catch(() => null)) as unknown;
  const items = Array.isArray(body)
    ? body
    : ((body as { data?: unknown })?.data as unknown) ?? [];
  const rows = (Array.isArray(items) ? items : []) as Array<{ id?: string; email?: string; display_name?: string }>;
  const hit =
    rows.find((r) => (r.email ?? '').toLowerCase() === search.toLowerCase()) ??
    rows.find((r) => (r.display_name ?? '').includes(search)) ??
    rows[0];
  return hit?.id ?? '';
}

/** A product as the catalogue exposes it. */
export interface ProductSummary {
  id: string;
  name: string;
  product_type?: string;
}

/** List activatable products from the ledger catalogue. */
export async function listProducts(
  request: APIRequestContext,
  ledgerBase: string,
): Promise<ProductSummary[]> {
  const res = await request.get(`${ledgerBase}/v1/products`, { failOnStatusCode: false });
  expect(res.status(), 'product catalogue must be readable').toBe(200);
  const body = (await res.json()) as unknown;
  const rows = Array.isArray(body) ? body : (((body as { data?: unknown })?.data as unknown) ?? []);
  return (Array.isArray(rows) ? rows : []) as ProductSummary[];
}

/** Find one product by its display name, failing with the available names. */
export async function findProduct(
  request: APIRequestContext,
  ledgerBase: string,
  name: string,
): Promise<ProductSummary> {
  const products = await listProducts(request, ledgerBase);
  const hit = products.find((p) => (p.name ?? '').toLowerCase() === name.toLowerCase());
  if (!hit) {
    throw new Error(
      `product '${name}' not in the catalogue; available: ` +
        products.map((p) => p.name).join(', '),
    );
  }
  return hit;
}

/**
 * Open an account for a customer on a product.
 *
 * Returns the new account id. This is the same call the Products screen makes
 * when a customer taps Open Account.
 */
export async function openAccount(
  request: APIRequestContext,
  ledgerBase: string,
  customerId: string,
  productId: string,
  nickname: string,
): Promise<string> {
  const res = await postJson(request, `${ledgerBase}/v1/accounts`, {
    customer_id: customerId,
    product_id: productId,
    nickname,
  });
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(
      `open account '${nickname}' failed with HTTP ${res.status}: ` +
        String(JSON.stringify(res.body)).slice(0, 300),
    );
  }
  const created = res.body as { id?: string };
  expect(created?.id, `account '${nickname}' must be created`).toBeTruthy();
  logStep(`[seed] account '${nickname}' -> ${created.id}`);
  return created.id as string;
}

/**
 * Post money into an account.
 *
 * `internalAccount` is the counterparty (a seeded internal account such as the
 * cash-deposit account). The internal account is not visible to customers, so
 * this helper must be called with a STAFF or service caller, never a customer
 * session.
 */
export async function postDeposit(
  request: APIRequestContext,
  ledgerBase: string,
  accountId: string,
  amount: string,
  denomination: string,
  internalAccountId: string,
  idempotencyKey: string,
): Promise<void> {
  const res = await postJson(request, `${ledgerBase}/v1/postings`, {
    idempotency_key: idempotencyKey,
    instructions: [
      {
        instruction_type: 'INBOUND_HARD_SETTLEMENT',
        amount,
        denomination,
        debit_account: internalAccountId,
        credit_account: accountId,
      },
    ],
  });
  if (res.status >= 300) {
    throw new Error(
      `deposit into ${accountId} failed with HTTP ${res.status}: ` +
        String(JSON.stringify(res.body)).slice(0, 300),
    );
  }
  logStep(`[seed] deposited ${amount} ${denomination} into ${accountId}`);
}

/**
 * Read an account's committed balance in one denomination.
 *
 * Returns `null` when no COMMITTED row exists yet (an account with no
 * movement), which is different from a zero balance and worth distinguishing
 * in assertions.
 */
export async function committedBalance(
  request: APIRequestContext,
  ledgerBase: string,
  accountId: string,
  denomination = 'CAD',
  headers: Record<string, string> = {},
): Promise<string | null> {
  const res = await request.get(`${ledgerBase}/v1/accounts/${accountId}/balances`, {
    headers,
    failOnStatusCode: false,
  });
  expect(res.status(), `balances for ${accountId} must be readable`).toBe(200);
  const body = (await res.json()) as unknown;
  const rows = Array.isArray(body)
    ? body
    : ((((body as { data?: unknown })?.data as unknown) ?? body) as unknown);
  const list = (Array.isArray(rows) ? rows : ((rows as { balances?: unknown })?.balances ?? [])) as Array<{
    denomination?: string;
    phase?: string;
    amount?: string;
  }>;
  const row = list.find(
    (b) => (b.phase ?? '').toUpperCase() === 'COMMITTED' && (b.denomination ?? denomination) === denomination,
  );
  return row?.amount ?? null;
}
