import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

  test('the limit is exactly 200 characters, counted after secrets are hidden; a refused add changes nothing', async () => {
    const a = open();
    expect((await a.add('a '.repeat(100).trim())).ok).toBe(true);
    expect((await a.add(`${'a '.repeat(100)}b`)).ok).toBe(false);
    // Over 200 as typed, but the secret shrinks to a short placeholder, so it fits.
    const withSecret = `${SECRET} ${'word '.repeat(37)}`;
    expect(withSecret.length).toBeGreaterThan(MAX_STANDING_ORDER_CHARS);
    const result = await a.add(withSecret);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.order.text).not.toContain(SECRET);
    expect(a.list()).toHaveLength(2);
    expect(await a.add('')).toEqual({ ok: false, reason: 'empty' });
    expect(open().list()).toHaveLength(2);
  });

  test('an order read from a hand-edited file is hidden of secrets, flattened to one line, and blank entries are dropped', () => {
    writeFileSync(file, JSON.stringify({
      orders: [
        { id: 'x', text: `key ${SECRET}\nsecond line`, createdAt: 1 },
        { id: 'blank', text: '   \n\t  ', createdAt: 2 },
      ],
    }));
    const list = open().list();
    expect(list.map((o) => o.id)).toEqual(['x']);
    expect(list[0]!.text).not.toContain(SECRET);
    expect(list[0]!.text).not.toContain('\n');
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

  describe('a failed or damaged read is not overwritten', () => {
    const DAMAGED = '{nope "orders": [the operator\'s old words]';
    const copies = () => readdirSync(dir).filter((n) => n.startsWith('lucy-standing-orders.json.corrupt-'));

    test('reading alone leaves the disk untouched', () => {
      writeFileSync(file, DAMAGED);
      const before = readdirSync(dir);
      expect(open().list()).toEqual([]);
      expect(readdirSync(dir)).toEqual(before);
      expect(readFileSync(file, 'utf-8')).toBe(DAMAGED);
    });

    test('a damaged file the operator deleted before the first save does not block saving', async () => {
      writeFileSync(file, DAMAGED);
      const store = open();
      rmSync(file);
      expect((await store.add('first')).ok).toBe(true);
      expect((await store.add('second')).ok).toBe(true);
      expect(copies()).toHaveLength(0);
      expect(open().list().map((o) => o.text)).toEqual(['first', 'second']);
    });

    test('a damaged file the operator repaired before the first save is built on, not moved aside', async () => {
      writeFileSync(file, DAMAGED);
      const store = open();
      writeFileSync(file, JSON.stringify({ version: 1, orders: [{ id: 'kept', text: 'repaired by hand', createdAt: 1 }] }));
      expect((await store.add('new one')).ok).toBe(true);
      expect(copies()).toHaveLength(0);
      expect(open().list().map((o) => o.text)).toEqual(['repaired by hand', 'new one']);
    });

    test('the first save moves the damaged file aside, warns with its path, and writes the new order', async () => {
      writeFileSync(file, DAMAGED);
      const warnings: string[] = [];
      const store = createStandingOrdersStore({ filePath: file, warn: (m) => warnings.push(m) });
      expect((await store.add('keep it short')).ok).toBe(true);
      expect(copies()).toHaveLength(1);
      expect(readFileSync(join(dir, copies()[0]!), 'utf-8')).toBe(DAMAGED);
      expect(warnings.some((m) => m.includes(copies()[0]!))).toBe(true);
      expect(open().list().map((o) => o.text)).toEqual(['keep it short']);
    });

    test('only the first save after the damaged read moves a file aside', async () => {
      writeFileSync(file, DAMAGED);
      const store = open();
      await store.add('one');
      await store.add('two');
      const one = store.list()[0]!;
      await store.remove(one.id);
      expect(copies()).toHaveLength(1);
      expect(open().list().map((o) => o.text)).toEqual(['two']);
    });

    test('a file with no list of orders counts as damaged and is kept on the first save', async () => {
      writeFileSync(file, JSON.stringify({ orders: 'oops' }));
      const store = open();
      expect(store.list()).toEqual([]);
      await store.add('x');
      expect(copies()).toHaveLength(1);
    });

    test('a parseable file with some odd entries is not damaged: nothing is moved aside', async () => {
      writeFileSync(file, JSON.stringify({ orders: [{ id: 1 }, { id: 'x', text: 'ok', createdAt: 1 }] }));
      const store = open();
      await store.add('y');
      expect(copies()).toEqual([]);
      expect(store.list().map((o) => o.id)).toContain('x');
    });

    test('a missing file saves normally and moves nothing aside', async () => {
      await open().add('first');
      expect(readdirSync(dir)).toEqual(['lucy-standing-orders.json']);
    });

    test('a remove that changes nothing does not move a damaged file aside', async () => {
      writeFileSync(file, DAMAGED);
      expect(await open().remove('nope')).toBe(false);
      expect(copies()).toEqual([]);
      expect(readFileSync(file, 'utf-8')).toBe(DAMAGED);
    });

    test('a file that cannot be read rejects add and remove and is left untouched', async () => {
      mkdirSync(file); // reading a directory fails with EISDIR, not ENOENT
      mkdirSync(join(file, 'inner'));
      const store = open();
      expect(store.list()).toEqual([]);
      await expect(store.add('x')).rejects.toThrow(/cannot be read/);
      await expect(store.remove('x')).rejects.toThrow(/cannot be read/);
      expect(statSync(file).isDirectory()).toBe(true);
      expect(readdirSync(dir)).toEqual(['lucy-standing-orders.json']);
      expect(readdirSync(file)).toEqual(['inner']);
      // A later request is tried again, not stuck.
      await expect(store.add('y')).rejects.toThrow(/cannot be read/);
    });

    test('a file that could not be read at start but can be now keeps its orders', async () => {
      mkdirSync(file);
      const store = open();
      rmSync(file, { recursive: true });
      writeFileSync(file, JSON.stringify({ version: 1, orders: [{ id: 'old', text: 'old order', createdAt: 1 }] }));
      expect((await store.add('new order')).ok).toBe(true);
      expect(store.list().map((o) => o.text)).toEqual(['old order', 'new order']);
      expect(open().list().map((o) => o.text)).toEqual(['old order', 'new order']);
      expect(copies()).toEqual([]);
    });

    test('a file that could not be read at start and is now damaged is kept aside on the save', async () => {
      mkdirSync(file);
      const store = open();
      rmSync(file, { recursive: true });
      writeFileSync(file, DAMAGED);
      expect((await store.add('new order')).ok).toBe(true);
      expect(readFileSync(join(dir, copies()[0]!), 'utf-8')).toBe(DAMAGED);
    });
  });
});
