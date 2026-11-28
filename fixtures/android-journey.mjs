// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-License-Identifier: Apache-2.0

// android-journey.mjs - the device leg of the e2e journeys, driven from HOST side.
//
// WHY THIS IS NOT A PLAYWRIGHT TEST
// ---------------------------------
// These steps assert effects that happen OUTSIDE any browser: the app launched,
// the system browser took over, a custom-scheme redirect came back. Playwright
// cannot see them, and Patrol cannot assert them reliably either (its native
// view tree filters on `isVisibleToUser`, and the Flutter test binding does not
// await real launcher I/O). adb can ask the OS directly.
//
// So the split is:
//   * Patrol (Dart, on device) - assertions about the app's own widget tree;
//   * this module (Node, host) - assertions about the DEVICE and the OS.
// Both are called from `tests/android/alice_journey.spec.ts`, so a single
// `make test-android` runs them as one journey.

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { AndroidUi } from './adbui.mjs';

const ADB =
  process.env.ADB_BIN ??
  join(process.env.HOME ?? '', 'Android', 'Sdk', 'platform-tools', 'adb');

export const APP_ID = 'com.bank8.ebank';
export const CHROME_ID = 'com.android.chrome';

/**
 * Prepare the device for a browser-based journey.
 *
 * Chrome on a Play Store image starts in `FirstRunActivity`, which swallows the
 * first URL intent: the intent "succeeds", Chrome is foreground, and the URL is
 * never loaded. Disabling the first-run flow is what makes `openUrl` land on a
 * real tab.
 */
export function prepareDevice({ device }) {
  const ui = new AndroidUi({ device });
  ui.prepareChrome();
  return ui;
}

/** Launch the app and wait for it to be foreground. */
export async function launchApp(ui, { timeout = 20_000 } = {}) {
  adb(['shell', 'am', 'start', '-n', `${APP_ID}/.MainActivity`]);
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (ui.foregroundPackage() === APP_ID) return;
    await sleep(500);
  }
  throw new Error(
    `${APP_ID} did not come to the foreground (now: ${ui.foregroundPackage()})`,
  );
}

/**
 * Prove the sign-in handoff is wired: the app opens the SYSTEM browser.
 *
 * Patrol cannot assert this (a backgrounded Flutter tree keeps its widgets, and
 * the test binding does not await launcher I/O). adb cannot assert it either by
 * tree inspection, because a Flutter app publishes NO text to the Android
 * accessibility tree unless an accessibility service is running - verified: the
 * app's tree is a single empty FrameLayout, and enabling TalkBack does not
 * change it.
 *
 * What IS observable, and is the actual contract, is the app's own log line
 * immediately before the launch:
 *
 *     [App] handoff: opening browser at https://<auth-host>/auth/login?state=...
 *
 * If that line appears, the BFF minted a flow and we asked the OS to open the
 * auth URL. That is precisely "the handoff started", and it is what the BFF
 * needs in order for the custom-scheme return to work.
 *
 * Requires the app to be showing the landing page (Sign In), which the Patrol
 * leg already establishes.
 */
export function signInHandoffStarts(ui, { device, timeout = 30_000 } = {}) {
  const dev = device ?? ui.device;
  const deadline = Date.now() + timeout;

  // Clear the buffer first so a stale line from an earlier run cannot pass this.
  try {
    adb(['-s', dev, 'logcat', '-c']);
  } catch {
    /* clearing is best-effort */
  }

  while (Date.now() < deadline) {
    const out = execFileSync(
      ADB,
      ['-s', dev, 'logcat', '-d', '-t', '4000'],
      { encoding: 'utf8', stdio: 'pipe' },
    );

    const started = out.match(/\[App\] handoff: opening browser at (\S+)/);
    if (started) return { authorizeUrl: started[1] };

    const failed = out.match(/\[App\] handoff POST \S+ -> (\d{3}): (.*)/);
    if (failed) {
      throw new Error(
        `the bank rejected the handoff start: HTTP ${failed[1]} - ${failed[2]}`,
      );
    }
    const launchFailed = out.match(/\[App\] openExternalUrl[^\n]*/);
    if (launchFailed) {
      throw new Error(
        `the app could not open a browser: ${launchFailed[0].trim()}. ` +
          'Most often the manifest is missing the <queries> VIEW/https block, ' +
          'so Android 11+ hides browsers from url_launcher.',
      );
    }
    sleepSync(500);
  }
  throw new Error(
    'the handoff never started - no "[App] handoff: opening browser" log line. ' +
      'Check that the landing page was showing when Sign In was tapped.',
  );
}

/**
 * Assert the system browser reached the CIBA assisted-login page.
 *
 * The page is server-rendered HTML with a Confirm button, inside Chrome's
 * WebView. `uiautomator dump` exposes WebView text, so a text assertion is the
 * right check.
 */
export async function browserShowsApproval(ui, { timeout = 30_000 } = {}) {
  await ui.waitForText('Confirm', { timeout });
  return true;
}

/** Approve the CIBA request in the browser. */
export async function approveInBrowser(ui) {
  await ui.tapText('Confirm', { timeout: 20_000 });
  await ui.waitForText('You are authenticated', { timeout: 20_000 });
}

/** True when the app is the foreground package again (redirect came back). */
export async function returnedToApp(ui, { timeout = 30_000 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (ui.foregroundPackage() === APP_ID) return true;
    await sleep(500);
  }
  return false;
}

/** Open a URL in the device's system browser. */
export function openOnDevice(ui, url) {
  ui.openUrl(url);
}

/** Read a value from the device, for diagnostics in failure messages. */
export function deviceLogTail(device, lines = 120) {
  try {
    return execFileSync(
      ADB,
      ['-s', device, 'shell', 'logcat', '-d', '-t', String(lines)],
      { encoding: 'utf8', stdio: 'pipe' },
    )
      .split('\n')
      .filter((l) => /flutter|sentin8|ebank|FATAL|AndroidRuntime/i.test(l))
      .join('\n');
  } catch {
    return '(logcat unavailable)';
  }
}

function adb(args) {
  return execFileSync(ADB, args, { encoding: 'utf8', stdio: 'pipe' });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Busy-wait, for use inside synchronous loops. */
function sleepSync(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // spin - the loop needs to re-read logcat, not yield to the event loop
  }
}

// Re-exported so callers can construct one without importing two modules.
export { AndroidUi };

// Guard: fail loudly if adb is missing rather than deep inside a journey.
if (!existsSync(ADB)) {
  throw new Error(`adb not found at ${ADB} - set ADB_BIN`);
}
