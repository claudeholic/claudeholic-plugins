// SPDX-License-Identifier: GPL-3.0-only
// The tests that run crek-config-check.mjs: chrome-shared >= 1.9.0 is required (CREK 1.14; 1.10.0 since CREK 1.15), and the
// machine running the tests may have none, or an older one, on PATH. This points CS_WINDOW_BIN at a
// stand-in of chrome-shared 1.10.0 for this test process and every script it starts.
import { fileURLToPath } from 'node:url';

process.env.CS_WINDOW_BIN = fileURLToPath(new URL('./chrome-shared/bin/chrome-shared-window', import.meta.url));
