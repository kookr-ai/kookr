import { describe, expect, test, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import {
  listPipelineStarvationHealth,
  loadInventPriorityClassHealth,
  loadPipelineStarvationState,
  savePipelineStarvationState,
  withPipelineStarvationStateMutation,
} from './pipeline-starvation-state.js';
import {
  effectiveStarvationScoutCooldownMs,
  PIPELINE_STARVATION_STATE_SCHEMA,
  STARVATION_ALERT_WINDOW_MS,
  STARVATION_SCOUT_COOLDOWN_FLOOR_MS,
  STARVATION_SCOUT_DEDUP_MS,
  type PipelineStarvationRepoState,
} from './pipeline-starvation.js';

const NOW = Date.parse('2026-07-30T08:15:00.000Z');

/** Build a persisted state with `n` recent blocked-empty timestamps. */
function stateWithEmpties(repo: string, n: number): PipelineStarvationRepoState {
  const blockedEmptyAt: string[] = [];
  const handledRunKeys: string[] = [];
  for (let i = 0; i < n; i++) {
    blockedEmptyAt.push(new Date(NOW - (i + 1) * 20 * 60 * 1000).toISOString());
    handledRunKeys.push(`e${i + 1}`);
  }
  return {
    schemaVersion: PIPELINE_STARVATION_STATE_SCHEMA,
    repo,
    blockedEmptyAt,
    handledRunKeys,
    updatedAt: new Date(NOW).toISOString(),
  };
}

describe('listPipelineStarvationHealth (#2171 effectiveScoutCooldownMs)', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'kookr-starv-state-test-'));
  });

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  test('projects the adaptive cooldown from the persisted drought depth', async () => {
    await savePipelineStarvationState(stateWithEmpties('jeanibarz/lucy', 6), { stateDir });
    await savePipelineStarvationState(stateWithEmpties('kookr-ai/kookr', 0), { stateDir });

    const health = await listPipelineStarvationHealth({ stateDir, nowMs: NOW });

    // consecutive=6 is the exact drought depth reported in #2171 → 30m floor.
    expect(health['jeanibarz/lucy']?.consecutiveBlockedEmpty).toBe(6);
    expect(health['jeanibarz/lucy']?.effectiveScoutCooldownMs)
      .toBe(STARVATION_SCOUT_COOLDOWN_FLOOR_MS);
    // A repo with no recent empties reports the full baseline window.
    expect(health['kookr-ai/kookr']?.consecutiveBlockedEmpty).toBe(0);
    expect(health['kookr-ai/kookr']?.effectiveScoutCooldownMs).toBe(STARVATION_SCOUT_DEDUP_MS);
    // Projection stays consistent with the pure evaluator's cooldown.
    expect(health['jeanibarz/lucy']?.effectiveScoutCooldownMs)
      .toBe(effectiveStarvationScoutCooldownMs(6));
  });

  test('excludes blocked-empty timestamps older than STARVATION_ALERT_WINDOW_MS from consecutiveBlockedEmpty', async () => {
    const staleOld = new Date(NOW - STARVATION_ALERT_WINDOW_MS - 60_000).toISOString();
    const staleBoundary = new Date(NOW - STARVATION_ALERT_WINDOW_MS - 1).toISOString();
    const exactBoundary = new Date(NOW - STARVATION_ALERT_WINDOW_MS).toISOString();
    const fresh = new Date(NOW - 30 * 60 * 1000).toISOString();

    await savePipelineStarvationState({
      schemaVersion: PIPELINE_STARVATION_STATE_SCHEMA,
      repo: 'owner/stale-only',
      blockedEmptyAt: [staleOld, staleBoundary],
      handledRunKeys: ['s1', 's2'],
      updatedAt: staleBoundary,
    }, { stateDir });
    await savePipelineStarvationState({
      schemaVersion: PIPELINE_STARVATION_STATE_SCHEMA,
      repo: 'owner/mixed',
      blockedEmptyAt: [staleOld, 'not-a-timestamp', exactBoundary, fresh],
      handledRunKeys: ['m1', 'm2', 'm3', 'm4'],
      updatedAt: fresh,
    }, { stateDir });

    const health = await listPipelineStarvationHealth({ stateDir, nowMs: NOW });

    expect(health['owner/stale-only']?.consecutiveBlockedEmpty).toBe(0);
    expect(health['owner/stale-only']?.effectiveScoutCooldownMs).toBe(STARVATION_SCOUT_DEDUP_MS);
    // Keep latest raw entry for diagnostic visibility even after the window closes.
    expect(health['owner/stale-only']?.lastBlockedEmptyAt).toBe(staleBoundary);

    expect(health['owner/mixed']?.consecutiveBlockedEmpty).toBe(2);
    expect(health['owner/mixed']?.effectiveScoutCooldownMs)
      .toBe(effectiveStarvationScoutCooldownMs(2));
    expect(health['owner/mixed']?.lastBlockedEmptyAt).toBe(fresh);
  });

  test('picks max valid ISO timestamp for lastBlockedEmptyAt and ignores V8 non-ISO junk', async () => {
    const older = new Date(NOW - 30 * 60 * 1000).toISOString();
    const newest = new Date(NOW - 5 * 60 * 1000).toISOString();
    const middle = new Date(NOW - 15 * 60 * 1000).toISOString();

    await savePipelineStarvationState({
      schemaVersion: PIPELINE_STARVATION_STATE_SCHEMA,
      repo: 'owner/unsorted',
      blockedEmptyAt: [older, newest, middle, 'bad-2', 'bad-2099', 'error 12'],
      handledRunKeys: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'],
      updatedAt: newest,
    }, { stateDir });
    await savePipelineStarvationState({
      schemaVersion: PIPELINE_STARVATION_STATE_SCHEMA,
      repo: 'owner/invalid-only',
      blockedEmptyAt: ['bad-2', 'bad-2099', 'error 12'],
      handledRunKeys: ['i1', 'i2', 'i3'],
      updatedAt: middle,
    }, { stateDir });

    const health = await listPipelineStarvationHealth({ stateDir, nowMs: NOW });

    expect(health['owner/unsorted']?.consecutiveBlockedEmpty).toBe(3);
    expect(health['owner/unsorted']?.lastBlockedEmptyAt).toBe(newest);
    expect(health['owner/invalid-only']?.consecutiveBlockedEmpty).toBe(0);
    expect(health['owner/invalid-only']?.lastBlockedEmptyAt).toBeNull();
  });

  test('empty state dir projects nothing', async () => {
    const health = await listPipelineStarvationHealth({ stateDir, nowMs: NOW });
    expect(Object.keys(health)).toHaveLength(0);
  });

  test('round-trips durable state through save/load', async () => {
    const state = stateWithEmpties('jeanibarz/lucy', 3);
    await savePipelineStarvationState(state, { stateDir });
    const loaded = await loadPipelineStarvationState('jeanibarz/lucy', { stateDir, nowMs: NOW });
    expect(loaded.blockedEmptyAt).toHaveLength(3);
    expect(loaded.handledRunKeys).toEqual(state.handledRunKeys);
  });
});

describe('pipeline starvation mutation ownership (#3194)', () => {
  let stateDir: string;

  beforeEach(async () => {
    stateDir = await mkdtemp(join(tmpdir(), 'kookr-starv-mutations-'));
  });

  afterEach(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });

  test('queues matching ledger paths while other repositories and directories advance', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const order: string[] = [];
    const first = withPipelineStarvationStateMutation('Owner/Repo', async () => {
      entered.resolve();
      await release.promise;
      order.push('first');
    }, { stateDir });
    await entered.promise;
    const second = withPipelineStarvationStateMutation('owner/repo', async () => {
      order.push('second');
    }, { stateDir: relative(process.cwd(), stateDir) });
    const third = withPipelineStarvationStateMutation('owner/repo', async () => {
      order.push('third');
    }, { stateDir });

    try {
      await withPipelineStarvationStateMutation('owner/other', async () => {
        order.push('other repo');
      }, { stateDir });
      await withPipelineStarvationStateMutation('owner/repo', async () => {
        order.push('other directory');
      }, { stateDir: join(stateDir, 'isolated') });
      expect(order).toEqual(['other repo', 'other directory']);
    } finally {
      release.resolve();
      await Promise.all([first, second, third]);
    }
    expect(order).toEqual(['other repo', 'other directory', 'first', 'second', 'third']);
  });

  test('a rejected mutation releases queued and subsequent operations', async () => {
    const failure = new Error('storage unavailable');
    const first = withPipelineStarvationStateMutation('owner/repo', async () => {
      throw failure;
    }, { stateDir });
    const second = withPipelineStarvationStateMutation('owner/repo', async () => {
      await savePipelineStarvationState(stateWithEmpties('owner/repo', 2), { stateDir });
      return 'saved';
    }, { stateDir });
    await expect(first).rejects.toBe(failure);
    await expect(second).resolves.toBe('saved');
    await expect(withPipelineStarvationStateMutation('owner/repo', async () => {
      return (await loadPipelineStarvationState('owner/repo', { stateDir })).handledRunKeys;
    }, { stateDir })).resolves.toEqual(['e1', 'e2']);
  });
});

describe('loadInventPriorityClassHealth (#2358)', () => {
  let kookrDir: string;

  beforeEach(async () => {
    kookrDir = await mkdtemp(join(tmpdir(), 'kookr-invent-health-'));
    await mkdir(join(kookrDir, 'playbook-state', 'queue-feeder'), { recursive: true });
  });

  afterEach(async () => {
    await rm(kookrDir, { recursive: true, force: true });
  });

  test('rolls product vs micro invent classes from the queue-feeder ledger', async () => {
    const ledger = join(kookrDir, 'playbook-state', 'queue-feeder', 'decisions.jsonl');
    const lines = [
      {
        ts: new Date(NOW - 60_000).toISOString(),
        action: 'invent-product-wave',
        inventPriorityClass: 'product',
        leafCount: 0,
      },
      {
        ts: new Date(NOW - 30_000).toISOString(),
        action: 'emit-secondary',
        inventPriorityClass: 'micro',
        leafCount: 2,
      },
      {
        ts: new Date(NOW - 10_000).toISOString(),
        action: 'shred',
        inventPriorityClass: 'product',
        productMetricBlocking: true,
        leafCount: 3,
      },
      // Outside window
      {
        ts: new Date(NOW - 48 * 3_600_000).toISOString(),
        action: 'emit-secondary',
        inventPriorityClass: 'micro',
        leafCount: 5,
      },
    ];
    await writeFile(ledger, lines.map((r) => JSON.stringify(r)).join('\n') + '\n');

    const health = await loadInventPriorityClassHealth({
      kookrDir,
      nowMs: NOW,
      windowHours: 24,
    });
    expect(health.product).toBe(1 + 3); // invent wave counts as 1 + shred leafCount 3
    expect(health.micro).toBe(2);
    expect(health.other).toBe(0);
    expect(health.windowHours).toBe(24);
  });

  test('missing ledger returns zeros', async () => {
    const health = await loadInventPriorityClassHealth({
      kookrDir,
      nowMs: NOW,
    });
    expect(health).toEqual({ product: 0, micro: 0, other: 0, windowHours: 24 });
  });

  test('surfaces filesystem failures to the background publisher', async () => {
    const ledger = join(kookrDir, 'playbook-state', 'queue-feeder', 'decisions.jsonl');
    await mkdir(ledger);

    await expect(loadInventPriorityClassHealth({ kookrDir, nowMs: NOW }))
      .rejects.toMatchObject({ code: 'EISDIR' });
  });
});
