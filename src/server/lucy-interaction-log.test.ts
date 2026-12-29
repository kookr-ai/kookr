import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createLucyInteractionLog,
  DISABLED_LUCY_INTERACTION_LOG,
  isLucyTelemetryType,
  countSpokenWords,
  sanitizeLucyUiEvent,
  MAX_PENDING_LUCY_LINES,
  MAX_PENDING_LUCY_UI_LINES,
  type LucySaidRecordInput,
} from './lucy-interaction-log.js';

const said: LucySaidRecordInput = {
  clipId: 'clip-1',
  source: 'task_summary',
  taskId: 'task-1',
  taskName: 'Fix login',
  text: 'Fix login is done.',
  rawText: 'Fix login (#12) is done.',
  usedFallback: false,
  cached: false,
  voice: 'alba',
  llmMs: 120,
  ttsMs: 340,
  durationMs: 1800,
  words: 4,
};

describe('LucyInteractionLog', () => {
  let dir: string;
  let file: string;
  const now = () => new Date('2026-11-11T10:00:00.000Z');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lucy-log-'));
    file = join(dir, 'nested', 'lucy-interactions.jsonl');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function lines(): Array<Record<string, unknown>> {
    return readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  it('writes a said record with version and timestamp, and no audio', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordSaid({ ...said, ...({ audioBase64: 'AAAA' } as object) });
    await log.flush();
    const [rec] = lines();
    expect(rec).toMatchObject({ v: 1, ts: '2026-11-11T10:00:00.000Z', kind: 'said', clipId: 'clip-1', source: 'task_summary', words: 4 });
    expect(rec.rawText).toBe('Fix login (#12) is done.');
    expect('audioBase64' in rec).toBe(false);
  });

  it('writes why the template wording was used', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordSaid({ ...said, usedFallback: true, fallbackReason: 'schema-violation' });
    log.recordSaid(said);
    await log.flush();
    const [fallback, model] = lines();
    expect(fallback).toMatchObject({ usedFallback: true, fallbackReason: 'schema-violation' });
    expect('fallbackReason' in model).toBe(false);
  });

  it('omits undefined optional fields', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordSaid({ ...said, rawText: undefined, taskName: undefined });
    await log.flush();
    const [rec] = lines();
    expect('rawText' in rec).toBe(false);
    expect('taskName' in rec).toBe(false);
  });

  it('writes a ui record with the documented fields of the event', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    const event = { type: 'lucy_clip_ended', clipId: 'clip-1', endedBy: 'user_stop', playedMs: 500, totalMs: 2000, timestamp: 't', sessionId: 's1', platform: 'linux' };
    log.recordUi('s1', event);
    await log.flush();
    expect(lines()).toEqual([{ v: 1, ts: '2026-11-11T10:00:00.000Z', kind: 'ui', sessionId: 's1', event }]);
  });

  it('keeps record order', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    for (let i = 0; i < 20; i++) log.recordSaid({ ...said, clipId: `c${i}` });
    await log.flush();
    expect(lines().map((r) => r.clipId)).toEqual(Array.from({ length: 20 }, (_, i) => `c${i}`));
  });

  it('writes nothing while disabled and resumes when re-enabled', async () => {
    let on = false;
    const log = createLucyInteractionLog({ filePath: file, now, isEnabled: () => on });
    log.recordSaid(said);
    log.recordUi('s', { type: 'lucy_panel_action' });
    await log.flush();
    expect(existsSync(file)).toBe(false);
    on = true;
    log.recordSaid(said);
    await log.flush();
    expect(lines()).toHaveLength(1);
  });

  it('the disabled singleton is a no-op', async () => {
    DISABLED_LUCY_INTERACTION_LOG.recordSaid(said);
    DISABLED_LUCY_INTERACTION_LOG.recordUi('s', {});
    await expect(DISABLED_LUCY_INTERACTION_LOG.flush()).resolves.toBeUndefined();
  });

  it('rotates by size: newest in the live file, oldest generation gone, no line split', async () => {
    const log = createLucyInteractionLog({ filePath: file, now, maxBytes: 600, rotatedGenerations: 2 });
    for (let i = 0; i < 20; i++) log.recordSaid({ ...said, clipId: `c${i}` });
    await log.flush();
    const nested = join(dir, 'nested');
    expect(readdirSync(nested).sort()).toEqual(['lucy-interactions.jsonl', 'lucy-interactions.jsonl.1', 'lucy-interactions.jsonl.2']);
    const idsOf = (name: string) => readFileSync(join(nested, name), 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { clipId: string }).clipId);
    const live = idsOf('lucy-interactions.jsonl');
    const gen1 = idsOf('lucy-interactions.jsonl.1');
    const gen2 = idsOf('lucy-interactions.jsonl.2');
    expect(live).toContain('c19');
    expect(gen1.at(-1)).not.toBe('c19');
    const all = [...gen2, ...gen1, ...live];
    expect(all).not.toContain('c0');
    // Contiguous, ordered tail of the written sequence: nothing lost in between, nothing duplicated.
    const nums = all.map((id) => Number(id.slice(1)));
    expect(nums).toEqual(Array.from({ length: nums.length }, (_, i) => nums[0] + i));
    expect(nums.at(-1)).toBe(19);
    for (const name of readdirSync(nested)) {
      expect(statSync(join(nested, name)).size).toBeLessThanOrEqual(600);
    }
  });

  it('never throws and warns once per failure kind when the write fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    const log = createLucyInteractionLog({ filePath: file, now, appendLines: async () => { throw err; } });
    expect(() => {
      log.recordSaid(said);
      log.recordSaid(said);
      log.recordUi('s', { type: 'lucy_panel_action' });
    }).not.toThrow();
    await expect(log.flush()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('ENOSPC');
  });

  it('warns once per failure KIND: a second error code warns again, repeats do not', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const codes = ['ENOSPC', 'ENOSPC', 'EACCES', 'EACCES', 'ENOSPC'];
    let i = 0;
    const log = createLucyInteractionLog({
      filePath: file,
      now,
      appendLines: async () => { throw Object.assign(new Error('nope'), { code: codes[i++] }); },
    });
    for (let n = 0; n < codes.length; n++) log.recordSaid(said);
    await log.flush();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0][0])).toContain('ENOSPC');
    expect(String(warn.mock.calls[1][0])).toContain('EACCES');
  });

  it('a record that cannot be serialised is dropped with one warning and later records still write', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordSaid({ ...said, words: 10n as unknown as number });
    log.recordSaid({ ...said, words: 11n as unknown as number });
    log.recordSaid({ ...said, clipId: 'fine' });
    await log.flush();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('serialize-failed');
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('circular or BigInt values in a client ui event are stripped, not serialised or warned about', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = createLucyInteractionLog({ filePath: file, now });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    log.recordUi('s1', { type: 'lucy_clip_ended', clipId: 'c', endedBy: 'finished', playedMs: 5n, totalMs: 10, extra: circular });
    await log.flush();
    expect(warn).not.toHaveBeenCalled();
    const rec = JSON.parse(readFileSync(file, 'utf8')) as { event: Record<string, unknown> };
    expect(rec.event).toEqual({ type: 'lucy_clip_ended', clipId: 'c', endedBy: 'finished', totalMs: 10 });
  });

  it('re-reads isEnabled for every record, so flipping it between two calls takes effect', async () => {
    let on = true;
    const log = createLucyInteractionLog({ filePath: file, now, isEnabled: () => on });
    log.recordSaid({ ...said, clipId: 'first' });
    on = false;
    log.recordSaid({ ...said, clipId: 'second' });
    await log.flush();
    expect(lines().map((r) => r.clipId)).toEqual(['first']);
  });

  it('survives an unwritable directory without throwing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    const log = createLucyInteractionLog({ filePath: join(blocker, 'sub', 'l.jsonl'), now });
    log.recordSaid(said);
    await expect(log.flush()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('treats a throwing isEnabled as disabled', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const log = createLucyInteractionLog({ filePath: file, now, isEnabled: () => { throw new Error('boom'); } });
    log.recordSaid(said);
    await log.flush();
    expect(existsSync(file)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('LucyInteractionLog hardening (client-controlled input)', () => {
  let dir: string;
  let file: string;
  const now = () => new Date('2026-11-11T10:00:00.000Z');
  const base = { timestamp: '2026-11-11T10:00:00.000Z', sessionId: 's1', platform: 'linux' };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lucy-log-hard-'));
    file = join(dir, 'nested', 'lucy-interactions.jsonl');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  function events(): Array<Record<string, unknown>> {
    return readFileSync(file, 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { event: Record<string, unknown> }).event);
  }

  it('keeps only the documented fields per event type', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordUi('s1', { ...base, type: 'lucy_clip_unheard', clipId: 'c', reason: 'muted', payload: 'x'.repeat(10_000), nested: { a: 1 }, playedMs: 5 });
    log.recordUi('s1', { ...base, type: 'lucy_panel_action', action: 'move', tabVisible: true, endedBy: 'finished' });
    await log.flush();
    expect(events()).toEqual([
      { ...base, type: 'lucy_clip_unheard', clipId: 'c', reason: 'muted' },
      { ...base, type: 'lucy_panel_action', action: 'move' },
    ]);
  });

  it('records entering and leaving Lucy\u2019s room under their own names, not as "other"', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordUi('s1', { ...base, type: 'lucy_panel_action', action: 'expand' });
    log.recordUi('s1', { ...base, type: 'lucy_panel_action', action: 'collapse' });
    log.recordUi('s1', { ...base, type: 'lucy_panel_action', action: 'fullscreen' });
    await log.flush();
    expect(events().map((event) => event.action)).toEqual(['expand', 'collapse', 'other']);
  });

  it('records what the operator did with the card the minimised bubble grows into, not as "other"', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    for (const action of ['bubble_card_shown', 'bubble_card_answered', 'bubble_card_dismissed', 'bubble_card_opened', 'bubble_card_other']) {
      log.recordUi('s1', { ...base, type: 'lucy_panel_action', action });
    }
    await log.flush();
    expect(events().map((event) => event.action)).toEqual([
      'bubble_card_shown', 'bubble_card_answered', 'bubble_card_dismissed', 'bubble_card_opened', 'other',
    ]);
  });

  it('drops events whose type is not a documented lucy_ type', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordUi('s1', { ...base, type: 'lucy_made_up', clipId: 'c' });
    log.recordUi('s1', { ...base, type: 'constructor' });
    log.recordUi('s1', { ...base, type: 42 });
    await log.flush();
    expect(existsSync(file)).toBe(false);
  });

  it('keeps the "ask" trigger: a clip Lucy played by herself because a task asked a question', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordUi('s1', { ...base, type: 'lucy_clip_started', clipId: 'c', trigger: 'ask', panelState: 'open', tabVisible: true });
    await log.flush();
    expect(events()[0]).toMatchObject({ type: 'lucy_clip_started', trigger: 'ask' });
  });

  it('keeps endedBy "barge_in" for a clip the operator talked over with Talk on (#3672)', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordUi('s1', { ...base, type: 'lucy_clip_ended', clipId: 'c', endedBy: 'barge_in', playedMs: 800, totalMs: 4000 });
    await log.flush();
    expect(events()[0]).toMatchObject({ type: 'lucy_clip_ended', endedBy: 'barge_in' });
  });

  it('replaces enum values outside the documented set with "other"', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordUi('s1', { ...base, platform: 'plan9', type: 'lucy_clip_started', clipId: 'c', trigger: 'drag', panelState: '<script>', tabVisible: 'yes' });
    log.recordUi('s1', { ...base, type: 'lucy_clip_ended', clipId: 'c', endedBy: 'error', playedMs: 1, totalMs: 2 });
    log.recordUi('s1', { ...base, type: 'lucy_clip_unheard', clipId: 'c', reason: '__proto__' });
    log.recordUi('s1', { ...base, type: 'lucy_panel_action', action: 'constructor' });
    await log.flush();
    const [started, ended, unheard, action] = events();
    expect(started).toMatchObject({ platform: 'other', trigger: 'other', panelState: 'other' });
    expect('tabVisible' in started).toBe(false);
    expect(ended.endedBy).toBe('other');
    expect(unheard.reason).toBe('other');
    expect(action.action).toBe('other');
  });

  it('clamps strings to 64 chars', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordUi('s'.repeat(500), { ...base, sessionId: 's'.repeat(500), timestamp: 't'.repeat(500), type: 'lucy_panel_action', action: 'move', clipId: 'c'.repeat(500) });
    await log.flush();
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { sessionId: string; event: Record<string, string> };
    expect(raw.sessionId).toHaveLength(64);
    expect(raw.event.clipId).toHaveLength(64);
    expect(raw.event.sessionId).toHaveLength(64);
    expect(raw.event.timestamp).toHaveLength(64);
  });

  it('keeps numbers finite and within 0..86_400_000', () => {
    const ended = (playedMs: unknown, totalMs: unknown) =>
      sanitizeLucyUiEvent({ ...base, type: 'lucy_clip_ended', clipId: 'c', endedBy: 'finished', playedMs, totalMs });
    expect(ended(-5, 1e15)).toMatchObject({ playedMs: 0, totalMs: 86_400_000 });
    const bad = ended(Number.NaN, Infinity)!;
    expect('playedMs' in bad).toBe(false);
    expect('totalMs' in bad).toBe(false);
    const strings = ended('100', null)!;
    expect('playedMs' in strings).toBe(false);
    expect(ended(1234, 5678)).toMatchObject({ playedMs: 1234, totalMs: 5678 });
  });

  it('caps the pending write queue, drops new lines, counts them and warns once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const written: string[] = [];
    const log = createLucyInteractionLog({
      filePath: file,
      now,
      appendLines: async (_f, line) => { await gate; written.push(line); },
    });
    const total = MAX_PENDING_LUCY_LINES + 25;
    for (let i = 0; i < total; i++) log.recordSaid({ ...said, clipId: `c${i}` });
    expect(log.droppedLines?.()).toBe(25);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('queue-full');
    release();
    await log.flush();
    expect(written).toHaveLength(MAX_PENDING_LUCY_LINES);
    expect(JSON.parse(written[0]).clipId).toBe('c0');
    // Queue drained: new lines are accepted again.
    log.recordSaid({ ...said, clipId: 'later' });
    await log.flush();
    expect(written).toHaveLength(MAX_PENDING_LUCY_LINES + 1);
    expect(log.droppedLines?.()).toBe(25);
  });

  it('a flood of browser ui events cannot crowd out the server said lines', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const written: string[] = [];
    const log = createLucyInteractionLog({
      filePath: file,
      now,
      appendLines: async (_f, line) => { await gate; written.push(line); },
    });
    const flood = MAX_PENDING_LUCY_UI_LINES + 30;
    for (let i = 0; i < flood; i++) log.recordUi('s1', { type: 'lucy_clip_unheard', clipId: `u${i}`, reason: 'muted' });
    expect(log.droppedUiLines?.()).toBe(30);
    expect(log.droppedLines?.()).toBe(30);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('queue-full-ui');

    // said lines still get in, up to the full capacity
    const room = MAX_PENDING_LUCY_LINES - MAX_PENDING_LUCY_UI_LINES;
    for (let i = 0; i < room + 5; i++) log.recordSaid({ ...said, clipId: `s${i}` });
    expect(log.droppedUiLines?.()).toBe(30);
    expect(log.droppedLines?.()).toBe(35);

    release();
    await log.flush();
    const lines = written.map((l) => JSON.parse(l) as { kind: string });
    expect(lines).toHaveLength(MAX_PENDING_LUCY_LINES);
    expect(lines.filter((l) => l.kind === 'said')).toHaveLength(room);
    expect(lines.filter((l) => l.kind === 'ui')).toHaveLength(MAX_PENDING_LUCY_UI_LINES);
  });

  it.skipIf(process.platform === 'win32')('creates the log owner-only (file 0600, new directory 0700)', async () => {
    const log = createLucyInteractionLog({ filePath: file, now });
    log.recordSaid(said);
    await log.flush();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'nested')).mode & 0o777).toBe(0o700);
  });
});

describe('helpers', () => {
  it('recognises lucy telemetry types', () => {
    expect(isLucyTelemetryType('lucy_clip_started')).toBe(true);
    expect(isLucyTelemetryType('agent_clicked')).toBe(false);
    expect(isLucyTelemetryType(undefined)).toBe(false);
  });
  it('counts words', () => {
    expect(countSpokenWords('  one two\nthree ')).toBe(3);
    expect(countSpokenWords('')).toBe(0);
  });
});

describe('lucy_live_timing ui events', () => {
  it('keeps kind and ms and drops anything else', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lucy-log-timing-'));
    const file = join(dir, 'l.jsonl');
    try {
      const log = createLucyInteractionLog({ filePath: file, now: () => new Date('2026-11-11T10:00:00.000Z') });
      log.recordUi('s1', { type: 'lucy_live_timing', kind: 'barge_in_stop', ms: 42.5, transcript: 'secret' });
      log.recordUi('s1', { type: 'lucy_live_timing', kind: 'surprise', ms: 'x' });
      await log.flush();
      const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { event: Record<string, unknown> });
      expect(lines[0].event).toEqual({ type: 'lucy_live_timing', kind: 'barge_in_stop', ms: 42.5 });
      expect(lines[1].event).toEqual({ type: 'lucy_live_timing', kind: 'other' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('live_turn records', () => {
  it('writes the documented fields and nothing else', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lucy-log-live-'));
    const file = join(dir, 'l.jsonl');
    try {
      const log = createLucyInteractionLog({ filePath: file, now: () => new Date('2026-11-11T10:00:00.000Z') });
      log.recordLiveTurn({
        turnId: 't1', language: 'en', end: 'answered', transcript: 'hello', answer: 'Hi.', voice: 'v',
        asrMs: 200, firstSentenceMs: 470, firstAudioMs: 600, sentences: 1, transcriptWords: 1, answerWords: 1,
        ...({ audioBase64: 'AAAA' } as object),
      } as never);
      await log.flush();
      const rec = JSON.parse(readFileSync(file, 'utf8').trim()) as Record<string, unknown>;
      expect(rec).toEqual({
        v: 1, ts: expect.any(String), kind: 'live_turn', turnId: 't1', language: 'en', end: 'answered',
        transcript: 'hello', answer: 'Hi.', voice: 'v',
        asrMs: 200, firstSentenceMs: 470, firstAudioMs: 600, sentences: 1, transcriptWords: 1, answerWords: 1,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('operator_turn records', () => {
  it('writes the documented fields and nothing else, with a bounded list of short tool names', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lucy-log-operator-'));
    const file = join(dir, 'l.jsonl');
    try {
      const log = createLucyInteractionLog({ filePath: file, now: () => new Date('2026-11-12T10:00:00.000Z') });
      log.recordOperatorTurn!({
        conversationId: 'c1', end: 'answered', asked: 'What is running?', answer: 'Two tasks.',
        tools: ['read_board', 'x'.repeat(500), ...Array.from({ length: 40 }, () => 'read_task')],
        model: 'deepseek/deepseek-v4.1-flash-1214', provider: 'Cohere', steps: 2,
        firstTextMs: 900, totalMs: 2100, inputTokens: 2400, outputTokens: 42, costUsd: 0.0003, costBasis: 'reported',
        askedWords: 3, answerWords: 2,
        ...({ toolResults: ['terminal output that must never be logged'] } as object),
      } as never);
      await log.flush();
      const rec = JSON.parse(readFileSync(file, 'utf8').trim()) as Record<string, unknown> & { tools: string[] };
      expect(rec).toEqual({
        v: 1, ts: expect.any(String), kind: 'operator_turn', conversationId: 'c1', end: 'answered',
        asked: 'What is running?', answer: 'Two tasks.', tools: expect.any(Array),
        model: 'deepseek/deepseek-v4.1-flash-1214', provider: 'Cohere', steps: 2,
        firstTextMs: 900, totalMs: 2100, inputTokens: 2400, outputTokens: 42, costUsd: 0.0003, costBasis: 'reported',
        askedWords: 3, answerWords: 2,
      });
      expect(rec.tools).toHaveLength(16);
      expect(rec.tools[0]).toBe('read_board');
      expect(rec.tools[1]).toHaveLength(64);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records fallback "board" for a reply written without the model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lucy-log-fallback-'));
    const file = join(dir, 'l.jsonl');
    try {
      const log = createLucyInteractionLog({ filePath: file, now: () => new Date('2026-11-27T10:00:00.000Z') });
      log.recordOperatorTurn!({
        conversationId: 'c1', end: 'answered', fallback: 'board',
        reason: "My language model is not answering: OpenRouter's provider Sail Research is rate-limited (429).",
        asked: 'What needs me?', answer: 'From the board: All clear.', tools: [], steps: 1, totalMs: 40,
        inputTokens: 0, outputTokens: 0, askedWords: 3, answerWords: 4,
      });
      await log.flush();
      expect(JSON.parse(readFileSync(file, 'utf8').trim())).toMatchObject({ kind: 'operator_turn', end: 'answered', fallback: 'board', reason: expect.stringContaining('rate-limited (429)') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a launch step with only the documented fields', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lucy-log-'));
    const file = join(dir, 'l.jsonl');
    try {
      const log = createLucyInteractionLog({ filePath: file, now: () => new Date('2026-11-13T10:00:00.000Z') });
      log.recordLaunch!({
        conversationId: 'c1', event: 'launched', proposalId: 'p1', level: 'balanced', via: 'spoken', project: 'kookr',
        launchKind: 'investigation', asked: 'investigate it', description: 'Find out why.', taskId: 't1',
        ...({ prompt: 'the full prompt must not be logged' } as object),
      });
      await log.flush();
      expect(JSON.parse(readFileSync(file, 'utf8').trim())).toEqual({
        v: 1, ts: '2026-11-13T10:00:00.000Z', kind: 'launch', conversationId: 'c1', event: 'launched', proposalId: 'p1',
        level: 'balanced', via: 'spoken', project: 'kookr', launchKind: 'investigation', asked: 'investigate it',
        description: 'Find out why.', taskId: 't1',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records a step of an action on a task with only the documented fields, attributed to lucy-operator', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lucy-log-'));
    const file = join(dir, 'l.jsonl');
    try {
      const log = createLucyInteractionLog({ filePath: file, now: () => new Date('2026-11-13T10:00:00.000Z') });
      log.recordAction!({
        conversationId: 'c1', event: 'done', action: 'reply', proposalId: 'a1', via: 'typed', taskId: 't1',
        asked: 'tell it to rebase', text: 'Rebase on main.',
        ...({ sessionId: 'kookr-s1', actor: 'someone-else' } as object),
      });
      log.recordAction!({ conversationId: 'c1', event: 'refused', action: 'answer', proposalId: 'a2', via: 'click', taskId: 't1', askId: 'q1', choice: 'option:0', reason: 'That question was already answered.' });
      await log.flush();
      const rows = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(rows).toEqual([
        {
          v: 1, ts: '2026-11-13T10:00:00.000Z', kind: 'action', actor: 'lucy-operator', conversationId: 'c1', event: 'done', action: 'reply',
          proposalId: 'a1', via: 'typed', taskId: 't1', asked: 'tell it to rebase', text: 'Rebase on main.',
        },
        {
          v: 1, ts: '2026-11-13T10:00:00.000Z', kind: 'action', actor: 'lucy-operator', conversationId: 'c1', event: 'refused', action: 'answer',
          proposalId: 'a2', via: 'click', taskId: 't1', askId: 'q1', choice: 'option:0', reason: 'That question was already answered.',
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes nothing when the setting is off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lucy-log-operator-off-'));
    const file = join(dir, 'l.jsonl');
    try {
      const log = createLucyInteractionLog({ filePath: file, isEnabled: () => false });
      log.recordOperatorTurn!({ conversationId: 'c1', end: 'answered', asked: 'hi', tools: [], steps: 1, totalMs: 1, inputTokens: 1, outputTokens: 1, askedWords: 1, answerWords: 0 });
      await log.flush();
      expect(existsSync(file)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
