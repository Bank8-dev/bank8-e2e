#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-License-Identifier: Apache-2.0

// scripts/android-e2e.mjs - the Android leg of the e2e suite.
//
// Playwright cannot drive a native app, so this leg:
//   1. checks the device is attached and reachable,
//   2. derives the eBank instance origin for the app's enrollment screen,
//   3. runs the Dart test suite inside bank8-ebank,
//   4. always captures a screenshot + logcat tail into test-results/.
//
// The SCENARIOS are the same as the web leg. The DRIVER is different, and this
// script is the seam.
//
// TWO DRIVERS (E2E_ANDROID_DRIVER)
//   patrol           (default) - `patrol test`. Reaches outside the Flutter view:
//                     system back, notification shade, launcher, permission
//                     dialogs. Required for WS2 (push) and WS9 (handoff).
//   integration      - legacy `flutter test integration_test`. Widget-tree
//                     only. Kept while the Patrol leg beds in, and for
//                     environments where patrol_cli is unavailable.
//
// Both drivers read the SAME dart-defines, so the scenarios stay comparable.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const E2E_ROOT = resolve(HERE, '..');
const GROUP = resolve(E2E_ROOT, '..');
const TREE_ROOT = resolve(GROUP, '..');
const EBANK = join(GROUP, 'bank8-ebank');
const RESULTS = join(E2E_ROOT, 'test-results', 'android');

const ADB = process.env.ADB_BIN
  ?? join(process.env.HOME ?? '', 'Android', 'Sdk', 'platform-tools', 'adb');

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: 'pipe', ...opts });
}

function sh(cmd, args, opts = {}) {
  try {
    return run(cmd, args, opts).trim();
  } catch (e) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${e.stderr || e.message}`);
  }
}

function step(msg) {
  console.log(`\n▶ ${msg}`);
}

function ok(msg) {
  console.log(`  ✅ ${msg}`);
}

/// Locate the `patrol` executable.
///
/// `dart pub global activate` installs into ~/.pub-cache/bin, which is NOT on
/// PATH by default - the activation message says so, and everybody ignores it.
/// Resolving it explicitly is the difference between "works on my machine" and
/// "works in CI".
function resolvePatrolCLI() {
  if (process.env.PATROL_BIN && existsSync(process.env.PATROL_BIN)) {
    return process.env.PATROL_BIN;
  }
  // On PATH already?
  const probe = spawnSync('sh', ['-c', 'command -v patrol'], { encoding: 'utf8' });
  if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim();

  const pubCacheBin = join(process.env.HOME ?? '', '.pub-cache', 'bin', 'patrol');
  if (existsSync(pubCacheBin)) return pubCacheBin;

  // Flutter bundles its own pub cache; patrol_cli may have been activated there.
  for (const root of [process.env.PUB_CACHE, process.env.FLUTTER_ROOT
    ? join(process.env.FLUTTER_ROOT, '.pub-cache') : null]) {
    if (!root) continue;
    const candidate = join(root, 'bin', 'patrol');
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/// Which Patrol files to run.
///
/// Default is the SELF-CONTAINED bootstrap suite: it proves the app mounts and
/// enrolls without needing anything else running, so `make test-android` stays
/// a meaningful smoke leg.
///
/// The SIGNED-IN journeys (`patrol_test/alice_banking_test.dart`) are the other
/// half of a two-legged test and CANNOT pass standalone: they wait on a host
/// orchestrator that drives the device browser and fires the OAuth deep link.
/// Launch those through `tests/android/alice_banking.spec.ts` (make
/// test-android-journey), which spawns this runner itself.
/// `E2E_PATROL_TARGETS` overrides (comma-separated, relative to the eBank repo).
const DEFAULT_PATROL_TARGETS = ['patrol_test/e2e_android_test.dart'];

function resolvePatrolTargets() {
  const raw = process.env.E2E_PATROL_TARGETS;
  if (!raw || !raw.trim()) return DEFAULT_PATROL_TARGETS;
  return raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
}

/// Locate the Android SDK root, for the ANDROID_HOME the Gradle build expects.
function resolveSdkRoot() {
  const candidates = [
    process.env.ANDROID_SDK_ROOT,
    process.env.ANDROID_HOME,
    join(process.env.HOME ?? '', 'Android', 'Sdk'),
    '/usr/lib/android-sdk',
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(join(dir, 'platform-tools'))) return dir;
  }
  return null;
}

/// The eBank instance origin to enroll the app against.
///
/// Order of preference:
///   1. `E2E_APP_ORIGIN` - explicit override, for pointing the device at an
///      instance the suite did not provision.
///   2. `ebankHostname` in the run meta written by global-setup. This is the
///      ONLY correct automatic source; see the note at the call site about the
///      421 it prevents.
///
/// Fails loudly rather than defaulting: a wrong origin surfaces much later as
/// an opaque bootstrap error on a device.
function resolveEbankOrigin() {
  const explicit = (process.env.E2E_APP_ORIGIN ?? '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');

  const metaPath = findMetaFile();
  if (!metaPath) {
    console.error(
      '  ❌ no test-meta.json found under .tmp/.\n' +
        '     Run the web leg (or any Playwright test) first: its globalSetup\n' +
        '     provisions the org and instance and records `ebankHostname`.\n' +
        '     Alternatively set E2E_APP_ORIGIN=https://<host>.',
    );
    process.exit(2);
  }

  let meta;
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch (e) {
    console.error(`  ❌ ${metaPath} is not valid JSON: ${e.message}`);
    process.exit(2);
  }

  const host = (meta.ebankHostname ?? '').trim();
  if (!host) {
    console.error(
      `  ❌ ${metaPath} has no ebankHostname. Re-run globalSetup, or set\n` +
        '     E2E_APP_ORIGIN=https://<host> explicitly.',
    );
    process.exit(2);
  }
  ok(`meta ${metaPath} (run ${meta.runId ?? 'unknown'})`);
  return `https://${host}`;
}

/// Locate the meta file global-setup writes.
///
/// NOTE: this is `.tmp/test-meta.json`, NOT `.e2e-state.json`. The two look
/// interchangeable and are not: `fixtures/state.ts` holds cross-SUITE state,
/// while global-setup's `META_PATH` is what actually carries
/// `ebankHostname`.
function findMetaFile() {
  for (const rel of ['.tmp/test-meta.json', '../.tmp/test-meta.json']) {
    const p = resolve(E2E_ROOT, rel);
    if (existsSync(p)) return p;
  }
  return null;
}

mkdirSync(RESULTS, { recursive: true });

// ── 1. Device ───────────────────────────────────────────────────────────
step('Checking for an attached Android device');
if (!existsSync(ADB)) {
  console.error(`  ❌ adb not found at ${ADB}. Set ADB_BIN or install the Android SDK.`);
  process.exit(2);
}
const devices = sh(ADB, ['devices'])
  .split('\n')
  .slice(1)
  .map((l) => l.trim())
  .filter((l) => l.endsWith('device'))
  .map((l) => l.split(/\s+/)[0]);
if (devices.length === 0) {
  console.error('  ❌ no device/emulator attached. Start one, or run `flutter emulators --launch <id>`.');
  process.exit(2);
}
const device = process.env.ANDROID_DEVICE_ID ?? devices[0];
if (!devices.includes(device)) {
  console.error(`  ❌ ANDROID_DEVICE_ID=${device} is not attached (found: ${devices.join(', ')})`);
  process.exit(2);
}
ok(`device ${device}`);

const booted = sh(ADB, ['-s', device, 'shell', 'getprop', 'sys.boot_completed']).trim();
if (booted !== '1') {
  console.error('  ❌ device is attached but not booted yet');
  process.exit(2);
}
ok('boot completed');

// ── 2. Target origin ────────────────────────────────────────────────────
// The app enrolls by typing an https origin. Take it from the SAME source the
// web leg uses: the hostname global-setup recorded in .e2e-state.json.
//
// Do NOT rebuild it here. The instance host is
// `{app_slug}.{env_slug}.{org_slug}.{SENTIN8_DOMAIN}`, and the org slug is
// run-scoped - only global-setup knows it. An earlier version of this script
// guessed `bank8-ebank.{env}.{org}` from E2E_ENV_SLUG/E2E_ORG_DOMAIN, which
// produced a host the proxy answered with `421 Misdirected Request`: DNS
// resolved, TLS completed, and the app still could not bootstrap. The failure
// looked exactly like a device networking problem.
step('Resolving the eBank instance origin');
const appOrigin = resolveEbankOrigin();
ok(`origin ${appOrigin}`);
// The instance hostname, for the reachability probe below.
const appHost = new URL(appOrigin).hostname;

// The emulator reaches the host loopback at 10.0.2.2, but the app talks to the
// instance by NAME through the same TLS proxy the browser uses. That requires
// the device to resolve the fleet domain - host-side DNS overrides do not
// reach the emulator. Detect the mismatch early instead of failing mid-test
// with an opaque socket error.
step('Checking the device can resolve the instance host');
let resolveOk = true;
try {
  sh(ADB, ['-s', device, 'shell', 'ping', '-c', '1', '-W', '2', appHost]);
  ok('host resolves and answers');
} catch {
  resolveOk = false;
  console.error(
    `  ⚠️  the device cannot resolve/ping ${appHost}.\n` +
    '     The app will enroll and then fail closed (correctly) at bootstrap.\n' +
    '     To make it reachable, either:\n' +
    '       - add the host to the emulator\'s DNS (e.g. `adb shell settings put global\n' +
    '         private_dns_mode off` plus a resolv.conf override on a rootable image), or\n' +
    '       - use the instance through 10.0.2.2 with an SNI-preserving reverse proxy.',
  );
}

// A loopback fleet (`local.sentin8.dev`) resolves the instance to 127.0.0.1
// EVERYWHERE, including on the device - and there the loopback is the device
// itself, so the TLS call goes nowhere: the handshake never completes, no
// exception is raised, and the app hangs until the test times out. Forwarding
// the device's 443 to the host makes the resolution correct instead of merely
// pointing at 10.0.2.2, so the SNI the proxy sees is still the instance host.
step('Forwarding the device loopback to the host proxy');
if (resolveOk) {
  try {
    sh(ADB, ['-s', device, 'reverse', 'tcp:443', 'tcp:443']);
    ok('adb reverse tcp:443 -> host');
  } catch (e) {
    console.error(
      `  ⚠️  adb reverse tcp:443 failed: ${e.message}\n` +
      '     A loopback fleet will make the app hang at bootstrap (the device\n' +
      '     resolves the instance to its own 127.0.0.1, where nothing listens).',
    );
  }
} else {
  log('  skipped - the device cannot resolve the instance host at all');
}

// ── 3. Run the Dart test suite ──────────────────────────────────────────
// E2E_ANDROID_DRIVER picks the harness. `patrol` is the default because it is a
// superset: everything integration_test can assert, it can assert, plus the
// native surfaces that live outside the Flutter view.
const driver = (process.env.E2E_ANDROID_DRIVER ?? 'patrol').trim();

// Both drivers take the same defines, so the scenarios cannot diverge by
// accident.
const defines = ['--dart-define=E2E_APP_ORIGIN=' + appOrigin];
if (process.env.E2E_EXPECT_REACHABLE === '1') {
  defines.push('--dart-define=E2E_EXPECT_REACHABLE=1');
}

let testStatus = 0;

if (driver === 'patrol') {
  step('Running the Patrol suite on the device');
  const patrolBin = resolvePatrolCLI();
  if (!patrolBin) {
    console.error(
      '  ❌ patrol CLI not found.\n' +
        '     Install it with `dart pub global activate patrol_cli`, then either\n' +
        '     add ~/.pub-cache/bin to PATH or set PATROL_BIN.\n' +
        '     Or run with E2E_ANDROID_DRIVER=integration to use the legacy leg.',
    );
    process.exit(2);
  }
  ok(`patrol CLI ${patrolBin}`);

  const patrolArgs = [
    'test',
    '-t',
    resolvePatrolTargets().join(','),
    '-d',
    device,
    '--no-uninstall',
    ...defines,
  ];

  // patrol_cli locates the Flutter SDK itself, but ANDROID_HOME is required by
  // the Gradle side of the instrumented build and is commonly unset under a
  // plain shell.
  const env = { ...process.env };
  if (!env.ANDROID_HOME && !env.ANDROID_SDK_ROOT) {
    const sdk = resolveSdkRoot();
    if (sdk) env.ANDROID_HOME = sdk;
  }

  try {
    const res = spawnSync(patrolBin, patrolArgs, {
      cwd: EBANK,
      stdio: 'inherit',
      env,
    });
    if (res.error) throw res.error;
    if (res.status !== 0) throw Object.assign(new Error('patrol failed'), {
      status: res.status ?? 1,
    });
    ok('patrol test passed');
  } catch (e) {
    testStatus = e.status ?? 1;
    console.error(`  ❌ patrol test failed (exit ${testStatus})`);
  }
} else if (driver === 'integration') {
  step('Running the legacy integration_test suite on the device');
  try {
    const out = run(
      'flutter',
      ['test', 'integration_test/e2e_android_test.dart', '-d', device, ...defines],
      { cwd: EBANK, stdio: 'inherit' },
    );
    void out;
    ok('integration test passed');
  } catch (e) {
    testStatus = e.status ?? 1;
    console.error(`  ❌ integration test failed (exit ${testStatus})`);
  }
} else {
  console.error(
    `  ❌ E2E_ANDROID_DRIVER=${driver} is not a known driver ` +
      '(expected: patrol | integration)',
  );
  process.exit(2);
}

// ── 4. Artefacts (always) ───────────────────────────────────────────────
step('Capturing artefacts');
try {
  // Bring the app to the foreground first: after `flutter test` returns, the
  // launcher is usually on screen, so a bare screencap captures the wallpaper
  // and tells you nothing. This is the artefact a reviewer actually needs.
  try {
    sh(ADB, ['-s', device, 'shell', 'am', 'start', '-n',
      'com.bank8.ebank/.MainActivity']);
    // Give the engine a moment to present the first frame.
    await new Promise((r) => setTimeout(r, 4000));
  } catch {
    log('  ⚠️  could not foreground the app; the screenshot may show the launcher');
  }
  const png = execFileSync(ADB, ['-s', device, 'exec-out', 'screencap', '-p'], {
    maxBuffer: 32 * 1024 * 1024,
  });
  writeFileSync(join(RESULTS, 'final-screen.png'), png);
  ok('test-results/android/final-screen.png');
} catch {
  log('  ⚠️  screenshot capture failed');
}

try {
  const logcat = sh(ADB, ['-s', device, 'logcat', '-d', '-t', '2000']);
  const interesting = logcat
    .split('\n')
    .filter((l) => /flutter|sentin8|ebank|FATAL|AndroidRuntime/i.test(l))
    .join('\n');
  writeFileSync(join(RESULTS, 'logcat.txt'), interesting);
  ok('test-results/android/logcat.txt');
} catch {
  log('  ⚠️  logcat capture failed');
}

function log(m) { console.log(m); }

if (!resolveOk && process.env.E2E_EXPECT_REACHABLE === '1') {
  console.error('\nThe device could not reach the instance and E2E_EXPECT_REACHABLE=1.');
  process.exit(1);
}

process.exit(testStatus);
