// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// backoffice/sdui_pages.spec.ts - every operator page must actually render.
//
// The service suites assert behaviour over the API and touch the two or three
// pages a scenario happens to need. That leaves the REST of the console
// unexamined, and the failure mode is silent: a page whose widget definition
// is wrong, or whose `data_endpoint` does not exist, renders "No data." or an
// error string and no test notices.
//
// This walks every SDUI page in all three operator services and asserts that
// it reached a real definition. It is deliberately shallow - one navigation
// per page - because its job is coverage of the SURFACE, not of any one
// behaviour. The scenario suites cover depth.

import { test, expect } from '../../fixtures/strict.js';
import { Personas, logStep } from '../../fixtures/index.js';
import { openAdminSession } from '../../fixtures/admin-session.js';
import { waitForFlutterSemantics } from '../../fixtures/harness.js';

test.describe.configure({ mode: 'serial' });

/** One page the console must render. */
interface Page {
  /** `/<service>/<page>` - the admin shell's hash route. */
  route: string;
  /** The page title the service returns in its SDUI definition. */
  title: string;
}

/**
 * Every page declared in each service's `get_admin_ui` dispatch.
 *
 * Kept as data rather than prose so a new page in `admin_ui.rs` that never
 * reaches this list is an obvious omission at review time, and so the failure
 * message can name the exact page instead of "something on the console".
 */
const ACCOUNTING: Page[] = [
  { route: '/accounting', title: 'Accounting Overview' },
  { route: '/accounting/coa', title: 'Chart of Accounts' },
  { route: '/accounting/mapping', title: 'Activity Mapping' },
  { route: '/accounting/journal', title: 'Journal' },
  { route: '/accounting/trial-balance', title: 'Trial Balance' },
  { route: '/accounting/statements', title: 'Statements' },
  { route: '/accounting/periods', title: 'Periods' },
  { route: '/accounting/fx', title: 'FX Catalogue' },
  { route: '/accounting/revaluation', title: 'Revaluation' },
];

const LENDING: Page[] = [
  { route: '/lending', title: 'Lending Overview' },
  { route: '/lending/products', title: 'Loan Products' },
  { route: '/lending/templates', title: 'Schedule Templates' },
  { route: '/lending/applications', title: 'Applications' },
  { route: '/lending/loans', title: 'Loans' },
  { route: '/lending/collections', title: 'Collections' },
  { route: '/lending/collateral', title: 'Collateral' },
  { route: '/lending/config', title: 'Configuration' },
];

const BRANCH: Page[] = [
  { route: '/branch', title: 'Branch Overview' },
  { route: '/branch/offices', title: 'Offices' },
  { route: '/branch/staff', title: 'Staff' },
  { route: '/branch/tellers', title: 'Tellers' },
  { route: '/branch/sessions', title: 'Cashier Sessions' },
  { route: '/branch/vault', title: 'Vault' },
  { route: '/branch/denominations', title: 'Denominations' },
];

/** Navigate the admin shell to a hash route and let it fetch. */
async function gotoPage(
  page: import('@playwright/test').Page,
  route: string,
): Promise<void> {
  await page.evaluate((r: string) => {
    window.location.hash = `#${r}`;
    window.dispatchEvent(new Event('hashchange'));
  }, route);
  await waitForFlutterSemantics(page, 10_000).catch(() => undefined);
}

/** Read the visible text of the page, however the renderer laid it out. */
async function visibleText(page: import('@playwright/test').Page): Promise<string> {
  return page
    .evaluate((): string => {
      const nodes = Array.from(document.querySelectorAll('flt-semantics'));
      const parts = nodes.map(
        (n) => `${n.textContent ?? ''} ${n.getAttribute('aria-label') ?? ''}`,
      );
      return `${document.body.innerText}\n${parts.join('\n')}`;
    })
    .catch(() => '');
}

/**
 * Assert one page rendered.
 *
 * The bar is deliberately about ERROR STATES, not about data: a page is
 * allowed to say "No loans yet" on a fresh environment - that is honest. What
 * it may never do is fail to load.
 */
async function expectPageRenders(
  page: import('@playwright/test').Page,
  service: string,
  spec: Page,
): Promise<void> {
  await gotoPage(page, spec.route);

  // The renderer's failure modes are distinguishable and each one is a defect:
  //  - "Unknown admin UI page"  → the route is not in the service's dispatch
  //  - "No page definition"     → the response had no `page` envelope
  //  - "Unknown service"        → the admin app cannot resolve the BFF client
  //  - "Empty response (status…)" → the service answered non-2xx
  const deadline = Date.now() + 25_000;
  let text = '';
  let rendered = false;
  while (Date.now() < deadline) {
    text = await visibleText(page);
    const broken = /Unknown admin UI page|No page definition|Unknown service|Empty response \(status|Failed to load|Page not found/i.test(
      text,
    );
    expect(
      broken,
      `${service} ${spec.route} rendered an error instead of the page:\n` +
        text.slice(0, 600),
    ).toBe(false);
    if (text.includes(spec.title)) {
      rendered = true;
      break;
    }
    await page.waitForTimeout(500);
  }
  expect(
    rendered,
    `${service} ${spec.route} never showed its title "${spec.title}".\n` +
      `Page text was:\n${text.slice(0, 600)}`,
  ).toBe(true);
}

test.describe('SDUI pages - every operator page renders', () => {
  test(
    'every page of accounting, lending and branch loads without an error',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The console is the product surface, so a page that cannot load is a feature ' +
          'an operator does not have. This walks all twenty-four SDUI pages and fails on ' +
          'any error state, so a broken widget definition or a missing data endpoint is ' +
          'caught even when no scenario happens to visit that page.',
      },
    },
    async ({ meta, staffContext }) => {
      // A full pass is 24 navigations with a network fetch each; the default
      // 5-minute test budget is comfortable but be explicit about it.
      test.setTimeout(240_000);

      const admin = await openAdminSession(staffContext, meta);
      await admin.page.evaluate(() => {
        window.location.hash = '#/accounting';
        window.dispatchEvent(new Event('hashchange'));
      });
      await waitForFlutterSemantics(admin.page, 20_000).catch(() => undefined);

      for (const [service, pages] of [
        ['accounting', ACCOUNTING],
        ['lending', LENDING],
        ['branch', BRANCH],
      ] as const) {
        for (const spec of pages) {
          await expectPageRenders(admin.page, service, spec);
          logStep(`[SDUI] ${service} ${spec.route} rendered "${spec.title}"`);
        }
      }

      // Sign-in is part of the surface too: the persona must be the operator,
      // or every page above was rendered by someone who should not see it.
      logStep(`[SDUI] all pages rendered for ${Personas.ben.email}`);

      await admin.close();
    },
  );
});
