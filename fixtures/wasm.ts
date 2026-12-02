// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/wasm.ts - product-extension modules, built byte by byte.
//
// Sentin8:Func executes a product's contract logic as a WASM module. Testing
// that surface end to end needs a module, and the repo ships no WASM toolchain
// (`wat2wasm`, `wasm-tools`, `wasm32-wasi` are all absent), so this file emits
// the binary itself. The encoder is deliberately tiny: it writes the handful of
// sections a hook module needs and nothing else.
//
// Two module shapes matter, and they are NOT the same:
//
//   1. `compileOnlyModule` - exports `memory` and the hook as a **zero-argument**
//      function. This is what `tests/cli/func.spec.ts` in the platform suite
//      uploads: it passes `validate()` (which only asks that the export exist)
//      and fails at `execute()` with "hook 'x' not exported with signature
//      (i32, i32) -> i32". Useful for proving upload/validate/activate without
//      claiming the module can run.
//
//   2. `hookModule` - the real ABI (func `runtime.rs` `execute()`): the host
//      allocates the request JSON at a pointer from its own bump arena, calls
//      `hook(ptr, len) -> resp_ptr`, then reads response JSON from `resp_ptr`.
//      The module needs `(i32, i32) -> i32` and a data segment holding the
//      response, so it can answer without touching the request at all.
//
// The ABI is a fixed contract, so a fixture that does not match it is a fixture
// bug, not a service bug - which is exactly why shape (2) is the default here.

import { createHash } from 'node:crypto';

/** The hook names Sentin8:Func accepts (`runtime.rs` `KNOWN_HOOKS`). */
export const KNOWN_HOOKS = [
  'pre_posting',
  'post_posting',
  'scheduled_event',
  'activation',
  'deactivation',
] as const;

export type KnownHook = (typeof KNOWN_HOOKS)[number];

/** The result values a hook may return (`ExecuteResponse.result`). */
export type HookResult = 'accept' | 'reject' | 'skip';

/** What the module writes back. Mirrors `ExecuteResponse`. */
export interface HookResponseBody {
  result?: HookResult;
  reject_reason?: string;
  directives?: unknown[];
  custom_data?: unknown;
}

// ── LEB128 ─────────────────────────────────────────────────────────────
//
// WASM sizes (section lengths, vector counts) are unsigned LEB128; the
// `i32.const` immediate in the code section is SIGNED LEB128. They differ for
// values >= 0x40, which is why both encoders exist.

/** Unsigned LEB128 - section/vector lengths. */
export function uleb128(value: number): number[] {
  const out: number[] = [];
  let v = value;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

/** Signed LEB128 - `i32.const` immediates. */
export function sleb128(value: number): number[] {
  const out: number[] = [];
  let v = value;
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

// ── Section writer ─────────────────────────────────────────────────────

const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d]; // "\0asm"
const WASM_VERSION = [0x01, 0x00, 0x00, 0x00]; // v1

const SEC_TYPE = 1;
const SEC_FUNC = 3;
const SEC_MEMORY = 5;
const SEC_EXPORT = 7;
const SEC_CODE = 10;
const SEC_DATA = 11;
const SEC_CUSTOM = 0;

/** One section: id byte, uleb length, payload. */
function section(id: number, payload: number[]): number[] {
  return [id, ...uleb128(payload.length), ...payload];
}

/** A name: uleb length + UTF-8 bytes. */
function name(s: string): number[] {
  const bytes = Array.from(Buffer.from(s, 'utf8'));
  return [...uleb128(bytes.length), ...bytes];
}

/** An export entry: name + kind (0=func, 2=memory) + index. */
function exportEntry(n: string, kind: number, index: number): number[] {
  return [...name(n), kind, ...uleb128(index)];
}

/**
 * The pointer the response JSON is written to.
 *
 * Anything past the 1-page (64 KiB) minimum works. Func's host allocator hands
 * out pointers starting at 1 MiB, so a low address here can never collide with
 * a request buffer it writes.
 */
export const RESPONSE_PTR = 16;

// ── Shape 1: compile-only module ───────────────────────────────────────

/**
 * A module whose hook export exists but takes NO arguments.
 *
 * This is the exact shape `validate()` accepts and `execute()` rejects. Kept
 * because "the module registered and validated" and "the module can run" are
 * different claims, and a spec should be able to make the first without
 * pretending it made the second.
 *
 * Layout: type `() -> i32`, one func returning `returnValue`, memory, exports.
 */
export function compileOnlyModule(hook: KnownHook, returnValue = 1): Uint8Array {
  const out: number[] = [...WASM_MAGIC, ...WASM_VERSION];
  // type: one type, () -> i32
  out.push(...section(SEC_TYPE, [0x01, 0x60, 0x00, 0x01, 0x7f]));
  // func: one func of type 0
  out.push(...section(SEC_FUNC, [0x01, 0x00]));
  // memory: one memory, min 1 page, no max
  out.push(...section(SEC_MEMORY, [0x01, 0x00, 0x01]));
  // export: memory (index 0) + the hook (func index 0)
  out.push(
    ...section(SEC_EXPORT, [
      0x02,
      ...exportEntry('memory', 0x02, 0),
      ...exportEntry(hook, 0x00, 0),
    ]),
  );
  // code: one body, no locals, i32.const <returnValue>, end
  const body = [0x00, 0x41, ...sleb128(returnValue), 0x0b];
  out.push(...section(SEC_CODE, [0x01, ...uleb128(body.length), ...body]));
  return Uint8Array.from(out);
}

// ── Shape 2: real ABI module ───────────────────────────────────────────

/**
 * A module that speaks the real hook ABI: `hook(i32, i32) -> i32`.
 *
 * The hook ignores its arguments and returns `RESPONSE_PTR`, where a data
 * segment holds `body` pre-serialised as JSON. That is enough to exercise every
 * observable part of an execution (result, reject_reason, directives,
 * custom_data, fuel accounting, and the idempotency cache) without needing an
 * allocator inside the module.
 *
 * `tag` appends an ignored custom section, which changes the content hash
 * without changing behaviour. Sentin8:Func's registry is content-addressed
 * (`find_module_by_content`), so two uploads of the same behaviour with
 * different tags register as two distinct versions - the only way to test
 * versioning with a byte-identical module.
 */
export function hookModule(hook: KnownHook, body: HookResponseBody = {}, tag?: string): Uint8Array {
  const json = JSON.stringify({
    result: body.result ?? 'accept',
    reject_reason: body.reject_reason ?? '',
    directives: body.directives ?? [],
    custom_data: body.custom_data ?? null,
  });
  const jsonBytes = Array.from(Buffer.from(json, 'utf8'));

  const out: number[] = [...WASM_MAGIC, ...WASM_VERSION];
  // type: (i32, i32) -> i32
  out.push(...section(SEC_TYPE, [0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f]));
  // func: one func of type 0
  out.push(...section(SEC_FUNC, [0x01, 0x00]));
  // memory: one memory, min 1 page
  out.push(...section(SEC_MEMORY, [0x01, 0x00, 0x01]));
  // export: memory + hook
  out.push(
    ...section(SEC_EXPORT, [
      0x02,
      ...exportEntry('memory', 0x02, 0),
      ...exportEntry(hook, 0x00, 0),
    ]),
  );
  // code: no locals, i32.const RESPONSE_PTR, end
  const funcBody = [0x00, 0x41, ...sleb128(RESPONSE_PTR), 0x0b];
  out.push(...section(SEC_CODE, [0x01, ...uleb128(funcBody.length), ...funcBody]));
  // data: one active segment, memory 0, offset = RESPONSE_PTR
  out.push(
    ...section(SEC_DATA, [
      0x01, // one segment
      0x00, // active, memory index 0
      0x41, // i32.const
      ...sleb128(RESPONSE_PTR),
      0x0b, // end
      ...uleb128(jsonBytes.length),
      ...jsonBytes,
    ]),
  );
  if (tag) {
    // Custom section: id 0, name, then opaque bytes the runtime ignores.
    out.push(...section(SEC_CUSTOM, [...name(tag), ...uleb128(tag.length)]));
  }
  return Uint8Array.from(out);
}

/**
 * A module that imports a host function Sentin8:Func does not provide.
 *
 * `validate()` walks the import list and rejects any `env` import that is
 * neither a built-in (`malloc`, `free`, `log`, `util_now`, `util_date_add`,
 * `util_round`, `ai_infer`) nor present in the caller's `host_functions` map -
 * but ONLY when a map is supplied. `upload` passes `None`, so this module is
 * admitted; the missing link surfaces when the runtime tries to instantiate it
 * ("module imports host function 'x' but the execute request has no
 * callback_config"). The module is otherwise complete - a valid `(i32,i32)->i32`
 * hook export, a memory and a response segment - so the import is the ONLY
 * reason it can fail.
 */
export function moduleWithUnallowlistedImport(importName: string): Uint8Array {
  const out: number[] = [...WASM_MAGIC, ...WASM_VERSION];
  // Two types: the hook `(i32,i32) -> i32` and the import `(i32,i32) -> ()`.
  // The import needs the second, because a host function that returns a value
  // would make the module un-linkable for a reason unrelated to the test.
  out.push(
    ...section(SEC_TYPE, [
      0x02,
      0x60,
      0x02,
      0x7f,
      0x7f,
      0x01,
      0x7f, // type 0: (i32,i32) -> i32
      0x60,
      0x02,
      0x7f,
      0x7f,
      0x00, // type 1: (i32,i32) -> ()
    ]),
  );
  // import: env.<importName>, func, type 1
  out.push(...section(2, [0x01, ...name('env'), ...name(importName), 0x00, 0x01]));
  // one local func of type 0 (the hook), so the import index is 0 and the hook 1
  out.push(...section(SEC_FUNC, [0x01, 0x00]));
  out.push(...section(SEC_MEMORY, [0x01, 0x00, 0x01]));
  out.push(
    ...section(SEC_EXPORT, [
      0x02,
      ...exportEntry('memory', 0x02, 0),
      ...exportEntry('pre_posting', 0x00, 1),
    ]),
  );
  const funcBody = [0x00, 0x41, ...sleb128(RESPONSE_PTR), 0x0b];
  out.push(...section(SEC_CODE, [0x01, ...uleb128(funcBody.length), ...funcBody]));
  const json = Array.from(Buffer.from('{"result":"accept","reject_reason":""}', 'utf8'));
  out.push(
    ...section(SEC_DATA, [
      0x01,
      0x00,
      0x41,
      ...sleb128(RESPONSE_PTR),
      0x0b,
      ...uleb128(json.length),
      ...json,
    ]),
  );
  return Uint8Array.from(out);
}

/**
 * A module that imports WASI, which Sentin8:Func refuses outright.
 *
 * `validate()` rejects any import whose module is in `WASI_MODULES` before it
 * looks at the hooks, because a WASI module can open files and sockets and the
 * sandbox exists precisely to prevent that.
 */
export function wasiModule(): Uint8Array {
  const out: number[] = [...WASM_MAGIC, ...WASM_VERSION];
  // type: one type, (i32, i32) -> () - the real `fd_write` signature.
  out.push(...section(SEC_TYPE, [0x01, 0x60, 0x02, 0x7f, 0x7f, 0x00]));
  const entry = [...name('wasi_snapshot_preview1'), ...name('fd_write'), 0x00, 0x00];
  out.push(...section(2, [0x01, ...entry]));
  out.push(...section(SEC_MEMORY, [0x01, 0x00, 0x01]));
  out.push(...section(SEC_EXPORT, [0x01, ...exportEntry('memory', 0x02, 0)]));
  return Uint8Array.from(out);
}

/** A module whose bytes are not a WASM binary at all. */
export function notWasm(bytes = 'not a wasm binary'): Uint8Array {
  return Uint8Array.from(Buffer.from(bytes, 'utf8'));
}

// ── Transport shape ────────────────────────────────────────────────────

/** base64 of the module bytes - what `POST /v1/modules.wasm_binary` takes. */
export function toBase64(module: Uint8Array): string {
  return Buffer.from(module).toString('base64');
}

/**
 * `sha256:<hex>` in the exact format Sentin8:Func computes.
 *
 * `upload` recomputes the hash from the bytes and compares when the caller
 * supplies one, so a mismatch is a 400 "wasm hash mismatch". Returning the same
 * format here means a spec can prove the check works in both directions.
 */
export function wasmHash(module: Uint8Array): string {
  return `sha256:${createHash('sha256').update(Buffer.from(module)).digest('hex')}`;
}

/** The body `POST /v1/modules` expects, with every field spelled out. */
export interface UploadModuleRequest {
  domain: string;
  product_id: string;
  version_label: string;
  wasm_binary: string;
  wasm_language: string;
  wasm_hash?: string;
  hooks: string[];
  parameters: Record<string, unknown>;
  description?: string;
}

/**
 * Build an upload body.
 *
 * `wasm_language` is constrained by `modules_wasm_language_check` to exactly
 * `typescript` or `rust` - the language that COMPILED the module, not the
 * language of any hand-written `.wat`. Sending `wat` (the honest answer for
 * these fixtures) fails the DB check with a 500 `violates check constraint`,
 * so the default here is the value the constraint accepts.
 */
export function uploadBody(
  module: Uint8Array,
  opts: {
    domain: string;
    productId: string;
    versionLabel: string;
    hooks?: string[];
    language?: 'typescript' | 'rust';
    includeHash?: boolean;
    parameters?: Record<string, unknown>;
    description?: string;
  },
): UploadModuleRequest {
  const body: UploadModuleRequest = {
    domain: opts.domain,
    product_id: opts.productId,
    version_label: opts.versionLabel,
    wasm_binary: toBase64(module),
    wasm_language: opts.language ?? 'typescript',
    hooks: opts.hooks ?? ['pre_posting'],
    parameters: opts.parameters ?? {},
  };
  if (opts.includeHash) body.wasm_hash = wasmHash(module);
  if (opts.description) body.description = opts.description;
  return body;
}

/** A `ModuleRecord` as `POST/GET /v1/modules` returns it. */
export interface ModuleRecord {
  id: string;
  domain: string;
  product_id: string;
  version_label: string;
  wasm_hash: string;
  wasm_size: number;
  wasm_language: string;
  hooks: string[];
  parameters: Record<string, unknown>;
  description: string | null;
  status: string;
  sentin8_storage_object_key: string | null;
  env_id: string;
  created_at: string;
}

/** An `ExecuteResponse`. */
export interface ExecuteResponse {
  result: string;
  reject_reason: string;
  directives: unknown[];
  custom_data: unknown;
  fuel_used: number;
  duration_ms: number;
}
