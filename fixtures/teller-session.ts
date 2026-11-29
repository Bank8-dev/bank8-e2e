// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/teller-session.ts - Bob signed in to eTeller, with the BFF handle.
//
// Why the DELEGATION calls need this session even though `/delegate/start`
// accepts an anonymous caller: the BFF derives the CIBA token's `act` claim
// (who is acting on the customer's account) from the STAFF session. Without
// one, the request is a decoupled-device self-approval with no human attached -
// which is precisely the property a bank cannot ship. Driving the flow as Bob
// is both the realistic path and the one that produces an auditable token.
//
// The returned `request` is the PAGE's request context, so it carries the
// `bff-session` cookie for the eTeller BFF host. Use it for `/delegate/*`; use
// the customer's context for anything the customer does.

import { type BrowserContext, type Page } from '@playwright/test';

import type { TenantMeta } from './tenant.js';
import { appOrigin, bffOrigin } from './tenant.js';
import { Personas } from './testdata.js';
import { staffSignIn, type AuthSession } from './sign-in.js';
import { logStep } from './log.js';

export interface TellerSession {
  page: Page;
  /** Request context carrying Bob's eTeller BFF session. Use for `/delegate/*`. */
  request: Page['request'];
  /** The eTeller instance BFF base. */
  bff: string;
  auth: AuthSession;
  /** The BFF session id (`bff-session`), transport-agnostic as a Bearer. */
  bffSession: string;
  /** The Auth user id behind this staff session. */
  userId: string;
  /** Headers required for any BFF MUTATION (`x-bff-csrf`). */
  mutationHeaders: Record<string, string>;
  close: () => Promise<void>;
}

/** Sign Bob in to eTeller and expose the BFF the delegations are started on. */
export async function openTellerSession(
  context: BrowserContext,
  meta: TenantMeta,
): Promise<TellerSession> {
  const page = await context.newPage();
  await page.goto(appOrigin(meta.etellerHostname), {
    waitUntil: 'domcontentloaded',
    timeout: 45_000,
  });
  const { auth, bffSession, userId } = await staffSignIn(page, context, meta, meta.etellerHostname, Personas.bob);
  const bff = bffOrigin(meta.etellerHostname);
  logStep(`[teller] Bob signed in -> ${bff}`);

  // Every BFF MUTATION must carry `x-bff-csrf` equal to the session's own CSRF
  // token, which is a DIFFERENT value from the session id. It is handed out by
  // `GET /auth/session` - so read it from the authoritative endpoint instead of
  // guessing. Bearer auth does not exempt a mutation here (unlike Auth's own
  // endpoints), so a write without this header is refused with 403.
  const sessionRes = await page.request.get(`${bff}/auth/session`, { failOnStatusCode: false });
  let csrf = '';
  if (sessionRes.ok()) {
    const doc = (await sessionRes.json().catch(() => ({}))) as { csrf_token?: string; csrfToken?: string };
    csrf = doc.csrf_token ?? doc.csrfToken ?? '';
  }
  if (!csrf) logStep('[teller] WARNING: /auth/session returned no csrf token - mutations will 403');
  return {
    page,
    request: page.request,
    bff,
    auth,
    bffSession,
    userId,
    mutationHeaders: csrf ? { 'x-bff-csrf': csrf } : {},
    close: async () => {
      await page.close();
    },
  };
}
