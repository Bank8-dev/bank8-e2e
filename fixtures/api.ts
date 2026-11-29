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
