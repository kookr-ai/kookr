import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const writeHook = vi.hoisted(() => ({
  beforeWrite: null as null | (() => Promise<void>),
}));

vi.mock('../../core/persistence-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/persistence-utils.js')>();
  return {
    ...actual,
    atomicWriteFile: async (...args: Parameters<typeof actual.atomicWriteFile>) => {
      if (writeHook.beforeWrite) {
        const hook = writeHook.beforeWrite;
        writeHook.beforeWrite = null;
        await hook();
      }
      return actual.atomicWriteFile(...args);
    },
  };
});
import { createLucyStateStore, MAX_STATE_BYTES, MAX_STORED_MESSAGES } from './lucy-state-store.js';

const SECRET = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'); // pragma: allowlist secret
const DAY = 24 * 60 * 60 * 1000;
let dir: string;
let file: string;
let clock: number;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lucy-state-')); file = join(dir, 'lucy-conversations.json'); clock = 10 * DAY; });
afterEach(() => { writeHook.beforeWrite = null; rmSync(dir, { recursive: true, force: true }); });

const open = () => createLucyStateStore({ filePath: file, retentionMs: DAY, now: () => clock, warn: () => {} });
const conv = (id: string, lastUsedAt: number, n = 2, text = 'hello') => ({
  id, lastUsedAt,
  messages: Array.from({ length: n }, (_, i) => ({ role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant', content: `${text} ${i}` })),
});

describe('lucy state store', () => {
  test('what one store writes, a new store reads, and the file is owner-only', async () => {
    const a = open();
    a.saveConversations([{ ...conv('operator-main', clock), lastReplyAt: clock }]);
    a.saveLaunches({ launchedFrom: [['t1', 'live-1']], reports: [['t0', 'It finished.']], reportedDone: ['t1'] });
    await a.flush();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const b = open();
    expect(b.loadConversations()).toMatchObject([{ id: 'operator-main', lastReplyAt: clock, messages: [{ content: 'hello 0' }, { content: 'hello 1' }] }]);
    expect(b.loadLaunches()).toEqual({ launchedFrom: [['t1', 'live-1']], reports: [['t0', 'It finished.']], reportedDone: ['t1'] });
  });

  test('secrets are redacted before they reach the disk', async () => {
    const a = open();
    a.saveConversations([conv('c', clock, 2, `my token is ${SECRET}`)]);
    a.saveLaunches({ launchedFrom: [], reports: [['t', `The task ${SECRET} ended`]] });
    await a.flush();
    expect(readFileSync(file, 'utf-8')).not.toContain(SECRET);
  });

  test('a conversation older than the retention period is dropped, on write and on read', async () => {
    const a = open();
    a.saveConversations([conv('old', clock - 2 * DAY), conv('new', clock - 1000)]);
    await a.flush();
    expect(JSON.parse(readFileSync(file, 'utf-8')).conversations.map((c: { id: string }) => c.id)).toEqual(['new']);
    clock += 2 * DAY;
    expect(open().loadConversations()).toEqual([]);
  });

  test('a conversation keeps only its latest messages', async () => {
    const a = open();
    a.saveConversations([conv('c', clock, MAX_STORED_MESSAGES + 6)]);
    await a.flush();
    const read = open().loadConversations()[0]!;
    expect(read.messages).toHaveLength(MAX_STORED_MESSAGES);
    expect(read.messages.at(-1)!.content).toBe(`hello ${MAX_STORED_MESSAGES + 5}`);
  });

  test('the file stays under the byte cap, dropping the oldest conversation first', async () => {
    const a = open();
    const big = 'lorem ipsum '.repeat(180);
    a.saveConversations(Array.from({ length: 12 }, (_, i) => conv(`c${i}`, clock - (12 - i) * 1000, MAX_STORED_MESSAGES, big)));
    await a.flush();
    expect(statSync(file).size).toBeLessThanOrEqual(MAX_STATE_BYTES);
    const ids = open().loadConversations().map((c) => c.id);
    expect(ids).toContain('c11');
    expect(ids).not.toContain('c0');
  });

  test('a damaged or missing file reads as empty instead of throwing', () => {
    expect(open().loadConversations()).toEqual([]);
    writeFileSync(file, '{not json');
    const b = open();
    expect(b.loadConversations()).toEqual([]);
    expect(b.loadLaunches()).toEqual({ launchedFrom: [], reports: [], reportedDone: [] });
  });

  test('wrongly shaped entries are skipped, the rest is kept', () => {
    writeFileSync(file, JSON.stringify({ conversations: [{ id: 1 }, conv('ok', clock)], launchedFrom: [['a', 'b'], ['x'], 5], reports: 'no' }));
    const b = open();
    expect(b.loadConversations().map((c) => c.id)).toEqual(['ok']);
    expect(b.loadLaunches()).toEqual({ launchedFrom: [['a', 'b']], reports: [], reportedDone: [] });
  });

  test('keeps dirty state on transient write failure and retries on next flush (#4664)', async () => {
    const blockingParent = join(dir, 'parent');
    writeFileSync(blockingParent, 'not a directory', 'utf-8');
    const nestedFile = join(blockingParent, 'lucy-conversations.json');
    const warnings: string[] = [];
    const store = createLucyStateStore({ filePath: nestedFile, retentionMs: DAY, now: () => clock, warn: (m) => warnings.push(m) });

    store.saveConversations([conv('operator-main', clock)]);
    store.saveLaunches({ launchedFrom: [['t1', 'operator-main']], reports: [] });
    await store.flush();
    expect(existsSync(nestedFile)).toBe(false);
    expect(warnings.some((m) => m.includes('could not write'))).toBe(true);

    unlinkSync(blockingParent);
    await store.flush();
    expect(existsSync(nestedFile)).toBe(true);
    const reloaded = createLucyStateStore({ filePath: nestedFile, retentionMs: DAY, now: () => clock, warn: () => {} });
    expect(reloaded.loadConversations().map((c) => c.id)).toEqual(['operator-main']);
    expect(reloaded.loadLaunches().launchedFrom).toEqual([['t1', 'operator-main']]);
  });

  test('keeps dirty true when state updates during an in-flight write (#4664)', async () => {
    const store = open();
    let signalStarted!: () => void;
    let releaseWrite!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const release = new Promise<void>((resolve) => { releaseWrite = resolve; });
    writeHook.beforeWrite = async () => {
      signalStarted();
      await release;
    };

    store.saveConversations([conv('first', clock)]);
    const firstFlush = store.flush();
    await started;

    // Update arrives while the first atomicWriteFile is still in flight.
    store.saveConversations([conv('first', clock), conv('second', clock)]);
    releaseWrite();
    await firstFlush;

    // A follow-up flush must still write the newer generation.
    await store.flush();
    const reloaded = open();
    expect(reloaded.loadConversations().map((c) => c.id)).toEqual(['first', 'second']);
  });
});
