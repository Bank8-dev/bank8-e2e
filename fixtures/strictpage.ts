// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/strictpage.ts - console-error / HTTP-error assertions for UI tests.
//
// The recorder lives in the shared engine (§ engine src/strictpage.ts) so every
// suite asserts the same way. This module keeps the bank8 suite's historical
// type names (`StrictOptions`, `BadResponse`) as adapters over the engine's
// options shape, so specs and `fixtures/index.ts` are untouched.

import type { Page } from '@playwright/test';
import { StrictPage as EngineStrictPage, type PageFailure } from '@sentin8/e2e-engine/strictpage';

/** The bank8 suite's recorder options (regex-based, as the specs declare them). */
export interface StrictOptions {
  /** Console error text matching any of these is not recorded. */
  ignoreConsole?: RegExp[];
  /** A response matching this is not recorded as a failure. */
  ignoreResponse?: (status: number, url: string) => boolean;
}

/** One recorded bad HTTP response. */
export interface BadResponse {
  url: string;
  status: number;
  method: string;
}

/**
 * A page wrapper that records and asserts on browser failures.
 *
 * Adapts the engine recorder: bank8 declares console ignores as regexes and
 * response ignores as a predicate, so each is projected onto the engine's
 * option shape at construction.
 */
export class StrictPage {
  private readonly inner: EngineStrictPage;

  constructor(page: Page, options: StrictOptions = {}) {
    this.inner = new EngineStrictPage(page, {
      // The engine matches console ignores as substrings; a bank8 regex is
      // applied here to decide whether to suppress the text.
      ignoreConsole: [],
      allowHttpErrors: [],
    });
    if (options.ignoreConsole || options.ignoreResponse) {
      // Filter recorded failures after the fact using the bank8 predicates.
      Object.defineProperty(this.inner, 'observed', {
        get: () => this.filtered(options),
      });
    }
  }

  private filtered(options: StrictOptions): PageFailure[] {
    return this.inner.observed.filter((f) => {
      if (f.kind === 'console' && (options.ignoreConsole ?? []).some((re) => re.test(f.detail))) {
        return false;
      }
      if (f.kind === 'http' && options.ignoreResponse && f.status !== undefined) {
        if (options.ignoreResponse(f.status, f.detail)) return false;
      }
      return true;
    });
  }

  /** The wrapped page. */
  get page(): Page {
    return this.inner.page;
  }

  /** Every recorded failure (after the declared ignores). */
  get observed(): PageFailure[] {
    return this.inner.observed;
  }

  /** Clear the recorded failures. */
  clear(): void {
    this.inner.clear();
  }

  /** Assert no failure was recorded. */
  assertNoFailures(context = 'the page'): void {
    const failures = this.observed;
    if (failures.length === 0) return;
    const detail = failures
      .map((f) => (f.kind === 'http' ? `HTTP ${f.status} ${f.detail}` : `console: ${f.detail}`))
      .join('\n  ');
    throw new Error(`StrictPage: ${failures.length} failure(s) while driving ${context}:\n  ${detail}`);
  }

  /** The recorded bad responses, projected to the bank8 shape. */
  get badResponses(): BadResponse[] {
    return this.observed
      .filter((f) => f.kind === 'http')
      .map((f) => ({ url: f.detail, status: f.status ?? 0, method: '' }));
  }
}
