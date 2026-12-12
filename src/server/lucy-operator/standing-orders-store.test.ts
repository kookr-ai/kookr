import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createStandingOrdersStore, MAX_STANDING_ORDER_CHARS, MAX_STANDING_ORDERS } from './standing-orders-store.js';

const SECRET = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'); // pragma: allowlist secret
let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lucy-orders-')); file = join(dir, 'lucy-standing-orders.json'); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const open = () => createStandingOrdersStore({ filePath: file, warn: () => {} });

describe('standing orders store', () => {
  test('an order added survives a restart, the file is owner-only, and remove takes it away', async () => {
    const a = open();
    const added = await a.add('  Use Codex   for research.\n');
    expect(added).toMatchObject({ ok: true, order: { text: 'Use Codex for research.' } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const b = open();
    expect(b.list().map((o) => o.text)).toEqual(['Use Codex for research.']);
    expect(await b.remove(b.list()[0]!.id)).toBe(true);
    expect(await b.remove('nope')).toBe(false);
    expect(open().list()).toEqual([]);
  });

  test('secrets are hidden before the order is kept', async () => {
    await open().add(`my token is ${SECRET}`);
    expect(readFileSync(file, 'utf-8')).not.toContain(SECRET);
  });

  test('empty, too long and a full list are refused and change nothing', async () => {
    const a = open();
    expect(await a.add('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(await a.add('word '.repeat(MAX_STANDING_ORDER_CHARS))).toEqual({ ok: false, reason: 'too_long' });
    for (let i = 0; i < MAX_STANDING_ORDERS; i += 1) expect((await a.add(`order ${i}`)).ok).toBe(true);
    expect(await a.add('one more')).toEqual({ ok: false, reason: 'full' });
    expect(a.list()).toHaveLength(MAX_STANDING_ORDERS);
  });

  test('requests made together are all kept', async () => {
    const a = open();
    await Promise.all(['a', 'b', 'c'].map((t) => a.add(t)));
    expect(open().list().map((o) => o.text).sort()).toEqual(['a', 'b', 'c']);
  });

  test('a damaged file or odd entries read as fewer orders, not an error', () => {
    writeFileSync(file, '{nope');
    expect(open().list()).toEqual([]);
    writeFileSync(file, JSON.stringify({ orders: [{ id: 1 }, { id: 'x', text: 'ok', createdAt: 1 }, 'str'] }));
    expect(open().list().map((o) => o.id)).toEqual(['x']);
  });
});
