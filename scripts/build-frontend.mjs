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
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LAYER_ORDER_DECLARATION } from './check-css-ratchet.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');

const LAYER_ORDER_STYLE_RE =
  /<style\b[^>]*>\s*@layer\s+reset\s*,\s*legacy\s*,\s*tokens\s*,\s*primitives\s*,\s*layouts\s*,\s*features\s*;/i;
const STYLESHEET_LINK_RE =
  /<link\b[^>]*\brel\s*=\s*(?:"stylesheet"|'stylesheet'|stylesheet(?=\s|>|\/))[^>]*>/i;

/**
 * Verify that the built HTML registers the strangler-fig `@layer` cascade
 * order in the very first `<style>` element before any `<link rel="stylesheet">`.
 *
 * Without this upfront declaration, CSS bundlers may hoist `@layer features`
 * rules ahead of `critical.css`, turning `features` into the lowest-priority
 * layer instead of the highest.
 *
 * @param {string} html
 */
export function assertLayerOrderInHtml(html) {
  const uncommented = html.replace(/<!--[\s\S]*?-->/g, '');
  const layerMatch = LAYER_ORDER_STYLE_RE.exec(uncommented);
  if (!layerMatch) {
    throw new Error(
      `Built index.html must declare "${LAYER_ORDER_DECLARATION}" inside a <style> element before any stylesheet link.`,
    );
  }

  const firstStyleMatch = /<style\b/i.exec(uncommented);
  if (firstStyleMatch && firstStyleMatch.index < layerMatch.index) {
    throw new Error(
      `Built index.html must declare "${LAYER_ORDER_DECLARATION}" in the very first <style> element.`,
    );
  }

  const stylesheetLinkMatch = STYLESHEET_LINK_RE.exec(uncommented);
  if (stylesheetLinkMatch && layerMatch.index > stylesheetLinkMatch.index) {
    throw new Error(
      `Built index.html must declare "${LAYER_ORDER_DECLARATION}" before the first <link rel="stylesheet">.`,
    );
  }
}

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
    const builtIndexHtml = readFileSync(join(stagingDir, 'index.html'), 'utf8');
    assertLayerOrderInHtml(builtIndexHtml);
    swapDirectory(stagingDir, targetDir);
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
