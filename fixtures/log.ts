// SPDX-FileCopyrightText: Copyright Logically Magic Inc. <hello@logicallymagic.com>
// SPDX-FileCopyrightText: Copyright Hamid Jahanzad <Hamid@Jahanzad.com>
// SPDX-FileCopyrightText: Copyright Contributors to the Bank8:E2E
// SPDX-License-Identifier: Apache-2.0

// fixtures/log.ts - the suite's step log.
//
// The implementation lives in the shared engine (one implementation for every
// suite). This module re-exports it so the suite's existing imports keep working.

export { logStep, setCaptionSink, fmtTimestamp, type CaptionSink } from '@sentin8/e2e-engine/log';
