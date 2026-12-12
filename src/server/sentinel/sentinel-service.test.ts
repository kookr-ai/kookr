import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { T0, at, sentinelFacts } from '../../core/__fixtures__/sentinel-builders.js';
import { HOUR_MS, SENTINEL_DUTIES, UNKNOWN, type SentinelFacts } from '../../core/sentinel/types.js';
import {
  SENTINEL_RECORD_SCHEMA_VERSION,
  isSentinelDisabled,
  SentinelService,
  SentinelStartError,
  type SentinelActuationPorts,
  type SentinelLead,
  type SentinelRecord,
} from './sentinel-service.js';

let dataDir: string;
let nowMs: number;
let lead: SentinelLead | undefined;
let facts: SentinelFacts | undefined | Error;

function make(extra: { actuation?: SentinelActuationPorts } = {}): SentinelService {
  return new SentinelService({
    dataDir,
    now: () => nowMs,
    findLead: () => lead,
    facts: async () => {
      if (facts instanceof Error) throw facts;
      return facts;
    },
    ...extra,
  });
}

const readState = (id: string): SentinelRecord => JSON.parse(readFileSync(join(dataDir, 'sentinels', id, 'state.json'), 'utf8'));
const readLog = (id: string): Array<Record<string, unknown>> =>
  readFileSync(join(dataDir, 'sentinels', id, 'guard-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sentinel-service-'));
  nowMs = T0;
  lead = { id: 'lead-1', name: 'LFM3 lead', live: true };
  facts = sentinelFacts();
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe('SentinelService.start', () => {
  it('creates its own state directory, a dry-run record and a "started" log line', () => {
    const status = make().start({ targetTaskId: 'lead-1', forMs: 3 * HOUR_MS });
    expect(status).toMatchObject({ leadTaskId: 'lead-1', leadName: 'LFM3 lead', status: 'active', dryRun: true, liveDuties: [] });
    expect(status.dryRunDuties).toEqual([...SENTINEL_DUTIES]);
    expect(status.expiresAt).toBe(new Date(T0 + 3 * HOUR_MS).toISOString());
    const record = readState(status.sentinelId);
    expect(record.schemaVersion).toBe(SENTINEL_RECORD_SCHEMA_VERSION);
    expect(record.state.handoffDir).toBe(join(dataDir, 'sentinels', status.sentinelId, 'handoff'));
    expect(readLog(status.sentinelId)).toEqual([expect.objectContaining({ schemaVersion: 1, event: 'started', leadTaskId: 'lead-1' })]);
  });

  it('refuses a missing target, a target that is not live, and a target another sentinel already covers', () => {
    const service = make();
    lead = undefined;
    expect(() => service.start({ targetTaskId: 'nope' })).toThrow(expect.objectContaining({ code: 'target_not_found' }));
    lead = { id: 'lead-1', name: 'LFM3 lead', live: false };
    expect(() => service.start({ targetTaskId: 'lead-1' })).toThrow(expect.objectContaining({ code: 'target_not_live' }));
    lead = { id: 'lead-1', name: 'LFM3 lead', live: true };
    const first = service.start({ targetTaskId: 'lead-1' });
    expect(() => service.start({ targetTaskId: 'lead-1' })).toThrow(
      expect.objectContaining({ code: 'already_covered', sentinelId: first.sentinelId }),
    );
  });

  it('refuses a duration outside 1h..7d', () => {
    const service = make();
    for (const forMs of [HOUR_MS - 1, 7 * 24 * HOUR_MS + 1, Number.NaN]) {
      expect(() => service.start({ targetTaskId: 'lead-1', forMs })).toThrow(SentinelStartError);
    }
  });

  it('lets a new sentinel cover a target once the earlier one stopped', () => {
    const service = make();
    const first = service.start({ targetTaskId: 'lead-1' });
    service.stop(first.sentinelId);
    expect(service.start({ targetTaskId: 'lead-1' }).sentinelId).not.toBe(first.sentinelId);
  });
});

describe('SentinelService.tick', () => {
  it('persists state, appends one schemaVersion-1 log line per duty and reports tick age and decisions', async () => {
    const service = make();
    const { sentinelId } = service.start({ targetTaskId: 'lead-1' });
    nowMs = at(1);
    facts = sentinelFacts({ transcript: { contextTokens: 123_000 } });
    await service.tick();

    const log = readLog(sentinelId);
    const duties = log.filter((l) => 'duty' in l);
    expect(duties.map((l) => l.duty)).toEqual(['crash-recovery', 'backstop', 'worker-events', 'compaction', 'progress', 'expiry']);
    expect(duties.every((l) => l.schemaVersion === 1 && l.dryRun === true)).toBe(true);

    nowMs = at(3);
    const status = make().get(sentinelId)!;
    expect(status.tick).toEqual({ lastAt: new Date(at(1)).toISOString(), ageMs: 2 * 60_000 });
    expect(status.contextTokens).toBe(123_000);
    expect(status.duties.map((d) => d.duty)).toEqual([...SENTINEL_DUTIES]);
    expect(status.duties.find((d) => d.duty === 'backstop')).toMatchObject({ decision: 'alive' });
    expect(status.compaction).toEqual({ step: 'idle', failures: 0 });
  });

  it('records the transcript context as unknown, not 0, when it could not be read', async () => {
    const service = make();
    const { sentinelId } = service.start({ targetTaskId: 'lead-1' });
    facts = sentinelFacts({ transcript: { contextTokens: UNKNOWN } });
    nowMs = at(1);
    await service.tick();
    expect(service.get(sentinelId)!.contextTokens).toBe(UNKNOWN);
  });

  it('keeps the last tick error until a tick succeeds, and one failing sentinel does not stop another', async () => {
    const service = make();
    const a = service.start({ targetTaskId: 'lead-1' });
    lead = { id: 'lead-2', name: 'Other', live: true };
    const b = service.start({ targetTaskId: 'lead-2' });
    facts = new Error('transcript read exploded');
    nowMs = at(1);
    await service.tick();
    expect(service.get(a.sentinelId)!.tick.lastError).toEqual({ at: new Date(at(1)).toISOString(), message: 'transcript read exploded' });
    expect(service.get(b.sentinelId)!.tick.lastError?.message).toBe('transcript read exploded');

    facts = sentinelFacts();
    nowMs = at(2);
    await service.tick();
    expect(service.get(a.sentinelId)!.tick.lastError).toBeUndefined();
    expect(service.get(a.sentinelId)!.status).toBe('active');
  });

  it('resumes from its files in a new service instance (nothing is kept in memory)', async () => {
    const { sentinelId } = make().start({ targetTaskId: 'lead-1' });
    nowMs = at(1);
    await make().tick();
    nowMs = at(2);
    await make().tick();
    expect(readLog(sentinelId).filter((l) => l.duty === 'expiry')).toHaveLength(2);
  });

  it('ends the sentinel when its lead task no longer exists', async () => {
    const service = make();
    const { sentinelId } = service.start({ targetTaskId: 'lead-1' });
    facts = undefined;
    nowMs = at(1);
    await service.tick();
    expect(service.get(sentinelId)).toMatchObject({ status: 'ended', endReason: 'the lead task no longer exists' });
    expect(readLog(sentinelId).at(-1)).toMatchObject({ event: 'ended' });
    nowMs = at(2);
    await service.tick();
    expect(readLog(sentinelId).filter((l) => l.event === 'ended')).toHaveLength(1);
  });

  it('ends as expired at its --for limit, still only logging the line it would have typed', async () => {
    const service = make();
    const { sentinelId } = service.start({ targetTaskId: 'lead-1', forMs: HOUR_MS });
    facts = sentinelFacts({ transcript: { lastAssistantAtMs: T0 + HOUR_MS - 60_000 }, lead: { lastScreenChangeAtMs: T0 + HOUR_MS - 60_000 } });
    nowMs = T0 + HOUR_MS;
    await service.tick();
    expect(service.get(sentinelId)).toMatchObject({ status: 'expired', endReason: 'the sentinel reached its --for limit' });
    const expiry = readLog(sentinelId).find((l) => l.duty === 'expiry') as { actions: Array<{ channel: string }>; dryRun: boolean };
    expect(expiry.dryRun).toBe(true);
    expect(expiry.actions.map((a) => a.channel)).toEqual(['lead-line', 'end-sentinel']);
  });

  it('a stop() that lands while facts are being gathered is not undone by the tick, even when the tick then fails', async () => {
    for (const failing of [false, true]) {
      let service!: SentinelService;
      let sentinelId = '';
      lead = { id: failing ? 'lead-f' : 'lead-1', name: 'x', live: true };
      service = new SentinelService({
        dataDir, now: () => nowMs, findLead: () => lead,
        facts: async () => {
          service.stop(sentinelId);
          if (failing) throw new Error('late failure');
          return sentinelFacts();
        },
      });
      sentinelId = service.start({ targetTaskId: lead.id }).sentinelId;
      nowMs += 60_000;
      await service.tick();
      expect(service.get(sentinelId)).toMatchObject({ status: 'stopped' });
      expect(service.get(sentinelId)!.tick.lastError).toBeUndefined();
      expect(readLog(sentinelId).map((l) => l.event ?? l.duty)).toEqual(['started', 'stopped']);
    }
  });

  it('stop is idempotent and writes one final "stopped" line; an unknown id reads as undefined', async () => {
    const service = make();
    const { sentinelId } = service.start({ targetTaskId: 'lead-1' });
    expect(service.stop(sentinelId)).toMatchObject({ status: 'stopped', endReason: 'stopped by the operator' });
    service.stop(sentinelId);
    expect(readLog(sentinelId).filter((l) => l.event === 'stopped')).toHaveLength(1);
    expect(service.stop('missing')).toBeUndefined();
    expect(service.get('../etc')).toBeUndefined();
    nowMs = at(1);
    await service.tick();
    expect(readLog(sentinelId).filter((l) => 'duty' in l)).toHaveLength(0);
  });
});

describe('SentinelService in P0 acts on nothing', () => {
  function spies(): SentinelActuationPorts {
    return { typeLine: vi.fn(async () => ({})), reopen: vi.fn(async () => ({})), ask: vi.fn(async () => ({})), alert: vi.fn() };
  }

  it('calls no actuation port even when every duty decides to type, reopen, ask and alert', async () => {
    const actuation = spies();
    const service = make({ actuation });
    const { sentinelId } = service.start({ targetTaskId: 'lead-1', forMs: 2 * HOUR_MS });

    // A silent lead, over the compaction threshold, whose worker was reclaimed: backstop tick, compaction
    // request, worker-events line and alert, an unresponsive ask, and the renew ask all fire.
    const silentFacts = (min: number): SentinelFacts => sentinelFacts({
      lead: { lastScreenChangeAtMs: T0 },
      transcript: { lastAssistantAtMs: T0, contextTokens: 400_000 },
      children: [
        { taskId: 'w1', name: 'w1', startedAtMs: T0, ended: { atMs: at(min - 5), status: 'terminated', source: 'hung-suspect-ttl', delivered: false } },
        { taskId: 'w2', name: 'w2', startedAtMs: T0, ended: { atMs: at(min - 4), status: 'terminated', source: 'hung-task-reaper', delivered: false } },
      ],
    });
    for (const min of [30, 60, 100]) {
      nowMs = at(min);
      facts = silentFacts(min);
      await service.tick();
    }
    // Then the lead is reclaimed: a reopen is decided.
    nowMs = at(110);
    facts = sentinelFacts({ lead: {
      live: false,
      terminal: { status: 'terminated', transitionSource: 'watchdog', reason: 'timeout', terminalAtMs: at(108), disposition: { kind: 'needs-human', source: 'hung-suspect-ttl' } },
    } });
    await service.tick();

    const channels = new Set(readLog(sentinelId).flatMap((l) => ((l.actions as Array<{ channel: string }> | undefined) ?? []).map((a) => a.channel)));
    expect([...channels].sort()).toEqual(['alert', 'lead-line', 'reopen', 'system-ask']);
    for (const l of readLog(sentinelId).filter((x) => 'duty' in x)) expect(l.dryRun).toBe(true);

    expect(actuation.typeLine).not.toHaveBeenCalled();
    expect(actuation.reopen).not.toHaveBeenCalled();
    expect(actuation.ask).not.toHaveBeenCalled();
    expect(actuation.alert).not.toHaveBeenCalled();
    expect(service.get(sentinelId)!.wouldHaveDone).toBeGreaterThan(4);
  });

  it('ignores liveDuties written into state.json: the log still says dry run and nothing is called', async () => {
    const actuation = spies();
    const service = make({ actuation });
    const { sentinelId } = service.start({ targetTaskId: 'lead-1' });
    const path = join(dataDir, 'sentinels', sentinelId, 'state.json');
    const record = readState(sentinelId);
    record.state.liveDuties = [...SENTINEL_DUTIES];
    writeFileSync(path, JSON.stringify(record));

    nowMs = at(30);
    facts = sentinelFacts({ lead: { lastScreenChangeAtMs: T0 }, transcript: { lastAssistantAtMs: T0 } });
    await service.tick();

    expect(readLog(sentinelId).filter((l) => 'duty' in l).every((l) => l.dryRun === true)).toBe(true);
    expect(readState(sentinelId).state.liveDuties).toEqual([]);
    expect(service.get(sentinelId)!.liveDuties).toEqual([]);
    expect(actuation.typeLine).not.toHaveBeenCalled();
  });

  it('skips a directory whose state.json is unreadable instead of failing the tick', async () => {
    const service = make();
    const { sentinelId } = service.start({ targetTaskId: 'lead-1' });
    mkdirSync(join(dataDir, 'sentinels', 'broken'), { recursive: true });
    writeFileSync(join(dataDir, 'sentinels', 'broken', 'state.json'), '{not json');
    nowMs = at(1);
    await service.tick();
    expect(service.list().map((s) => s.sentinelId)).toEqual([sentinelId]);
  });
});

describe('KOOKR_SENTINEL_DISABLED', () => {
  it('reads like the other kill switches: set and not an explicit off spelling', () => {
    expect(isSentinelDisabled({})).toBe(false);
    for (const v of ['', ' ', '0', 'false', 'No', 'OFF']) expect(isSentinelDisabled({ KOOKR_SENTINEL_DISABLED: v }), v).toBe(false);
    for (const v of ['1', 'true', 'yes', 'on', 'anything']) expect(isSentinelDisabled({ KOOKR_SENTINEL_DISABLED: v }), v).toBe(true);
  });

  it('while on: no tick gathers facts or writes a log line, start refuses, status still reads; when off again ticks resume', async () => {
    let disabled = false;
    let gathered = 0;
    const service = new SentinelService({
      dataDir, now: () => nowMs, findLead: () => lead, isDisabled: () => disabled,
      facts: async () => { gathered += 1; return sentinelFacts(); },
    });
    const { sentinelId } = service.start({ targetTaskId: 'lead-1' });
    disabled = true;
    nowMs = at(1);
    await service.tick();
    expect(gathered).toBe(0);
    expect(readLog(sentinelId)).toHaveLength(1);
    expect(() => service.start({ targetTaskId: 'lead-1' })).toThrow(expect.objectContaining({ code: 'disabled' }));
    expect(service.get(sentinelId)).toBeDefined();
    disabled = false;
    await service.tick();
    expect(gathered).toBe(1);
  });
});
