// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/strictpage.ts - wraps a Playwright Page and records console errors
// and HTTP error responses, then asserts on demand.
//
// The Flutter web apps emit a `flt-semantics` tree during normal operation and
// also log benign noise (bootstrap warnings, SSE reconnects, transient
// certificate retries while an ACME leaf is minting). So the recorder separates
// "observed" from "should have failed": ignored entries are never recorded, and
// an EXPECTED failure can be declared by a negative test.
//
// Nothing here silently disables the check. A test that expects a 403 says so,
// which keeps the expectation visible in the spec instead of hidden in a
// filter.

import { type Page, type ConsoleMessage, type Response } from '@playwright/test';

/** Predicates that decide what the recorder keeps. */
export interface StrictOptions {
  /** Console error text matching any of these is not recorded. */
  ignoreConsole?: RegExp[];
  /** A response matching this is not recorded as a failure. */
  ignoreResponse?: (status: number, url: string) => boolean;
}

export interface BadResponse {
  url: string;
  status: number;
  method: string;
}

export class StrictPage {
  readonly page: Page;
  readonly errors: string[] = [];
  readonly warnings: string[] = [];
  readonly badResponses: BadResponse[] = [];

  private opts: StrictOptions;

  constructor(page: Page, opts: StrictOptions = {}) {
    this.page = page;
    this.opts = opts;
    this.page.on('console', (msg: ConsoleMessage) => this.onConsole(msg));
    this.page.on('response', (res: Response) => this.onResponse(res));
  }

  private onConsole(msg: ConsoleMessage): void {
    if (msg.type() === 'warning') {
      this.warnings.push(msg.text());
      return;
    }
    if (msg.type() !== 'error') return;
    const text = msg.text();
    if (this.opts.ignoreConsole?.some((re) => re.test(text))) return;
    this.errors.push(text);
  }

  private onResponse(res: Response): void {
    const status = res.status();
    if (status < 400) return;
    const url = res.url();
    if (this.opts.ignoreResponse?.(status, url)) return;
    this.badResponses.push({ url, status, method: res.request().method() });
  }

  /**
   * Declare that an HTTP failure is expected, so it stops counting.
   *
   * A negative-authorization test uses this to say "this 403 is the point of
   * the test", which is different from suppressing every 403.
   */
  expectHttpFailure(status: number, urlPattern?: RegExp): void {
    // Drop any already recorded that match.
    const keep = this.badResponses.filter(
      (r) => !(r.status === status && (!urlPattern || urlPattern.test(r.url))),
    );
    this.badResponses.length = 0;
    this.badResponses.push(...keep);
    // And pre-authorise future ones.
    const prev = this.opts.ignoreResponse;
    this.opts.ignoreResponse = (s, u) =>
      (s === status && (!urlPattern || urlPattern.test(u))) || (prev ? prev(s, u) : false);
  }

  /** Drop console errors that match a pattern the test knows is expected. */
  expectConsoleError(match: RegExp): void {
    const keep = this.errors.filter((e) => !match.test(e));
    this.errors.length = 0;
    this.errors.push(...keep);
    this.opts.ignoreConsole = [...(this.opts.ignoreConsole ?? []), match];
  }

  /** Fail if anything actionable was observed. */
  assertNoFailures(): void {
    if (this.errors.length > 0) {
      throw new Error(
        `Console errors observed:\n  - ${this.errors.join('\n  - ')}`,
      );
    }
    if (this.badResponses.length > 0) {
      const list = this.badResponses
        .map((r) => `${r.status} ${r.method} ${r.url}`)
        .join('\n  - ');
      throw new Error(`HTTP error responses observed:\n  - ${list}`);
    }
  }

  /** A one-line summary for a log, without throwing. */
  summary(): string {
    return `console_errors=${this.errors.length} http_failures=${this.badResponses.length}`;
  }

  async close(): Promise<void> {
    await this.page.close().catch(() => {});
  }
}
