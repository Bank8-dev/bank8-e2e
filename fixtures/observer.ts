// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/observer.ts - the live run narrator.
//
// The narrator (overlay painter, `subtitle` annotation reading, verdict, and the
// coverage rule) lives in the shared engine, identical for every suite. This
// module re-exports the suite's `test`/`expect` so specs keep one import.
//
// An app-specific overlay env var is still honoured: the engine reads
// `E2E_OVERLAY`, and this suite historically used `BANK8_E2E_OVERLAY`. Map it
// once here rather than fork the painter.

if (process.env.BANK8_E2E_OVERLAY !== undefined && process.env.E2E_OVERLAY === undefined) {
  process.env.E2E_OVERLAY = process.env.BANK8_E2E_OVERLAY;
}

export { test, expect, logStep, subtitleOf, scenarioIdOf, isPlumbing } from '@sentin8/e2e-engine/observer';
// The suite historically re-exported the Playwright types it drives, so specs
// import them from the narrator. Keep that (it is a type-only re-export).
export type { Page, BrowserContext } from '@playwright/test';
