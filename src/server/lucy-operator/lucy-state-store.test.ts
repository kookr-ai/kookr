import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createLucyStateStore, MAX_STATE_BYTES, MAX_STORED_MESSAGES } from './lucy-state-store.js';

const SECRET = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'); // pragma: allowlist secret
const DAY = 24 * 60 * 60 * 1000;
let dir: string;
let file: string;
let clock: number;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lucy-state-')); file = join(dir, 'lucy-conversations.json'); clock = 10 * DAY; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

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

  test('saving after a damaged file quarantines the damaged bytes before writing new state', async () => {
    writeFileSync(file, '{not json');
    const a = open();
    expect(a.loadConversations()).toEqual([]);
    a.saveConversations([conv('fresh', clock)]);
    await a.flush();

    const quarantined = readdirSync(dir).filter((name) => name.startsWith('lucy-conversations.json.corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(join(dir, quarantined[0]!), 'utf-8')).toBe('{not json');
    expect(open().loadConversations().map((c) => c.id)).toEqual(['fresh']);
  });

  test('saving after a non-ENOENT read error refuses to overwrite the path', async () => {
    mkdirSync(file); // EISDIR across users including root
    const warnings: string[] = [];
    const a = createLucyStateStore({ filePath: file, retentionMs: DAY, now: () => clock, warn: (m) => warnings.push(m) });
    expect(a.loadConversations()).toEqual([]);
    a.saveConversations([conv('fresh', clock)]);
    await a.flush();

    expect(statSync(file).isDirectory()).toBe(true);
    expect(warnings.some((w) => w.includes('not writing over it'))).toBe(true);
  });

  test.each(['unreadable', 'damaged'] as const)(
    'when a %s file becomes valid before saving, existing disk bytes are backed up and survive subsequent wholesale saves',
    async (initialMode) => {
      if (initialMode === 'unreadable') mkdirSync(file); // EISDIR across users including root
      else writeFileSync(file, '{not json');
      const warnings: string[] = [];
      const a = createLucyStateStore({ filePath: file, retentionMs: DAY, now: () => clock, warn: (m) => warnings.push(m) });
      expect(a.loadConversations()).toEqual([]);

      // Operator repairs/restores the file before Lucy flushes a new conversation.
      rmSync(file, { recursive: true, force: true });
      const restoredRaw = JSON.stringify({
        version: 1,
        conversations: [conv('restored', clock, 2, 'kept')],
        launchedFrom: [['task-old', 'restored']],
        reports: [['task-old', 'old report']],
        reportedDone: ['task-old'],
      });
      writeFileSync(file, restoredRaw);

      // First save and second wholesale save (mirroring service.ts / launch-controller.ts).
      a.saveConversations([conv('new-conv', clock, 2, 'fresh')]);
      a.saveLaunches({ launchedFrom: [['task-new', 'new-conv']], reports: [], reportedDone: [] });
      await a.flush();
      a.saveConversations([conv('new-conv', clock, 2, 'fresh-2')]);
      a.saveLaunches({ launchedFrom: [['task-new', 'new-conv']], reports: [], reportedDone: [] });
      await a.flush();

      const backups = readdirSync(dir).filter((name) => name.startsWith('lucy-conversations.json.corrupt-'));
      expect(backups).toHaveLength(1);
      expect(readFileSync(join(dir, backups[0]!), 'utf-8')).toBe(restoredRaw);
      expect(open().loadConversations().map((c) => c.id)).toEqual(['new-conv']);
      expect(warnings.some((w) => w.includes('moved it to'))).toBe(true);
    },
  );
});
