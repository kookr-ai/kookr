import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync, unlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ScheduleStore, type Schedule, type ScheduleExecutionLedgerEntry, type ScheduleExecutionOutcome } from './schedule.js';
import {
  assessScheduleYield,
  computeScheduleRollup,
  LOW_YIELD_MIN_MEASURED_FIRES,
  rollupsEqual,
  type ScheduleRollup,
} from './schedule-rollup.js';

// ---------------------------------------------------------------------------
// Invariant gate (issue #1584 / #1539). The materialized rollup touches durable
// state; this suite ships one property/contention test per enumerated invariant:
//
//   I1  Rollup ≡ ledger recount     — for ANY sequence of ledger writes, the
//                                      materialized rollup equals a fresh recount.
//   I2  Boot reconciliation         — a missing/deleted/corrupt/stale durable
//                                      store self-heals from the ledger on load.
//   I3  Bounded write path          — one ledger write recomputes exactly ONE
//                                      schedule, never a full-fleet rescan.
//   I4  Restart durability          — after persist→reload the rollup survives.
// ---------------------------------------------------------------------------

let seed = 0x1234_5678;
/** Deterministic PRNG so the "property" test is reproducible across CI runs. */
function rand(): number {
  seed = (seed * 1_103_515_245 + 12_345) & 0x7fff_ffff;
  return seed / 0x7fff_ffff;
}
function pick<T>(items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)]!;
}

const OUTCOMES: ScheduleExecutionOutcome[] = [
  'running', 'completed', 'cancelled', 'dispatch_failed',
  'skipped_active', 'skipped_stale', 'queued_capacity', 'deduplicated',
];

/** Independent recount of a schedule's ledger — the oracle the rollup must match. */
function recount(
  schedule: Pick<Schedule, 'id' | 'executionLedger'>,
  liveVerifiedCommits: ReadonlySet<string> = new Set(),
): Omit<ScheduleRollup, 'updatedAt'> {
  const outcomes: Partial<Record<ScheduleExecutionOutcome, number>> = {};
  let measuredFires = 0;
  let costUsd = 0;
  let tokens = 0;
  let artifacts = 0;
  let merged = 0;
  let liveVerified = 0;
  let windowStart: string | undefined;
  let windowEnd: string | undefined;
  for (const e of schedule.executionLedger) {
    outcomes[e.outcome] = (outcomes[e.outcome] ?? 0) + 1;
    if (e.mergeCommit) {
      merged += 1;
      if (liveVerifiedCommits.has(e.mergeCommit)) liveVerified += 1;
    }
    if (e.tokenUsage) {
      measuredFires += 1;
      costUsd += e.tokenUsage.costUsd;
      tokens += e.tokenUsage.inputTokens + e.tokenUsage.outputTokens + e.tokenUsage.cacheReadTokens + e.tokenUsage.cacheWriteTokens;
    }
    if (e.artifacts) artifacts += e.artifacts.length;
    if (windowStart === undefined || e.evaluatedAt < windowStart) windowStart = e.evaluatedAt;
    const end = e.completedAt ?? e.evaluatedAt;
    if (windowEnd === undefined || end > windowEnd) windowEnd = end;
  }
  return {
    scheduleId: schedule.id,
    fires: schedule.executionLedger.length,
    outcomes,
    measuredFires,
    merged,
    liveVerified,
    costUsd,
    tokens,
    artifacts,
    ...(windowStart ? { windowStart } : {}),
    ...(windowEnd ? { windowEnd } : {}),
  };
}

function stripTimestamp(rollup: ScheduleRollup): Omit<ScheduleRollup, 'updatedAt'> {
  const { updatedAt, ...rest } = rollup;
  return rest;
}

function makeEntry(scheduleId: string, index: number, measured: boolean, artifactCount: number): ScheduleExecutionLedgerEntry {
  const minute = String(index % 60).padStart(2, '0');
  const evaluatedAt = `2026-02-0${(index % 9) + 1}T10:${minute}:00.000Z`;
  return {
    id: `${scheduleId}:cron:${evaluatedAt}`,
    scheduleId,
    trigger: 'cron',
    decision: 'cron_due',
    evaluatedAt,
    completedAt: evaluatedAt,
    outcome: pick(OUTCOMES),
    ...(measured ? {
      tokenUsage: {
        inputTokens: 100 + index,
        outputTokens: 50 + index,
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
        costUsd: 0.01 * (index + 1),
      },
    } : {}),
    ...(artifactCount > 0 ? { artifacts: Array.from({ length: artifactCount }, (_, i) => `https://pr/${index}-${i}`) } : {}),
  };
}

describe('computeScheduleRollup (pure recount)', () => {
  test('empty ledger yields zeroed rollup with no window', () => {
    const rollup = computeScheduleRollup({ id: 's1', executionLedger: [] }, '2026-02-01T00:00:00.000Z');
    expect(rollup).toEqual({
      scheduleId: 's1',
      fires: 0,
      outcomes: {},
      measuredFires: 0,
      merged: 0,
      liveVerified: 0,
      costUsd: 0,
      tokens: 0,
      artifacts: 0,
      updatedAt: '2026-02-01T00:00:00.000Z',
    });
  });

  test('sums measured cost/tokens/artifacts and window boundaries; unmeasured fires excluded from cost', () => {
    const ledger: ScheduleExecutionLedgerEntry[] = [
      {
        id: 's1:cron:a', scheduleId: 's1', trigger: 'cron', decision: 'cron_due',
        evaluatedAt: '2026-02-01T09:00:00.000Z', completedAt: '2026-02-01T09:05:00.000Z',
        outcome: 'completed',
        tokenUsage: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 10, cacheWriteTokens: 0, costUsd: 0.25 },
        artifacts: ['https://github.com/o/r/pull/1'],
      },
      {
        id: 's1:cron:b', scheduleId: 's1', trigger: 'cron', decision: 'cron_due',
        evaluatedAt: '2026-02-01T10:00:00.000Z', completedAt: '2026-02-01T10:02:00.000Z',
        outcome: 'completed',
        tokenUsage: { inputTokens: 200, outputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.50 },
      },
      {
        // Unmeasured (dispatch_failed) — must NOT add a fabricated $0 to measuredFires.
        id: 's1:cron:c', scheduleId: 's1', trigger: 'cron', decision: 'cron_due',
        evaluatedAt: '2026-02-01T08:00:00.000Z', completedAt: '2026-02-01T08:00:00.000Z',
        outcome: 'dispatch_failed',
      },
    ];
    const rollup = computeScheduleRollup({ id: 's1', executionLedger: ledger }, '2026-02-02T00:00:00.000Z');
    expect(rollup.fires).toBe(3);
    expect(rollup.outcomes).toEqual({ completed: 2, dispatch_failed: 1 });
    expect(rollup.measuredFires).toBe(2);
    expect(rollup.costUsd).toBeCloseTo(0.75, 10);
    expect(rollup.tokens).toBe(100 + 40 + 10 + 0 + 200 + 60);
    expect(rollup.artifacts).toBe(1);
    expect(rollup.windowStart).toBe('2026-02-01T08:00:00.000Z');
    expect(rollup.windowEnd).toBe('2026-02-01T10:02:00.000Z');
  });

  test('ignores non-finite costUsd and token sums when aggregating ledger entries', () => {
    const ledger: ScheduleExecutionLedgerEntry[] = [
      {
        id: 's1:cron:valid', scheduleId: 's1', trigger: 'cron', decision: 'cron_due',
        evaluatedAt: '2026-02-01T09:00:00.000Z', completedAt: '2026-02-01T09:01:00.000Z',
        outcome: 'completed',
        tokenUsage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.5 },
      },
      {
        id: 's1:cron:nan-cost', scheduleId: 's1', trigger: 'cron', decision: 'cron_due',
        evaluatedAt: '2026-02-01T10:00:00.000Z', completedAt: '2026-02-01T10:01:00.000Z',
        outcome: 'completed',
        tokenUsage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: Number.NaN },
      },
      {
        id: 's1:cron:inf-cost', scheduleId: 's1', trigger: 'cron', decision: 'cron_due',
        evaluatedAt: '2026-02-01T11:00:00.000Z', completedAt: '2026-02-01T11:01:00.000Z',
        outcome: 'completed',
        tokenUsage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: Number.POSITIVE_INFINITY },
      },
      {
        id: 's1:cron:nan-tokens', scheduleId: 's1', trigger: 'cron', decision: 'cron_due',
        evaluatedAt: '2026-02-01T12:00:00.000Z', completedAt: '2026-02-01T12:01:00.000Z',
        outcome: 'completed',
        tokenUsage: { inputTokens: Number.NaN, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.25 },
      },
    ];
    const rollup = computeScheduleRollup({ id: 's1', executionLedger: ledger }, '2026-02-02T00:00:00.000Z');
    expect(rollup.fires).toBe(4);
    expect(rollup.measuredFires).toBe(2);
    expect(rollup.costUsd).toBeCloseTo(0.75, 10);
    expect(rollup.tokens).toBe(120);
  });
});

describe('ScheduleStore rollup invariants', () => {
  let tempDir: string;
  let store: ScheduleStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sched-rollup-test-'));
    store = new ScheduleStore(tempDir);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function seedSchedule(id = 'sched-a'): Schedule {
    const now = '2026-02-01T00:00:00.000Z';
    const schedule: Schedule = {
      id,
      name: id,
      enabled: true,
      cron: '0 9 * * *',
      playbook: { path: 'daily.md', parameters: {} },
      cwd: tempDir,
      agentType: 'claude',
      executionLedger: [],
      createdAt: now,
      updatedAt: now,
    };
    store.replace(schedule);
    return store.get(id)!;
  }

  // I1 — property test: random ledger-write sequences keep rollup ≡ recount.
  test('I1: materialized rollup equals a fresh ledger recount after any write sequence', () => {
    const schedule = seedSchedule();
    const ledger: ScheduleExecutionLedgerEntry[] = [];
    for (let step = 0; step < 200; step++) {
      if (ledger.length > 0 && rand() < 0.3) {
        // Mutate an existing entry's outcome (running -> completed upsert path).
        const idx = Math.floor(rand() * ledger.length);
        ledger[idx] = { ...ledger[idx]!, outcome: pick(OUTCOMES) };
      } else {
        ledger.push(makeEntry(schedule.id, ledger.length, rand() < 0.7, Math.floor(rand() * 3)));
      }
      store.replace({ ...schedule, executionLedger: [...ledger] });

      const rollup = store.getRollup(schedule.id);
      expect(rollup).toBeDefined();
      expect(stripTimestamp(rollup!)).toEqual(recount({ id: schedule.id, executionLedger: ledger }));
    }
  });

  // I3 — contention/bounded test: one write recomputes exactly one schedule.
  test('I3: a single ledger write recomputes only the mutated schedule, not the fleet', () => {
    const schedules = Array.from({ length: 25 }, (_, i) => seedSchedule(`sched-${i}`));
    // An interleaved burst of writes across many schedules: each store.replace
    // must re-materialize ONLY its own rollup. A full-fleet rescan would
    // rebuild every rollup object; a bounded write leaves the others' rollup
    // objects untouched (same reference).
    for (const s of schedules) {
      const before = new Map(store.listRollups().map((r) => [r.scheduleId, r]));
      store.replace({ ...s, executionLedger: [makeEntry(s.id, 0, true, 1)] });
      const after = new Map(store.listRollups().map((r) => [r.scheduleId, r]));

      for (const [id, priorRollup] of before) {
        if (id === s.id) continue;
        // Untouched schedules keep the exact same rollup object — not recomputed.
        expect(after.get(id)).toBe(priorRollup);
      }
      // The mutated schedule advanced to one fire.
      expect(after.get(s.id)!.fires).toBe(1);
    }
  });

  // I2 + I4 — durability + boot reconciliation.
  test('I4: rollup survives persist -> reload from the durable store', async () => {
    const schedule = seedSchedule();
    store.replace({ ...schedule, executionLedger: [makeEntry(schedule.id, 0, true, 2), makeEntry(schedule.id, 1, false, 0)] });
    await store.persist();
    expect(existsSync(join(tempDir, 'schedule-rollups.json'))).toBe(true);
    const expected = stripTimestamp(store.getRollup(schedule.id)!);

    const reloaded = new ScheduleStore(tempDir);
    await reloaded.load();
    expect(stripTimestamp(reloaded.getRollup(schedule.id)!)).toEqual(expected);
  });

  test('writes schedule-rollups.json compactly (no pretty indentation) (#2648)', async () => {
    const schedule = seedSchedule();
    store.replace({ ...schedule, executionLedger: [makeEntry(schedule.id, 0, true, 1)] });
    await store.persist();

    const content = readFileSync(join(tempDir, 'schedule-rollups.json'), 'utf-8');
    const parsed = JSON.parse(content) as { rollups: Array<{ scheduleId: string; fires: number }> };
    // Couple compact format to a real persist result (not empty/wrong payload).
    expect(parsed.rollups).toHaveLength(1);
    expect(parsed.rollups[0]?.scheduleId).toBe(schedule.id);
    expect(parsed.rollups[0]?.fires).toBe(1);
    // Compact form has no 2-space indent after newlines (pretty-print marker).
    expect(content).not.toMatch(/\n {2}/);
    // Canonical compact form: re-stringify of parse equals on-disk bytes.
    expect(content).toBe(JSON.stringify(parsed));
  });

  test('loads legacy pretty-printed schedule-rollups.json (#2648)', async () => {
    const schedule = seedSchedule();
    store.replace({
      ...schedule,
      executionLedger: [makeEntry(schedule.id, 0, true, 2), makeEntry(schedule.id, 1, false, 0)],
    });
    await store.persist();
    const expected = stripTimestamp(store.getRollup(schedule.id)!);

    const persisted = JSON.parse(readFileSync(join(tempDir, 'schedule-rollups.json'), 'utf-8')) as {
      rollups: Array<{ updatedAt?: string }>;
    };
    // Sentinel kept only when the pretty file is parsed AND trusted (rollupsEqual
    // ignores updatedAt). A parse/read failure self-heals from the ledger with a
    // fresh timestamp, so this distinguishes "pretty load" from I2 rebuild.
    const trustedUpdatedAt = '1999-01-01T00:00:00.000Z';
    persisted.rollups[0]!.updatedAt = trustedUpdatedAt;
    const pretty = JSON.stringify(persisted, null, 2);
    // Sanity: fixture is actually pretty-printed (multi-space indent).
    expect(pretty).toMatch(/\n {2}/);
    writeFileSync(join(tempDir, 'schedule-rollups.json'), pretty);

    const reloaded = new ScheduleStore(tempDir);
    await reloaded.load();
    expect(stripTimestamp(reloaded.getRollup(schedule.id)!)).toEqual(expected);
    expect(reloaded.getRollup(schedule.id)!.fires).toBe(2);
    expect(reloaded.getRollup(schedule.id)!.updatedAt).toBe(trustedUpdatedAt);
  });

  test('I2: reconciles from the ledger when the durable store is deleted', async () => {
    const schedule = seedSchedule();
    store.replace({ ...schedule, executionLedger: [makeEntry(schedule.id, 0, true, 1)] });
    await store.persist();
    const expected = stripTimestamp(store.getRollup(schedule.id)!);

    // Delete the durable rollup store — schedules.json (the ledger) remains.
    unlinkSync(join(tempDir, 'schedule-rollups.json'));

    const reloaded = new ScheduleStore(tempDir);
    await reloaded.load();
    expect(stripTimestamp(reloaded.getRollup(schedule.id)!)).toEqual(expected);
    expect(reloaded.getRollup(schedule.id)!.fires).toBe(1);
  });

  test('I2: reconciles from the ledger when the durable store is corrupt/stale', async () => {
    const schedule = seedSchedule();
    store.replace({ ...schedule, executionLedger: [makeEntry(schedule.id, 0, true, 1), makeEntry(schedule.id, 1, true, 0)] });
    await store.persist();
    const expected = stripTimestamp(store.getRollup(schedule.id)!);

    // Tamper: a stale rollup claiming the wrong fire count. Boot must not trust it.
    writeFileSync(
      join(tempDir, 'schedule-rollups.json'),
      JSON.stringify([{ scheduleId: schedule.id, fires: 999, outcomes: { completed: 999 }, measuredFires: 999, costUsd: 12345, tokens: 1, artifacts: 1, updatedAt: '2020-01-01T00:00:00.000Z' }]),
    );

    const reloaded = new ScheduleStore(tempDir);
    await reloaded.load();
    expect(stripTimestamp(reloaded.getRollup(schedule.id)!)).toEqual(expected);
    expect(reloaded.getRollup(schedule.id)!.fires).toBe(2);
  });

  test('I2: reconciles persisted rollups containing non-finite numeric fields (1e309 -> Infinity)', async () => {
    const schedule = seedSchedule();
    store.replace({ ...schedule, executionLedger: [makeEntry(schedule.id, 0, true, 1)] });
    await store.persist();
    const expected = stripTimestamp(store.getRollup(schedule.id)!);

    // 1e309 is valid JSON that JSON.parse decodes to Infinity; normalizeRollup must reject it.
    writeFileSync(
      join(tempDir, 'schedule-rollups.json'),
      `[{"scheduleId":${JSON.stringify(schedule.id)},"fires":1e309,"outcomes":{"completed":1e309},"measuredFires":1e309,"merged":1e309,"liveVerified":1e309,"costUsd":1e309,"tokens":1e309,"artifacts":1e309,"updatedAt":"2020-01-01T00:00:00.000Z"}]`,
    );

    const reloaded = new ScheduleStore(tempDir);
    await reloaded.load();
    expect(stripTimestamp(reloaded.getRollup(schedule.id)!)).toEqual(expected);
    expect(Number.isFinite(reloaded.getRollup(schedule.id)!.fires)).toBe(true);
    expect(Number.isFinite(reloaded.getRollup(schedule.id)!.costUsd)).toBe(true);

    // Non-finite costUsd with finite fires must also trigger reconciliation (not be trusted).
    writeFileSync(
      join(tempDir, 'schedule-rollups.json'),
      `[{"scheduleId":${JSON.stringify(schedule.id)},"fires":1,"outcomes":{"completed":1},"measuredFires":1,"merged":0,"liveVerified":0,"costUsd":1e309,"tokens":1e309,"artifacts":1,"updatedAt":"2020-01-01T00:00:00.000Z"}]`,
    );
    const reloaded2 = new ScheduleStore(tempDir);
    await reloaded2.load();
    expect(stripTimestamp(reloaded2.getRollup(schedule.id)!)).toEqual(expected);
    expect(Number.isFinite(reloaded2.getRollup(schedule.id)!.costUsd)).toBe(true);
    expect(Number.isFinite(reloaded2.getRollup(schedule.id)!.tokens)).toBe(true);
  });

  test('deleting a schedule removes its rollup', () => {
    const schedule = seedSchedule();
    expect(store.getRollup(schedule.id)).toBeDefined();
    store.delete(schedule.id);
    expect(store.getRollup(schedule.id)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// merged vs live-verified delivery accounting (issue #1596).
// ---------------------------------------------------------------------------

/** A merged-unit ledger entry carrying a merge commit SHA (the containment key). */
function mergedEntry(scheduleId: string, index: number, mergeCommit: string): ScheduleExecutionLedgerEntry {
  const evaluatedAt = `2026-07-2${index % 9}T10:00:00.000Z`;
  return {
    id: `${scheduleId}:cron:${mergeCommit}`,
    scheduleId,
    trigger: 'cron',
    decision: 'cron_due',
    evaluatedAt,
    completedAt: evaluatedAt,
    outcome: 'completed',
    artifacts: [`https://github.com/kookr-ai/kookr/pull/${1500 + index}`],
    mergeCommit,
  };
}

describe('computeScheduleRollup — merged vs live-verified (issue #1596)', () => {
  test('AC1/AC2: a merged unit whose commit is not in the live set counts as merged but NOT live-verified', () => {
    const ledger = [mergedEntry('s1', 0, 'a'.repeat(40)), mergedEntry('s1', 1, 'b'.repeat(40))];
    // No deploy verified yet (empty live set) — the pre-deploy default.
    const rollup = computeScheduleRollup({ id: 's1', executionLedger: ledger }, '2026-07-28T00:00:00.000Z');
    expect(rollup.merged).toBe(2);
    expect(rollup.liveVerified).toBe(0);
  });

  test('a merged unit whose commit IS in the live set is live-verified; a sibling not yet deployed is not', () => {
    const live = 'a'.repeat(40);
    const pending = 'b'.repeat(40);
    const ledger = [mergedEntry('s1', 0, live), mergedEntry('s1', 1, pending)];
    const rollup = computeScheduleRollup(
      { id: 's1', executionLedger: ledger },
      '2026-07-28T00:00:00.000Z',
      new Set([live]),
    );
    expect(rollup.merged).toBe(2);
    expect(rollup.liveVerified).toBe(1);
  });

  test('a non-merged fire (no mergeCommit) contributes to neither count', () => {
    const ledger: ScheduleExecutionLedgerEntry[] = [
      makeEntry('s1', 0, true, 1), // has artifacts + tokenUsage but no mergeCommit
      mergedEntry('s1', 1, 'c'.repeat(40)),
    ];
    const rollup = computeScheduleRollup({ id: 's1', executionLedger: ledger }, '2026-07-28T00:00:00.000Z');
    expect(rollup.merged).toBe(1);
    expect(rollup.liveVerified).toBe(0);
  });
});

describe('ScheduleStore live-verification flip (issue #1596)', () => {
  let tempDir: string;
  let store: ScheduleStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sched-live-verify-'));
    store = new ScheduleStore(tempDir);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function seedMergedSchedule(id: string, commits: string[]): Schedule {
    const now = '2026-07-01T00:00:00.000Z';
    const schedule: Schedule = {
      id,
      name: id,
      enabled: true,
      cron: '0 9 * * *',
      playbook: { path: 'daily.md', parameters: {} },
      cwd: tempDir,
      agentType: 'claude',
      executionLedger: commits.map((c, i) => mergedEntry(id, i, c)),
      createdAt: now,
      updatedAt: now,
    };
    store.replace(schedule);
    return store.get(id)!;
  }

  // AC5 — the #1653 shape: N units merged, prod SHA behind → merged=N, live=0.
  test('AC5: N units merged with prod behind shows merged=N, live-verified=0', () => {
    const commits = Array.from({ length: 65 }, (_, i) => i.toString(16).padStart(40, '0'));
    seedMergedSchedule('lucy', commits);
    const rollup = store.getRollup('lucy')!;
    expect(rollup.merged).toBe(65);
    expect(rollup.liveVerified).toBe(0);
  });

  // AC3 — a passing smoke gate flips live-verified mechanically (single call, no bookkeeping).
  test('AC3: recordDeployVerification flips exactly the merged units the deployed SHA contains', async () => {
    const deployed = 'd'.repeat(40);
    const undeployed = 'e'.repeat(40);
    seedMergedSchedule('kookr', [deployed, undeployed]);
    expect(store.getRollup('kookr')!.liveVerified).toBe(0);

    // Smoke gate passed at a SHA that contains `deployed` but not `undeployed`.
    await store.recordDeployVerification('deadbeef'.repeat(5), (commit) => commit === deployed);

    const after = store.getRollup('kookr')!;
    expect(after.merged).toBe(2);
    expect(after.liveVerified).toBe(1);
  });

  test('AC3: a later deploy that covers the remaining unit flips it too', async () => {
    const c0 = 'a'.repeat(40);
    const c1 = 'b'.repeat(40);
    seedMergedSchedule('kookr', [c0, c1]);
    await store.recordDeployVerification('sha1'.repeat(10), (commit) => commit === c0);
    expect(store.getRollup('kookr')!.liveVerified).toBe(1);
    // A newer deploy now contains both.
    await store.recordDeployVerification('sha2'.repeat(10), () => true);
    expect(store.getRollup('kookr')!.liveVerified).toBe(2);
  });

  // AC4 — a failed smoke gate flips nothing: it simply never calls record, even
  // as newer units merge, so live-verified is frozen at the last PASSING deploy.
  test('AC4: a failed smoke gate leaves live-verified unchanged even as newer units merge', async () => {
    const c0 = 'a'.repeat(40);
    const schedule = seedMergedSchedule('kookr', [c0]);
    // First deploy passed and verified c0.
    await store.recordDeployVerification('sha1'.repeat(10), () => true);
    expect(store.getRollup('kookr')!.liveVerified).toBe(1);

    // A new unit merges, THEN a deploy attempt whose smoke gate FAILS. The
    // failed gate never calls recordDeployVerification, so c1 stays merged-only
    // and live-verified is unchanged from before the failed attempt.
    const c1 = 'b'.repeat(40);
    store.replace({ ...schedule, executionLedger: [mergedEntry('kookr', 0, c0), mergedEntry('kookr', 1, c1)] });

    const after = store.getRollup('kookr')!;
    expect(after.merged).toBe(2);
    expect(after.liveVerified).toBe(1); // frozen at the last passing deploy
  });

  test('a newly-merged unit after a verified deploy counts as merged, not yet live-verified', async () => {
    const c0 = 'a'.repeat(40);
    const schedule = seedMergedSchedule('kookr', [c0]);
    await store.recordDeployVerification('sha1'.repeat(10), () => true);
    expect(store.getRollup('kookr')!.liveVerified).toBe(1);

    // A new unit merges AFTER that deploy — its commit is not in the verified SHA.
    const c1 = 'b'.repeat(40);
    store.replace({ ...schedule, executionLedger: [mergedEntry('kookr', 0, c0), mergedEntry('kookr', 1, c1)] });
    const rollup = store.getRollup('kookr')!;
    expect(rollup.merged).toBe(2);
    expect(rollup.liveVerified).toBe(1); // c0 still live, c1 not yet
  });

  test('a converged deploy to one prod does not un-verify another prods already-live units', async () => {
    const cKookr = 'a'.repeat(40);
    const cLucy = 'b'.repeat(40);
    seedMergedSchedule('kookr', [cKookr]);
    seedMergedSchedule('lucy', [cLucy]);

    // kookr deploy: its SHA contains kookr's commit but not lucy's.
    await store.recordDeployVerification('kookrsha'.repeat(5), (commit) => commit === cKookr);
    expect(store.getRollup('kookr')!.liveVerified).toBe(1);
    expect(store.getRollup('lucy')!.liveVerified).toBe(0);

    // lucy deploy: its SHA contains lucy's commit but not kookr's. kookr's unit
    // must stay live — the two prods are independent.
    await store.recordDeployVerification('lucysha0'.repeat(5), (commit) => commit === cLucy);
    expect(store.getRollup('kookr')!.liveVerified).toBe(1);
    expect(store.getRollup('lucy')!.liveVerified).toBe(1);
  });

  test('live-verified survives persist -> reload (durable, no re-deploy needed)', async () => {
    const c0 = 'a'.repeat(40);
    const c1 = 'b'.repeat(40);
    seedMergedSchedule('kookr', [c0, c1]);
    await store.recordDeployVerification('sha1'.repeat(10), (commit) => commit === c0);
    await store.persist();

    const reloaded = new ScheduleStore(tempDir);
    await reloaded.load();
    const rollup = reloaded.getRollup('kookr')!;
    expect(rollup.merged).toBe(2);
    expect(rollup.liveVerified).toBe(1);
  });
});

describe('rollupsEqual', () => {
  const base: ScheduleRollup = {
    scheduleId: 's', fires: 2, outcomes: { completed: 2 }, measuredFires: 1, merged: 1, liveVerified: 0,
    costUsd: 0.5, tokens: 10, artifacts: 1, windowStart: 'a', windowEnd: 'b', updatedAt: 'x',
  };
  test('ignores updatedAt', () => {
    expect(rollupsEqual(base, { ...base, updatedAt: 'y' })).toBe(true);
  });
  test('detects an outcome-count divergence', () => {
    expect(rollupsEqual(base, { ...base, outcomes: { completed: 1, cancelled: 1 } })).toBe(false);
  });
  test('detects a cost divergence', () => {
    expect(rollupsEqual(base, { ...base, costUsd: 0.6 })).toBe(false);
  });
  test('detects a merged-count divergence', () => {
    expect(rollupsEqual(base, { ...base, merged: 2 })).toBe(false);
  });
  test('detects a live-verified divergence', () => {
    expect(rollupsEqual(base, { ...base, liveVerified: 1 })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Low-yield flag (issue #4187): >= 20 measured fires with merged + artifacts == 0.
// Built from real ledger rows through computeScheduleRollup, so the threshold is
// exercised against the same counts the API serves.
// ---------------------------------------------------------------------------
describe('assessScheduleYield (issue #4187)', () => {
  const NOW = '2026-11-18T00:00:00.000Z';
  function ledger(
    id: string,
    measured: number,
    opts: { unmeasured?: number; artifactsOn?: number; mergedOn?: number } = {},
  ): ScheduleExecutionLedgerEntry[] {
    const rows: ScheduleExecutionLedgerEntry[] = [];
    for (let i = 0; i < measured; i++) {
      const row = makeEntry(id, i, true, i === opts.artifactsOn ? 1 : 0);
      rows.push(i === opts.mergedOn ? { ...row, mergeCommit: `sha-${i}` } : row);
    }
    for (let i = 0; i < (opts.unmeasured ?? 0); i++) rows.push(makeEntry(id, measured + i, false, 0));
    return rows;
  }
  const assess = (rows: ScheduleExecutionLedgerEntry[]) =>
    assessScheduleYield(computeScheduleRollup({ id: 's', executionLedger: rows }, NOW));

  test('threshold is 20 measured fires', () => {
    expect(LOW_YIELD_MIN_MEASURED_FIRES).toBe(20);
  });

  test('19 measured fires with no output is not flagged', () => {
    expect(assess(ledger('s', 19)).lowYield).toBe(false);
  });

  test('20 measured fires with no output is flagged, with the counts', () => {
    expect(assess(ledger('s', 20))).toEqual({ scheduleId: 's', lowYield: true, fires: 20, merged: 0, artifacts: 0 });
  });

  test('20 measured fires with one merged PR is not flagged', () => {
    const verdict = assess(ledger('s', 20, { mergedOn: 7 }));
    expect(verdict.merged).toBe(1);
    expect(verdict.lowYield).toBe(false);
  });

  test('20 measured fires with one artifact is not flagged', () => {
    const verdict = assess(ledger('s', 20, { artifactsOn: 3 }));
    expect(verdict.artifacts).toBe(1);
    expect(verdict.lowYield).toBe(false);
  });

  test('unmeasured fires (skips, failed dispatches) do not count toward the threshold', () => {
    const verdict = assess(ledger('s', 19, { unmeasured: 100 }));
    expect(verdict.fires).toBe(19);
    expect(verdict.lowYield).toBe(false);
  });
});
