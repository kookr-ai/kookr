// Static guard (issue #4361): a component must subscribe to the slices of the
// Zustand store it reads, not to the whole store.
//
// `useKookrStore()` with no selector (or with the identity selector
// `(s) => s`) re-renders its component on every store change, which for the
// dashboard means every WebSocket delta and vitals tick. Select the fields
// instead: `useKookrStore((s) => s.field)`, or several at once with
// `useKookrStore(useShallow((s) => ({ a: s.a, b: s.b })))`.
// `useKookrStore.getState()` is fine: it reads without subscribing.

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const frontendDir = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A bare call: `useKookrStore()`, whitespace allowed inside the parentheses. */
const BARE_CALL = /\buseKookrStore\s*\(\s*\)/g;
/** The identity selector: `useKookrStore((s) => s)` or `useKookrStore(s => s)`. */
const IDENTITY_SELECTOR = /\buseKookrStore\s*\(\s*\(?\s*(\w+)\s*\)?\s*=>\s*\1\s*\)/g;

function findWholeStoreSubscriptions(source: string): string[] {
  const hits: string[] = [];
  for (const pattern of [BARE_CALL, IDENTITY_SELECTOR]) {
    for (const match of source.matchAll(pattern)) {
      const line = source.slice(0, match.index).split('\n').length;
      hits.push(`${line}: ${match[0]}`);
    }
  }
  return hits;
}

function productionSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...productionSourceFiles(path));
    } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

describe('useKookrStore subscriptions (#4361)', () => {
  test('the detector flags bare and identity-selector calls, and nothing else', () => {
    expect(findWholeStoreSubscriptions('const { a } = useKookrStore();')).toHaveLength(1);
    expect(findWholeStoreSubscriptions('const s = useKookrStore( );')).toHaveLength(1);
    expect(findWholeStoreSubscriptions('const s = useKookrStore((s) => s);')).toHaveLength(1);
    expect(findWholeStoreSubscriptions('const s = useKookrStore(state => state);')).toHaveLength(1);

    expect(findWholeStoreSubscriptions('const a = useKookrStore((s) => s.a);')).toEqual([]);
    expect(findWholeStoreSubscriptions('useKookrStore(useShallow((s) => ({ a: s.a })));')).toEqual([]);
    expect(findWholeStoreSubscriptions('useKookrStore.getState().handleAlert();')).toEqual([]);
  });

  test('no production frontend file subscribes to the whole store', () => {
    const offenders: string[] = [];
    for (const file of productionSourceFiles(frontendDir)) {
      for (const hit of findWholeStoreSubscriptions(readFileSync(file, 'utf8'))) {
        offenders.push(`${relative(frontendDir, file)}:${hit}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
