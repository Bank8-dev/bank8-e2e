// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/tenant.ts - the run's tenant, read from the metadata global-setup
// writes, plus the URL helpers built from it.
//
// Every spec needs the same three facts: which org/env this process
// provisioned, what the app hostnames are, and how to reach the BFF and Auth
// for those hosts. Keeping the shape in one typed loader means a provisioning
// change is a one-line fix instead of a change in every spec.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** What `tests/global-setup.ts` writes to `.tmp/test-meta.json`. */
export interface TenantMeta {
  runId: string;
  domain: string;
  ibankOrgId: string;
  ibankEnvId: string;
  ibankStaffEnvId: string;
  ibankOrgDomain: string;
  ebankHostname: string;
  adminAppHostname: string;
  etellerHostname: string;
  benEmail: string;
  bobEmail: string;
  aliceEmail: string;
}

const META_PATH = (): string => join(process.cwd(), '.tmp', 'test-meta.json');

/**
 * Load the run metadata written by global setup.
 *
 * Throws with the path when missing: a spec run without global setup would
 * otherwise fail later with an unhelpful undefined-hostname error.
 */
export function loadTenantMeta(): TenantMeta {
  const path = META_PATH();
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch {
    throw new Error(
      `missing ${path} - global setup did not run. Run the suite through ` +
        `playwright (it invokes globalSetup), not a bare runner.`,
    );
  }
  return JSON.parse(raw) as TenantMeta;
}

/** Origin of an app instance, e.g. `https://bank8-ebank.prod.ibankXX.example`. */
export function appOrigin(hostname: string): string {
  return `https://${hostname}`;
}

/**
 * Origin of the BFF that fronts an app instance.
 *
 * The BFF listens on `bff.{app-host}`. That is a SIX-label name, which the
 * proxy's single-level wildcard certificate cannot cover (`*.{app-host}` does
 * not match it) and on-demand ACME issuance is budgeted, so this host is
 * fragile on a fresh run id. The APP origin routes `/auth/*` to the BFF, so
 * prefer it whenever the app origin suffices; use this only for the
 * `/proxy/*` and `/delegate/*` paths that have no app-origin alias.
 */
export function bffOrigin(hostname: string): string {
  return `https://bff.${hostname}`;
}

/**
 * The env slug an app host belongs to.
 *
 * `bank8-eteller.prod.{org}` -> `prod`. Taken from the hostname rather than
 * assumed, because the slug is operator-chosen.
 */
export function envSlugOf(hostname: string): string {
  const parts = hostname.split('.');
  return parts.length >= 2 ? parts[1] : 'prod';
}

/**
 * Origin of the customer (tenant) Auth for an app host's ENV.
 *
 * The runtime context each app serves (`/v1/app/runtime/context`) reports
 * `sentin8_auth_domain` as `https://auth.{env}.{org-domain}` - ENV-scoped, not
 * org-scoped. Verified against a live instance: an eTeller installed at
 * `bank8-eteller.prod.{org}` reports `auth.prod.{org}`.
 *
 * Getting this wrong is not a small mistake: signing in at `auth.{org}`
 * instead answers 401 for a user who exists at the env-scoped host, which reads
 * exactly like a wrong password.
 */
export function tenantAuthOrigin(meta: TenantMeta): string {
  return `https://auth.${envSlugOf(meta.ebankHostname)}.${meta.ibankOrgDomain}`;
}

/**
 * Origin of the staff Auth.
 *
 * Both staff apps (eTeller, Admin) are installed with an explicit `auth_url` of
 * `https://auth.staff.{org-domain}`, which the runtime context reports as
 * `auth_domain`. Staff users live in the staff Auth env, so this is the only
 * host that can authenticate them.
 */
export function staffAuthOrigin(meta: TenantMeta): string {
  return `https://auth.staff.${meta.ibankOrgDomain}`;
}
