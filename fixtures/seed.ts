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

import { getJson, getJsonRetrying, postJson, postJsonRetrying, type JsonResponse } from './api.js';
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
  headers?: Record<string, string>,
  authUserId?: string,
  envId?: string,
): Promise<string> {
  const auth: Record<string, string> = headers ? { ...headers } : {};
  // Pin the target environment when the caller names one. A staff token read
  // through the ADMIN BFF proxy resolves `x-sentin8-env-id` to the ADMIN
  // instance's env, which is NOT the prod env the payment data lives in - the
  // customer would be written to the wrong book while cardholders are created
  // in prod, and `create_cardholder` then references a foreign-env customer.
  // `?env_id=` is honoured for staff tokens (org-validated) and scopes both
  // the write and the list read to the SAME environment.
  const q = envId ? `?env_id=${encodeURIComponent(envId)}` : '';
  const createUrl = `${ledgerBase}/v1/customers${q}`;
  // Retrying variant: the ledger host's certificate is minted on demand, and a
  // brand-new run hits the BFF's forward client mid-mint (502 "error sending
  // request for url"). A customer create carries no idempotency key, but it is
  // naturally idempotent by the unique-email rule, so a retry is absorbed.
  const res: JsonResponse = await postJsonRetrying(
    request,
    createUrl,
    { display_name: displayName, ...(email ? { email } : {}), ...(envId ? { env_id: envId } : {}) },
    auth,
  );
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
  // 409 means a customer already exists for that identity. The APP creates this
  // row itself on a customer's first sign-in (`ensureLedgerCustomer`), and it is
  // created WITHOUT an email - so an email lookup alone answers "not found" and
  // this helper used to fail on the second customer in a run. Resolve by the
  // Auth identity (the real key) or the email, preferring the identity match.
  //
  // The lookup is retried: right after a fresh-org install the ledger can be
  // cold (TLS cert mint 502 / policy warm-up 403), and an empty list is then a
  // RACE, not an answer. Poll for the customer to appear within a bounded
  // window before concluding it is absent.
  let visible = await listCustomers(request, ledgerBase, headers ?? {}, envId);
  const found = (): boolean =>
    visible.some((r) => (!!authUserId && (r.sentin8_auth_user_id ?? '') === authUserId)) ||
    (!!email &&
      visible.filter((r) => (r.email ?? '').toLowerCase() === email.toLowerCase()).length === 1);
  for (let attempt = 0; attempt < 12 && !found(); attempt++) {
    await new Promise((r) => setTimeout(r, 500));
    visible = await listCustomers(request, ledgerBase, headers ?? {}, envId);
  }

  // Prefer the Auth-identity match (the real key), then a UNIQUE email match.
  // Two customers with the same email means the seed is looking at a book it
  // did not write to, so the identity match must win there.
  const visibleByIdentity = authUserId
    ? visible.find((r) => (r.sentin8_auth_user_id ?? '') === authUserId)
    : undefined;
  const visibleByEmail =
    email && visible.filter((r) => (r.email ?? '').toLowerCase() === email.toLowerCase()).length === 1
      ? visible.find((r) => (r.email ?? '').toLowerCase() === email.toLowerCase())
      : undefined;
  const candidate = visibleByIdentity?.id ?? visibleByEmail?.id ?? '';

  // A missing row AFTER the create returned 409 means either the ledger was
  // unreachable for this caller (cold / env mismatch -> empty list) or the row
  // exists in a DIFFERENT env. Name the actual situation rather than emitting a
  // bare "must be resolvable" assertion.
  if (!candidate) {
    throw new Error(
      `[seed] ledger customer '${displayName}' could not be found after the ` +
        `create answered 409 (${visible.length} customers visible). If the ` +
        `list is EMPTY the ledger was unreachable for this caller; if it has ` +
        `rows, the customer exists in a DIFFERENT env. Neither is a real ` +
        `customer-not-created - re-check the ledger host/env, then retry.`,
    );
  }

  const id = candidate;
  logStep(`[seed] ledger customer ${displayName} resolved -> ${id}`);
  return id;
}

/** Resolve an existing customer id by email (preferred) or display name. */
export async function findCustomerId(
  request: APIRequestContext,
  ledgerBase: string,
  search: string,
  headers: Record<string, string> = {},
): Promise<string> {
  // The list is tenant-scoped: without the caller's auth headers this returns an
  // empty set, which reads as "the customer was never created".
  const res = await request.get(
    `${ledgerBase}/v1/customers?search=${encodeURIComponent(search)}`,
    { headers, failOnStatusCode: false },
  );
  const body = (await res.json().catch(() => null)) as unknown;
  const unwrapped = (body as { data?: unknown })?.data ?? body;
  const items = Array.isArray(unwrapped)
    ? unwrapped
    : ((unwrapped as { accounts?: unknown })?.accounts ?? []);
  const rows = (Array.isArray(items) ? items : []) as Array<{ id?: string; email?: string; display_name?: string }>;
  // Match the EMAIL exactly. Falling back to display_name or rows[0] is wrong
  // here: several customers legitimately share a display name, and picking the
  // first row silently returns SOMEONE ELSE's customer - which then produces a
  // delegation against the wrong party.
  const hit = rows.find((r) => (r.email ?? '').toLowerCase() === search.toLowerCase());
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
  headers?: Record<string, string>,
): Promise<ProductSummary[]> {
  // `getJsonRetrying`, not a bare GET: this is a cold-read on a fresh env and
  // the first `/v1/products` can land during the ledger TLS-cert mint (502) or
  // policy warm-up, which a plain GET turns into "product catalogue must be
  // readable". Retrying absorbs the transient.
  const res = await getJsonRetrying(request, `${ledgerBase}/v1/products`, headers ?? {});
  expect(res.status, 'product catalogue must be readable').toBe(200);
  const body = res.body as unknown;
  const rows = Array.isArray(body) ? body : (((body as { data?: unknown })?.data as unknown) ?? []);
  return (Array.isArray(rows) ? rows : []) as ProductSummary[];
}

/** Find one product by its display name, failing with the available names. */
export async function findProduct(
  request: APIRequestContext,
  ledgerBase: string,
  name: string,
  headers?: Record<string, string>,
): Promise<ProductSummary> {
  const products = await listProducts(request, ledgerBase, headers);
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
  headers?: Record<string, string>,
  accountType = 'customer',
  denomination = 'CAD',
): Promise<string> {
  const res = await postJsonRetrying(
    request,
    `${ledgerBase}/v1/accounts`,
    {
      // Omitted entirely when empty: the field is `Option<Uuid>`, so an empty
      // STRING fails deserialisation. A customer opening their own account
      // sends no customer_id at all - the ledger derives it from the caller's
      // linked identity.
      ...(customerId ? { customer_id: customerId } : {}),
      product_id: productId,
      // `account_type` is REQUIRED even though the product implies it: it
      // distinguishes a customer holding from an internal counterparty
      // account, and the holder-scoped RLS filter keys on it.
      account_type: accountType,
      nickname,
      denomination,
    },
    headers ?? {},
  );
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

/**
 * Ensure the ledger catalogue has the three standard retail products.
 *
 * Global setup provisions services and apps but no PRODUCTS: products are
 * tenant business data, created by an administrator. The lifecycle spec creates
 * them through the Admin UI, which is right for the spec about product
 * authoring - but every other spec that needs an account to exist should not
 * have to replay that screen journey. Seeding them here is the same public
 * `POST /v1/products` + `/activate` an administrator would call.
 *
 * Idempotent: an existing product with the same name is reused.
 */
export async function ensureRetailProducts(
  request: APIRequestContext,
  ledgerBase: string,
  headers: Record<string, string>,
): Promise<ProductSummary[]> {
  const wanted = [
    { product_type: 'current_account', name: 'iBank Checking' },
    { product_type: 'savings_account', name: 'iBank Savings' },
    { product_type: 'credit_card', name: 'iBank Credit Card' },
  ];
  // NOT `.catch(() => [])`. Swallowing a listing failure turns find-or-create
  // into ALWAYS-CREATE: every run posts another iBank Checking (7 duplicates
  // accrued on a reused env), the Products page fills with identical cards,
  // and a click on "iBank Checking" lands on whichever copy it meets first.
  // A catalogue we cannot read is a precondition failure, so let it throw.
  const existing = await listProducts(request, ledgerBase, headers);
  const out: ProductSummary[] = [];

  for (const spec of wanted) {
    const found = existing.find((p) => (p.name ?? '') === spec.name);
    if (found) {
      out.push(found);
      continue;
    }
    const created = await postJsonRetrying(
      request,
      `${ledgerBase}/v1/products`,
      { product_type: spec.product_type, name: spec.name, parameters: {}, modules: {} },
      headers,
    );
    if (created.status >= 300) {
      throw new Error(
        `seed product '${spec.name}' failed (${created.status}): ` +
          String(JSON.stringify(created.body)).slice(0, 200),
      );
    }
    const product = created.body as ProductSummary;
    // A product must be ACTIVE before an account can reference it.
    const activated = await postJson(
      request,
      `${ledgerBase}/v1/products/${product.id}/activate`,
      {},
      headers,
    );
    if (activated.status >= 300) {
      logStep(
        `[seed] product '${spec.name}' could not be activated (${activated.status}) - ` +
          `accounts may refuse it`,
      );
    }
    logStep(`[seed] product '${spec.name}' -> ${product.id}`);
    out.push(product);
  }
  return out;
}

/**
 * Link a ledger customer to an Auth identity.
 *
 * Until this link exists, a CIBA delegation reads NOTHING: the delegated token
 * is scoped to the identity behind the login hint, and the ledger's
 * holder-scoped RLS matches accounts through `customers.sentin8_auth_user_id`.
 * An unlinked customer therefore answers `200 []`, which is indistinguishable
 * from "the delegation does not work" - and that is exactly how it presents.
 *
 * The app performs this link on a customer's first sign-in; a seeded customer
 * must do it explicitly.
 */
export async function linkAuthIdentity(
  request: APIRequestContext,
  ledgerBase: string,
  customerId: string,
  authUserId: string,
  headers: Record<string, string>,
): Promise<void> {
  if (!customerId || !authUserId) {
    // Nothing to link: either id is missing, and posting to `/customers//link-auth`
    // would fail in a way that reads like an auth bug. Skip with a log.
    logStep(`[seed] link-auth skipped (customer='${customerId}' user='${authUserId}')`);
    return;
  }
  const res = await postJsonRetrying(
    request,
    `${ledgerBase}/v1/customers/${customerId}/link-auth`,
    { sentin8_auth_user_id: authUserId },
    headers,
  );
  // 409 = already linked to THIS identity, which is the desired end state.
  if (res.status >= 300 && res.status !== 409) {
    logStep(
      `[seed] link-auth for ${customerId} answered ${res.status}: ` +
        String(JSON.stringify(res.body)).slice(0, 160),
    );
    return;
  }
  logStep(`[seed] customer ${customerId} linked to auth user ${authUserId}`);
}

/**
 * The Auth user id for an email, read from the Auth admin surface.
 *
 * `customerSignIn` already returns a session for the identity; this resolves the
 * numeric/session-independent USER id that the ledger stores.
 */
export async function resolveAuthUserId(
  request: APIRequestContext,
  authAdminBase: string,
  email: string,
  headers: Record<string, string>,
): Promise<string> {
  const res = await getJson(request, `${authAdminBase}/v1/admin/users?limit=200`, headers);
  if (res.status >= 300) return '';
  const root = res.body as { users?: Array<{ id: string; email: string }> } | Array<{ id: string; email: string }>;
  const users = Array.isArray(root) ? root : (root?.users ?? []);
  return users.find((u) => (u.email ?? '').toLowerCase() === email.toLowerCase())?.id ?? '';
}

/**
 * Open an account THROUGH THE CUSTOMER APP.
 *
 * The ledger refuses a self-service account create unless the caller's Auth
 * identity is linked to a customer row, and the app creates/link that row on
 * demand (`ensureLedgerCustomer`) before posting. Reproducing that handshake by
 * API is possible but couples a spec to an internal ordering that the app owns -
 * and a customer opening an account is a UI journey anyway.
 *
 * Requires the caller to already be signed in to eBank on `page`.
 */
export async function openAccountViaApp(
  page: import('@playwright/test').Page,
  productName: string,
  nickname: string,
): Promise<void> {
  const {
    clickFlutterButton,
    getFlutterTexts,
    typeFlutterField,
    typeFlutterFieldByIndex,
    waitForFlutterSemantics,
    waitForFlutterText,
  } = await import('./harness.js');

  // Products -> the product card -> detail form.
  await waitForFlutterSemantics(page, 3_000);
  await clickFlutterButton(page, 'Products', true);
  await page.waitForTimeout(600);
  await waitForFlutterText(page, productName, 10_000);

  // The DETAIL FORM is the only screen that carries the nickname label, and
  // "Open Account" is NOT a navigation signal: the products LIST renders one
  // "Open Account" button per card (and each card's name also appears inside
  // its own button label), so waiting for that text succeeds while still on
  // the list. The click is dispatched a few times until the form appears: a
  // click that lands while the list is still laying out is dropped silently
  // (observed in the CIBA assisted suite - the page stayed on the list and
  // the subsequent field lookup failed).
  const nicknameLabel = 'Account Name (Nickname)';
  let onDetailForm = false;
  for (let attempt = 0; attempt < 5 && !onDetailForm; attempt++) {
    // Click the CARD, not the name. The product card is the only button
    // whose accessible name starts with the product and also mentions the
    // currency - clicking by NAME can hit a label with no handler.
    //
    // Use Playwright's ROLE locator (what the lifecycle spec does): it
    // resolves the accessibility tree, scrolls the card into view first, and
    // clicks with a real pointer event. A raw `page.mouse.click` at a
    // getBoundingClientRect centre is unreliable here - CanvasKit can keep
    // duplicated/off-screen semantics nodes from a previous route, so the
    // first rect can belong to a node the user cannot see (observed in the
    // CIBA assisted suite: the page stayed on the product list).
    const card = page.getByRole('button', { name: productName, exact: false }).first();
    if ((await card.count()) > 0) {
      await card.scrollIntoViewIfNeeded().catch(() => undefined);
      await card.click({ force: true }).catch(async () => {
        await clickFlutterButton(page, productName);
      });
    } else {
      // Fall back to the text click, which still works when the card exposes
      // a different accessible name.
      await clickFlutterButton(page, productName);
    }
    // The detail form is the signal; anything shorter and the next lookup
    // races the route transition.
    onDetailForm = await waitForFlutterText(page, nicknameLabel, 5_000)
      .then(() => true)
      .catch(() => false);
    if (!onDetailForm) {
      logStep(
        `[seed] product detail did not open for '${productName}' (attempt ${attempt + 1}) - retrying`,
      );
      await page.waitForTimeout(600);
    }
  }
  if (!onDetailForm) {
    throw new Error(
      `product detail form for '${productName}' never opened: ` +
        (await getFlutterTexts(page).catch(() => [] as string[])).slice(0, 12).join(' | '),
    );
  }
  await waitForFlutterSemantics(page, 3_000);
  await waitForFlutterText(page, 'Open Account', 10_000);

  // The nickname field renders with the label as a SIBLING text node, so a
  // label-scoped lookup can miss it; it is the only textbox on this form.
  //
  // Verify the value actually reached the field before submitting: the form is
  // rebuilt when the page settles, so an early write can land in a discarded
  // editing host and the submit then no-ops with no error - which reads as a
  // dead button.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await typeFlutterField(page, 'Account Name (Nickname)', nickname);
    } catch {
      await typeFlutterFieldByIndex(page, 0, nickname);
    }
    await page.waitForTimeout(400);
    const held = await page.evaluate(() =>
      Array.from(document.querySelectorAll('input')).map((e) => (e as HTMLInputElement).value ?? ''),
    );
    if (held.some((v) => v.includes(nickname))) break;
    logStep(`[seed] nickname not in the field yet (attempt ${attempt + 1})`);
    await page.waitForTimeout(500);
  }
  await page.waitForTimeout(300);

  // Click and CONFIRM. The submit is a form post; if the click lands while the
  // form is still laying out it is dropped with no error, which looks like a
  // dead button.
  //
  // The success signal is the app NAVIGATING BACK (the detail page pops after
  // the create; see product_detail_page.dart - a SnackBar is shown then
  // Navigator.pop). A SnackBar frequently has no semantics node in the
  // CanvasKit tree, so waiting for its text makes the confirmation flaky even
  // when the account was really opened: the POST returns 200 and the form
  // disappears, and this loop kept re-clicking a button that was no longer
  // mounted. Treat "form gone" (no Open Account submit button AND no nickname
  // field) as success, and fall back to the toast text when it IS visible.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    await clickFlutterButton(page, 'Open Account', true, 4_000).catch(() => undefined);
    for (let wait = 0; wait < 12; wait++) {
      await page.waitForTimeout(500);
      const text = (await getFlutterTexts(page).catch(() => [] as string[])).join(' ');
      if (text.includes('Account opened successfully')) {
        logStep(`[seed] account '${nickname}' opened via the app (toast)`);
        return;
      }
      // Form gone: the app popped the detail page. The create succeeded.
      const formGone = !text.includes('Account Name (Nickname)');
      const productsVisible = text.includes('Browse and open');
      if (formGone && productsVisible) {
        logStep(`[seed] account '${nickname}' opened via the app (form dismissed)`);
        return;
      }
    }
  }
  // Last resort: the POST may have SUCCEEDED while the app failed to pop or
  // publish the confirmation (CanvasKit can drop the SnackBar and lags the
  // semantics tree). The page's own session can ask the same proxy the app
  // itself calls - a real create must never be reported as a failure, and a
  // missing account never as a success.
  try {
    const origin = new URL(page.url()).origin;
    const res = await page.request.get(
      `${origin}/proxy/bank8-ledger/v1/accounts`,
      { failOnStatusCode: false },
    );
    if (res.ok()) {
      const body = (await res.json().catch(() => undefined)) as unknown;
      const rows = Array.isArray(body)
        ? body
        : Array.isArray((body as { data?: unknown })?.data)
          ? ((body as { data: unknown[] }).data)
          : [];
      if (rows.some((r) => (r as { nickname?: string }).nickname === nickname)) {
        logStep(`[seed] account '${nickname}' exists per the app API (UI confirmation lost)`);
        return;
      }
    }
  } catch {
    // fall through to the honest failure below
  }

  throw new Error(
    `opening '${nickname}' in the app did not confirm; page said: ` +
      (await getFlutterTexts(page).catch(() => [] as string[])).slice(0, 12).join(' | '),
  );
}

/** All customers visible to the caller, for identity/email resolution. */
async function listCustomers(
  request: APIRequestContext,
  ledgerBase: string,
  headers: Record<string, string>,
  envId?: string,
): Promise<Array<{ id: string; email?: string; sentin8_auth_user_id?: string }>> {
  // `getJsonRetrying`, not `getJson`: this read is the post-409 resolution step,
  // so it routinely runs seconds after a fresh-org install when the ledger is
  // still warming (TLS cert mint 502 / policy warm-up 403). A plain `getJson`
  // returns `[]` for those transients, which surfaces as "0 customers visible"
  // and reads like the customer was never created. Retrying absorbs the race.
  // `?env_id=` pins the read to the SAME env the row was written to.
  const q = envId ? `?env_id=${encodeURIComponent(envId)}` : '';
  const res = await getJsonRetrying(request, `${ledgerBase}/v1/customers${q}`, headers);
  if (res.status >= 300) return [];
  const body = res.body as unknown;
  const unwrapped = (body as { data?: unknown })?.data ?? body;
  const rows = Array.isArray(unwrapped)
    ? unwrapped
    : ((unwrapped as { customers?: unknown })?.customers ?? []);
  return (Array.isArray(rows) ? rows : []) as Array<{
    id: string;
    email?: string;
    sentin8_auth_user_id?: string;
  }>;
}
