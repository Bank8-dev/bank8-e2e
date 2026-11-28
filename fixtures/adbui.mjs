// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-License-Identifier: Apache-2.0

// adbui.mjs - drive ANY app on the device over adb, not just our Flutter app.
//
// WHY THIS EXISTS
// ---------------
// Patrol can drive the Flutter app. It cannot reliably drive a THIRD-PARTY app
// (Chrome), and the cross-tool CIBA journey needs exactly that: Bob runs in a
// browser on the host, Alice must approve on the phone, and her approval
// happens in Chrome.
//
// `uiautomator dump` returns Android's cross-app accessibility tree, and
// `input tap` injects touches, so the whole device becomes scriptable without
// knowing anything about the app being driven.
//
// WHY NOT PATROL's getNativeViews()
// ---------------------------------
// It is selector-based and filters on `isVisibleToUser`, which drops nodes for
// some apps and returns nothing useful for Chrome's WebView content in
// practice. `uiautomator dump` is the same underlying source without the
// filtering, and it is what device-farm tooling uses.
//
// STALENESS
// ---------
// A dumped tree is a snapshot. Between the dump and the tap the UI can move, so
// every tap re-dumps, re-locates, and verifies. Actions are retried a bounded
// number of times rather than fired blind.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_ADB =
  process.env.ADB_BIN ??
  join(process.env.HOME ?? '', 'Android', 'Sdk', 'platform-tools', 'adb');

export class AndroidUi {
  /**
   * @param {{device: string, adbPath?: string, log?: (m: string) => void}} opts
   */
  constructor({ device, adbPath, log }) {
    this.device = device;
    this.adb = adbPath ?? DEFAULT_ADB;
    this.log = log ?? ((m) => console.log(`  ${m}`));
    if (!existsSync(this.adb)) {
      throw new Error(`adb not found at ${this.adb} (set ADB_BIN)`);
    }
  }

  /** Raw adb shell, trimmed. */
  sh(args) {
    return execFileSync(this.adb, ['-s', this.device, 'shell', ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  }

  /** Package of the foreground activity, or '' when none. */
  foregroundPackage() {
    const out = this.sh(['dumpsys', 'activity', 'activities']);
    const m = out.match(/topResumedActivity=ActivityRecord\{\S+ u\d+ ([^/\s]+)/);
    return m ? m[1] : '';
  }

  /**
   * Dump the cross-app accessibility tree as parsed nodes.
   *
   * @returns {Array<{text: string, desc: string, cls: string, pkg: string,
   *                  bounds: {x: number, y: number, w: number, h: number}}>}
   */
  dump() {
    // uiautomator writes to the device; pull it back rather than streaming
    // (the XML goes to a file and the command prints a path, not the content).
    this.sh(['uiautomator', 'dump', '/sdcard/window_dump.xml']);
    let xml = '';
    try {
      xml = execFileSync(
        this.adb,
        ['-s', this.device, 'shell', 'cat', '/sdcard/window_dump.xml'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch {
      return [];
    }
    return parseNodes(xml);
  }

  /**
   * Wait until a node matching [predicate] exists, and return it.
   *
   * @param {(n: any) => boolean} predicate
   * @param {{timeout?: number, interval?: number, what?: string}} [opts]
   */
  async waitFor(predicate, { timeout = 15_000, interval = 400, what = 'node' } = {}) {
    const deadline = Date.now() + timeout;
    let last = [];
    while (Date.now() < deadline) {
      last = this.dump();
      const hit = last.find(predicate);
      if (hit) return hit;
      await sleep(interval);
    }
    throw new Error(
      `timed out after ${timeout}ms waiting for ${what}. ` +
        `Visible text: ${last
          .map((n) => n.text || n.desc)
          .filter(Boolean)
          .slice(0, 25)
          .join(' | ')}`,
    );
  }

  /** Tap the centre of a node. */
  tapNode(node) {
    const x = Math.round(node.bounds.x + node.bounds.w / 2);
    const y = Math.round(node.bounds.y + node.bounds.h / 2);
    this.sh(['input', 'tap', String(x), String(y)]);
  }

  /** Type into the focused field. `%s` keeps spaces intact. */
  typeText(text) {
    // `input text` treats spaces as argument separators; %s is the escape.
    this.sh(['input', 'text', text.replace(/ /g, '%s')]);
  }

  /**
   * Tap the first node whose text/desc contains [needle], re-dumping first.
   *
   * Retries because the tree can shift between dump and tap - a tap that lands
   * on a stale coordinate does nothing and looks like a hang.
   */
  async tapText(needle, { timeout = 15_000, retries = 3 } = {}) {
    const lower = needle.toLowerCase();
    const matches = (n) =>
      (n.text && n.text.toLowerCase().includes(lower)) ||
      (n.desc && n.desc.toLowerCase().includes(lower));

    let lastErr;
    for (let attempt = 0; attempt < retries; attempt++) {
      try {
        const node = await this.waitFor(matches, {
          timeout: attempt === 0 ? timeout : 5_000,
          what: `tappable "${needle}"`,
        });
        this.tapNode(node);
        return node;
      } catch (e) {
        lastErr = e;
        await sleep(500);
      }
    }
    throw lastErr;
  }

  /** Current visible text, for assertions and failure messages. */
  visibleTexts() {
    return this.dump()
      .map((n) => n.text || n.desc)
      .filter((t) => t && t.trim().length > 0);
  }

  /** True when [needle] is visible anywhere in the tree. */
  hasText(needle) {
    const lower = needle.toLowerCase();
    return this.visibleTexts().some((t) => t.toLowerCase().includes(lower));
  }

  /**
   * Wait until a substring appears. The analogue of Playwright's
   * `waitForFlutterText`, for the device.
   */
  async waitForText(needle, { timeout = 20_000 } = {}) {
    const lower = needle.toLowerCase();
    await this.waitFor(
      (n) =>
        (n.text && n.text.toLowerCase().includes(lower)) ||
        (n.desc && n.desc.toLowerCase().includes(lower)),
      { timeout, what: `text "${needle}"` },
    );
  }

  /** Open a URL in the system browser. */
  openUrl(url) {
    this.sh([
      'am', 'start',
      '-a', 'android.intent.action.VIEW',
      '-d', url,
    ]);
  }

  /**
   * Ensure Chrome is past its first-run flow.
   *
   * The Play-Store image ships Chrome with `FirstRunActivity`, which swallows
   * the initial URL intent: `am start -d <url>` succeeds, the activity is
   * foreground, and the URL is never loaded. Setting the completion flag before
   * any URL intent is what makes the address bar appear.
   */
  prepareChrome() {
    try {
      this.sh([
        'settings', 'put', 'global', 'chrome_first_run_flow_completed', '1',
      ]);
    } catch {
      // Older images do not have the key; the first-run screen is a soft
      // failure handled by the caller's timeout.
    }
    // Park Chrome on a blank tab so the next URL intent is not queued behind
    // the first-run UI.
    this.sh(['am', 'force-stop', 'com.android.chrome']);
  }
}

/** Parse uiautomator XML into flat nodes. */
export function parseNodes(xml) {
  const nodes = [];
  const re = /<node\b([^>]*)\/?>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const attrs = m[1];
    const get = (name) => {
      const a = attrs.match(new RegExp(`${name}="([^"]*)"`));
      return a ? decodeXml(a[1]) : '';
    };
    const boundsStr = get('bounds');
    const b = boundsStr.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    nodes.push({
      text: get('text'),
      desc: get('content-desc'),
      cls: get('class'),
      pkg: get('package'),
      clickable: get('clickable') === 'true',
      bounds: b
        ? {
            x: Number(b[1]),
            y: Number(b[2]),
            w: Number(b[3]) - Number(b[1]),
            h: Number(b[4]) - Number(b[2]),
          }
        : { x: 0, y: 0, w: 0, h: 0 },
    });
  }
  return nodes;
}

function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#10;/g, '\n')
    .replace(/&amp;/g, '&');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
