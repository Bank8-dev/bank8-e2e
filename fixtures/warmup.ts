// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/warmup.ts - wait for a fresh run's on-demand TLS leaves to exist.
//
// Every run provisions a NEW org domain, so every tenant hostname is new. The
// ingress mints each leaf on demand (ACME), and a BFF's forward client that
// connects during that mint fails with `502 upstream error: error sending
// request for url (...)`. The upstream logs "cert registered on-demand" a few
// milliseconds later - the request simply lost the race.
//
// This is a real property of the deployment, not a test defect: the browser
// absorbs it (a retry succeeds), and so must the suite. Warming proactively is
// cheaper than retrying every affected call, and it makes the failure mode
// explicit: if a route really is broken, warmup times out and names it.
//
// Idempotent and memoized per process: a suite with ten specs pays for the
// warmup once.

import { logStep } from './log.js';
import type { TenantMeta } from './tenant.js';

/** One representative route per service the suite drives. */
const SERVICE_ROUTES: Array<{ name: string; url: (meta: TenantMeta) => string }> = [
  {
    name: 'ledger',
    url: (m) => `https://bank8-ledger.prod.${m.ibankOrgDomain}/v1/health`,
  },
  {
    name: 'payments',
    url: (m) => `https://bank8-payments.prod.${m.ibankOrgDomain}/v1/health`,
  },
  {
    name: 'lending',
    url: (m) => `https://bank8-lending.prod.${m.ibankOrgDomain}/v1/health`,
  },
  {
    name: 'branch',
    url: (m) => `https://bank8-branch.prod.${m.ibankOrgDomain}/v1/health`,
  },
  {
    name: 'accounting',
    url: (m) => `https://bank8-accounting.prod.${m.ibankOrgDomain}/v1/health`,
  },
  {
    name: 'compliance',
    url: (m) => `https://bank8-compliance.prod.${m.ibankOrgDomain}/v1/health`,
  },
  {
    name: 'risk',
    url: (m) => `https://bank8-risk.prod.${m.ibankOrgDomain}/v1/health`,
  },
  {
    name: 'reporting',
    url: (m) => `https://bank8-reporting.prod.${m.ibankOrgDomain}/v1/health`,
  },
];

/** Hostnames whose certificates must exist before a browser touches them. */
function appHostnames(meta: TenantMeta): string[] {
  return [meta.adminAppHostname, meta.ebankHostname, meta.etellerHostname];
}

const warmed = new Map<string, Promise<void>>();

/**
 * Wait until every tenant service route answers over TLS, and every app host
 * has a certificate.
 *
 * ANY HTTP verdict (200, 401, 404) proves the leaf exists; only a connection
 * or DNS failure means "not minted yet". A route that never answers is a real
 * provisioning failure and the error says which one.
 */
export async function ensureTenantWarm(meta: TenantMeta): Promise<void> {
  const key = meta.runId;
  const existing = warmed.get(key);
  if (existing) return existing;

  const promise = (async () => {
    const deadline = Date.now() + 90_000;
    const pending = new Map<string, string>();
    for (const route of SERVICE_ROUTES) pending.set(route.name, route.url(meta));
    for (const host of appHostnames(meta)) pending.set(host, `https://${host}/`);

    while (Date.now() < deadline && pending.size > 0) {
      for (const [name, url] of Array.from(pending.entries())) {
        try {
          // Any HTTP status means the TLS handshake (and therefore the leaf)
          // succeeded. We ignore the response entirely.
          await fetch(url, { signal: AbortSignal.timeout(8_000) });
          pending.delete(name);
        } catch {
          // Not minted yet (or DNS not ready) - retried on the next pass.
        }
      }
      if (pending.size > 0) await new Promise((r) => setTimeout(r, 750));
    }

    if (pending.size > 0) {
      // WARN, do not throw. A service that has not minted a leaf yet is not
      // necessarily broken - it may simply not be enabled on this env, and the
      // spec that needs it will fail with its own clear error. Throwing here
      // fails EVERY spec in the process, including ones that never touch it
      // (observed: a CIBA run failed because `payments` was slow to warm).
      logStep(
        `[warmup] ${meta.runId}: unresolved after 90s: ${Array.from(pending.keys()).join(', ')} ` +
          '(continuing - the spec that needs it will report a concrete error)',
      );
    } else {
      logStep(`[warmup] ${meta.runId}: services + app hosts are TLS-ready`);
    }
  })();

  warmed.set(key, promise);
  return promise;
}
