#!/usr/bin/env node
/**
 * Monotonic CSS & UI hygiene ratchet for Kookr Design System v2 (I-08).
 *
 * Enforces:
 *   1. New v2 stylesheets under `src/frontend/styles/*.css`:
 *      - 0 `!important` declarations
 *      - 0 raw numeric `z-index` values > 5 (local stacking only)
 *      - `font-size` declarations strictly on the 6-step ramp (12/13/14/16/20/24px)
 *   2. Strangler-fig legacy stylesheets (`critical.css` and `styles.css`):
 *      - Both declare `@layer reset, legacy, tokens, primitives, layouts, features;`
 *      - `styles.css` wraps legacy rules inside `@layer legacy { ... }`
 *      - `styles.css` `!important` count never exceeds baseline (3)
 *      - `styles.css` raw numeric `z-index > 5` count never exceeds baseline (0)
 *   3. Primitive components under `src/frontend/components/ui/`:
 *      - Zero OS emojis (`\p{Extended_Pictographic}`) in non-test source files
 *   4. Non-test TypeScript/TSX files under `src/frontend/`:
 *      - Zero inline Tailwind arbitrary z-index classes (`z-[...]`)
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const LAYER_ORDER_DECLARATION = '@layer reset, legacy, tokens, primitives, layouts, features;';
export const ALLOWED_FONT_SIZES = new Set(['12px', '13px', '14px', '16px', '20px', '24px']);
export const ALLOWED_RADII = new Set(['0', '0px', '4px', '8px', '999px', '50%', 'inherit']);
export const LEGACY_IMPORTANT_BASELINE = 3;
export const LEGACY_RAW_Z_BASELINE = 0;

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function lineNumberAt(text, index) {
  return text.slice(0, index).split('\n').length;
}

function findImportantViolations(fileLabel, rawCss) {
  const css = stripComments(rawCss);
  const violations = [];
  for (const match of css.matchAll(/!important\b/g)) {
    violations.push(`${fileLabel}:${lineNumberAt(css, match.index)} forbids !important`);
  }
  return violations;
}

function findRawZIndexViolations(fileLabel, rawCss) {
  const css = stripComments(rawCss);
  const violations = [];
  for (const match of css.matchAll(/(?:^|[;{\s])z-index\s*:\s*(-?\d+)\b/g)) {
    const value = Number(match[1]);
    if (value > 5) {
      violations.push(`${fileLabel}:${lineNumberAt(css, match.index)} raw z-index ${value} > 5`);
    }
  }
  return violations;
}

function findFontSizeViolations(fileLabel, rawCss) {
  const css = stripComments(rawCss);
  const violations = [];
  for (const match of css.matchAll(/(?:^|[;{\s])font-size\s*:\s*([^;}]+)/g)) {
    const value = match[1].replace(/!important/g, '').trim();
    if (value === 'inherit' || value.startsWith('var(')) continue;
    if (!ALLOWED_FONT_SIZES.has(value)) {
      violations.push(`${fileLabel}:${lineNumberAt(css, match.index)} off-scale font-size "${value}"`);
    }
  }
  return violations;
}

function findRadiusViolations(fileLabel, rawCss) {
  const css = stripComments(rawCss);
  const violations = [];
  for (const match of css.matchAll(/(?:^|[;{\s])border-radius\s*:\s*([^;}]+)/g)) {
    const rawValue = match[1].replace(/!important/g, '').trim();
    const parts = rawValue.split(/\s+/);
    const badPart = parts.find((part) => !part.startsWith('var(') && !ALLOWED_RADII.has(part));
    if (badPart) {
      violations.push(`${fileLabel}:${lineNumberAt(css, match.index)} off-scale border-radius "${rawValue}"`);
    }
  }
  return violations;
}

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const INLINE_TAILWIND_Z_RE = /\bz-\[[^\]]+\]/g;

function findEmojiViolations(fileLabel, source) {
  const violations = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(EMOJI_RE);
    if (match) {
      violations.push(`${fileLabel}:${i + 1} contains OS emoji "${match[0]}"`);
    }
  }
  return violations;
}

function findInlineTailwindZViolations(fileLabel, source) {
  const violations = [];
  for (const match of source.matchAll(INLINE_TAILWIND_Z_RE)) {
    violations.push(`${fileLabel}:${lineNumberAt(source, match.index)} forbids inline "${match[0]}"`);
  }
  return violations;
}

function listFrontendSourceFiles(dir, basePrefix = 'src/frontend') {
  const files = [];
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const abs = join(dir, entry.name);
    const rel = `${basePrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...listFrontendSourceFiles(abs, rel));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
      files.push({ abs, rel });
    }
  }
  return files;
}

/**
 * Evaluate the CSS & primitive hygiene ratchet against `rootDir`.
 */
export function runCssRatchet(rootDir = process.cwd()) {
  const frontendDir = join(rootDir, 'src', 'frontend');
  const violations = [];
  const metrics = {
    v2FilesChecked: 0,
    v2ImportantCount: 0,
    v2RawZCount: 0,
    legacyImportantCount: 0,
    legacyRawZCount: 0,
    uiFilesChecked: 0,
    inlineTailwindZCount: 0,
  };

  // 1. V2 stylesheets under src/frontend/styles/*.css
  const stylesDir = join(frontendDir, 'styles');
  if (existsSync(stylesDir)) {
    const cssFiles = readdirSync(stylesDir).filter((name) => name.endsWith('.css')).sort();
    for (const file of cssFiles) {
      const rel = `src/frontend/styles/${file}`;
      const raw = readFileSync(join(stylesDir, file), 'utf8');
      metrics.v2FilesChecked += 1;

      const important = findImportantViolations(rel, raw);
      const rawZ = findRawZIndexViolations(rel, raw);
      const fontSize = findFontSizeViolations(rel, raw);
      const radii = findRadiusViolations(rel, raw);
      metrics.v2ImportantCount += important.length;
      metrics.v2RawZCount += rawZ.length;
      violations.push(...important, ...rawZ, ...fontSize, ...radii);
    }
  }

  // 2. Legacy stylesheets: critical.css and styles.css
  const criticalPath = join(frontendDir, 'critical.css');
  if (!existsSync(criticalPath)) {
    violations.push('src/frontend/critical.css is missing');
  } else {
    const critical = readFileSync(criticalPath, 'utf8');
    if (!critical.includes(LAYER_ORDER_DECLARATION)) {
      violations.push(`src/frontend/critical.css missing "${LAYER_ORDER_DECLARATION}"`);
    }
  }

  const legacyPath = join(frontendDir, 'styles.css');
  if (!existsSync(legacyPath)) {
    violations.push('src/frontend/styles.css is missing');
  } else {
    const legacy = readFileSync(legacyPath, 'utf8');
    if (!legacy.includes(LAYER_ORDER_DECLARATION)) {
      violations.push(`src/frontend/styles.css missing "${LAYER_ORDER_DECLARATION}"`);
    }
    if (!/@layer\s+legacy\s*\{/.test(stripComments(legacy))) {
      violations.push('src/frontend/styles.css must wrap legacy rules inside @layer legacy { ... }');
    }

    const legacyImportant = findImportantViolations('src/frontend/styles.css', legacy);
    const legacyRawZ = findRawZIndexViolations('src/frontend/styles.css', legacy);
    metrics.legacyImportantCount = legacyImportant.length;
    metrics.legacyRawZCount = legacyRawZ.length;

    if (legacyImportant.length > LEGACY_IMPORTANT_BASELINE) {
      violations.push(
        `src/frontend/styles.css !important count ${legacyImportant.length} exceeds baseline ${LEGACY_IMPORTANT_BASELINE}`,
      );
    }
    if (legacyRawZ.length > LEGACY_RAW_Z_BASELINE) {
      violations.push(
        `src/frontend/styles.css raw z-index > 5 count ${legacyRawZ.length} exceeds baseline ${LEGACY_RAW_Z_BASELINE}`,
      );
    }
  }

  // 3. UI primitives: zero OS emojis
  const uiDir = join(frontendDir, 'components', 'ui');
  if (existsSync(uiDir)) {
    const uiFiles = readdirSync(uiDir)
      .filter((name) => /\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name))
      .sort();
    for (const file of uiFiles) {
      const rel = `src/frontend/components/ui/${file}`;
      const src = readFileSync(join(uiDir, file), 'utf8');
      metrics.uiFilesChecked += 1;
      violations.push(...findEmojiViolations(rel, src));
    }
  }

  // 4. Non-test frontend TS/TSX: zero inline Tailwind arbitrary z-[...] classes
  for (const { abs, rel } of listFrontendSourceFiles(frontendDir)) {
    const src = readFileSync(abs, 'utf8');
    const inlineZ = findInlineTailwindZViolations(rel, src);
    metrics.inlineTailwindZCount += inlineZ.length;
    violations.push(...inlineZ);
  }

  return {
    ok: violations.length === 0,
    metrics,
    violations,
  };
}

const isCliEntry =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isCliEntry) {
  const wantJson = process.argv.includes('--json');
  const result = runCssRatchet(process.cwd());
  if (wantJson) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(
      `CSS ratchet PASS (v2 files: ${result.metrics.v2FilesChecked}, ` +
        `v2 !important: ${result.metrics.v2ImportantCount}, ` +
        `v2 raw z>5: ${result.metrics.v2RawZCount}, ` +
        `legacy !important: ${result.metrics.legacyImportantCount}/${LEGACY_IMPORTANT_BASELINE}, ` +
        `legacy raw z>5: ${result.metrics.legacyRawZCount}/${LEGACY_RAW_Z_BASELINE}, ` +
        `inline z-[...]: ${result.metrics.inlineTailwindZCount}, ` +
        `ui files checked: ${result.metrics.uiFilesChecked})`,
    );
  } else {
    console.error('CSS ratchet FAIL:');
    for (const violation of result.violations) {
      console.error(`  - ${violation}`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}
