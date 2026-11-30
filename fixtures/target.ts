// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-License-Identifier: Apache-2.0

// fixtures/target.ts - which client platform the suite drives.
//
// The SAME eBank instance serves both transports: a browser gets the Flutter web
// bundle and authenticates with the `bff-session` cookie; the Android app
// authenticates with an opaque bearer session obtained through the native
// handoff. So the platform is a TEST-RUN property, not a product variant.
//
//   E2E_TARGET=web      (default) Playwright + Chromium
//   E2E_TARGET=android            a native runner on a device/emulator
//
// The selection and the device lookup live in the shared engine, so this suite
// and the engine's Android leg can never disagree about the target - that
// divergence is exactly what made `E2E_TARGET=android` silently run the web path
// when the two implementations drifted. This module keeps the suite's historical
// names (`e2eTarget`, `isAndroid`, `androidDeviceId`) as thin re-exports.

export { isAndroid, androidDeviceId } from '@sentin8/e2e-engine/driver';

import { activeDriver } from '@sentin8/e2e-engine/driver';

/** The platform this run drives. */
export type E2ETarget = 'web' | 'android';

/**
 * The platform under test (from `E2E_TARGET`, default `web`).
 *
 * @returns The resolved target.
 */
export function e2eTarget(): E2ETarget {
  return activeDriver();
}
