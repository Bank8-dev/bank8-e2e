// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-License-Identifier: Apache-2.0

// fixtures/device-browser.mjs - drive the DEVICE's own Chrome over CDP.
//
// WHY THE DEVICE BROWSER AND NOT THE HOST'S
// -----------------------------------------
// The native sign-in handoff is a real browser round trip: the app calls
// `launchUrl(mode: externalApplication)`, the SYSTEM browser opens the hosted
// Auth UI, and the OS delivers the custom-scheme redirect back to the app.
// That redirect only comes back to the app if the SAME device that started the
// flow completes it - so driving a host-side Chromium was never testing the
// flow the product ships. The customer's browser is on their phone.
//
// HOW THIS IS REACHABLE WITHOUT ROOT
// ----------------------------------
// Chrome exposes `@chrome_devtools_remote` on the device, and `adb forward`
// publishes it on 127.0.0.1. From there the standard DevTools protocol applies:
// navigate, evaluate, click. The Play Store emulator image is not rootable, so
// this is the only supported way in - and it is the same channel
// chrome://inspect uses.
//
// CERTIFICATES
// ------------
// The fleet runs internal ACME, so instance certificates chain to a private
// root that Android's system store (and therefore Chrome) does not trust.
// `Security.setIgnoreCertificateErrors` scopes that to this CDP session: it
// affects the automation only, and never the app's own Dart traffic (which
// uses HttpOverrides, see test_support.dart). Installing the root as a user CA
// would need a screen-lock PIN dance and would leak trust platform-wide for
// the sake of a test.

import { execFileSync } from 'node:child_process';

const ADB =
  process.env.ADB_BIN ??
  `${process.env.HOME ?? ''}/Android/Sdk/platform-tools/adb`;

/** How long a CDP call may take before it is considered hung. */
const CDP_TIMEOUT_MS = 30_000;

/**
 * A DevTools session against the device's Chrome.
 *
 * Construct with [open]; each instance owns exactly one page target and one
 * WebSocket, and [close] releases both.
 */
export class DeviceBrowser {
  constructor(ws, targetId = '', device = '') {
    this._ws = ws;
    // The adb device id, so input helpers can assert Chrome is the RESUMED
    // Android activity before sending synthetic events - a background tab
    // accepts them and reports success while Flutter receives nothing.
    this._device = device;
    // The DevTools target id of THIS page, so a caller can tell its own tab from
    // the others Chrome has open (closing your own target kills the session).
    this._targetId = targetId;
    this._nextId = 0;
    this._pending = new Map();
    // CDP EVENTS (no id) carry state the request/response pair never exposes
    // - redirect Location headers among them - so they are dispatched to
    // listeners instead of being dropped.
    this._listeners = new Map();
    ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this._pending.has(msg.id)) {
        this._pending.get(msg.id)(msg.result ?? msg.error);
        this._pending.delete(msg.id);
        return;
      }
      if (msg.method) {
        for (const fn of this._listeners.get(msg.method) ?? []) fn(msg.params);
      }
    };
  }

  /** Subscribe to a CDP event. */
  on(method, fn) {
    if (!this._listeners.has(method)) this._listeners.set(method, []);
    this._listeners.get(method).push(fn);
  }

  /** Send a CDP command and await its result. */
  send(method, params = {}) {
    const id = ++this._nextId;
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${CDP_TIMEOUT_MS}ms`));
      }, CDP_TIMEOUT_MS);
      this._pending.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
    });
    this._ws.send(JSON.stringify({ id, method, params }));
    return result;
  }

  /** Evaluate an expression in the page and return its value. */
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(
        `page evaluate threw: ${res.exceptionDetails.exception?.description ?? expression}`,
      );
    }
    return res?.result?.value;
  }

  /** Navigate and wait for the load to settle. */
  /**
   * Ensure Chrome is the RESUMED Android activity, raising it if needed.
   *
   * Synthetic CDP input only reaches Flutter in a tab the device DISPLAYS: in a
   * background tab the events are accepted and Flutter receives nothing, so a
   * filled form never submits and every call still reports success.
   */
  async ensureForeground() {
    if (!this._device) return;
    const top = () =>
      execFileSync(ADB, [
        '-s', this._device, 'shell',
        'dumpsys activity activities | grep topResumedActivity',
      ], { encoding: 'utf8', stdio: 'pipe' }).toString();
    try {
      if (top().includes('com.android.chrome')) return;
    } catch {
      return;
    }
    try {
      execFileSync(ADB, ['-s', this._device, 'shell', 'am', 'start', '-W', '-n',
        'com.android.chrome/com.google.android.apps.chrome.Main'],
        { encoding: 'utf8', stdio: 'pipe' });
    } catch {
      return;
    }
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        if (top().includes('com.android.chrome')) return;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  /// This tab's DevTools target id.
  targetId() {
    return this._targetId;
  }

  async goto(url, settleMs = 7_000) {
    // Bring THIS tab to the front first.
    //
    // The app opens the authorize URL itself via a VIEW intent, so Android puts a
    // SECOND, non-instrumented Chrome tab in front of the one we control. A
    // backgrounded tab silently DROPS `Input.dispatchMouseEvent` /
    // `Input.insertText`: clicks report success, the password field keeps focus
    // and an empty value, and the form never submits. That single fact explains
    // every intermittent "the password was missed" failure in this suite.
    await this.send('Page.bringToFront', {}).catch(() => undefined);
    await this.send('Page.navigate', { url });
    await new Promise((r) => setTimeout(r, settleMs));
    // Re-assert AFTER the load: a navigation can hand focus back to another
    // Chrome tab (the app opened one for the same URL), and a background tab
    // silently swallows synthetic input. Activate our own target by id, which
    // is stronger than the page-level bringToFront.
    await this.send('Target.activateTarget', {
      targetId: this._targetId,
    }).catch(() => undefined);
    await this.send('Page.bringToFront', {}).catch(() => undefined);
  }

  /**
   * Click something by its visible text.
   *
   * Handles BOTH surfaces the hosted flow uses: the Flutter web bundle
   * (`flt-semantics` nodes, which need synthetic pointer + mouse events
   * because CanvasKit buttons ignore a bare `click`) and plain DOM (the
   * server-rendered auth page). Returns false rather than throwing so callers
   * can poll.
   */
  async clickText(text, { exact = true } = {}) {
    return this.eval(`(() => {
      const wanted = ${JSON.stringify(text)};
      const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim();
      const match = (s) => ${exact ? 'norm(s) === wanted' : 'norm(s).includes(wanted)'};

      // 1. Flutter semantics (CanvasKit): synthetic pointer + mouse sequence.
      for (const node of document.querySelectorAll('flt-semantics')) {
        if (!match(node.textContent)) continue;
        const r = node.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const o = {
          bubbles: true, cancelable: true,
          clientX: r.x + r.width / 2, clientY: r.y + r.height / 2,
          button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse',
        };
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          node.dispatchEvent(
            type.startsWith('pointer') ? new PointerEvent(type, o) : new MouseEvent(type, o),
          );
        }
        return true;
      }

      // 2. Plain DOM (server-rendered auth): a real click on the nearest
      //    interactive ancestor of the matching text node.
      for (const el of document.querySelectorAll('button, a, input[type="submit"], [role="button"]')) {
        if (match(el.textContent) || match(el.value)) { el.click(); return true; }
      }
      return false;
    })()`);
  }

  /**
   * Click a control with a REAL CDP mouse click.
   *
   * `clickText` dispatches SYNTHETIC DOM pointer/mouse events at the semantics
   * node. Flutter's semantics layer accepts those for some controls but not
   * others, and a rejected click is indistinguishable from a successful one:
   * the promise resolves `true`, the button never fires, and the flow simply
   * stalls. Observed on the auth-ui sign-in form, where "Continue" advanced but
   * "Sign in" did nothing - no request ever reached the server.
   *
   * A CDP `Input.dispatchMouseEvent` pair is a genuine input event, the same one
   * the typing path relies on, so it goes through Flutter's own hit-testing.
   */
  async clickReal(text, { exact = true } = {}) {
    await this.ensureForeground();
    const point = await this.eval(
      '(function () {' +
      '  var wanted = ' + JSON.stringify(text) + ';' +
      '  var norm = function (v) { return (v || "").replace(/\\s+/g, " ").trim(); };' +
      '  var ok = function (v) { return ' +
        (exact ? 'norm(v) === wanted' : 'norm(v).includes(wanted)') + '; };' +
      '  var nodes = Array.prototype.slice.call(document.querySelectorAll("flt-semantics,button,a,input[type=submit],[role=button]"));' +
      '  for (var i = 0; i < nodes.length; i++) {' +
      '    var n = nodes[i];' +
      '    if (!ok(n.textContent) && !ok(n.value)) continue;' +
      '    n.scrollIntoView({ block: "center" });' +
      '    var r = n.getBoundingClientRect();' +
      '    if (r.width === 0 || r.height === 0) continue;' +
      '    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };' +
      '  }' +
      '  return null;' +
      '})()',
    );
    if (!point || typeof point.x !== 'number') return false;
    // A click in a BACKGROUND tab is delivered to the page but Flutter ignores it,
    // and the call still reports success - so the tab must be in front.
    await this.send('Page.bringToFront', {}).catch(() => undefined);
    // Dispatch a TOUCH tap as well as a mouse click.
    //
    // This runs on an Android device, where Flutter's web engine reads TOUCH as
    // its primary pointer source. A synthetic `dispatchMouseEvent` pair is only
    // partially mapped to a tap and is delivered INTERMITTENTLY - the same click
    // would advance the step one run and do nothing the next, which is exactly
    // the flakiness this journey kept showing. A touchStart/touchEnd at the same
    // point is the input the product actually receives from a finger.
    await this.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: point.x, y: point.y }],
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 60));
    await this.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
    }).catch(() => undefined);
    // NO mouse pair as well: Flutter maps touchStart/touchEnd to a tap, so
    // adding a synthetic mouse click right after delivers TWO taps and the
    // control treats it as a double tap / re-focus - the step then does not
    // advance at all. Touch alone is the input a finger produces on this device.
    await new Promise((r) => setTimeout(r, 400));
    return true;
  }

  /**
   * Type into a field found by its label/placeholder/aria-label.
   *
   * TWO steps, both required:
   *   1. Focus the element through CDP `DOM.focus`. An `el.focus()` inside
   *      page script does NOT make it the browser's active element for input
   *      routing, so `Input.insertText` silently goes nowhere and the field
   *      stays empty.
   *   2. `Input.insertText` the whole value at once: that is ONE input event,
   *      which Flutter's text-editing controller applies atomically. Per-key
   *      `dispatchKeyEvent` calls race its own controller updates.
   */
  /**
   * Press Enter in the field that currently holds focus.
   *
   * Used to advance / submit the hosted auth form INSTEAD of a synthetic mouse
   * click on the button: a click at a measured coordinate is the flakiest
   * primitive in this stack (the form re-lays-out under the cursor, so the click
   * sometimes lands on the field or nowhere), while Enter on a focused Flutter web
   * text field fires the form's own submit path (onSubmitted) deterministically.
   * The field must already hold focus (see typeInto, which gates on focus).
   */
  /**
   * Dismiss a Chromium autofill/ suggestions popup.
   *
   * Typing an email makes Chrome float its AUTOFILL SUGGESTIONS list over the
   * form (observed on the device too, not just the host). The next click lands
   * on the popup instead of the button: the form reports the click as delivered
   * while the submit never fires, and the page keeps a stale "required" error
   * from the blocked attempt. Escape closes the popup and puts the click back on
   * the button.
   */
  async pressEscape() {
    await this.send('Page.bringToFront', {}).catch(() => undefined);
    for (const type of ['keyDown', 'keyUp']) {
      await this.send('Input.dispatchKeyEvent', {
        type,
        key: 'Escape',
        code: 'Escape',
        windowsKeyCode: 27,
        nativeVirtualKeyCode: 27,
      });
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  async pressEnter() {
    await this.send('Page.bringToFront', {}).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 120));
    for (const type of ['keyDown', 'keyUp']) {
      await this.send('Input.dispatchKeyEvent', {
        type,
        key: 'Enter',
        code: 'Enter',
        windowsKeyCode: 13,
        nativeVirtualKeyCode: 13,
      });
    }
    await new Promise((r) => setTimeout(r, 400));
    return true;
  }

  async typeInto(label, value) {
    await this.ensureForeground();
    // Focus the labelled field with a REAL mouse click, then insert the whole
    // value as ONE input event.
    //
    // Two hard-won details:
    //   * `DOM.focus` is not enough for Flutter web. The framework picks its
    //     editing host from its own gesture handling, so a focused-but-unclicked
    //     field looks right and then drops the text on the next render.
    //   * The click POINT must be re-resolved on every attempt. The auth form
    //     re-renders (and re-lays-out) between attempts, so a cached coordinate
    //     lands outside the field on the retry, the insert goes nowhere, and the
    //     value is silently lost - which is exactly how the password step kept
    //     failing while reporting a successful "click".
    const resolvePoint = async () => this.eval(
      '(function () {' +
      '  var wanted = ' + JSON.stringify(label) + ';' +
      '  var norm = function (v) { return (v || "").replace(/\\s+/g, " ").trim().toLowerCase(); };' +
      '  var els = Array.prototype.slice.call(document.querySelectorAll("input, textarea"));' +
      '  for (var i = 0; i < els.length; i++) {' +
      '    var el = els[i];' +
      '    var hit = norm(el.getAttribute("aria-label")) === norm(wanted) ||' +
      '              norm(el.placeholder) === norm(wanted) ||' +
      '              norm(el.name) === norm(wanted) ||' +
      '              norm(el.id) === norm(wanted);' +
      '    if (!hit) continue;' +
      '    var r = el.getBoundingClientRect();' +
      '    if (r.width === 0 || r.height === 0) continue;' +
      '    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };' +
      '  }' +
      // Fallback: Flutter attaches `aria-label` lazily, so a label lookup can miss
      // on a field that is on screen and measurable. The input TYPE is reliable
      // from the first frame and this form has exactly one of each, so fall back
      // to it - otherwise the caller sits in "field not present yet" forever and
      // the failure looks identical to a wrong password.
      '  var wantPw = wanted.indexOf("password") !== -1;' +
      '  for (var j = 0; j < els.length; j++) {' +
      '    var f = els[j];' +
      '    if (wantPw !== (f.type === "password")) continue;' +
      '    var fr = f.getBoundingClientRect();' +
      '    if (fr.width === 0 || fr.height === 0) continue;' +
      '    return { x: fr.x + fr.width / 2, y: fr.y + fr.height / 2 };' +
      '  }' +
      '  return null;' +
      '})()',
    );

    const click = async (pt) => {
      // Touch first (the device's real pointer source), then mouse.
      await this.send('Input.dispatchTouchEvent', {
        type: 'touchStart', touchPoints: [{ x: pt.x, y: pt.y }],
      }).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 60));
      await this.send('Input.dispatchTouchEvent', {
        type: 'touchEnd', touchPoints: [],
      }).catch(() => undefined);
    };

    // The value must be in the FIELD THAT HAS THE FOCUS.
    //
    // Scanning every input is not enough: Flutter web REPLACES its editing host
    // when a step re-renders, so the page ends up with two inputs of the same
    // type - the stale one holding the text and the live, focused one empty. A
    // "some input has it" check passes while the form the user sees is blank,
    // the submit runs client-side validation, and NO request is ever sent
    // (observed: /v1/sign-in/identify -> 200, then silence, while the probe
    // reported the password as typed). Only the focused input counts.
    // The focused field must hold EXACTLY the value.
    //
    // `includes` was too weak: a retry that appended instead of replacing left
    // "Test1234!" plus a stray character, the form submitted it, and the server
    // correctly answered "Invalid email or password" - which looks like a wrong
    // password and hides the real cause (the field showed 10 dots for a
    // 9-character password).
    const readFocused = async () => this.eval(
      '(function () { var a = document.activeElement;' +
      'if (!a || typeof a.value !== "string") return null;' +
      'return a.value; })()',
    );
    const holds = async () => {
      const held = await readFocused();
      return typeof held === 'string' && held === value;
    };

    // Gate the insert on CONFIRMED FOCUS.
    //
    // A fixed delay is a guess: Flutter re-lays-out the step as it animates and
    // again when validation text appears, so a click can land before or after the
    // input is where it was measured. The condition that actually matters is
    // "the password input is the document's active element" - once that is true
    // `Input.insertText` reliably reaches Flutter's editing host. Retry the click
    // until it is, and only then insert.
    const focused = async () => this.eval(
      '(function () {' +
      '  var a = document.activeElement;' +
      '  if (!a) return false;' +
      '  var lbl = (a.getAttribute("aria-label") || a.id || a.name || "").toLowerCase();' +
      '  return lbl.indexOf(' + JSON.stringify(String(label).toLowerCase()) + ') !== -1;' +
      '})()',
    );

    // ONCE the value is in place, only CONFIRM it - never insert again.
    //
    // Re-inserting on a later attempt is what produced the 8-character password:
    // the value was already correct, the loop inserted again after a select-all
    // and Backspace, and Flutter committed a value one character short. The
    // server then answered 401 for a password nobody typed, twice in the same
    // second (len=9 -> 200, len=8 -> 401 in the auth log).
    let inserted = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      const point = await resolvePoint();
      if (!point || typeof point.x !== 'number') {
        // The step is still animating in, or the field has not been created yet.
        // Budget for that generously: the hosted form renders the credential step
        // only after the identify round-trip, which can take a moment on a cold
        // device, and giving up early is indistinguishable from "wrong password".
        if (process.env.E2E_DEBUG_TYPE) {
          console.log(`[typeInto ${label}] attempt=${attempt} field not present yet`);
        }
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      await click(point);

      let gotFocus = false;
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 150));
        if (await focused()) {
          gotFocus = true;
          break;
        }
      }
      if (!gotFocus) {
        if (process.env.E2E_DEBUG_TYPE) {
          const d = await this.eval(
            '(function(){var a=document.activeElement;' +
            'return JSON.stringify({tag:a&&a.tagName,id:a&&a.id,aria:a&&a.getAttribute(\'aria-label\')});})()',
          );
          console.log(`[typeInto ${label}] attempt=${attempt} NO-FOCUS active=${d} point=${JSON.stringify(point)}`);
        }
        continue;
      }

      // Input only lands in a FOREGROUND tab (see `goto`), and the app can raise
      // its own tab at any moment, so re-assert it here rather than once per run.
      await this.send('Page.bringToFront', {}).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 150));

      // Select-all ONLY when the field already holds something.
      //
      // Ctrl+A on an EMPTY field makes Flutter rebuild its editing host, and the
      // insert that follows lands in the element it just replaced - the value
      // vanishes and the field looks untouched, intermittently, which is exactly
      // the flakiness this loop used to have.
      const current = await this.eval(
        '(function(){var a=document.activeElement;' +
        'return a && typeof a.value === "string" ? a.value : "";})()',
      );
      if (current) {
        // Select-all + Backspace, not just insert-over: an insert that lands on
        // top of a selection can append when Flutter re-creates its editor,
        // producing a value one character too long.
        await this.send('Input.dispatchKeyEvent', {
          type: 'keyDown', key: 'a', code: 'KeyA', modifiers: 2,
        });
        await this.send('Input.dispatchKeyEvent', {
          type: 'keyUp', key: 'a', code: 'KeyA', modifiers: 2,
        });
        await this.send('Input.dispatchKeyEvent', {
          type: 'keyDown', key: 'Backspace', code: 'Backspace',
          windowsKeyCode: 8, nativeVirtualKeyCode: 8,
        });
        await this.send('Input.dispatchKeyEvent', {
          type: 'keyUp', key: 'Backspace', code: 'Backspace',
          windowsKeyCode: 8, nativeVirtualKeyCode: 8,
        });
        await new Promise((r) => setTimeout(r, 120));
      }
      await this.send('Input.insertText', { text: value });

      inserted = true;
      for (let check = 0; check < 10; check++) {
        await new Promise((r) => setTimeout(r, 200));
        if (await holds()) return true;
      }
      // The value vanished or came back wrong: stop re-inserting blindly and
      // report failure, so the caller sees "not typed" rather than submitting a
      // corrupted value.
      if (inserted) {
        const held = await readFocused();
        if (process.env.E2E_DEBUG_TYPE) {
          console.log(
            `[typeInto ${label}] after insert active=${JSON.stringify(held)}`,
          );
        }
        return false;
      }
      // The insert was accepted by the DOM but did not reach Flutter's controller
      // (the editor was replaced between focus and insert). Blur first so the next
      // attempt starts from a clean editing state instead of compounding.
      if (process.env.E2E_DEBUG_TYPE) {
        console.log(`[typeInto ${label}] attempt=${attempt} insert did not stick`);
      }
      await this.send('Runtime.evaluate', { expression: 'document.activeElement && document.activeElement.blur()' });
    }
    return false;
  }

  /**
   * Click a control with a REAL CDP mouse click.
   *
   * `clickText` dispatches SYNTHETIC DOM pointer/mouse events at the semantics
   * node. Flutter's semantics layer accepts those for some controls but not
   * others, and a rejected click is indistinguishable from a successful one:
   * the promise resolves `true`, the button never fires, and the flow simply
   * stalls. Observed on the auth-ui sign-in form, where "Continue" advanced but
   * "Sign in" did nothing - no request ever reached the server.
   *
   * A CDP `Input.dispatchMouseEvent` pair is a genuine input event, the same one
   * the typing path relies on, so it goes through Flutter's own hit-testing.
   */
  async clickReal(text, { exact = true } = {}) {
    const point = await this.eval(
      '(function () {' +
      '  var wanted = ' + JSON.stringify(text) + ';' +
      '  var norm = function (v) { return (v || "").replace(/\\s+/g, " ").trim(); };' +
      '  var ok = function (v) { return ' +
        (exact ? 'norm(v) === wanted' : 'norm(v).includes(wanted)') + '; };' +
      '  var nodes = Array.prototype.slice.call(document.querySelectorAll("flt-semantics,button,a,input[type=submit],[role=button]"));' +
      '  for (var i = 0; i < nodes.length; i++) {' +
      '    var n = nodes[i];' +
      '    if (!ok(n.textContent) && !ok(n.value)) continue;' +
      '    n.scrollIntoView({ block: "center" });' +
      '    var r = n.getBoundingClientRect();' +
      '    if (r.width === 0 || r.height === 0) continue;' +
      '    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };' +
      '  }' +
      '  return null;' +
      '})()',
    );
    if (!point || typeof point.x !== 'number') return false;
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', {
        type, x: point.x, y: point.y, button: 'left', clickCount: 1,
      });
    }
    await new Promise((r) => setTimeout(r, 400));
    return true;
  }


  /**
   * Toggle the terms/privacy checkbox of the hosted auth UI.
   *
   * Flutter renders it as a `role="checkbox"` semantics node, NOT an
   * `<input type=checkbox>` - and it tracks its own gesture arena, so a
   * synthetic `click` on the node does nothing. A real CDP mouse click at the
   * node's centre is the input the framework honours.
   *
   * Returns the resulting `aria-checked` state so a caller can assert the
   * toggle actually landed (a "clicked" checkbox that is still false is the
   * failure mode this guards).
   */
  async toggleCheckbox() {
    const box = await this.eval(
      '(function(){' +
      '  var n = document.querySelector(\'flt-semantics[role="checkbox"]\');' +
      '  if (!n) return null;' +
      '  var r = n.getBoundingClientRect();' +
      '  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };' +
      '})()',
    );
    if (!box || typeof box.x !== 'number') return null;

    // Re-measure RIGHT BEFORE clicking: the form reflows as fields fill (error
    // banners, password-strength rows appear), so a coordinate sampled earlier
    // lands on empty space and the checkbox never flips.
    const fresh = await this.eval(
      '(function(){' +
      '  var n = document.querySelector(\'flt-semantics[role="checkbox"]\');' +
      '  if (!n) return null;' +
      '  n.scrollIntoView({block: "center"});' +
      '  var r = n.getBoundingClientRect();' +
      '  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };' +
      '})()',
    );
    if (fresh && typeof fresh.x === 'number') {
      box.x = fresh.x;
      box.y = fresh.y;
    }
    await new Promise((r) => setTimeout(r, 200));

    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', {
        type, x: box.x, y: box.y, button: 'left', clickCount: 1,
      });
    }
    await new Promise((r) => setTimeout(r, 400));

    const checked = await this.eval(
      '(function(){' +
      '  var n = document.querySelector(\'flt-semantics[role="checkbox"]\');' +
      '  return n ? n.getAttribute("aria-checked") : null;' +
      '})()',
    );
    return checked === 'true';
  }


  /**
   * Read the handoff code the BFF put in the address bar.
   *
   * After a successful sign-in the browser lands on the BFF's
   * `/auth/callback`, which answers a native flow with
   * `302 Location: com.bank8.ebank:/oauth2redirect?handoff=<code>`. A tab under
   * CDP control does NOT hand that custom scheme to the OS - the navigation is
   * simply held and the intent never fires (verified: the tab stays on
   * `/auth/callback`). So the code is read from the callback URL Chrome
   * received and the redirect is fired explicitly by the caller, which is
   * exactly the intent the OS would have sent.
   *
   * Returns null until the callback has been reached.
   */
  async handoffCode() {
    // Read the handoff code from the BFF's `/auth/callback` 302 Location.
    //
    // THREE ways to observe it were tried, and only this one works:
    //   * `location.href` / `performance.getEntries` - never see it: Chrome
    //     consumes the redirect internally and never renders the target.
    //   * `Network.responseReceived` - fires for the callback, but the
    //     custom-scheme redirect produces no further network event, and the
    //     Location header is not always surfaced there.
    //   * `Fetch` interception at the RESPONSE stage - pauses the callback
    //     before Chrome acts on it, so `responseHeaders` is readable. This is
    //     the only vantage point that reliably carries the header.
    if (this._handoffCode) return this._handoffCode;

    if (!this._fetchHooked) {
      this._fetchHooked = true;
      this._handoffWaiters = [];
      this.on('Fetch.requestPaused', async (params) => {
        try {
          const headers = params?.responseHeaders ?? [];
          const find = (name) =>
            headers.find((h) => String(h.name).toLowerCase() === name)?.value;
          const location = find('location') ?? '';
          const hit = String(location).match(/[?&]handoff=([^&]+)/);
          if (hit) {
            this._handoffCode = decodeURIComponent(hit[1]);
            for (const resolve of this._handoffWaiters ?? []) {
              resolve(this._handoffCode);
            }
            this._handoffWaiters = [];
          }
        } finally {
          // Always release the response, whatever was found: holding it would
          // stall the flow this is trying to observe.
          await this.send('Fetch.continueRequest', { requestId: params.requestId })
            .catch(() => undefined);
        }
      });
      await this.send('Fetch.enable', {
        patterns: [
          { urlPattern: '*/auth/callback*', requestStage: 'Response' },
        ],
      }).catch(() => undefined);
    }

    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 30_000);
      this._handoffWaiters.push((code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  /** Current URL. */
  url() {
    return this.eval('location.href');
  }

  /** Visible page text, for failure messages. */
  bodyText() {
    return this.eval('(document.body && document.body.innerText || "").slice(0, 600)');
  }

  /** Close the WebSocket (the device's Chrome keeps running). */
  close() {
    try {
      this._ws.close();
    } catch {
      // Already closed.
    }
  }
}

/**
 * Attach to the device's Chrome.
 *
 * Ensures Chrome is running, forwards its DevTools socket, and returns a
 * session with certificate errors ignored. Throws with an actionable message
 * when Chrome is absent or its socket cannot be reached - both are
 * environment problems, not test failures.
 */
export async function openDeviceBrowser(device) {
  const adb = (args) =>
    execFileSync(ADB, ['-s', device, ...args], { encoding: 'utf8', stdio: 'pipe' });

  const packages = adb(['shell', 'pm', 'list', 'packages', 'com.android.chrome']);
  if (!packages.includes('com.android.chrome')) {
    throw new Error(
      'Chrome is not installed on the device. The native handoff opens the ' +
      'SYSTEM browser, so the device leg needs one - install Chrome on the image.',
    );
  }

  // Bring Chrome up (the app will do this itself in the real flow, but the
  // DevTools socket only exists while a Chrome process is alive).
  adb(['shell', 'am', 'start', '-a', 'android.intent.action.MAIN',
    '-c', 'android.intent.category.LAUNCHER',
    '-n', 'com.android.chrome/com.google.android.apps.chrome.Main']);
  await new Promise((r) => setTimeout(r, 4_000));

  // Publish @chrome_devtools_remote on localhost.
  try {
    adb(['forward', '--remove', 'tcp:9222']);
  } catch {
    // No existing forward; fine.
  }
  const port = adb(['forward', 'tcp:9222', 'localabstract:chrome_devtools_remote'])
    .trim();

  // Wait for the DevTools endpoint to answer, then open a FRESH tab.
  //
  // Picking an existing tab is not safe: Chrome keeps tabs from earlier runs
  // (a stale `/auth/callback` from a previous sign-in sits right next to the
  // current one), and attaching to the wrong tab means signing in on one page
  // while watching another - the handoff is then never observed.
  const deadline = Date.now() + 30_000;
  let endpointUp = false;
  while (Date.now() < deadline && !endpointUp) {
    try {
      await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
      endpointUp = true;
    } catch {
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  if (!endpointUp) {
    throw new Error(
      `Chrome DevTools never answered on 127.0.0.1:${port}. The device's ` +
      'Chrome may be a build without remote debugging enabled.',
    );
  }

  // Open a NEW tab for this run. Existing tabs are left alone: Chrome exits
  // when its last tab closes, which kills the DevTools socket mid-test, and a
  // stale tab from an earlier run must never be adopted (its page is a
  // different flow entirely).
  const created = await (
    await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })
  )
    .json()
    .catch(() => null);

  let target = created && created.webSocketDebuggerUrl ? created : null;
  if (!target) {
    // Fall back to an existing page (older Chrome builds do not support the
    // /json/new PUT).
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    target = list.find((t) => t.type === 'page') ?? null;
  }
  if (!target) {
    throw new Error('Chrome has no page target to attach to.');
  }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () =>
      reject(new Error(`could not attach to ${target.webSocketDebuggerUrl}`));
  });

  const browser = new DeviceBrowser(ws, target.id ?? '', device);
  await browser.send('Page.enable');
  await browser.send('Runtime.enable');
  // Start from a clean cookie jar.
  //
  // Chrome keeps sessions across runs, and an auth session cookie makes the
  // authorize URL short-circuit: auth sees the user already signed in and
  // redirects to its own root instead of running the OAuth flow, so no callback
  // (and no handoff) ever happens. A test run must begin signed out.
  await browser.send('Network.enable').catch(() => undefined);
  await browser.send('Network.clearBrowserCookies').catch(() => undefined);
  await browser.send('Network.clearBrowserCache').catch(() => undefined);
  // Internal-ACME certificates: trust them for THIS session only. This MUST be
  // set before any navigation - the fleet runs an internal CA the device does
  // not carry in its user store, and without the ignore the very first load of
  // the authorize URL lands on Chrome's interstitial (chrome-error://) instead
  // of the sign-in form.
  await browser.send('Security.setIgnoreCertificateErrors', { ignore: true });
  // A tab must be the DISPLAYED one for CDP synthetic input to be delivered:
  // a background tab accepts clicks and inserts while reporting success, yet
  // Flutter never receives a single one (the "password was missed" failure).
  await browser.send('Page.bringToFront', {}).catch(() => undefined);
  return browser;
}

/**
 * Attach to a tab Chrome ALREADY has (matched by URL prefix) instead of opening
 * one.
 *
 * Kept for cases where the app has already raised Chrome with the authorize URL
 * and the harness wants to drive THAT tab. Returns `null` when no matching tab
 * appears within `timeoutMs`.
 */
export async function openDeviceBrowserAt(device, urlPrefix, timeoutMs = 20_000, reloadUrl = null) {
  const adb = (args) =>
    execFileSync(ADB, ['-s', device, ...args], { encoding: 'utf8', stdio: 'pipe' });
  try {
    adb(['forward', '--remove', 'tcp:9222']);
  } catch {
    // No existing forward; fine.
  }
  const port = adb(['forward', 'tcp:9222', 'localabstract:chrome_devtools_remote'])
    .trim();

  const deadline = Date.now() + timeoutMs;
  let target = null;
  while (Date.now() < deadline && !target) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      // The app's tab may be sitting on Chrome's cert interstitial, whose list
      // entry keeps the ORIGINAL URL - so match by prefix either way.
      target =
        list.find(
          (t) => t.type === 'page' && (t.url || '').startsWith(urlPrefix),
        ) ?? null;
    } catch {
      // DevTools not up yet.
    }
    if (!target) await new Promise((r) => setTimeout(r, 500));
  }
  if (!target) return null;

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () =>
      reject(new Error(`could not attach to ${target.webSocketDebuggerUrl}`));
  });

  const browser = new DeviceBrowser(ws, target.id ?? '', device);
  await browser.send('Page.enable');
  await browser.send('Runtime.enable');
  await browser.send('Network.enable').catch(() => undefined);
  await browser.send('Security.setIgnoreCertificateErrors', { ignore: true });
  // The app opened this tab with no DevTools session attached, so the first
  // load hit the interstitial; with the ignore now active the same load
  // succeeds.
  if (reloadUrl) {
    await browser.send('Page.navigate', { url: reloadUrl });
    await new Promise((r) => setTimeout(r, 5_000));
  }
  await browser.send('Page.bringToFront', {}).catch(() => undefined);
  return browser;
}
