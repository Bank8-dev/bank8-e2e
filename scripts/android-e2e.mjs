#!/usr/bin/env node
// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-License-Identifier: Apache-2.0

// scripts/android-e2e.mjs - the Android leg of the bank8 suite.
//
// The MECHANICS live in the shared engine (`@sentin8/e2e-engine/android`):
// device discovery and boot proof, device-side reachability, the loopback port
// forward, runner and SDK resolution, the dart-defines, and the always-on
// screenshot + logcat artefacts. This file supplies only what is bank8's own:
// the app package, the launch activity, the test targets, and the log filter.
//
// Drivers (both read the same dart-defines, so the scenarios stay comparable):
//   patrol       (default) - `patrol test`; reaches system back, the notification
//                 shade, the launcher, and permission dialogs.
//   integration  - `flutter test integration_test`; widget-tree only, for hosts
//                 without patrol_cli.
//
// Usage: `npm run test:android[:patrol|:integration|:journey]`, or directly with
// `E2E_ANDROID_DRIVER=integration`.

import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAndroid, resolveAppOrigin } from '@sentin8/e2e-engine/android';

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)));
const E2E_ROOT = resolve(HERE, '..');
const GROUP = resolve(E2E_ROOT, '..');

/** The Flutter app package that carries the native tests. */
const EBANK_APP = join(GROUP, 'bank8-ebank');

/** The activity that must be foregrounded before the screenshot is taken. */
const LAUNCH_ACTIVITY = 'com.bank8.ebank/.MainActivity';

function main() {
  // The instance host is run-scoped: only global-setup knows it. Reading it from
  // the run meta (never rebuilding it) is what prevents the `421 Misdirected
  // Request` a host-guess produces.
  const appOrigin = resolveAppOrigin('ebankHostname');

  const result = runAndroid({
    appDir: EBANK_APP,
    appOrigin,
    launchActivity: LAUNCH_ACTIVITY,
    // The DEFAULT leg is the self-contained bootstrap suite: it proves the app
    // mounts and enrolls without anything else running. The signed-in journeys
    // wait on a host orchestrator and are launched through tests/android/*.spec.ts.
    patrolTargets: (process.env.E2E_PATROL_TARGETS ?? 'patrol_test/e2e_android_test.dart')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean),
    integrationEntrypoint: 'integration_test/e2e_android_test.dart',
    logFilter: /flutter|sentin8|ebank|FATAL|AndroidRuntime/i,
    resultsDir: join(E2E_ROOT, 'test-results', 'android'),
  });

  process.exit(result.status);
}

try {
  main();
} catch (err) {
  // The engine's failures carry what/detail/hint. Print those three lines and
  // exit non-zero, rather than a stack trace that buries the actionable part.
  if (err && typeof err === 'object' && 'what' in err) {
    console.error(`\n  \u274c ${err.what}`);
    if (err.detail) console.error(`     ${String(err.detail).split('\n').join('\n     ')}`);
    if (err.hint) console.error(`     -> ${err.hint}`);
  } else {
    console.error(`\n  \u274c ${err instanceof Error ? err.message : String(err)}`);
  }
  process.exit(2);
}
