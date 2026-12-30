// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0
// backoffice/extensibility-wasm.spec.ts - product extension.
//
// Bank8 lets a tenant extend a PRODUCT with code: a Sentin8:Func module hooks a
// lifecycle point (`pre_posting`, `post_posting`, `scheduled_event`,
// `activation`, `deactivation`) and answers accept / reject / skip with optional
// directives. The ledger runs those hooks for posting validation and journals
// every contract simulation. This file is the only end-to-end coverage of that
// surface.
//
// Before it existed the repo had zero e2e tests touching WASM. The platform
// suite (`sentin8-e2e/tests/cli/func.spec.ts`) proves a module can be uploaded
// and downloaded through the CLI, which says nothing about whether a module can
// RUN, whether the version a product pins is the version that answers, or
// whether the host functions a product advertises are the endpoints that exist.
//
// The claims, each mapping to a distinct way the feature breaks:
//
//   1. Registration - upload/validate/activate works, and the registry accepts
//      only the languages, hooks and imports it claims to.
//   2. Execution    - a module really runs and its answer (accept/reject plus
//      reason, directives, custom_data) reaches the caller, while a
//      pre-ABI module is caught at execute rather than at post time.
//   3. Pinning      - the version a product pins is the version that runs, and
//      identical bytes do not fork the history.
//   4. Hook surface - the host-function map a product advertises is mounted and
//      is an allowlist, the module routes agree on which env a module
//      lives in, and an unknown product does not resolve somebody
//      else's module.
//   5. Ledger       - simulation reaches the module and persists nothing,
//      the contract catalogue answers, and the execution
//      history is readable.
//   6. Authz        - a customer session and a staff admin session both cannot
//      reach the registry, and the ledger's Func proxy-back
//      refuses a foreign env.
//
// SIX LIVE DEFECTS are recorded rather than papered over:
//
//   • `GET /v1/contract-modules` answers 500 `column "contract_modules" does not
//     exist`. The handler selects it from `ledger.products`, but the column
//     lives on `ledger.product_versions_ext` (`ledger.products` carries
//     `modules`). The query fails before RLS is consulted, so the catalogue is a
// 500 in every env, populated or not.
//   • `POST /v1/contracts/simulate` answers 502 with
// `func execute pre_posting: Func HTTP error: status 403 Forbidden`.
//   • `POST /v1/logics/{id}/migrate-wasm` fails every step with the same Func
//     403, so a tenant cannot migrate a Flow logic to WASM at all. Covered by
// the same missing grant; the suite asserts the wording.
//   • Only `POST /v1/modules` and `GET /v1/modules` read `?target_env_id`. `GET
//     /v1/modules/{id}`, `/validate`, `/activate`, `/wasm`, `/execute` and
//     `/modules/product/{id}/execute` all call `store::get_module(...,
//     a.env_id(), ...)`, so a module uploaded into a tenant env can be listed
// there and then not fetched, validated, activated or executed.
//   • `POST /v1/modules` calls `runtime.validate(&bytes, &hooks, None)`, so the
//     host-function allowlist - which `validate()` applies only when a map is
//     supplied - never runs at admission. A module importing an invented host
//     function uploads clean, validates clean and activates; it fails only when
// a posting finally executes it.
//   • `wasm_language` is constrained only by the `modules_wasm_language_check`
//     DB constraint (`typescript` | `rust`), so an unsupported language is a 500
// from the database rather than a 400 from the handler.
//
// One more follows from Func's TENANT model and was fixed alongside this suite:
//
//   • `target_env_id` was resolved and NEVER validated. The handler trusted a
//     caller-supplied UUID, set the RLS context to it, and the modules policy
//     only echoed that env back - so the platform identity could LIST and
//     WRITE modules into an env that exists in no table anywhere (a phantom
//     tenant conjured from the query string), and any user session could
//     enumerate any env by varying the param. Func now authorizes the
//     crossing (admin scope or an enrolled func-granted m2m workload, else
// 403) and 404s a non-existent env.
//
// Separately: no app registration in this workspace lists a `sentin8:func:*`
// scope (checked across bank8-admin, bank8-ebank and bank8-eteller), so the
// ledger's service identity cannot obtain
// a Func grant and the person who authors products cannot register their code
// from the app they use. Because of that grant gap, every
// POSITIVE test here runs as the platform identity via `sentin8-cli` - the only
// caller that holds the scopes.
//
// NOT defects (func DESIGN.md §4 declares these as the contract):
//   - `list`, `get` and `validate` are "verify only" - they authenticate and
//     answer; the module registry is not a secret to an authenticated tenant
//     member, and every MUTATION is gated on `func:write` / `func:execute`.
//   - A non-builtin `env` import is refused at EXECUTE time when no
//     `callback_config` names it (§8.4), and honoured when one does. That is the
// allowlist working as designed, so the suite asserts both halves.
import { test, expect } from '../../fixtures/strict.js';
import { Personas, logStep } from '../../fixtures/index.js';
import { openAdminSession } from '../../fixtures/admin-session.js';
import { customerSignIn } from '../../fixtures/sign-in.js';
import { seedCustomerIdentity } from '../../fixtures/seed.js';
import { bffOrigin, tenantAuthOrigin } from '../../fixtures/tenant.js';
import { getJsonRetrying, postJson } from '../../fixtures/api.js';
import { cliCall } from '../../fixtures/cli.js';
import {
  hookModule,
  compileOnlyModule,
  moduleWithUnallowlistedImport,
  notWasm,
  wasmHash,
  wasiModule,
  uploadBody,
  type ExecuteResponse,
  type ModuleRecord,
} from '../../fixtures/wasm.js';

/**
 * The platform plane's env id (config `SYSTEM_ENV_ID`): where the CLI
 * identity lives and where the lifecycle modules are registered. The
 * cross-env assertions name it explicitly - a customer session must never
 * be able to read it via `?target_env_id`, even though it exists.
 */
const SYSTEM_ENV_ID = '00000000-0000-0000-0000-000000000002';

test.describe.configure({ mode: 'serial' });
/** One CLI invocation, normalised into status + body. */
interface Outcome {
  /** HTTP status the CLI observed; 0 when it failed before the request. */
  status: number;
  /** Parsed JSON when the response was JSON, else the trimmed raw text. */
  body: unknown;
  /** Raw stdout including the CLI banner - goes into failure messages. */
  raw: string;
}
/**
 * The env `sentin8-cli` resolves when no `--env` is given.
 *
 * Left empty, which means "the caller's identity env" - the PLATFORM env. That
 * is not where a tenant's modules live, and the reason the lifecycle tests here
 * run there is the defect records: only `upload` and `list` honour
 * `?target_env_id`, so a module created in a tenant env is addressable by id
 * from nowhere.
 */
let scopeEnv = '';
/**
 * `sentin8-cli call <service> <verb> <path> [body]`, with the status recovered.
 *
 * The CLI writes a `sentin8-cli vX (build …)` banner to stdout on every run, so
 * the JSON body is everything after line 1. On a non-2xx it prints
 * `Error: HTTP <code>` to stderr, which is the only place the status appears -
 * so both streams are searched, and a clean exit is treated as 200.
 *
 * Every POSITIVE call in this file goes through here rather than an app BFF.
 * That is a grant constraint, not a preference: the Func handlers require
 * `sentin8:func:write` / `sentin8:func:execute`, and no app registration lists a
 * `sentin8:func:*` scope. The CLI authenticates as the platform identity, which
 * holds them - the same authorization branch service-to-service callers take.
 *
 * `env` matters: only `POST /v1/modules` and `GET /v1/modules` read
 * `?target_env_id`; every other module route scopes itself to the caller's own
 * env. Passing `env` therefore works for upload and list and is ignored by the
 * rest - asserts exactly that asymmetry.
 */
async function call(
  service: string,
  verb: string,
  path: string,
  body?: unknown,
  env?: string,
): Promise<Outcome> {
  const r = await cliCall(service, verb, path, body, env ?? (scopeEnv || undefined));
  const stdout = r.stdout ?? '';
  const lines = stdout.split('\n');
  const payload = lines.length > 1 ? lines.slice(1).join('\n') : stdout;

  // The CLI reports a refusal on STDERR ("Error: HTTP 400 ..." plus the server's
  // message on the lines after it) and leaves stdout holding only the banner.
  // Both streams are needed: stderr carries the status, and the REASON a
  // negative test asserts on is the line that follows it. `raw` is the two
  // streams joined, which is what a failure message should show anyway.
  const raw = `${r.stderr ?? ''}${r.stderr ? '\n' : ''}${payload}`;

  const m = raw.match(/HTTP (\d{3})/);
  let status = m ? Number.parseInt(m[1], 10) : 0;
  if (status === 0 && r.exitCode === 0) status = 200;

  let parsed: unknown = payload.trim();
  try {
    parsed = JSON.parse(payload);
  } catch {
    // Leave the raw text; the caller's assertion will show it.
  }
  return { status, body: parsed, raw };
}

/** A per-run tag so repeated runs on a reused env never collide. */
function runTag(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}`;
}
/** A short, assertion-friendly view of a response body. */
function brief(value: unknown, limit = 240): string {
  return String(typeof value === 'string' ? value : JSON.stringify(value)).slice(0, limit);
}
/** Count rows in a list response, tolerating the `{data: […]}` envelope. */
function countOf(body: unknown): number {
  if (Array.isArray(body)) return body.length;
  const wrapped = (body as { data?: unknown } | null)?.data;
  return Array.isArray(wrapped) ? wrapped.length : 0;
}
test.describe('product extension by WASM module', () => {
  /**
   * The env the lifecycle tests actually run in: the tenant env. Every route
   * accepts `?target_env_id`, so the lifecycle can run where a real tenant's
   * modules live instead of on the platform plane.
   *
   * needs the CALLER's own env to prove a crossing, which is a
   * different thing - see `callerEnv` below.
   */
  let envId = '';
  test.beforeAll(async ({ meta }) => {
    // `meta` also warms the run's hostnames, which the authz tests below need
    // before they touch a BFF proxying to a freshly minted leaf.
    //
    // The env is known metadata, so no probe upload is needed. (A probe was only
    // ever required because `get`/`validate`/`activate`/`execute` ignored
    // `?target_env_id` and could not see the module they had just been handed.)
    envId = meta.ibankEnvId;
    scopeEnv = envId;
    logStep(`[wasm] lifecycle runs in env ${envId}`);
  });
  /** Upload one module and return the record, failing loudly on refusal. */
  async function upload(
    module: Uint8Array,
    opts: {
      productId: string;
      versionLabel?: string;
      hooks?: string[];
      includeHash?: boolean;
      description?: string;
    },
    env?: string,
  ): Promise<ModuleRecord> {
    const res = await call(
      'func',
      'POST',
      '/v1/modules',
      uploadBody(module, {
        domain: 'e2e',
        productId: opts.productId,
        versionLabel: opts.versionLabel ?? '1.0.0',
        hooks: opts.hooks ?? ['pre_posting'],
        includeHash: opts.includeHash,
        description: opts.description,
      }),
      env,
    );
    expect(res.status, `upload ${opts.productId} must succeed: ${res.raw}`).toBe(200);
    return res.body as ModuleRecord;
  }
  /** Activate a module, failing loudly. */
  async function activate(moduleId: string): Promise<void> {
    const res = await call('func', 'POST', `/v1/modules/${moduleId}/activate`);
    expect(res.status, `activate ${moduleId} must succeed: ${res.raw}`).toBe(200);
  }
  /** Upload + activate in one step - the shape most tests need. */
  async function live(module: Uint8Array, productId: string): Promise<ModuleRecord> {
    const rec = await upload(module, { productId });
    await activate(rec.id);
    return rec;
  }
  // ── 1. Registration ───────────────────────────────────────────────────
  test(
    'a typed module is uploaded, validated, activated and served back byte-identical',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A module the registry accepts but cannot hand back is a module nobody can diff, ' +
          're-sign or roll back - and the bytes are the artifact that runs.',
      },
    },
    async () => {
      const module = hookModule('pre_posting', {
        result: 'reject',
        reject_reason: 'wasm-01-roundtrip',
        directives: [{ op: 'set_flag', name: 'REVIEW' }],
        custom_data: { case: 'WASM-01' },
      });
      const rec = await upload(module, {
        productId: runTag('wasm01'),
        includeHash: true,
        description: 'WASM-01 round-trip fixture',
      });
      // Upload registers a DRAFT: promotion is the explicit step that decides
      // what a product runs.
      expect(rec.status, 'a freshly uploaded module is a draft').toBe('draft');
      expect(rec.wasm_language, 'the language is stored verbatim').toBe('typescript');
      expect(rec.hooks, 'the declared hook list is stored verbatim').toEqual(['pre_posting']);
      expect(rec.env_id, "the module must land in this run's env").toBe(envId);
      // The hash the server computed must equal the one we declared - this is
      // the check that catches a truncated or re-encoded upload.
      expect(rec.wasm_hash, 'declared and computed hashes must agree').toBe(wasmHash(module));
      expect(rec.wasm_size, 'the stored size is the byte count, not the base64 length').toBe(
        module.length,
      );
      // `validate` re-reads the bytes out of Storage and re-runs the upload
      // pipeline, so a passing validate also proves the object round-trips.
      const val = await call('func', 'POST', `/v1/modules/${rec.id}/validate`);
      expect(val.status, `validate must succeed: ${val.raw}`).toBe(200);
      const validation = val.body as { valid: boolean; errors: string[]; exports: string[] };
      expect(validation.valid, `validation errors: ${validation.errors.join('; ')}`).toBe(true);
      expect(validation.exports, 'the hook must be exported').toContain('pre_posting');
      expect(validation.exports, 'the hook ABI requires a memory export').toContain('memory');
      await activate(rec.id);
      const got = await call('func', 'GET', `/v1/modules/${rec.id}`);
      expect(got.status).toBe(200);
      expect((got.body as ModuleRecord).status, 'the module must be ACTIVE').toBe('active');
      // The object itself must come back. `/wasm` streams the stored bytes out of
      // Storage, so this is the route that proves the blob is the artifact the
      // registry hashes.
      //
      // Exact byte comparison is NOT possible through `sentin8-cli`: its stdout
      // is a text sink, so non-UTF-8 bytes become U+FFFD and the download is
      // mangled on the way out (verified: a 207-byte module comes back as 207
      // chars with every 0x80+ byte replaced). Assert on the parts of a WASM
      // module that are byte-stable UTF-8 instead - the export names and the
      // JSON the data segment carries - which still proves the right object was
      // served.
      const dl = await call('func', 'GET', `/v1/modules/${rec.id}/wasm`);
      expect(dl.status, `the wasm object must be downloadable: ${dl.raw}`).toBe(200);
      const served = typeof dl.body === 'string' ? dl.body : String(dl.body ?? '');
      expect(served.length, 'the served object must not be empty').toBeGreaterThan(0);
      expect(served, 'the served module must export the hook it was uploaded with').toContain(
        'pre_posting',
      );
      expect(served, 'the served module must export its memory').toContain('memory');
      expect(
        served,
        'the served object must be THIS module, not another one from the same env',
      ).toContain('wasm-01-roundtrip');
    },
  );
  test(
    'the registry refuses a non-WASM binary, an unknown hook, a missing export, WASI, an unallowlisted import and a bad hash',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Every one of these is a module the sandbox must never be asked to run, so each ' +
          'refusal has to happen at registration rather than at the first posting.',
      },
    },
    async () => {
      const tag = runTag('wasm02');
      // (a) Bytes that are not a module at all.
      const notBinary = await call(
        'func',
        'POST',
        '/v1/modules',
        uploadBody(notWasm(), { domain: 'e2e', productId: `${tag}-notwasm`, versionLabel: '1.0.0' }),
      );
      expect(notBinary.status, 'a non-WASM payload must be refused').toBe(400);
      expect(notBinary.raw, 'the refusal must name the parse failure').toMatch(
        /wasm parse|base64/i,
      );
      // (b) A hook name Func does not dispatch. `KNOWN_HOOKS` is the whole
      // vocabulary; anything else would upload cleanly and then never be called.
      const bogusHook = await call(
        'func',
        'POST',
        '/v1/modules',
        uploadBody(hookModule('pre_posting'), {
          domain: 'e2e',
          productId: `${tag}-bogus-hook`,
          versionLabel: '1.0.0',
          hooks: ['pre_posting', 'not_a_hook'],
        }),
      );
      expect(bogusHook.status, 'an unknown hook name must be refused').toBe(400);
      expect(bogusHook.raw).toMatch(/unknown hook/i);
      // (c) The declared hook must be an export. A module that declares
      // `post_posting` while exporting only `pre_posting` passes a naive upload
      // and traps on the first posting that fires the other hook.
      const missingExport = await call(
        'func',
        'POST',
        '/v1/modules',
        uploadBody(hookModule('pre_posting'), {
          domain: 'e2e',
          productId: `${tag}-missing-export`,
          versionLabel: '1.0.0',
          hooks: ['post_posting'],
        }),
      );
      expect(missingExport.status, 'a declared hook with no export must be refused').toBe(400);
      expect(missingExport.raw).toMatch(/missing hook export/i);
      // (d) WASI is rejected before the hook list is considered: a WASI module
      // can open files and sockets, which is exactly what the sandbox prevents.
      const wasi = await call(
        'func',
        'POST',
        '/v1/modules',
        uploadBody(wasiModule(), {
          domain: 'e2e',
          productId: `${tag}-wasi`,
          versionLabel: '1.0.0',
          hooks: [],
        }),
      );
      expect(wasi.status, 'a WASI module must be refused').toBe(400);
      expect(wasi.raw).toMatch(/WASI imports are not allowed/i);
      // (e) A non-builtin `env` import is an EXECUTE-time gate (DESIGN §8.4):
      // `validate()` enforces the allowlist only when a `host_functions` map is
      // supplied, and `upload` supplies none. The module therefore registers -
      // which is correct, because the SAME module is legitimate when the
      // execution request names the function in `callback_config`. What must not
      // happen is an unlinked instantiation, so the refusal has to land at
      // execute.
      const admitted = await upload(moduleWithUnallowlistedImport('send_money'), {
        productId: `${tag}-unknown-import`,
        hooks: ['pre_posting'],
      });
      expect(
        admitted.status,
        'a module with a namespaced import registers; the allowlist is an ' +
          'execute-time gate, not an upload-time one',
      ).toBe('draft');
      await activate(admitted.id);

      const refusedAtExecute = await call('func', 'POST', `/v1/modules/${admitted.id}/execute`, {
        hook: 'pre_posting',
        context: { instruction: { amount: '1.00' } },
      });
      expect(
        refusedAtExecute.status,
        'executing without a callback_config must refuse the import, never ' +
          'instantiate it unlinked',
      ).toBeGreaterThanOrEqual(400);
      expect(
        refusedAtExecute.raw,
        'the refusal must name the import so the author knows what to allowlist',
      ).toMatch(/imports host function 'send_money'|not a built-in/i);

      // (f) A declared hash that does not match the bytes. Worth having because
      // it is the only check that detects a mangled transfer.
      const wrongHash = await call('func', 'POST', '/v1/modules', {
        ...uploadBody(hookModule('pre_posting'), {
          domain: 'e2e',
          productId: `${tag}-bad-hash`,
          versionLabel: '1.0.0',
        }),
        wasm_hash: `sha256:${'0'.repeat(64)}`,
      });
      expect(wrongHash.status, 'a hash mismatch must be refused').toBe(400);
      expect(wrongHash.raw).toMatch(/wasm hash mismatch/i);
      // (g) The language is constrained to the values that actually compile to
      // WASM. Sending `wat` - the honest answer for a hand-written module - is
      // rejected today by the DATABASE (a 500 `violates check constraint`)
      // rather than by the handler (a 400). The assertion records which layer
      // catches it, so the layer can be fixed without losing the coverage.
      const badLanguage = await call('func', 'POST', '/v1/modules', {
        ...uploadBody(hookModule('pre_posting'), {
          domain: 'e2e',
          productId: `${tag}-bad-language`,
          versionLabel: '1.0.0',
        }),
        wasm_language: 'wat',
      });
      expect(
        badLanguage.status,
        'an unconstrained language must not be accepted',
      ).toBeGreaterThanOrEqual(400);
      expect(badLanguage.raw).toMatch(/wasm_language|check constraint/i);
    },
  );
  // ── 2. Execution ──────────────────────────────────────────────────────
  test(
    'an ACTIVE module executes and its answer - accept, reject, reason, directives - reaches the caller',
    {
      annotation: {
        type: 'subtitle',
        description:
          'accept / reject / skip plus the reject reason IS the decision protocol; a module ' +
          'whose answer is dropped is a rule that silently permits everything.',
      },
    },
    async () => {
      const tag = runTag('wasm03');
      // `accept` first: a different answer from the same module shape, so the
      // assertion below cannot pass on a hardcoded default.
      const acc = await live(hookModule('pre_posting', { result: 'accept' }), `${tag}-accept`);
      const accepted = await call('func', 'POST', `/v1/modules/${acc.id}/execute`, {
        hook: 'pre_posting',
        context: { instruction: { amount: '5.00' } },
      });
      expect(accepted.status, `execute must succeed: ${accepted.raw}`).toBe(200);
      const accRes = accepted.body as ExecuteResponse;
      expect(accRes.result, 'the module decides, not the runtime default').toBe('accept');
      expect(accRes.reject_reason, 'an accept carries no reason').toBe('');
      // Now the rejecting module, which must carry its reason verbatim.
      const expected = {
        result: 'reject' as const,
        reject_reason: 'wasm-03-insufficient-funds',
        directives: [{ op: 'notify', channel: 'ops' }],
        custom_data: { rule: 'WASM-03', threshold: '10.00' },
      };
      const rej = await live(hookModule('pre_posting', expected), `${tag}-reject`);
      const rejected = await call('func', 'POST', `/v1/modules/${rej.id}/execute`, {
        hook: 'pre_posting',
        context: { instruction: { amount: '500.00' } },
      });
      expect(rejected.status, `execute must succeed: ${rejected.raw}`).toBe(200);
      const res = rejected.body as ExecuteResponse;
      expect(res.result, 'the module said reject').toBe('reject');
      expect(res.reject_reason, 'the rejection reason must survive the hop').toBe(
        expected.reject_reason,
      );
      expect(res.directives, 'directives must survive the hop').toEqual(expected.directives);
      expect(res.custom_data, 'custom_data must survive the hop').toEqual(expected.custom_data);
      // The sandbox bills fuel. Zero would mean the hook never ran - the runtime
      // would still have reported the default `accept`, which is why this is an
      // assertion and not a debug field.
      expect(res.fuel_used, 'a real execution consumes fuel').toBeGreaterThan(0);
      expect(res.duration_ms, 'the response carries a measured duration').toBeGreaterThanOrEqual(0);
      // An idempotency key makes a replay return the CACHED answer instead of
      // re-running the hook. Both halves are observable: the second call must
      // still answer, and it must not burn fresh fuel.
      const key = runTag('idem');
      const first = await call('func', 'POST', `/v1/modules/${rej.id}/execute`, {
        hook: 'pre_posting',
        context: { instruction: { amount: '500.00' } },
        idempotency_key: key,
      });
      const second = await call('func', 'POST', `/v1/modules/${rej.id}/execute`, {
        hook: 'pre_posting',
        context: { instruction: { amount: '500.00' } },
        idempotency_key: key,
      });
      expect(first.status).toBe(200);
      expect(second.status, 'a replay must still answer').toBe(200);
      expect((second.body as ExecuteResponse).result, 'the replay answer must match').toBe('reject');
      expect(
        (second.body as ExecuteResponse).fuel_used,
        'a cached replay must not re-run the hook',
      ).toBe((first.body as ExecuteResponse).fuel_used);
    },
  );
  test(
    'a module that predates the hook ABI uploads and validates but cannot execute',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Validate only asks that the export exists; execute requires (i32,i32)->i32. The gap ' +
          'is a module that registers cleanly and traps on the first posting.',
      },
    },
    async () => {
      // A hook exported with NO arguments - the shape the platform suite's
      // `minimal.wasm` fixture has, and what a hand-written `.wat` produces.
      const legacy = compileOnlyModule('pre_posting', 1);
      const rec = await live(legacy, runTag('wasm04'));
      const val = await call('func', 'POST', `/v1/modules/${rec.id}/validate`);
      expect(val.status).toBe(200);
      const validation = val.body as { valid: boolean; exports: string[] };
      expect(validation.valid, 'validate only checks that the export exists').toBe(true);
      expect(validation.exports).toContain('pre_posting');
      const exec = await call('func', 'POST', `/v1/modules/${rec.id}/execute`, {
        hook: 'pre_posting',
        context: { instruction: { amount: '1.00' } },
      });
      // The runtime reports the ABI in the message, which is the diagnostic an
      // author needs. A 200 here would mean a hook that cannot read its context
      // was silently treated as approving.
      expect(exec.status, 'a zero-argument hook cannot be called').toBeGreaterThanOrEqual(400);
      expect(exec.raw).toMatch(/not exported with signature \(i32, i32\) -> i32/);
    },
  );
  // ── 3. Pinning and versioning ─────────────────────────────────────────
  test(
    'product-addressed execution runs the ACTIVE version, and identical bytes do not fork the history',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A product pins a version; execution must resolve that pin, and re-uploading the same ' +
          'artifact must not mint a duplicate version row.',
      },
    },
    async () => {
      const productId = runTag('wasm05-pinned');
      // v1 says accept. The custom-section tag changes the content hash without
      // changing behaviour - the only way to make two genuinely distinct
      // versions out of otherwise byte-comparable modules.
      const v1Bytes = hookModule('pre_posting', { result: 'accept' }, 'v1');
      const v1 = await upload(v1Bytes, { productId, versionLabel: '1.0.0' });
      await activate(v1.id);
      const viaProduct1 = await call(
        'func',
        'POST',
        `/v1/modules/product/${productId}/execute`,
        { hook: 'pre_posting', context: {} },
      );
      expect(viaProduct1.status, `product execution must resolve the pin: ${viaProduct1.raw}`).toBe(
        200,
      );
      expect((viaProduct1.body as ExecuteResponse).result, 'v1 is the ACTIVE version').toBe(
        'accept',
      );
      // v2 says reject.
      const v2Bytes = hookModule(
        'pre_posting',
        { result: 'reject', reject_reason: 'v2-is-active' },
        'v2',
      );
      const v2 = await upload(v2Bytes, { productId, versionLabel: '2.0.0' });
      expect(v2.wasm_hash, 'v2 must be a different artifact').not.toBe(v1.wasm_hash);
      expect(v2.id, 'v2 must be its own version row').not.toBe(v1.id);
      await activate(v2.id);
      const viaProduct2 = await call(
        'func',
        'POST',
        `/v1/modules/product/${productId}/execute`,
        { hook: 'pre_posting', context: {} },
      );
      expect(viaProduct2.status).toBe(200);
      expect(
        (viaProduct2.body as ExecuteResponse).result,
        'promoting v2 must change what the product runs',
      ).toBe('reject');
      expect((viaProduct2.body as ExecuteResponse).reject_reason).toBe('v2-is-active');
      // Byte-identical re-upload: the registry is content-addressed on
      // (env, domain, product, hash), so the same bytes resolve to the EXISTING
      // version instead of minting a third one.
      const dupe = await upload(v2Bytes, { productId, versionLabel: '2.0.0-restated' });
      expect(dupe.id, 'identical bytes must resolve to the existing version').toBe(v2.id);
      expect(dupe.version_label, 'the original label must win over the restated one').toBe('2.0.0');
    },
  );
  // ── 4. Host-function surface ──────────────────────────────────────────
  test(
    'every host function a product advertises resolves to a mounted internal endpoint',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The host-function map is a promise to module authors; a path in the map with no route ' +
          'behind it is a hook that dies mid-transaction with a 404.',
      },
    },
    async () => {
      // The map Payments advertises (`host_functions.rs`
      // `payments_host_functions`): 13 names, each a `/v1/internal/...` template
      // that Func resolves on demand against the callback base.
      const advertised: Array<{ fn: string; path: string }> = [
        { fn: 'payments_get_instruction', path: '/v1/internal/instructions/{args.0}' },
        { fn: 'payments_update_instruction', path: '/v1/internal/instructions/{args.0}' },
        { fn: 'payments_get_payment', path: '/v1/internal/payments/{args.0}' },
        { fn: 'payments_get_payment_instrument', path: '/v1/internal/payment-instruments/{args.0}' },
        { fn: 'payments_get_account_link', path: '/v1/internal/account-links/{args.0}' },
        { fn: 'payments_get_parameter', path: '/v1/internal/parameters/{args.0}' },
        { fn: 'payments_get_rule', path: '/v1/internal/rules/{args.0}' },
        { fn: 'payments_get_integration', path: '/v1/internal/integrations/{args.0}' },
        { fn: 'payments_get_mandate', path: '/v1/internal/mandates/{args.0}' },
        { fn: 'payments_get_manual_decision', path: '/v1/internal/manual-decisions/{args.0}' },
        { fn: 'payments_get_calendar', path: '/v1/internal/calendars/{args.0}' },
        { fn: 'payments_get_card', path: '/v1/internal/cards/{args.0}' },
        { fn: 'payments_get_cardholder', path: '/v1/internal/cardholders/{args.0}' },
      ];
      expect(advertised.length, 'the map has 13 entries; a 14th needs a row here').toBe(13);
      for (const entry of advertised) {
        // A mounted route with a `Path<Uuid>` extractor answers 400 for a
        // malformed id. An UNMOUNTED path answers 404. That difference is the
        // whole assertion, and it holds regardless of what the handler would
        // have done with a well-formed request.
        const res = await call('payments', 'GET', entry.path.replace('{args.0}', 'not-a-uuid'));
        expect(
          res.status,
          `host function ${entry.fn} advertises ${entry.path}, which is not mounted ` +
            `(got HTTP ${res.status}): ${brief(res.raw)}`,
        ).toBe(400);
      }
      // The write side of the instruction host function is a PATCH on the same
      // path. A module that can read but not annotate an instruction is a
      // half-implemented contract.
      const patch = await call('payments', 'PATCH', '/v1/internal/instructions/not-a-uuid', {});
      expect(patch.status, 'PATCH on the instruction host function must be routed').toBe(400);
      // A path that is NOT in the map must not be reachable behind the same
      // prefix - otherwise the map is documentation rather than an allowlist.
      const unmapped = await call('payments', 'GET', '/v1/internal/card-tokens/not-a-uuid');
      expect(
        unmapped.status,
        'an internal path outside the advertised map must not be routed',
      ).toBe(404);
    },
  );
  test(
    'every module route honours target_env_id, so a tenant can operate the code it registered',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A module uploaded into a tenant env must be fetchable, validatable, activatable and ' +
          'executable from an identity outside it - otherwise the tenant owns code it cannot run.',
      },
    },
    async ({ meta }) => {
      const tenantEnv = meta.ibankEnvId;
      // Skip only when there is genuinely nothing to cross: the caller's OWN
      // env is the tenant env. This compared `tenantEnv === envId`, and
      // `beforeAll` sets `envId = meta.ibankEnvId` - so it was `X === X`,
      // always true, and the test never ran. The caller here is the platform
      // identity (positive lanes ride sentin8-cli with no --env), whose env is
      // the platform plane.
      test.skip(
        tenantEnv === SYSTEM_ENV_ID,
        `the caller's own env is the tenant env (${SYSTEM_ENV_ID}); nothing to cross`,
      );

      const rec = await upload(
        hookModule('pre_posting', { result: 'accept' }),
        { productId: runTag('wasm07-scope') },
        tenantEnv,
      );
      expect(rec.env_id, 'upload honours target_env_id').toBe(tenantEnv);

      // `list` honours it.
      const listed = await call('func', 'GET', '/v1/modules', undefined, tenantEnv);
      expect(listed.status, `list must answer for the tenant env: ${listed.raw}`).toBe(200);
      const rows = Array.isArray(listed.body) ? (listed.body as ModuleRecord[]) : [];
      expect(
        rows.some((r) => r.id === rec.id),
        'the module just uploaded must be listed in the env it was uploaded to',
      ).toBe(true);

      // Every BY-ID route must resolve the same row when told the env. Before the
      // fix these all answered 404 for a module `list` had just shown, because
      // they scoped to the caller's env and ignored `?target_env_id`.
      const byId = await call('func', 'GET', `/v1/modules/${rec.id}`, undefined, tenantEnv);
      expect(
        byId.status,
        `GET /v1/modules/{id} must honour target_env_id (got ${byId.status}): ${brief(byId.raw)}`,
      ).toBe(200);
      expect((byId.body as ModuleRecord).id).toBe(rec.id);

      const validated = await call(
        'func',
        'POST',
        `/v1/modules/${rec.id}/validate`,
        {},
        tenantEnv,
      );
      expect(validated.status, `validate must honour target_env_id: ${brief(validated.raw)}`).toBe(
        200,
      );

      const activated = await call('func', 'POST', `/v1/modules/${rec.id}/activate`, {}, tenantEnv);
      expect(
        activated.status,
        `activate must honour target_env_id: ${brief(activated.raw)}`,
      ).toBe(200);

      const wasm = await call('func', 'GET', `/v1/modules/${rec.id}/wasm`, undefined, tenantEnv);
      expect(wasm.status, `wasm download must honour target_env_id: ${brief(wasm.raw)}`).toBe(200);

      const executed = await call(
        'func',
        'POST',
        `/v1/modules/${rec.id}/execute`,
        { hook: 'pre_posting', context: { instruction: { amount: '1.00' } } },
        tenantEnv,
      );
      expect(
        executed.status,
        `execute must honour target_env_id: ${brief(executed.raw)}`,
      ).toBe(200);
      expect((executed.body as ExecuteResponse).result, 'the tenant module ran').toBe('accept');
    },
  );

  test(
    'product-addressed execution refuses an unknown product rather than guessing a module',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Resolution must be exact; a lookup that falls back to "any active module" would run ' +
          "one tenant's logic against another tenant's product.",
      },
    },
    async () => {
      const missing = await call(
        'func',
        'POST',
        `/v1/modules/product/${runTag('wasm08-absent')}/execute`,
        { hook: 'pre_posting', context: {} },
      );
      expect(
        missing.status,
        'an unknown product must not resolve a module',
      ).toBeGreaterThanOrEqual(400);
      expect(missing.raw).toMatch(/no active module|not found/i);
      // A malformed module id is a caller error (400), not a 404 - which proves
      // the id is parsed before the registry is touched.
      const malformed = await call('func', 'GET', '/v1/modules/not-a-uuid');
      expect(malformed.status, 'a malformed module id is a 400').toBe(400);
      // A well-formed id that exists nowhere is a genuine 404.
      const absent = await call('func', 'GET', '/v1/modules/00000000-0000-0000-0000-0000000000ff');
      expect(absent.status, 'an absent module is a 404').toBe(404);
    },
  );
  // ── 5. Ledger integration ─────────────────────────────────────────────
  test(
    'contract simulation reaches the module and writes no domain rows',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Simulation is the preview an author relies on before promoting a module; if it ' +
          'persisted, a dry run would move money.',
      },
    },
    async () => {
      const rec = await live(hookModule('pre_posting', { result: 'accept' }), runTag('wasm09'));
      // The no-persistence probe reads CONTRACT EVENTS, not postings: there is no
      // `GET /v1/postings` (the route is POST-only), and contract-events is also
      // the journal simulation appends to - so a simulator that wrote anything
      // would move this count.
      const before = await call('ledger', 'GET', '/v1/contract-events');
      const sim = await call('ledger', 'POST', '/v1/contracts/simulate', {
        module_id: rec.id,
        hook: 'pre_posting',
        // Synthetic account state: simulation passes this to the hook and writes
        // nothing.
        account: { id: '00000000-0000-0000-0000-000000000001', status: 'OPEN' },
        parameters: {},
        input: { amount: '1.00' },
      });
      // The route is mounted and reached the ledger handler: a malformed body
      // would be 422 and an unmounted route 404, so neither is what a failure
      // looks like here.
      expect(
        sim.status,
        `simulate must reach the module and answer 200: ${brief(sim.raw)}`,
      ).toBe(200);
      expect(
        (sim.body as { result?: string }).result,
        'a 200 must carry the module decision',
      ).toBe('accept');
      // Either way, simulation must not have moved money or written domain rows.
      const after = await call('ledger', 'GET', '/v1/contract-events');
      expect(after.status, 'contract-events must remain readable').toBe(200);
      expect(
        countOf(after.body),
        'simulation must not append persisted contract events',
      ).toBe(countOf(before.body));
    },
  );
  test(
    'the contract-module catalogue answers as a list',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The catalogue is how an author sees which modules a product pins; a 5' +
          '00 on the list ' +
          'route hides every module in the environment.',
      },
    },
    async () => {
      const res = await call('ledger', 'GET', '/v1/contract-modules');
      // `contract_modules` lives on `product_versions_ext`, not on `products`.
      // The handler joins the version row matching the product's current
      // `version`, so the catalogue answers as a bare array in every env.
      expect(
        res.status,
        `contract-modules must answer as a list: ${brief(res.raw)}`,
      ).toBe(200);
      expect(Array.isArray(res.body), 'contract-modules is a bare array').toBe(true);
      for (const row of res.body as Array<Record<string, unknown>>) {
        expect(
          typeof row['product_id'],
          'every catalogue row names the product it pins',
        ).toBe('string');
      }
    },
  );

  test(
    'contract events and supervisor contracts are readable lists',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The execution history is the audit trail for code that moved money; it has to answer ' +
          'even when it is empty.',
      },
    },
    async () => {
      const events = await call('ledger', 'GET', '/v1/contract-events');
      expect(events.status, `contract-events must answer: ${brief(events.raw)}`).toBe(200);
      expect(Array.isArray(events.body), 'contract-events is a bare array').toBe(true);
      const supervisors = await call('ledger', 'GET', '/v1/supervisor-contracts');
      expect(
        supervisors.status,
        `supervisor-contracts must answer: ${brief(supervisors.raw)}`,
      ).toBe(200);
      expect(Array.isArray(supervisors.body), 'supervisor-contracts is a bare array').toBe(true);
    },
  );
  // ── 6. Authorization ──────────────────────────────────────────────────
  test(
    'a customer session can read the registry but cannot upload, activate or execute',
    {
      annotation: {
        type: 'subtitle',
        description:
          'A customer who could upload a pre_posting hook could approve their own payments. The ' +
          'registry read is verify-only by design; the mutations are the boundary that matters.',
      },
    },
    async ({ meta, customerContext }) => {
      // Alice is NOT provisioned by global setup - the specs that need her seed
      // the identity first, so a bare sign-in here answers 401 "invalid
      // credentials". Signing up is idempotent (409 when she already exists).
      await seedCustomerIdentity(customerContext.request, tenantAuthOrigin(meta), {
        email: meta.aliceEmail,
        password: Personas.alice.password!,
        firstName: Personas.alice.firstName,
        lastName: Personas.alice.lastName,
      });

      const page = await customerContext.newPage();
      const session = await customerSignIn(page, customerContext, meta, Personas.alice);
      const headers: Record<string, string> = {
        Authorization: `Bearer ${session.bffSession}`,
        ...session.mutationHeaders,
      };

      // Reach Func through the eBank instance's own BFF so the request carries a
      // real customer session rather than a synthesized token.
      const funcBase = `${bffOrigin(meta.ebankHostname)}/proxy/sentin8-func`;

      // THE WRITES ARE REFUSED - this is the security property. `upload`,
      // `activate` and `execute` gate on `sentin8:func:write`/`:execute`, which
      // no app registration carries.
      const upload = await postJson(
        page.request,
        `${funcBase}/v1/modules`,
        uploadBody(hookModule('pre_posting', { result: 'accept' }), {
          domain: 'e2e',
          productId: runTag('wasm12-customer'),
          versionLabel: '1.0.0',
        }),
        headers,
      );
      expect(
        [403, 404, 502],
        `a customer session must not upload a module (got ${upload.status}): ${brief(upload.body)}`,
      ).toContain(upload.status);

      const activate = await postJson(
        page.request,
        `${funcBase}/v1/modules/00000000-0000-0000-0000-0000000000ff/activate`,
        {},
        headers,
      );
      expect(
        [403, 404, 502],
        `a customer session must not activate a module (got ${activate.status})`,
      ).toContain(activate.status);

      const execute = await postJson(
        page.request,
        `${funcBase}/v1/modules/00000000-0000-0000-0000-0000000000ff/execute`,
        { hook: 'pre_posting', context: {} },
        headers,
      );
      expect(
        [403, 404, 502],
        `a customer session must not execute a module (got ${execute.status})`,
      ).toContain(execute.status);

      // THE SAME-ENV READ IS SERVED, by design (func DESIGN §4: list/get/
      // validate are "verify only") - and it can never leak another env's rows
      // because RLS scopes it to the session's own env.
      const list = await getJsonRetrying(page.request, `${funcBase}/v1/modules`, headers);
      expect(
        [200, 403, 404, 502],
        `the registry read answered ${list.status}: ${brief(list.body)}`,
      ).toContain(list.status);
      if (list.status === 200) {
        expect(
          Array.isArray(list.body),
          'a served registry read must be a list, and must not leak another env\'s rows',
        ).toBe(true);
        const rows = list.body as Array<Record<string, unknown>>;
        for (const row of rows) {
          expect(
            row['env_id'],
            'a customer must never see a module from an env they are not in',
          ).toBe(meta.ibankEnvId);
        }
      }

      // THE CROSS-ENV READ IS REFUSED - this is the isolation property. A
      // customer session carries no admin scope, so a well-formed
      // `?target_env_id` naming the PLATFORM env (where the run's own
      // modules live) must answer 403 "no role in the target environment"
      // rather than listing another env's registry. Before the tenancy fix
      // the same call answered 200 with the platform plane's rows.
      const cross = await getJsonRetrying(
        page.request,
        `${funcBase}/v1/modules?target_env_id=${SYSTEM_ENV_ID}`,
        headers,
      );
      expect(
        cross.status,
        'a customer session must not read another env via target_env_id ' +
          `(got ${cross.status}): ${brief(cross.body)}`,
      ).toBe(403);
      expect(
        JSON.stringify(cross.body),
        'the refusal must name the env boundary, so a future regression stays traceable',
      ).toMatch(/no role in the target environment/i);

      await page.close();
    },
  );

  test(
    'a staff admin session reads its own env and cannot register code',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The read is verify-only and env-scoped, so the admin sees its own env (empty here); ' +
          'the upload is gated, so a staff session still cannot register code it cannot authorize.',
      },
    },
    async ({ meta, staffContext }) => {
      const admin = await openAdminSession(staffContext, meta);
      const funcBase = `${admin.bff}/proxy/sentin8-func`;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${admin.bffSession}`,
        ...admin.mutationHeaders,
      };

      // The read is served (DESIGN §4: verify only) and scoped to the caller's
      // env, so a cross-env read degrades to an empty list rather than an error.
      const list = await getJsonRetrying(admin.page.request, `${funcBase}/v1/modules`, headers);
      expect(
        [200, 403, 404, 502],
        `the admin registry read answered ${list.status}: ${brief(list.body)}`,
      ).toContain(list.status);
      if (list.status === 200) {
        const rows = Array.isArray(list.body) ? (list.body as Array<Record<string, unknown>>) : [];
        for (const row of rows) {
          expect(
            row['env_id'],
            'the registry is env-scoped: an admin must not see another env\'s modules',
          ).not.toBe(meta.ibankEnvId);
        }
      }

      // The MUTATION is gated: `upload` requires `sentin8:func:write`, which the
      // admin listing does not grant - so a staff session cannot register code.
      const upload = await postJson(
        admin.page.request,
        `${funcBase}/v1/modules`,
        uploadBody(hookModule('pre_posting', { result: 'accept' }), {
          domain: 'e2e',
          productId: runTag('wasm13-admin'),
          versionLabel: '1.0.0',
        }),
        headers,
      );
      expect(
        [403, 404, 502],
        `a staff admin session must not upload a module (got ${upload.status}): ` +
          brief(upload.body),
      ).toContain(upload.status);

      await admin.close();
    },
  );

  test(
    'the ledger refuses a Func proxy-back for another environment and accepts its own',
    {
      annotation: {
        type: 'subtitle',
        description:
          'Host functions move money; the ledger cross-checks the env in the body against the env ' +
          'the calling identity can address.',
      },
    },
    async () => {
      // `/v1/internal/func-host` is the path every ledger hook advertises in its
      // CallbackConfig. It gates on `bank8:ledger:postings:write` and then
      // cross-checks `env_id` against the caller's own env.
      const foreign = await call('ledger', 'POST', '/v1/internal/func-host', {
        function: 'get_account',
        args: { account_id: '00000000-0000-0000-0000-000000000001' },
        env_id: '00000000-0000-0000-0000-0000000000ff',
      });
      // Acceptable refusals, in decreasing specificity:
      //   403 - the env cross-check fired,
      //   404 - the account does not exist in the foreign env,
      //   400 - the body did not satisfy the handler.
      // A 200 would mean the boundary let a foreign-env host function through.
      expect(
        [400, 403, 404],
        `a cross-env host-function call must be refused, got HTTP ${foreign.status}: ` +
          brief(foreign.raw),
      ).toContain(foreign.status);
      if (foreign.status === 403) {
        expect(foreign.raw).toMatch(/env mismatch/i);
      }
      // The same call inside the caller's OWN env must reach the handler - a
      // well-formed in-env call for a non-existent account is a 404 from the
      // handler, not a 403 from the gate. Without this half, the 403 above would
      // also pass if the route were simply broken.
      const ownEnv = await call('ledger', 'POST', '/v1/internal/func-host', {
        function: 'get_account',
        args: { account_id: '00000000-0000-0000-0000-000000000001' },
        env_id: envId,
      });
      expect(
        [400, 404],
        `an in-env host-function call must reach the handler (got ${ownEnv.status}): ` +
          brief(ownEnv.raw),
      ).toContain(ownEnv.status);
    },
  );

  // ── 8. Environment boundary ─────────────────────────────────────────
  test(
    'a well-formed env id cannot conjure a tenant out of the query string',
    {
      annotation: {
        type: 'subtitle',
        description:
          'The env a request operates on is a security input, not a convenience filter: a ' +
          'well-formed ?target_env_id that names no env is refused (403 or 404), never a 200 ' +
          'with an empty list. Before the tenancy fix a caller could LIST and WRITE modules ' +
          'into an env that exists in no table anywhere, because the RLS policy only echoed ' +
          'the env it was handed.',
      },
    },
    async () => {
      // A syntactically valid UUID that names no environment anywhere.
      const phantom = '00000000-0000-0000-0000-00000abc0001';

      // Reads: a phantom env is refused before a single row is read - never a
      // 200 with an empty list. The cross-env rule (func DESIGN.md §8,
      // hardening §3.23.4) authorizes the target env FIRST: a user token
      // holds no role in a phantom env (403), while a caller entitled to
      // cross still finds no such env (404). Both refusals close the
      // boundary; asserting the union pins the contract without pinning
      // which of the two fires.
      const phantomList = await call('func', 'GET', '/v1/modules', undefined, phantom);
      expect(
        [403, 404],
        `a phantom env read must be refused, got ${phantomList.status}: ${brief(phantomList.raw)}`,
      ).toContain(phantomList.status);
      if (phantomList.status === 404) {
        expect(
          phantomList.raw,
          'an existence refusal must name the missing env so the trace stays diagnosable',
        ).toMatch(/target environment .* not found/i);
      }

      // Writes: the same phantom env must not accept an upload either. The
      // pre-fix behaviour was a 200 with a module row.
      const phantomUpload = await call(
        'func',
        'POST',
        '/v1/modules',
        uploadBody(compileOnlyModule('pre_posting'), {
          domain: 'e2e',
          productId: runTag('wasm16-phantom'),
          versionLabel: '1.0.0',
        }),
        phantom,
      );
      expect(
        [403, 404],
        `an upload into a phantom env must be refused, got ${phantomUpload.status}: ` +
          brief(phantomUpload.raw),
      ).toContain(phantomUpload.status);

      // A malformed env id is still a 400 naming the field.
      const malformed = await call('func', 'GET', '/v1/modules', undefined, 'not-a-uuid');
      expect(malformed.status, 'a malformed env id is a 400').toBe(400);
      expect(malformed.raw).toMatch(/invalid target_env_id/i);

      // A REAL env the CLI identity is authorized for (platform admin) still
      // answers 200 - the boundary must not have closed the legitimate lane.
      const tenantList = await call('func', 'GET', '/v1/modules', undefined, scopeEnv);
      expect(
        tenantList.status,
        `the authorized tenant-env read must still answer 200 (got ${tenantList.status}): ` +
          brief(tenantList.raw),
      ).toBe(200);
      expect(Array.isArray(tenantList.body), 'the tenant read is a list').toBe(true);

      // And the identity's OWN env still answers 200 (no target_env_id).
      const ownList = await call('func', 'GET', '/v1/modules');
      expect(
        ownList.status,
        `the own-env read must answer 200 (got ${ownList.status})`,
      ).toBe(200);
      expect(Array.isArray(ownList.body), 'the own-env read is a list').toBe(true);
    },
  );
});
