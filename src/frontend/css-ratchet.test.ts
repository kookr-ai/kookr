import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import {
  LAYER_ORDER_DECLARATION,
  LEGACY_IMPORTANT_BASELINE,
  runCssRatchet,
} from '../../scripts/check-css-ratchet.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function writeFixture(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
}

describe('CSS ratchet (I-08)', () => {
  test('repository passes the monotonic CSS and emoji ratchet', () => {
    const result = runCssRatchet(repoRoot);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.metrics.v2FilesChecked).toBeGreaterThanOrEqual(2);
    expect(result.metrics.uiFilesChecked).toBeGreaterThanOrEqual(6);
    expect(result.metrics.v2ImportantCount).toBe(0);
    expect(result.metrics.v2RawZCount).toBe(0);
  });

  test('catches !important, raw z-index > 5, off-scale font-size, missing @layer, and emojis', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-css-ratchet-'));
    try {
      const importantLines = Array.from(
        { length: LEGACY_IMPORTANT_BASELINE + 1 },
        (_, i) => `.bad-${i} { color: red !important; }`,
      ).join('\n');
      writeFixture(dir, {
        'src/frontend/critical.css': '.skip-link { color: white; }',
        'src/frontend/styles.css': `${LAYER_ORDER_DECLARATION}\n${importantLines}`,
        'src/frontend/styles/bad.css': [
          '.x { color: red !important; }',
          '.y { z-index: 42; }',
          '.z { font-size: 11px; }',
          '.r { border-radius: 10px; }',
        ].join('\n'),
        'src/frontend/components/ui/Bad.tsx': 'export const Bad = () => <span>🔍</span>;\n',
      });

      const result = runCssRatchet(dir);
      expect(result.ok).toBe(false);
      expect(result.violations.some((v) => v.includes('bad.css:1 forbids !important'))).toBe(true);
      expect(result.violations.some((v) => v.includes('bad.css:2 raw z-index 42 > 5'))).toBe(true);
      expect(result.violations.some((v) => v.includes('bad.css:3 off-scale font-size "11px"'))).toBe(true);
      expect(result.violations.some((v) => v.includes('bad.css:4 off-scale border-radius "10px"'))).toBe(true);
      expect(result.violations.some((v) => v.includes('critical.css missing'))).toBe(true);
      expect(result.violations.some((v) => v.includes('must wrap legacy rules inside @layer legacy'))).toBe(true);
      expect(result.violations.some((v) => v.includes('exceeds baseline'))).toBe(true);
      expect(result.violations.some((v) => v.includes('contains OS emoji'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
