// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/api.ts - server-side assertions and preconditions over HTTP.
//
// The suite's two rules shape this file:
//
//   1. Every mutation asserts the server-side effect. So a spec needs a way to
//      ask the service "what is true now", from outside the UI.
//   2. Preconditions are seeded through a supported API, never through the
//      database. So a spec needs a way to create a customer or a CIBA request
//      without clicking through eight screens first.
//
// Requests ride the PLAYWRIGHT request context, not a hand-rolled client: it
// already honours `ignoreHTTPSErrors` (the fleet CA) and it carries the
// browser's cookie jar, which is what makes a session-authenticated call work
// from a spec that signed in through the UI.
//
// TLS rule: never disable verification. The fleet CA is trusted through the
// context, and a certificate rejection is a provisioning defect to fix at the
// source.

import { type APIRequestContext, type APIResponse } from '@playwright/test';

/** A response plus its parsed body, for the envelope shapes the BFF returns. */
export interface JsonResponse {
  status: number;
  body: unknown;
}

/**
 * Unwrap the BFF proxy's data envelope.
 *
 * The proxy may return the resource bare, `{data: ...}`, or
 * `{data: {accounts: [...]}}` depending on the service. Specs should not each
 * re-implement this three-way guess.
 */
export function unwrap<T>(body: unknown, key?: string): T {
  const root = body as Record<string, unknown> | null;
  if (root && typeof root === 'object' && 'data' in root) {
    const data = root['data'];
    if (key && data && typeof data === 'object' && key in (data as object)) {
      return (data as Record<string, unknown>)[key] as T;
    }
    return data as T;
  }
  if (key && root && typeof root === 'object' && key in root) {
    return root[key] as T;
  }
  return body as T;
}

/** GET JSON, failing loudly with the response text when the status is not 2xx. */
export async function getJson(
  request: APIRequestContext,
  url: string,
  headers: Record<string, string> = {},
): Promise<JsonResponse> {
  const res: APIResponse = await request.get(url, { headers, failOnStatusCode: false });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    // Leave the raw text; the caller's assertion will show it.
  }
  return { status: res.status(), body };
}

/**
 * True when a response is the ingress TLS-mint race rather than a real failure.
 *
 * A BFF forwards to a tenant service over a connection that must present that
 * service's freshly minted certificate. The very first request on a new run can
 * arrive microseconds before the mint completes and comes back as
 * `502 upstream error: error sending request for url (...)`. The next attempt
 * succeeds, which is why the browser never shows it.
 *
 * Narrow on purpose: it must name the upstream transport failure AND a 502.
 * A genuine 502 from a broken service does not contain this text, and every
 * other status is left alone.
 */
function isMintRace(status: number, body: unknown): boolean {
  if (![502, 503, 403, 500].includes(status)) return false;
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? '');
  // The TLS-mint race: the upstream certificate is being issued.
  if (/error sending request for url/i.test(text)) return true;
  // Policy warm-up: a freshly provisioned env has its policy sets seeded by an
  // async Flow workflow. A call that lands inside that window is denied with
  // "forbidden by policy", which clears on retry - the same transient the CLI's
  // `cliCallSettled` exists for. A GENUINE authorization denial is a different
  // shape, so match the transient wording specifically.
  if (status === 403 && /forbidden by policy/i.test(text)) return true;
  // Policy-cache warm-up: `sentin8_shield` denies fail-closed with
  // "no_set_for_env - no policy set loaded for this env" while its set cache is
  // still being populated, then answers a sync reload and serves the SAME
  // request on retry. The service logs the warning and the 500, so this is a
  // cold-start race and not a real denial.
  if (status === 500 && /no_set_for_env/i.test(text)) return true;
  return false;
}

/** Retry an idempotent read through the mint race. */
export async function getJsonRetrying(
  request: APIRequestContext,
  url: string,
  headers: Record<string, string> = {},
  attempts = 30,
): Promise<JsonResponse> {
  let last: JsonResponse = { status: 0, body: null };
  for (let i = 0; i < attempts; i++) {
    last = await getJson(request, url, headers);
    if (!isMintRace(last.status, last.body)) return last;
    await new Promise((r) => setTimeout(r, 500));
  }
  return last;
}

/** POST JSON with an optional body. Same failure reporting as `getJson`. */
export async function postJson(
  request: APIRequestContext,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<JsonResponse> {
  const res: APIResponse = await request.post(url, {
    data: body as Record<string, unknown> | undefined,
    headers,
    failOnStatusCode: false,
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // Leave the raw text.
  }
  return { status: res.status(), body: parsed };
}

/**
 * POST with the same mint-race tolerance as `getJsonRetrying`.
 *
 * Only safe because every caller here sends an idempotency key: a retry after
 * a 502 that the upstream actually processed is absorbed by the service rather
 * than duplicating the effect.
 */
export async function postJsonRetrying(
  request: APIRequestContext,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
  attempts = 30,
): Promise<JsonResponse> {
  let last: JsonResponse = { status: 0, body: null };
  for (let i = 0; i < attempts; i++) {
    last = await postJson(request, url, body, headers);
    if (!isMintRace(last.status, last.body)) return last;
    await new Promise((r) => setTimeout(r, 500));
  }
  return last;
}

/**
 * Headers that let a cookie-authenticated Auth mutation pass the CSRF check.
 *
 * Auth requires `X-Sentin8-CSRF` to EQUAL the `__session` token for any
 * mutation authenticated by cookie. The value comes from the cookie the
 * browser already holds, so it is read per-call rather than cached.
 */
export function csrfFromCookie(cookies: Array<{ name: string; value: string }>): Record<string, string> {
  const session = cookies.find((c) => c.name === '__session');
  return session ? { 'X-Sentin8-CSRF': session.value } : {};
}

/** Read one cookie value from a context, or '' when absent. */
export async function cookieValue(
  context: { cookies(): Promise<Array<{ name: string; value: string }>> },
  name: string,
): Promise<string> {
  const cookies = await context.cookies();
  return cookies.find((c) => c.name === name)?.value ?? '';
}
