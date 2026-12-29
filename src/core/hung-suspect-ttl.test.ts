import { describe, it, expect, vi } from 'vitest';
import {
  listExpiredHungSuspectTasks,
  selectExpiredHungSuspectTasks,
  DEFAULT_HUNG_SUSPECT_TTL_MS,
  MAX_HUNG_SUSPECT_TTL_MS,
  emptyHungSuspectReclaimSkipCounts,
} from './hung-suspect-ttl.js';
import type { HungTaskLivenessEvidence } from './hung-task-reaper.js';
import type { Task } from './task-read-model.js';

const NOW = new Date('2026-08-03T12:00:00Z');
const TTL_MS = 25 * 60_000;

function hungTask(overrides: Partial<Task> = {}): Task {
  return {
    id: overrides.id ?? `task-${Math.random().toString(36).slice(2)}`,
    prompt: 'do work',
    cwd: '/tmp',
    agentType: 'claude-code',
    status: 'inProgress',
    sessions: [],
    createdAt: new Date(NOW.getTime() - 60 * 60_000),
    updatedAt: NOW,
    ...overrides,
  } as Task;
}

function silentFor(ms: number): HungTaskLivenessEvidence {
  const last = NOW.getTime() - ms;
  return {
    lastHookEventAt: last,
    lastPaneChangeAt: last - 1_000,
    lastTokenActivityAt: last - 2_000,
  };
}

const alwaysHung = () => true;
const neverHung = () => false;

describe('listExpiredHungSuspectTasks (issue #1935)', () => {
  it('selects a hungSuspect task silent past the TTL with no PR hold', () => {
    const stale = hungTask({ id: 'stale' });
    const expired = listExpiredHungSuspectTasks([stale], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      isHoldingOpenPr: () => false,
    });
    expect(expired.map((e) => e.task.id)).toEqual(['stale']);
    expect(expired[0].silentForMs).toBe(TTL_MS + 60_000);
  });

  it('exempts an aged hungSuspect task that holds an open PR', () => {
    const stranded = hungTask({ id: 'stranded-pr' });
    const expired = listExpiredHungSuspectTasks([stranded], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      isHoldingOpenPr: () => true,
    });
    expect(expired).toEqual([]);
  });

  it('does not select a hungSuspect task younger than the TTL', () => {
    const fresh = hungTask({ id: 'fresh' });
    const expired = listExpiredHungSuspectTasks([fresh], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS - 60_000),
      isHoldingOpenPr: () => false,
    });
    expect(expired).toEqual([]);
  });

  it('does not select a task that is not classified hungSuspect', () => {
    const working = hungTask({ id: 'working' });
    const expired = listExpiredHungSuspectTasks([working], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: neverHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      isHoldingOpenPr: () => false,
    });
    expect(expired).toEqual([]);
  });

  it('reclaims past-TTL needs_input when silence + hungSuspect (issue #2072 stale human-gate)', () => {
    // stuckReason already surfaces long-silent needs_input as hung_suspect
    // (hung wins over waiting_on_input). Permanent exempt left reclaimAttempted=0
    // while hungSuspect>0; past-TTL silence is the reclaim invariant.
    const waiting = hungTask({ id: 'waiting' });
    const expired = listExpiredHungSuspectTasks([waiting], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      getQueuedAnomalyType: () => 'needs_input',
      isHoldingOpenPr: () => false,
    });
    expect(expired.map((e) => e.task.id)).toEqual(['waiting']);
  });

  it('reclaims past-TTL permission_blocked when silence + hungSuspect (issue #2072)', () => {
    const blocked = hungTask({ id: 'blocked' });
    const expired = listExpiredHungSuspectTasks([blocked], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      getQueuedAnomalyType: () => 'permission_blocked',
      isHoldingOpenPr: () => false,
    });
    expect(expired.map((e) => e.task.id)).toEqual(['blocked']);
  });

  it('still under-TTL skips needs_input (no reclaim before silence age)', () => {
    const waiting = hungTask({ id: 'waiting-young' });
    const expired = listExpiredHungSuspectTasks([waiting], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS - 60_000),
      getQueuedAnomalyType: () => 'needs_input',
      isHoldingOpenPr: () => false,
    });
    expect(expired).toEqual([]);
  });

  it('does not reclaim provider_paused tasks (#1667 hold-for-resume)', () => {
    const paused = hungTask({ id: 'paused' });
    const expired = listExpiredHungSuspectTasks([paused], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      isProviderPaused: () => true,
      isHoldingOpenPr: () => false,
    });
    expect(expired).toEqual([]);
  });

  it('reclaims when queued anomaly is stale_agent (true silent death)', () => {
    const stale = hungTask({ id: 'stale-agent' });
    const expired = listExpiredHungSuspectTasks([stale], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      getQueuedAnomalyType: () => 'stale_agent',
      isHoldingOpenPr: () => false,
    });
    expect(expired.map((e) => e.task.id)).toEqual(['stale-agent']);
  });

  it('does not select finishedAwaitingAck (completion_ready) — that path has its own reclaim', () => {
    const faa = hungTask({
      id: 'faa',
      pendingSignal: {
        kind: 'completion_ready',
        raisedAt: new Date(NOW.getTime() - 10 * TTL_MS).toISOString(),
      },
    });
    const expired = listExpiredHungSuspectTasks([faa], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      isHoldingOpenPr: () => false,
    });
    expect(expired).toEqual([]);
  });

  it('exempts every candidate when isHoldingOpenPr is not wired (fail-safe)', () => {
    const stale = hungTask({ id: 'no-predicate' });
    const expired = listExpiredHungSuspectTasks([stale], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
    });
    expect(expired).toEqual([]);
  });

  it('exempts when PR-hold status is unknown (undefined)', () => {
    const stale = hungTask({ id: 'unknown-pr' });
    const expired = listExpiredHungSuspectTasks([stale], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      isHoldingOpenPr: () => undefined,
    });
    expect(expired).toEqual([]);
  });

  it('skips a task with no liveness evidence (never invent silence-since-epoch)', () => {
    const noState = hungTask({ id: 'no-liveness' });
    const expired = listExpiredHungSuspectTasks([noState], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => undefined,
      isHoldingOpenPr: () => false,
    });
    expect(expired).toEqual([]);
  });

  it('skips all-zero liveness timestamps', () => {
    const zeros = hungTask({ id: 'zeros' });
    const expired = listExpiredHungSuspectTasks([zeros], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => ({ lastHookEventAt: 0, lastPaneChangeAt: 0, lastTokenActivityAt: 0 }),
      isHoldingOpenPr: () => false,
    });
    expect(expired).toEqual([]);
  });

  it('ignores statuses other than inProgress', () => {
    const completed = hungTask({ id: 'completed', status: 'completed' });
    const cancelled = hungTask({ id: 'cancelled', status: 'cancelled' });
    const expired = listExpiredHungSuspectTasks([completed, cancelled], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      isHoldingOpenPr: () => false,
    });
    expect(expired).toEqual([]);
  });

  it('boundary: exactly at the TTL reclaims (inclusive)', () => {
    const boundary = hungTask({ id: 'boundary' });
    const justUnder = hungTask({ id: 'under' });
    const liveness = new Map<string, HungTaskLivenessEvidence>([
      ['boundary', silentFor(TTL_MS)],
      ['under', silentFor(TTL_MS - 1)],
    ]);
    const expired = listExpiredHungSuspectTasks([boundary, justUnder], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: (t) => liveness.get(t.id),
      isHoldingOpenPr: () => false,
    });
    expect(expired.map((e) => e.task.id)).toEqual(['boundary']);
  });

  it('returns longest-silent first (oldest-first by silence age)', () => {
    const older = hungTask({ id: 'older' });
    const newer = hungTask({ id: 'newer' });
    const liveness = new Map<string, HungTaskLivenessEvidence>([
      ['older', silentFor(3 * TTL_MS)],
      ['newer', silentFor(2 * TTL_MS)],
    ]);
    const expired = listExpiredHungSuspectTasks([newer, older], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: (t) => liveness.get(t.id),
      isHoldingOpenPr: () => false,
    });
    expect(expired.map((e) => e.task.id)).toEqual(['older', 'newer']);
  });

  it('with 7 synthetic hungSuspect fixtures, selects all past TTL', () => {
    const tasks = Array.from({ length: 7 }, (_, i) => hungTask({ id: `h${i}` }));
    const expired = listExpiredHungSuspectTasks(tasks, {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 5_000),
      isHoldingOpenPr: () => false,
    });
    expect(expired).toHaveLength(7);
    expect(expired.map((e) => e.task.id).sort()).toEqual(
      Array.from({ length: 7 }, (_, i) => `h${i}`).sort(),
    );
  });

  it('defaults the TTL to 25 minutes, hard-capped constant at 60 minutes', () => {
    expect(DEFAULT_HUNG_SUSPECT_TTL_MS).toBe(25 * 60_000);
    expect(MAX_HUNG_SUSPECT_TTL_MS).toBe(60 * 60_000);
    const justUnderDefault = hungTask({ id: 'under-default' });
    const overDefault = hungTask({ id: 'over-default' });
    const liveness = new Map<string, HungTaskLivenessEvidence>([
      ['under-default', silentFor(DEFAULT_HUNG_SUSPECT_TTL_MS - 1)],
      ['over-default', silentFor(DEFAULT_HUNG_SUSPECT_TTL_MS)],
    ]);
    const expired = listExpiredHungSuspectTasks([justUnderDefault, overDefault], {
      now: NOW,
      isHungSuspect: alwaysHung,
      getLiveness: (t) => liveness.get(t.id),
      isHoldingOpenPr: () => false,
    });
    expect(expired.map((e) => e.task.id)).toEqual(['over-default']);
  });
});

describe('selectExpiredHungSuspectTasks skip-reason breakdown (issue #2045)', () => {
  it('counts skipped_under_ttl for a hungSuspect younger than the TTL', () => {
    const fresh = hungTask({ id: 'fresh' });
    const sel = selectExpiredHungSuspectTasks([fresh], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS - 60_000),
      isHoldingOpenPr: () => false,
    });
    expect(sel.expired).toEqual([]);
    expect(sel.candidatesConsidered).toBe(1);
    expect(sel.skips).toEqual({
      ...emptyHungSuspectReclaimSkipCounts(),
      skipped_under_ttl: 1,
    });
  });

  it('counts skipped_no_liveness when watchdog state is missing', () => {
    const noState = hungTask({ id: 'no-liveness' });
    const sel = selectExpiredHungSuspectTasks([noState], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => undefined,
      isHoldingOpenPr: () => false,
    });
    expect(sel.expired).toEqual([]);
    expect(sel.skips.skipped_no_liveness).toBe(1);
  });

  it('counts skipped_no_liveness for all-zero liveness timestamps', () => {
    const zeros = hungTask({ id: 'zeros' });
    const sel = selectExpiredHungSuspectTasks([zeros], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => ({ lastHookEventAt: 0, lastPaneChangeAt: 0, lastTokenActivityAt: 0 }),
      isHoldingOpenPr: () => false,
    });
    expect(sel.skips.skipped_no_liveness).toBe(1);
  });

  it('issue #2228: splits open-PR fail-safe into confirmed vs unknown (tri-state)', () => {
    const stranded = hungTask({ id: 'stranded' });
    const unknown = hungTask({ id: 'unknown' });
    const unwired = hungTask({ id: 'unwired' });

    const holdTrue = selectExpiredHungSuspectTasks([stranded], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      isHoldingOpenPr: () => true,
    });
    expect(holdTrue.skips.skipped_open_pr_confirmed).toBe(1);
    expect(holdTrue.skips.skipped_open_pr_unknown).toBe(0);
    expect(holdTrue.outcomes[0]?.outcome).toBe('skipped_open_pr_confirmed');

    const holdUnknown = selectExpiredHungSuspectTasks([unknown], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      isHoldingOpenPr: () => undefined,
    });
    expect(holdUnknown.skips.skipped_open_pr_unknown).toBe(1);
    expect(holdUnknown.skips.skipped_open_pr_confirmed).toBe(0);
    expect(holdUnknown.outcomes[0]?.outcome).toBe('skipped_open_pr_unknown');

    const noPredicate = selectExpiredHungSuspectTasks([unwired], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
    });
    expect(noPredicate.skips.skipped_open_pr_unknown).toBe(1);
    expect(noPredicate.skips.skipped_open_pr_confirmed).toBe(0);
    expect(noPredicate.outcomes[0]?.outcome).toBe('skipped_open_pr_unknown');
  });

  it('issue #2072: past-TTL needs_input/permission_blocked select (not skipped_exempt_anomaly)', () => {
    const waiting = hungTask({ id: 'waiting' });
    const blocked = hungTask({ id: 'blocked' });
    const sel = selectExpiredHungSuspectTasks([waiting, blocked], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      getQueuedAnomalyType: (t) => (t.id === 'waiting' ? 'needs_input' : 'permission_blocked'),
      isHoldingOpenPr: () => false,
    });
    expect(sel.expired.map((e) => e.task.id).sort()).toEqual(['blocked', 'waiting']);
    expect(sel.skips.skipped_exempt_anomaly).toBe(0);
    expect(sel.outcomes.filter((o) => o.outcome === 'selected')).toHaveLength(2);
  });

  it('counts skipped_provider_paused for billing/quota hold', () => {
    const paused = hungTask({ id: 'paused' });
    const sel = selectExpiredHungSuspectTasks([paused], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      isProviderPaused: () => true,
      isHoldingOpenPr: () => false,
    });
    expect(sel.skips.skipped_provider_paused).toBe(1);
  });

  it('does not count non-hungSuspect / non-inProgress tasks as candidates', () => {
    const working = hungTask({ id: 'working' });
    const completed = hungTask({ id: 'done', status: 'completed' });
    const sel = selectExpiredHungSuspectTasks([working, completed], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: (t) => t.id === 'working' ? false : true,
      getLiveness: () => silentFor(TTL_MS + 60_000),
      isHoldingOpenPr: () => false,
    });
    expect(sel.candidatesConsidered).toBe(0);
    expect(sel.skips).toEqual(emptyHungSuspectReclaimSkipCounts());
  });

  it('mixed pass: past-TTL needs_input selects; other primary skips remain', () => {
    const reclaimable = hungTask({ id: 'reclaim' });
    const under = hungTask({ id: 'under' });
    const noLiv = hungTask({ id: 'noliv' });
    const prHold = hungTask({ id: 'pr' });
    const needsIn = hungTask({ id: 'needs' });
    const paused = hungTask({ id: 'paused' });

    const liveness = new Map<string, HungTaskLivenessEvidence | undefined>([
      ['reclaim', silentFor(TTL_MS + 10_000)],
      ['under', silentFor(TTL_MS - 10_000)],
      ['noliv', undefined],
      ['pr', silentFor(TTL_MS + 10_000)],
      ['needs', silentFor(TTL_MS + 10_000)],
      ['paused', silentFor(TTL_MS + 10_000)],
    ]);

    const sel = selectExpiredHungSuspectTasks(
      [reclaimable, under, noLiv, prHold, needsIn, paused],
      {
        now: NOW,
        ttlMs: TTL_MS,
        isHungSuspect: alwaysHung,
        getLiveness: (t) => liveness.get(t.id),
        getQueuedAnomalyType: (t) => (t.id === 'needs' ? 'needs_input' : null),
        isProviderPaused: (t) => t.id === 'paused',
        isHoldingOpenPr: (t) => (t.id === 'pr' ? true : false),
      },
    );

    expect(sel.candidatesConsidered).toBe(6);
    // #2072: needs_input past TTL is selected alongside the clean reclaimable.
    expect(sel.expired.map((e) => e.task.id).sort()).toEqual(['needs', 'reclaim']);
    expect(sel.skips).toEqual({
      skipped_no_liveness: 1,
      skipped_open_pr_confirmed: 1,
      skipped_open_pr_unknown: 0,
      skipped_under_ttl: 1,
      skipped_exempt_anomaly: 0,
      skipped_provider_paused: 1,
      skipped_supervision_wake_scheduled: 0,
      skipped_long_running_job: 0,
      skipped_completion_held: 0,
    });
    // Task-id outcomes cover every candidate (issue #2072 audit).
    expect(sel.outcomes).toHaveLength(6);
    expect(sel.outcomes.find((o) => o.taskId === 'pr')?.outcome).toBe('skipped_open_pr_confirmed');
    expect(sel.outcomes.find((o) => o.taskId === 'paused')?.outcome).toBe('skipped_provider_paused');
    expect(sel.outcomes.find((o) => o.taskId === 'needs')?.outcome).toBe('selected');
  });

  it('issue #2072: non-exempt hungSuspect → selected with task-id outcome (reclaimAttempted path)', () => {
    const nonExempt = hungTask({ id: 'non-exempt-l1' });
    const sel = selectExpiredHungSuspectTasks([nonExempt], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => silentFor(TTL_MS + 5_000),
      getQueuedAnomalyType: () => 'stale_agent',
      isHoldingOpenPr: () => false,
    });
    expect(sel.expired).toHaveLength(1);
    expect(sel.outcomes).toEqual([
      expect.objectContaining({
        taskId: 'non-exempt-l1',
        outcome: 'selected',
      }),
    ]);
    expect(sel.skips).toEqual(emptyHungSuspectReclaimSkipCounts());
  });

  it('post-redeploy pane seed at registration → skipped_under_ttl until full TTL (reclaim safety)', () => {
    // After restart, registerAgent restores lastEventAt but leaves
    // lastPaneChangeAt at registration time so max(hook,pane,token) does not
    // invent pre-restart pane silence for long-tool agents (#2045 review).
    const stale = hungTask({ id: 'pre-restart-silent' });
    const lastHookAt = NOW.getTime() - (TTL_MS + 5 * 60_000);
    const registeredAt = NOW.getTime() - 60_000; // 1m since restart
    const sel = selectExpiredHungSuspectTasks([stale], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => ({
        lastHookEventAt: lastHookAt,
        lastPaneChangeAt: registeredAt,
        lastTokenActivityAt: 0,
      }),
      isHoldingOpenPr: () => false,
    });
    expect(sel.expired).toEqual([]);
    expect(sel.skips.skipped_under_ttl).toBe(1);

    // After a full TTL of multi-channel silence post-restart, reclaim selects.
    const pastTtl = selectExpiredHungSuspectTasks([stale], {
      now: NOW,
      ttlMs: TTL_MS,
      isHungSuspect: alwaysHung,
      getLiveness: () => ({
        lastHookEventAt: lastHookAt,
        lastPaneChangeAt: NOW.getTime() - TTL_MS,
        lastTokenActivityAt: 0,
      }),
      isHoldingOpenPr: () => false,
    });
    expect(pastTtl.expired).toHaveLength(1);
  });
});

describe('selectExpiredHungSuspectTasks supervisor-wake exemption (issue #4162)', () => {
  const base = {
    now: NOW,
    ttlMs: TTL_MS,
    isHungSuspect: alwaysHung,
    getLiveness: () => silentFor(TTL_MS + 60_000),
    isHoldingOpenPr: () => false as const,
  };

  it('skips a past-TTL task the predicate reports as waiting on a scheduled wake', () => {
    const supervisor = hungTask({ id: 'supervisor' });
    const sel = selectExpiredHungSuspectTasks([supervisor], {
      ...base,
      isAwaitingScheduledWake: () => true,
    });
    expect(sel.expired).toEqual([]);
    expect(sel.skips).toEqual({ ...emptyHungSuspectReclaimSkipCounts(), skipped_supervision_wake_scheduled: 1 });
    expect(sel.outcomes).toEqual([
      { taskId: 'supervisor', outcome: 'skipped_supervision_wake_scheduled', silentForMs: TTL_MS + 60_000 },
    ]);
  });

  it('only a definite true exempts: false, undefined and an omitted predicate all select', () => {
    for (const isAwaitingScheduledWake of [() => false, () => undefined, undefined]) {
      const task = hungTask({ id: 'idle' });
      const sel = selectExpiredHungSuspectTasks([task], { ...base, isAwaitingScheduledWake });
      expect(sel.expired.map((e) => e.task.id)).toEqual(['idle']);
    }
  });

  it('is only consulted past the TTL, so under-TTL silence is still counted as under-TTL', () => {
    const exempt = vi.fn(() => true);
    const sel = selectExpiredHungSuspectTasks([hungTask({ id: 'young' })], {
      ...base,
      getLiveness: () => silentFor(TTL_MS - 60_000),
      isAwaitingScheduledWake: exempt,
    });
    expect(sel.skips.skipped_under_ttl).toBe(1);
    expect(exempt).not.toHaveBeenCalled();
  });

  it('exempts only the supervisor; other past-TTL tasks in the same pass are still selected', () => {
    const sel = selectExpiredHungSuspectTasks(
      [hungTask({ id: 'supervisor' }), hungTask({ id: 'worker' })],
      { ...base, isAwaitingScheduledWake: (task) => task.id === 'supervisor' },
    );
    expect(sel.expired.map((e) => e.task.id)).toEqual(['worker']);
  });
});

describe('selectExpiredHungSuspectTasks long-running-job hold (issue #4237)', () => {
  const HOUR = 60 * 60_000;
  const base = {
    now: NOW,
    ttlMs: TTL_MS,
    isHungSuspect: alwaysHung,
    getLiveness: () => silentFor(TTL_MS + 60_000),
    isHoldingOpenPr: () => false as const,
  };
  const oldJob = { pid: 77, command: 'python train.py', ageMs: 2 * HOUR, holdsGpu: false };

  it('skips a past-TTL task that owns a job older than 10 minutes', () => {
    const sel = selectExpiredHungSuspectTasks([hungTask({ id: 'trainer' })], {
      ...base,
      getSessionJobs: () => [oldJob],
    });
    expect(sel.expired).toEqual([]);
    expect(sel.skips).toEqual({ ...emptyHungSuspectReclaimSkipCounts(), skipped_long_running_job: 1 });
    expect(sel.outcomes).toEqual([
      { taskId: 'trainer', outcome: 'skipped_long_running_job', silentForMs: TTL_MS + 60_000, jobPid: 77 },
    ]);
  });

  it('selects when the only job is young, when there are none, and once the cap is reached', () => {
    const young = { ...oldJob, ageMs: 60_000 };
    for (const [jobs, getLiveness, capMs] of [
      [[young], base.getLiveness, undefined],
      [[], base.getLiveness, undefined],
      [undefined, base.getLiveness, undefined],
      [[oldJob], () => silentFor(3 * HOUR), 3 * HOUR],
    ] as const) {
      const sel = selectExpiredHungSuspectTasks([hungTask({ id: 't' })], {
        ...base,
        getLiveness,
        getSessionJobs: () => jobs,
        longRunningJobCapMs: capMs,
      });
      expect(sel.expired.map((e) => e.task.id)).toEqual(['t']);
    }
  });

  it('is only consulted past the TTL', () => {
    const getSessionJobs = vi.fn(() => [oldJob]);
    const sel = selectExpiredHungSuspectTasks([hungTask({ id: 'young' })], {
      ...base,
      getLiveness: () => silentFor(TTL_MS - 60_000),
      getSessionJobs,
    });
    expect(sel.skips.skipped_under_ttl).toBe(1);
    expect(getSessionJobs).not.toHaveBeenCalled();
  });
});
