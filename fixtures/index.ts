// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/index.ts - barrel export for the e2e fixtures.
//
// Re-exports the helpers so test files can do:
//
//   import { Personas, tenantAppURL, signUpViaApp, clickFlutterButton } from '../fixtures';
//
// UI suites under `tests/` MUST NOT import any backdoor API client: they drive
// the apps the way a user does. The HTTP helpers here (`api.ts`, `seed.ts`,
// `delegation.ts`) call the SAME public endpoints the apps call, which is how a
// spec seeds a precondition or asserts a server-side effect without touching the
// database.
//
// `fixtures/strict.ts` exports a `test` with fixtures; it is imported directly
// by specs rather than re-exported here, because re-exporting a second `test`
// through the barrel invites importing the wrong one.

export * from './testdata.js';
export * from './state.js';
export * from './harness.js';
export * from './log.js';
export * from './cli.js';
export * from './tenant.js';
export * from './api.js';
export * from './seed.js';
export * from './delegation.js';
export * from './sign-in.js';
export { StrictPage } from './strictpage.js';
export type { StrictOptions, BadResponse } from './strictpage.js';
export { APIClient } from './apiclient.js';
export * from './target.js';
