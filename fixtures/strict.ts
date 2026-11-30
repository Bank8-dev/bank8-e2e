// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/strict.ts - Playwright fixtures that make the suite's rules
// automatic instead of aspirational.
//
// The README says "any console error or HTTP failure fails the test", and
// `strictpage.ts` implemented the recorder - but no spec ever used it, so the
// claim was not true. These fixtures wire it in, and add the tenant metadata and
// the two browser contexts (staff and customer) that almost every CIBA or
// two-customer scenario needs.
//
// The strict assertion runs on teardown. A negative test that expects a 403
// declares it with `strict.expectHttpFailure(...)`, so the expectation stays
// visible in the spec instead of living in a global ignore list.

import { type BrowserContext, type Page, expect } from '@playwright/test';

import { test as base } from './observer.js';

import { StrictPage, type StrictOptions } from './strictpage.js';
import { loadTenantMeta, type TenantMeta } from './tenant.js';
import { ensureTenantWarm } from './warmup.js';
import { logStep } from './log.js';

/**
 * Benign noise present in this fleet, named with the reason it is benign.
 *
 * - Flutter web bootstrap warns about a missing cache-buster on first load.
 * - Chromium logs `net::ERR_CERT_AUTHORITY_INVALID` retries while an on-demand
 *   ACME leaf is minting; the request succeeds on retry.
 * - The BFF's SSE reconnect path logs a transient `EventSource` failure.
 */
const BENIGN_CONSOLE: RegExp[] = [
  /flutter_bootstrap\.js/i,
  /ERR_CERT_AUTHORITY_INVALID/i,
  /EventSource.*(closed|reconnect)/i,
  /favicon\.ico/i,
];

/**
 * Responses that are normal control flow, not failures.
 *
 * - 401/403 from a session endpoint is how an app discovers it is signed out.
 * - 404 from a runtime-context endpoint is expected before an instance has one.
 * - 304 is a cache revalidation.
 */
function benignResponse(status: number, url: string): boolean {
  if (status === 304) return true;
  if ((status === 401 || status === 403) && /\/(auth\/)?session/.test(url)) return true;
  if (status === 404 && /runtime[-_]context/.test(url)) return true;
  return false;
}

const DEFAULT_STRICT: StrictOptions = {
  ignoreConsole: BENIGN_CONSOLE,
  ignoreResponse: benignResponse,
};

/** Fixtures available to every spec that imports this module's `test`. */
export type BankFixtures = {
  /** The run's tenant facts (org/env, hostnames, staff emails). */
  meta: TenantMeta;
  /** The strict recorder bound to `page`; teardown fails on anything actionable. */
  strict: StrictPage;
  /** A browser context for the STAFF persona (eTeller, Admin). */
  staffContext: BrowserContext;
  /** A browser context for the CUSTOMER persona (eBank, Auth). */
  customerContext: BrowserContext;
  /**
   * A SECOND customer context.
   *
   * Two customers must never share a browser context: cookies (`__session`,
   * `bff-session`) are per-context, so the second persona would silently
   * inherit the first one's session - signing in as Carol on Alice's context
   * just shows Alice's dashboard. Any two-customer scenario (wrong approver,
   * delegation isolation) needs this.
   */
  customer2Context: BrowserContext;
};

export const test = base.extend<BankFixtures>({
  meta: async ({}, use) => {
    const meta = loadTenantMeta();
    // A fresh run provisions new hostnames, whose TLS leaves the ingress mints
    // on demand. Warm them before any spec makes a call, or the first request
    // to each service loses the mint race and surfaces as a 502. Memoized, so
    // this costs one wait per process, not one per test.
    await ensureTenantWarm(meta);
    await use(meta);
  },

  strict: async ({ page }, use) => {
    const strict = new StrictPage(page, { ...DEFAULT_STRICT });
    await use(strict);
    // Assert at teardown so a spec cannot pass and then have the failure lost.
    strict.assertNoFailures();
  },

  staffContext: async ({ browser }, use) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      bypassCSP: true,
    });
    await use(context);
    await context.close();
  },

  customerContext: async ({ browser }, use) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      bypassCSP: true,
    });
    await use(context);
    await context.close();
  },

  customer2Context: async ({ browser }, use) => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      bypassCSP: true,
    });
    await use(context);
    await context.close();
  },
});

export { expect };

/**
 * Open a fresh page in a context and wait for Flutter to publish semantics.
 *
 * Every app here is Flutter web, so "ready" means the semantics tree exists,
 * not that `load` fired. A spec that skips this races the first frame and reads
 * an empty accessibility tree.
 */
export async function openAppPage(context: BrowserContext, url: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await page
    .waitForSelector('flt-semantics, flt-semantics-host, [aria-label]', { timeout: 45_000 })
    .catch(() => {
      logStep(`[strict] ${url} published no semantics within 45s - continuing`);
    });
  return page;
}
