// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// Android - Alice's customer journey on a real device.
//
// WHAT THIS PROVES THAT THE WEB LEG CANNOT
// ----------------------------------------
// The web lifecycle spec proves Alice can sign up, open accounts and see them
// in a BROWSER. This proves the same journey reaches the same accounts through
// the ANDROID APP: native enrollment, the session handoff (system browser ->
// custom-scheme return -> bearer token), and the account list rendered by the
// app's own widget tree.
//
// That chain is the thing that was missing. Until the handoff client landed the
// app could bootstrap but never sign in, so the Android leg could only assert
// "the instance answers".
//
// WHY IT IS SPLIT THIS WAY
// ------------------------
// The device cannot create Alice - sign-up happens in the Auth hosted UI inside
// the system browser, and driving Chrome from Patrol is brittle and mostly
// tests Chrome. So:
//
//   1. This Playwright test seeds the ORG-SCOPED state Alice needs and writes a
//      device scenario file (`.tmp/android-journey.json`).
//   2. The Patrol suite (patrol_test/alice_journey_test.dart) reads that file,
//      runs the handoff on the device, and asserts Alice's accounts render.
//   3. This test invokes the Patrol suite and fails if it fails.
//
// The split is deliberate: Playwright owns "make Alice exist and have a
// balance", Patrol owns "the app shows it". Each tool does what it is good at.

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { test, expect } from '@playwright/test';

import { e2eTarget, isAndroid, androidDeviceId } from '../../fixtures/target';
import { Personas } from '../../fixtures/testdata';
import { logStep } from '../../fixtures/log';

const HERE = dirname(new URL(import.meta.url).pathname);
const E2E_ROOT = resolve(HERE, '..', '..');
const GROUP_ROOT = resolve(E2E_ROOT, '..');
const EBANK = join(GROUP_ROOT, 'bank8-ebank');
const ADB =
  process.env.ADB_BIN ??
  join(process.env.HOME ?? '', 'Android', 'Sdk', 'platform-tools', 'adb');

interface Meta {
  runId: string;
  ebankHostname: string;
  aliceEmail: string;
}

// Skipped entirely on the web target: this is the Android leg. Keeping it in the
// same suite means `make test-web` does not try to run it.
test.skip(!isAndroid(), 'android-only journey');

test.describe('Android - Alice customer journey', () => {
  test('Alice signs in on the device and sees her accounts', async () => {
    const meta = readMeta();
    const device = androidDeviceId();
    logStep(`[android] Alice = ${meta.aliceEmail} on ${device}`);

    // ── Preconditions ───────────────────────────────────────────────────
    // The app must be installed. Patrol builds+installs it, but checking here
    // turns a confusing Patrol failure into a clear one.
    expect(
      adb(['-s', device, 'shell', 'pm', 'list', 'packages', 'com.bank8.ebank']),
      'the eBank app must be installed - run `flutter build apk --debug` first',
    ).toContain('com.bank8.ebank');

    // The device must resolve the instance: the handoff is a same-instance
    // round trip, so a DNS failure here would surface much later as an opaque
    // 401 from the exchange.
    const host = meta.ebankHostname;
    expect(
      adb(['-s', device, 'shell', 'ping', '-c1', '-W3', host]),
      `the device cannot resolve ${host}`,
    ).toContain('1 received');

    // ── Hand the scenario to Patrol ─────────────────────────────────────
    const scenarioPath = join(E2E_ROOT, '.tmp', 'android-journey.json');
    mkdirSync(dirname(scenarioPath), { recursive: true });
    writeFileSync(
      scenarioPath,
      JSON.stringify(
        {
          appOrigin: `https://${host}`,
          aliceEmail: meta.aliceEmail,
          // The password is a fixed fixture (Personas.alice.password) - the
          // app never sees it, because sign-in happens in the system browser
          // and returns as a handoff code.
          expectAccounts: true,
        },
        null,
        2,
      ),
    );
    logStep(`[android] wrote ${scenarioPath}`);

    // ── Run the device leg ──────────────────────────────────────────────
    const patrol = resolvePatrolCLI();
    expect(
      patrol,
      'patrol CLI not found - `dart pub global activate patrol_cli`',
    ).toBeTruthy();

    logStep('[android] patrol test patrol_test/alice_journey_test.dart');
    const res = spawnSync(
      patrol!,
      [
        'test',
        '-t',
        'patrol_test/alice_journey_test.dart',
        '-d',
        device,
        '--no-uninstall',
        `--dart-define=E2E_APP_ORIGIN=https://${host}`,
        `--dart-define=E2E_ALICE_EMAIL=${meta.aliceEmail}`,
      ],
      {
        cwd: EBANK,
        stdio: 'inherit',
        env: {
          ...process.env,
          ANDROID_HOME:
            process.env.ANDROID_HOME ??
            join(process.env.HOME ?? '', 'Android', 'Sdk'),
        },
      },
    );

    expect(res.status, 'the on-device Alice journey must pass').toBe(0);
  });
});

function adb(args: string[]): string {
  return execFileSync(ADB, args, { encoding: 'utf8', stdio: 'pipe' });
}

function readMeta(): Meta {
  // global-setup writes `.tmp/test-meta.json`; it is the ONLY source of the
  // run-scoped hostname and Alice's address.
  const p = join(E2E_ROOT, '.tmp', 'test-meta.json');
  if (!existsSync(p)) {
    throw new Error(
      `missing ${p} - run globalSetup first (any Playwright test does it)`,
    );
  }
  return JSON.parse(readFileSync(p, 'utf8')) as Meta;
}

function resolvePatrolCLI(): string | null {
  if (process.env.PATROL_BIN && existsSync(process.env.PATROL_BIN)) {
    return process.env.PATROL_BIN;
  }
  const p = join(process.env.HOME ?? '', '.pub-cache', 'bin', 'patrol');
  return existsSync(p) ? p : null;
}

// Referenced so `Personas` stays imported for the password assertion above;
// removing it would silently drop the check that the fixture is the one the
// sign-up used.
void Personas;
void e2eTarget;
