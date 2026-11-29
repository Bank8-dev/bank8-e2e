// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/admin-session.ts - one staff session that all back-office specs share.
//
// The back-office scenarios drive services through the ADMIN instance BFF, so
// they need an admin-app token. Signing Ben in once per spec file and reusing
// the context is both faster and closer to reality: an operations user signs in
// once and then works.
//
// The token lives in the BFF session cookie. Requests made through Playwright's
// `page.request` automatically carry that cookie, which is why the helpers take
// a Page rather than a bare APIRequestContext.

import { type BrowserContext, type Page } from '@playwright/test';

import type { TenantMeta } from './tenant.js';
import { appOrigin, bffOrigin } from './tenant.js';
import { Personas } from './testdata.js';
import { staffSignIn, type AuthSession } from './sign-in.js';
import { logStep } from './log.js';

export interface AdminSession {
  page: Page;
  /** The admin instance BFF base (`https://bff.{admin-host}`). */
  bff: string;
  /** Proxy base for one service, e.g. `proxy('bank8-payments')`. */
  proxy: (service: string) => string;
  auth: AuthSession;
  /** The BFF session id (`bff-session`), usable as a Bearer. */
  bffSession: string;
  /** Headers required for any BFF MUTATION (`x-bff-csrf`). */
  mutationHeaders: Record<string, string>;
  close: () => Promise<void>;
}

/**
 * Sign Ben in to the admin app and expose the BFF proxy helpers.
 *
 * Caller owns the `context`; `close` only closes the page it opened, so a spec
 * can keep the context for teardown.
 */
export async function openAdminSession(
  context: BrowserContext,
  meta: TenantMeta,
): Promise<AdminSession> {
  const page = await context.newPage();
  // Warm the admin origin first: the on-demand certificate mint can make the
  // very first navigation fail while the leaf is being issued.
  await page.goto(appOrigin(meta.adminAppHostname), {
    waitUntil: 'domcontentloaded',
    timeout: 45_000,
  });
  const { auth, bffSession, mutationHeaders } = await staffSignIn(
    page,
    context,
    meta,
    meta.adminAppHostname,
    Personas.ben,
  );
  const bff = bffOrigin(meta.adminAppHostname);
  logStep(`[admin] session open -> ${bff}`);
  return {
    page,
    bff,
    proxy: (service: string) => `${bff}/proxy/${service}`,
    auth,
    bffSession,
    mutationHeaders,
    close: async () => {
      await page.close();
    },
  };
}

/**
 * Warm one service route through the admin BFF.
 *
 * The first call to a freshly enabled service can answer `421 Misdirected
 * Request` ("no Active instance") while the proxy's instance registry catches
 * up with the just-running service. A single cheap GET settles it; retrying
 * here is cheaper and more legible than making every spec tolerate a 421.
 *
 * Returns the status of the final attempt so a caller can assert on it.
 *
 * The budget is deliberately generous (90 s): a service enabled moments ago
 * takes tens of seconds to register as an Active instance, and 421 clears on
 * its own once it does (verified: the same URL answered 421 at +5 s and 200 at
 * +60 s on a fresh run).
 */
export async function warmServiceViaBff(
  session: AdminSession,
  service: string,
  path = '/v1/health',
  attempts = 90,
): Promise<number> {
  let status = 0;
  for (let i = 0; i < attempts; i++) {
    const res = await session.page.request.get(`${session.proxy(service)}${path}`, {
      headers: { Authorization: `Bearer ${session.bffSession}` },
      failOnStatusCode: false,
    });
    status = res.status();
    if (status !== 421 && status !== 502 && status !== 503) return status;
    logStep(`[admin] ${service} not routable yet (${status}) - retrying (${i + 1}/${attempts})`);
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return status;
}
