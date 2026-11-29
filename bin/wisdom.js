#!/usr/bin/env node
// Executable entry for the `wisdom` CLI (issue #4316). The implementation lives
// in src/cli/wisdom.ts (compiled to dist/cli/wisdom.js); this file resolves
// whichever is present and runs it, like bin/kookr-queue.js.

import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
import { importMaybeTs } from './import-maybe-ts.js';

const here = dirname(fileURLToPath(import.meta.url));
const distEntry = join(here, '..', 'dist', 'cli', 'wisdom.js');
const sourceEntry = join(here, '..', 'src', 'cli', 'wisdom.ts');
const entry = existsSync(distEntry) ? distEntry : sourceEntry;

try {
  const mod = await importMaybeTs(entry);
  process.exitCode = mod.runWisdomCli(process.argv.slice(2));
} catch (err) {
  console.error(`wisdom: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
