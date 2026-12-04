#!/usr/bin/env node
/**
 * Bundled Kookr entry point for the Antigravity <-> Claude hook bridge.
 * Delegates to the shared implementation in `plugin/hooks/agy-hook-bridge.mjs`
 * (or runs standalone if resolved via `bin/`). Used by `AgyCliAdapter` to wire
 * Kookr-internal hooks such as `bin/kookr-stop-nudge.js`.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const binDir = dirname(fileURLToPath(import.meta.url));
const bridgePath = resolve(binDir, '..', 'plugin', 'hooks', 'agy-hook-bridge.mjs');

const res = spawnSync(process.execPath, [bridgePath, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: process.env,
});

process.exit(res.status ?? 0);
