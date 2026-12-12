#!/usr/bin/env node
/**
 * Build the frontend into a sibling staging directory and swap it into
 * `dist/frontend` once Vite finishes.
 *
 * `vite.config.mts` sets `build.emptyOutDir: true`. Running `vite build`
 * directly against `dist/frontend` while a production server is serving from
 * that directory (e.g. during `pnpm prod:update`) deletes all hashed chunks
 * seconds before the new build finishes. Staging first keeps the previous
 * build intact throughout compilation and leaves it untouched if the build
 * fails.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

export function swapDirectory(stagingDir, targetDir) {
  const prevDir = `${targetDir}.prev.${process.pid}`;
  let movedPrevious = false;
  try {
    if (existsSync(targetDir)) {
      rmSync(prevDir, { recursive: true, force: true });
      renameSync(targetDir, prevDir);
      movedPrevious = true;
    }
    renameSync(stagingDir, targetDir);
  } catch (err) {
    if (movedPrevious && !existsSync(targetDir) && existsSync(prevDir)) {
      try {
        renameSync(prevDir, targetDir);
      } catch {
        // Preserve the original swap error.
      }
    }
    throw err;
  }
  if (movedPrevious) {
    rmSync(prevDir, { recursive: true, force: true });
  }
}

function main() {
  const distDir = join(REPO_ROOT, 'dist');
  const targetDir = join(distDir, 'frontend');
  const stagingDir = join(distDir, `frontend.next.${process.pid}`);

  mkdirSync(distDir, { recursive: true });
  rmSync(stagingDir, { recursive: true, force: true });

  const viteBin = join(
    REPO_ROOT,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vite.cmd' : 'vite',
  );
  const extraArgs = process.argv.slice(2);
  const result = spawnSync(
    viteBin,
    ['build', '--outDir', stagingDir, '--emptyOutDir', ...extraArgs],
    { cwd: REPO_ROOT, stdio: 'inherit' },
  );

  if (result.error || result.status !== 0) {
    rmSync(stagingDir, { recursive: true, force: true });
    if (result.error) throw result.error;
    process.exit(result.status ?? 1);
  }

  try {
    swapDirectory(stagingDir, targetDir);
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
