// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// tests/global-setup.ts - runs ONCE before all test files.
//
// Platform setup happens entirely through the sentin8-cli binary (no Dash
// browser flows - Dash coverage lives in the sentin8 e2e suite):
//
//   1. CLI sign-in (Bill, platform operator) via headless device flow.
//   2. iBank org + staff/prod envs via `sys org create` / `sys env create`.
//   3. Vertical services (ledger, payments, openfin8-ca) enabled on prod env.
//   4. App instances (eBank, eTeller, Admin) installed from store listings.
//   5. Staff users (Ben org-admin, Bob teller) + group membership.
//
// The resulting org/env/hostname data is written to .tmp/test-meta.json
// and read by the lifecycle spec. UI tests then drive ONLY the four bank8
// apps (admin, ebank, eteller) - the recipient journey lives in openfin8-e2e.

import { Personas, RUN_ID, DOMAIN, TENANT_DOMAINS } from '../fixtures/testdata.js';
import { runCli, cliCall, cliDo, cliDoSettled, cliSignIn, cliRefreshToken, cliCallSettled, assertCliOk } from '../fixtures/cli.js';
import { logStep } from '../fixtures/log.js';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';

const META_PATH = join(process.cwd(), '.tmp', 'test-meta.json');

let _done = false;

export async function globalSetup(): Promise<void> {
  if (_done) return;
  _done = true;

  const bill = Personas.bill;
  const ben = Personas.ben;
  const bob = Personas.bob;

  // ── 1. CLI sign-in as Bill (platform operator for this run) ────────
  await runCli([
    'signup', '--email', bill.email!, '--password', bill.password!,
    '--first-name', bill.firstName, '--last-name', bill.lastName,
  ]).catch(() => undefined); // best-effort; user may already exist
  await cliSignIn(bill.email!, bill.password!);
  assertCliOk(await runCli(['whoami']), 'globalSetup: CLI whoami after sign-in');

  // ── 2. iBank org + envs ─────────────────────────────────────────────
  // Org create is IDEMPOTENT-ON-CONFLICT. `RUN_ID` is `Date.now().slice(-8)`,
  // so two runs inside the same ~100 s window derive the SAME slug and domain;
  // the second one used to die with HTTP 409 and abort globalSetup before a
  // single test ran. A retry of a failed run is exactly that case. Reusing the
  // existing org is correct: the run-scoped name already encodes the window it
  // belongs to, so a collision means "this window already provisioned".
  let org = await cliDo('sys', 'org', 'create', {
    display_name: bill.orgName!,
    name: bill.orgSlug!,
    slug: bill.orgSlug!,
    domain: bill.domain!,
  });
  if (org.exitCode !== 0 && /HTTP 409|already exists|Conflict/i.test(org.stderr + org.stdout)) {
    logStep(
      `[globalSetup] org ${bill.orgSlug} already exists (same run window) - reusing`,
    );
    const listed = await runCli(['call', 'sys', 'GET', '/v1/o?limit=200']);
    const items =
      (listed.json as Array<{ id: string; slug?: string }> | undefined) ?? [];
    const existing = items.find((o) => o.slug === bill.orgSlug);
    if (!existing) {
      throw new Error(
        `globalSetup: org ${bill.orgSlug} reported a conflict but is not in the ` +
        `org list - cannot continue`,
      );
    }
    // Synthesise the shape the code below expects from the create response.
    org = {
      ...org,
      exitCode: 0,
      json: existing,
    } as typeof org;
  }
  assertCliOk(org, 'globalSetup: create iBank org');
  const ibankOrgId = (org.json as { id: string }).id;
  const ibankOrgDomain =
    (org.json as { custom_domain?: string }).custom_domain ?? bill.domain!;

  // Org verify acts as the PROVISIONING BARRIER before any
  // authorize_org-gated call: org create delegates the creator's
  // access-model provisioning (membership in sentin8:org:{slug}:owners)
  // to an async Sentin8:Flow workflow (sentin8 sys design §5.1). A CLI
  // call that lands inside that window fails with a transient 403
  // "not a member of this organization" (§3.1d-1 pre-grant identity).
  // The settled variant retries until membership exists - do NOT
  // proceed to env creation until this succeeds.
  const orgVerify = await cliCallSettled('sys', 'GET', `/v1/org/${ibankOrgId}`);
  assertCliOk(orgVerify, 'globalSetup: CLI verify iBank org (provisioning barrier)');

  // Settled variant: org create → env create can still race the last
  // provisioning step; retry transient denies instead of failing.
  /** Find-or-create an env by slug, tolerating an already-provisioned run. */
  async function ensureEnv(
    orgId: string,
    fields: { display_name: string; name: string; slug: string; env_type: string },
    label: string,
  ): Promise<string> {
    const created = await cliDoSettled('sys', 'env', 'create', { org_id: orgId, ...fields });
    if (created.exitCode === 0) {
      return (created.json as { id: string }).id;
    }
    const detail = `${created.stderr}${created.stdout}`;
    if (/409|already exists|conflict/i.test(detail)) {
      // The run id is shared across processes (see RUN_ID), so a re-run of a
      // partially provisioned run legitimately hits this. Reuse the env rather
      // than aborting and leaving a stale meta file behind.
      // The platform's list/create convention: `/v1/o` for orgs, `/v1/e` for
      // envs (`/v1/env?...` was never a route - it 404s, and the 404 was being
      // read as "env missing" instead of "wrong path").
      const listed = await cliCall('sys', 'GET', `/v1/e?org_id=${orgId}`);
      const root = listed.json as { items?: Array<{ id: string; slug: string }> } | Array<{ id: string; slug: string }>;
      const rows = Array.isArray(root) ? root : (root?.items ?? []);
      const hit = rows.find((e) => e.slug === fields.slug);
      if (!hit) {
        throw new Error(
          `globalSetup: ${label} reported a conflict but is not in the env list - cannot continue`,
        );
      }
      logStep(`[globalSetup] ${label} already exists - reusing ${hit.id}`);
      return hit.id;
    }
    assertCliOk(created, `globalSetup: create ${label}`);
    return (created.json as { id: string }).id;
  }

  const ibankStaffEnvId = await ensureEnv(
    ibankOrgId,
    { display_name: 'Staff', name: 'staff', slug: 'staff', env_type: 'staging' },
    'iBank staff env',
  );

  const ibankEnvId = await ensureEnv(
    ibankOrgId,
    { display_name: bill.envName!, name: bill.envSlug!, slug: bill.envSlug!, env_type: 'production' },
    'iBank prod env',
  );

  // CLI-verify org + env (read-your-writes). Settled variant: the env
  // verify can race the env's own Flow provisioning (env:admin role).
  assertCliOk(
    await cliCallSettled('sys', 'GET', `/v1/org/${ibankOrgId}`),
    'globalSetup: CLI verify iBank org',
  );
  assertCliOk(
    await cliCallSettled('sys', 'GET', `/v1/env/${ibankEnvId}`),
    'globalSetup: CLI verify iBank prod env',
  );

  // ── 2b. STABLE protocol-fixture org (suites 4/6/8) ──────────────────
  // The protocol suites probe the STABLE tenant hostnames derived from
  // TENANT_DOMAINS.ibank (auth.staff.ibank.{DOMAIN} etc.), not the
  // run-scoped org. The fixture org is idempotent: reuse when it exists
  // (org create rejects a duplicate slug/domain), otherwise create it
  // with its staff + prod envs. Run-scoped personas stay run-isolated;
  // this org carries no users and no app instances.
  let fixtureOrgId = '';
  const fixtureOrgDomain = TENANT_DOMAINS.ibank;
  const fixtureSlug = 'ibank';
  {
    // The declared domain is the fully-qualified org domain: `sys org
    // create` stores `custom_domain` VERBATIM and does NOT append
    // SENTIN8_DOMAIN, so a short `ibank.local` would be persisted as-is
    // and every host under it would resolve nowhere.
    const existing = await runCli([
      'call', 'sys', 'GET', '/v1/o?limit=200',
    ]).catch(() => undefined);
    if (existing && existing.exitCode === 0) {
      const items = (existing.json as Array<{ id: string; slug?: string }> | undefined) ?? [];
      fixtureOrgId = items.find((o) => o.slug === fixtureSlug)?.id ?? '';
    }
    if (!fixtureOrgId) {
      const created = await cliDoSettled('sys', 'org', 'create', {
        display_name: 'iBank',
        name: fixtureSlug,
        slug: fixtureSlug,
        domain: fixtureOrgDomain,
      });
      if (created.exitCode === 0) {
        const payload = created.json as { json?: { id?: string }, id?: string } | undefined;
        fixtureOrgId = payload?.json?.id ?? (payload as { id?: string })?.id ?? '';
      } else {
        // Pre-existing org from an earlier run (or a domain conflict) -
        // surface it and move on. The protocol suites fail loudly when the
        // fixture hostnames do not resolve.
        console.log(`  [globalSetup] fixture org create failed: ${created.stderr.slice(0, 200)}`);
      }
    }
    for (const env of [
      { display_name: 'Staff', name: 'staff', slug: 'staff', env_type: 'staging' },
      { display_name: 'Prod', name: 'prod', slug: 'prod', env_type: 'production' },
    ]) {
      if (!fixtureOrgId) break;
      await cliDoSettled('sys', 'env', 'create', {
        org_id: fixtureOrgId, ...env,
      }).catch(() => undefined); // idempotent - duplicate env create is tolerated
    }
    logStep(`[globalSetup] protocol fixture org=${fixtureSlug} id=${fixtureOrgId || '(existing)'}`);
  }

  // Refresh the CLI token - org + env creation assigned Bill new roles
  // (org:admin → nested sys:features:admin etc.), but the access token
  // predates them and carries the old scope set.
  await cliRefreshToken();

  // ── 3. Enable vertical services on the prod env ────────────────────
  // (design/sentin8-vertical-data-plane-contract.md §VDC.8): ONE
  // enable event per service - the env-init path is verified working, so
  // the former brute-force re-PUT loops (30× re-firing the enable event to
  // mask a silently-broken consumer) are removed. A seed that genuinely
  // fails must FAIL the suite, not be retried away.
  // reporting/risk/compliance are the regulatory suite - enabling them
  // seeds jurisdiction obligations + policy templates through each
  // service's env-init consumer (bank8:reporting:envinit etc.).
  //
  // accounting/lending/branch are the capability-expansion services. They
  // must be enabled here or the scenarios that drive them cannot run at
  // all, and the admin console renders their pages without data. Their
  // env-init consumers seed the chart of accounts, loan products, and the
  // office/denomination catalogue respectively.
  for (const svc of [
    'ledger', 'payments', 'fdx', 'reporting', 'risk', 'compliance',
    'accounting', 'lending', 'branch',
  ]) {
    assertCliOk(
      await cliCall('sys', 'PUT', `/v1/env/${ibankEnvId}/services`, { service: svc, enabled: true, config: {} }),
      `globalSetup: enable ${svc} on iBank prod env`,
    );
  }

  // ── 4. Install app instances from store listings ────────────────────
  const listings = await cliCall('app', 'GET', '/v1/app/store/listings');
  assertCliOk(listings, 'globalSetup: list app store listings');
  const listingItems = (listings.json as Array<{ id: string; app_slug: string }>) ?? [];
  const listingId = (slug: string): string => {
    const hit = listingItems.find((l) => l.app_slug === slug);
    if (!hit) throw new Error(`globalSetup: listing ${slug} not found in store (${listingItems.length} listings)`);
    return hit.id;
  };

  /**
   * Install an app instance via POST /v1/app/setup. The endpoint returns an
   * SDUI redirect (no hostname body), so the canonical default hostname is
   * derived here - matching setup_instance's derivation for non-custom
   * domains: {app_slug}.{env_slug}.{org_domain}.
   */
  const instanceIds = new Map<string, string>();
  async function installApp(
    slug: string,
    envId: string,
    name: string,
    authUrl?: string,
    allowSignup = false,
  ): Promise<string> {
    const body: Record<string, unknown> = { listing_id: listingId(slug), instance_name: name };
    if (authUrl) body.auth_url = authUrl;
    // `allow_signup` DEFAULTS TO FALSE on `/v1/app/setup` (a deliberate
    // security default: most instances are employee surfaces). The eBank
    // customer app is the one exception - the lifecycle suite signs a NEW
    // customer up through the app's Sign Up flow, which is only rendered when
    // this is true. Without opting in, the landing page offers Sign In only and
    // step 2 fails with "Could not click Sign Up".
    if (allowSignup) body.allow_signup = true;
    const resp = await cliCall('app', 'POST', '/v1/app/setup', body, envId);
    // IDEMPOTENT: re-running the same run id hits "instance already exists",
    // which the app service reports as 409 OR as a 500 wrapping the unique
    // violation. Both mean "already installed", and the instance lookup below
    // resolves the existing instance - so only a genuinely different failure
    // should abort.
    if (resp.exitCode !== 0) {
      const detail = `${resp.stderr}${resp.stdout}`;
      const alreadyInstalled =
        /40[9]|already exists|duplicate key|unique constraint/i.test(detail);
      if (!alreadyInstalled) {
        assertCliOk(resp, `globalSetup: install ${slug}`);
      } else {
        logStep(`[globalSetup] ${slug} already installed (same run window) - reusing`);
      }
    }
    // Resolve the instance id from the env's own instance list. Sys's
    // `GET /v1/app-instance/auth-mode` is an M2M-only cross-tenant surface
    // (`require_m2m_cross_tenant`), so a user token is refused with 403; the
    // app service's admin data endpoint answers under the caller's env
    // context with the same `id` the F-A gate's `sentin8:app:{instance_id}`
    // group is keyed on. The setup response is a redirect envelope (no
    // instance id).
    const hostname = `${slug}.${bill.envSlug}.${ibankOrgDomain}`;
    const instances = await cliCall('app', 'GET', '/v1/admin/instances', undefined, envId);
    assertCliOk(instances, `globalSetup: list app instances for ${slug}`);
    const instanceRows =
      (instances.json as Array<{ id: string; domain: string }> | undefined) ?? [];
    const instanceRow = instanceRows.find((row) => row.domain === hostname);
    if (!instanceRow) {
      throw new Error(
        `globalSetup: ${slug} instance ${hostname} not in the env instance list (` +
          `${instanceRows.map((row) => row.domain).join(', ')})`,
      );
    }
    instanceIds.set(slug, instanceRow.id);
    // Default hostname: {app_slug}.{env_slug}.{org.domain} - org.domain is
    // the platform-assigned domain ({slug}.{SENTIN8_DOMAIN}), NOT the
    // persona's .local string.
    return hostname;
  }

  const staffAuthUrl = `https://auth.staff.${ibankOrgDomain}`;
  const ebankHostname = await installApp('bank8-ebank', ibankEnvId, 'eBank', undefined, true);
  const etellerHostname = await installApp('bank8-eteller', ibankEnvId, 'eTeller', staffAuthUrl);
  const adminAppHostname = await installApp('bank8-admin', ibankEnvId, 'Bank8 Admin', staffAuthUrl);

  // ── 5. Staff users (Ben org-admin, Bob teller) ──────────────────────
  // Staff users live in the org-scoped (staff) Auth env. Created via the
  // auth admin API (requires --env=<staff env>).
  //
  // IDEMPOTENT: `RUN_ID` is `Date.now().slice(-8)`, so two runs inside the
  // same ~100 s window derive the SAME org AND the same persona emails. A
  // retry of a failed run then hits "email already registered" (409) here and
  // would abort setup BEFORE writing test-meta.json - leaving the previous
  // (now wrong) meta file in place, so every later spec signs in against a
  // stale org. Treat 409 as success and resolve the existing user instead.
  async function ensureStaffUser(
    persona: typeof ben,
    label: string,
  ): Promise<{ id: string }> {
    const created = await cliCall('auth', 'POST', '/v1/admin/users', {
      email: persona.email, first_name: persona.firstName, last_name: persona.lastName,
      password: persona.password!, group_ids: [],
    }, ibankStaffEnvId);
    if (created.exitCode === 0) {
      return created.json as { id: string };
    }
    const detail = `${created.stderr}${created.stdout}`;
    if (/409|already/i.test(detail)) {
      // Same run window: the user exists. Resolve it by email so group
      // membership below still runs (it is what grants app access).
      const list = await cliCall('auth', 'GET', '/v1/admin/users?limit=200', undefined, ibankStaffEnvId);
      const root = list.json as { users?: Array<{ id: string; email: string }> } | Array<{ id: string; email: string }>;
      const users = Array.isArray(root) ? root : (root?.users ?? []);
      const hit = users.find((u) => u.email === persona.email);
      if (!hit) {
        throw new Error(
          `globalSetup: ${label} reported a conflict but is not in the user list - cannot continue`,
        );
      }
      logStep(`[globalSetup] ${label} already exists (same run window) - reusing`);
      return { id: hit.id };
    }
    assertCliOk(created, `globalSetup: create ${label}`);
    return created.json as { id: string };
  }

  const benUser = await ensureStaffUser(ben, 'Ben (staff user)');
  const bobUser = await ensureStaffUser(bob, 'Bob (staff user)');

  /** Find-or-create an auth group in the staff env, then add the member. */
  async function ensureGroupMember(groupName: string, userId: string, label: string): Promise<void> {
    const groups = await cliCall('auth', 'GET', '/v1/admin/groups', undefined, ibankStaffEnvId);
    assertCliOk(groups, `globalSetup: list groups (${label})`);
    // Response shape: { "groups": [...] } (verified live).
    const root = groups.json as { groups?: Array<{ id: string; name: string }> } | Array<{ id: string; name: string }>;
    const items = Array.isArray(root) ? root : (root?.groups ?? []);
    let group = items.find((g) => g.name === groupName);
    if (!group) {
      const created = await cliCall('auth', 'POST', '/v1/admin/groups', { name: groupName }, ibankStaffEnvId);
      assertCliOk(created, `globalSetup: create group ${groupName}`);
      group = created.json as { id: string; name: string };
    }
    await cliCall('auth', 'POST', `/v1/admin/groups/${group.id}/members`, { user_id: userId }, ibankStaffEnvId);
    console.log(`  ✅ globalSetup: ${label}`);
  }

  // Ben → sentin8:env:admins (the platform-seeded env admin group - sys
  // env provisioning creates it with the `sentin8:env:admin` role attached,
  // whose permissions include `sentin8:sys:env:admin` - the live scope the
  // vertical scope-mirror policies permit on) + membership in the admin
  // app's instance group `sentin8:app:bank8_admin` (the F-A app-group gate,
  // BFF design §4.3a, strict mode: staff-app users must be members of the
  // instance's group in the token's auth env - org admin roles alone no
  // longer grant an admin-app session). The instance group is provisioned
  // by app setup_instance (staff auth_domain → staff env) BEFORE here, so
  // ensureGroupMember finds it in the catalog. Uniform RBAC naming
  // (principles §6.0b): the `sentin8:app:` prefix replaced the legacy bare
  // `app:` form; the legacy org-scoped `org:admins` group is gone -
  // env-scoped admin authorization rides the sys-seeded `sentin8:env:admins`.
  await ensureGroupMember('sentin8:env:admins', benUser.id, 'Ben → sentin8:env:admins');
  // Ben/Bob → the INSTANCE groups provisioned by app setup
  // (`sentin8:app:{instance_id}`, staff auth env). The F-A strict gate
  // checks THESE names, and their setup-attached role carries the
  // listing's scopes - the live `principal.scopes` the vertical
  // scope-mirror policies evaluate against. The legacy snake_case groups
  // (`sentin8:app:bank8_admin`) grant nothing (retired them).
  const adminInstanceGroup = instanceIds.get('bank8-admin');
  const tellerInstanceGroup = instanceIds.get('bank8-eteller');
  if (adminInstanceGroup) {
    await ensureGroupMember(`sentin8:app:${adminInstanceGroup}`, benUser.id, 'Ben → sentin8:app:{admin instance}');
  } else {
    await ensureGroupMember('sentin8:app:bank8_admin', benUser.id, 'Ben → sentin8:app:bank8_admin (legacy fallback)');
  }
  if (tellerInstanceGroup) {
    await ensureGroupMember(`sentin8:app:${tellerInstanceGroup}`, bobUser.id, 'Bob → sentin8:app:{teller instance}');
  } else {
    await ensureGroupMember('sentin8:app:e_teller', bobUser.id, 'Bob → sentin8:app:e_teller (legacy fallback)');
  }

  // ── Write meta for test files ───────────────────────────────────────
  const meta = {
    runId: RUN_ID,
    domain: DOMAIN,
    ibankOrgId,
    ibankEnvId,
    ibankStaffEnvId,
    ibankOrgDomain,
    ebankHostname,
    adminAppHostname,
    etellerHostname,
    benEmail: ben.email,
    bobEmail: bob.email,
    aliceEmail: Personas.alice.email,
  };
  mkdirSync(dirname(META_PATH), { recursive: true });
  writeFileSync(META_PATH, JSON.stringify(meta, null, 2));
  console.log(`  ✅ globalSetup complete - meta written to ${META_PATH}`);
}

export default globalSetup;

export function getMetaPath(): string {
  return META_PATH;
}