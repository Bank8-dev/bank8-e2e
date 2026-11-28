// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-License-Identifier: Apache-2.0

// Type declarations for fixtures/device-browser.mjs.
//
// The fixture is plain ESM so it can be used from both the spec files and a
// standalone node script; these declarations give the TypeScript specs the
// same typed surface.

/** A DevTools session against the device's Chrome. */
export declare class DeviceBrowser {
  /** Send a raw CDP command. */
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** Evaluate an expression in the page and return its value. */
  eval(expression: string): Promise<any>;
  /** Navigate and wait for the page to settle. */
  goto(url: string, settleMs?: number): Promise<void>;
  /** Click by visible text (Flutter semantics or plain DOM). */
  clickText(text: string, options?: { exact?: boolean }): Promise<boolean>;
  clickReal(text: string, options?: { exact?: boolean }): Promise<boolean>;
  pressEnter(): Promise<boolean>;
  targetId(): string;
  /**
   * Type into a field found by its aria-label/placeholder/name/id.
   *
   * Focuses through CDP (real focus), inserts the whole value as one input
   * event, then verifies the field holds it - so `true` means the value is
   * in the field, not merely that an attempt was made.
   */
  typeInto(label: string, value: string): Promise<boolean>;
  /** Toggle the hosted auth UI's terms checkbox; true when it is checked. */
  toggleCheckbox(): Promise<boolean | null>;
  /**
   * The handoff code the BFF put in its `/auth/callback` redirect, or null
   * until the callback has been reached.
   *
   * A CDP-controlled tab does not hand a custom scheme to the OS, so the
   * caller fires that redirect itself with `am start` - the same intent the
   * browser would have sent.
   */
  handoffCode(): Promise<string | null>;
  /** Current page URL. */
  url(): Promise<string>;
  /** Visible page text, for failure messages. */
  bodyText(): Promise<string>;
  /** Close the CDP socket (the device's Chrome keeps running). */
  close(): void;
}

/**
 * Attach to the device's Chrome.
 *
 * Ensures Chrome is running and its DevTools socket is forwarded, then
 * returns a session with certificate errors ignored (the fleet's ACME is
 * internal-only).
 */
export declare function openDeviceBrowser(device: string): Promise<DeviceBrowser>;
export declare function openDeviceBrowserAt(
  device: string,
  urlPrefix: string,
  timeoutMs?: number,
  reloadUrl?: string | null,
): Promise<DeviceBrowser | null>;
