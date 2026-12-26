import { describe, expect, test } from 'vitest';
import { aSession, aTask } from '../__fixtures__/task-builders.js';
import type { Task } from '../tasks.js';
import type { TokenUsage } from '../usage-types.js';
import { spendWords, summarizeLucySpend, type LucySpendReport } from './spend.js';

const NOW = new Date('2026-06-20T12:00:00.000Z').getTime();
const HOUR = 3_600_000;

function usage(costUsd: number): TokenUsage {
  return { inputTokens: 100, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd } as TokenUsage;
}

function spendTask(id: string, hoursAgo: number, costUsd: number | null, extra: Partial<Task> = {}): Task {
  const createdAt = new Date(NOW - hoursAgo * HOUR);
  return aTask({
    id, cwd: '/repo', status: 'completed', createdAt, updatedAt: new Date(createdAt.getTime() + 600_000),
    sessions: [aSession({ tmuxSession: `s-${id}`, cwd: '/repo', createdAt })],
    ...(costUsd === null ? {} : { tokenUsage: usage(costUsd) }),
    ...extra,
  });
}

describe('summarizeLucySpend', () => {
  test('sums the tasks started in the window and compares with the span before', () => {
    const report = summarizeLucySpend([spendTask('a', 2, 10), spendTask('b', 5, 4.8), spendTask('old', 30, 18)], '24h', NOW);
    expect(report).toMatchObject({ spentUsd: 14.8, tasks: 2, costKnownTasks: 2, coverage: 1, priorUsd: 18 });
    expect(spendWords(report, '24 hours')).toBe('$14.80 from 2 tasks started in the 24 hours (-18% against the span before; cost known for 100% of them)');
  });

  test('a task exactly 24h old is in the window, not in the span before', () => {
    const report = summarizeLucySpend([spendTask('edge', 24, 3)], '24h', NOW);
    expect(report).toMatchObject({ spentUsd: 3, tasks: 1, priorUsd: null });
  });

  test('breaks the spend down by project and ranks the costliest tasks', () => {
    const report = summarizeLucySpend(
      [spendTask('a', 1, 1, { projectId: 'github.com/o/small' }), spendTask('b', 1, 9, { projectId: 'github.com/o/big' }), spendTask('c', 1, 2, { projectId: 'github.com/o/big' }), spendTask('d', 1, null)],
      '24h', NOW,
    );
    expect(report.byProject).toEqual([
      { project: 'o/big', usd: 11, tasks: 2, costKnownTasks: 2 },
      { project: 'o/small', usd: 1, tasks: 1, costKnownTasks: 1 },
      { project: 'no project', usd: 0, tasks: 1, costKnownTasks: 0 },
    ]);
    expect(report.top.map((t) => t.taskId)).toEqual(['b', 'c', 'a']);
    expect(report.coverage).toBe(0.75);
  });

  test('counts a long-running task started before the window apart, never in the window total', () => {
    const running = spendTask('long', 40, 50, { status: 'inProgress', updatedAt: new Date(NOW - 60_000) });
    const finishedEarlier = spendTask('done', 40, 7);
    const report = summarizeLucySpend([running, finishedEarlier, spendTask('new', 1, 2)], '24h', NOW);
    expect(report.spentUsd).toBe(2);
    expect(report.carriedOver).toEqual({ tasks: 1, lifetimeUsd: 50, costKnownTasks: 1 });
    expect(spendWords(report, '24 hours')).toContain('1 older task was also worked on in that time: its spend is not split by day');
  });

  test('uses the live usage of a task over its saved total', () => {
    const report = summarizeLucySpend([spendTask('a', 1, 1)], '24h', NOW, new Map([['a', usage(6)]]));
    expect(report.spentUsd).toBe(6);
  });

  test('a span before whose tasks reported no cost is not compared as a zero', () => {
    const report = summarizeLucySpend([spendTask('a', 2, 4), spendTask('old', 30, null)], '24h', NOW);
    expect(report.priorUsd).toBeNull();
    expect(spendWords(report, '24 hours')).not.toContain('span before');
  });

  test('counts costKnownTasks for mixed priced and unpriced projects and carried-over tasks', () => {
    const runningPriced = spendTask('old-priced', 40, 12, { status: 'inProgress', updatedAt: new Date(NOW - 60_000) });
    const runningUnpriced = spendTask('old-unpriced', 40, null, { status: 'inProgress', updatedAt: new Date(NOW - 60_000) });
    const report = summarizeLucySpend(
      [
        runningPriced,
        runningUnpriced,
        spendTask('p1', 1, 7, { projectId: 'github.com/o/mixed' }),
        spendTask('p2', 1, null, { projectId: 'github.com/o/mixed' }),
        spendTask('p3', 1, null, { projectId: 'github.com/o/unpriced' }),
      ],
      '24h', NOW,
    );
    expect(report.carriedOver).toEqual({ tasks: 2, lifetimeUsd: 12, costKnownTasks: 1 });
    expect(report.byProject).toEqual([
      { project: 'o/mixed', usd: 7, tasks: 2, costKnownTasks: 1 },
      { project: 'o/unpriced', usd: 0, tasks: 1, costKnownTasks: 0 },
    ]);
  });

  test('reports zero costKnownTasks when neither window nor carried-over tasks report a cost', () => {
    const runningUnpriced = spendTask('old-unpriced', 40, null, { status: 'inProgress', updatedAt: new Date(NOW - 60_000) });
    const report = summarizeLucySpend(
      [runningUnpriced, spendTask('u1', 1, null, { projectId: 'github.com/o/unpriced' })],
      '24h', NOW,
    );
    expect(report.costKnownTasks).toBe(0);
    expect(report.carriedOver).toEqual({ tasks: 1, lifetimeUsd: 0, costKnownTasks: 0 });
    expect(report.byProject).toEqual([{ project: 'o/unpriced', usd: 0, tasks: 1, costKnownTasks: 0 }]);
  });

  test('7d reads a week and compares with the week before', () => {
    const report = summarizeLucySpend([spendTask('a', 30, 5), spendTask('b', 200, 10)], '7d', NOW);
    expect(report).toMatchObject({ window: '7d', spentUsd: 5, tasks: 1, priorUsd: 10 });
  });

  test.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'treats non-finite costUsd (%s) as unknown across window, prior, carried-over, and project totals',
    (badCost) => {
      const report = summarizeLucySpend(
        [
          spendTask('win-bad', 1, badCost, { projectId: 'github.com/o/mix' }),
          spendTask('win-ok', 2, 4.5, { projectId: 'github.com/o/mix' }),
          spendTask('prior-bad', 30, badCost),
          // Started 60h ago so it is carried over without landing in the prior 24h span.
          spendTask('old-bad', 60, badCost, { status: 'inProgress', updatedAt: new Date(NOW - 60_000) }),
          spendTask('old-ok', 60, 12, { status: 'inProgress', updatedAt: new Date(NOW - 60_000) }),
        ],
        '24h',
        NOW,
      );
      expect(report.spentUsd).toBe(4.5);
      expect(Number.isFinite(report.spentUsd)).toBe(true);
      expect(report.tasks).toBe(2);
      expect(report.costKnownTasks).toBe(1);
      expect(report.coverage).toBe(0.5);
      expect(report.priorUsd).toBeNull();
      expect(report.carriedOver).toEqual({ tasks: 2, lifetimeUsd: 12, costKnownTasks: 1 });
      expect(report.byProject).toEqual([{ project: 'o/mix', usd: 4.5, tasks: 2, costKnownTasks: 1 }]);
      expect(report.top).toEqual([{ taskId: 'win-ok', usd: 4.5 }]);
    },
  );
});

describe('spendWords', () => {
  const base: LucySpendReport = { window: '24h', spentUsd: 0, tasks: 0, costKnownTasks: 0, coverage: null, priorUsd: null, carriedOver: { tasks: 0, lifetimeUsd: 0, costKnownTasks: 0 }, byProject: [], top: [] };

  test('no wiring gives no figure, so the board falls back', () => {
    expect(spendWords(null, '24 hours')).toBeNull();
    expect(spendWords(undefined, '24 hours')).toBeNull();
  });

  test('tasks started but none reported a cost is not a "$0.00"', () => {
    expect(spendWords({ ...base, tasks: 3 }, '24 hours')).toBeNull();
  });

  test('no task started is a real zero', () => {
    expect(spendWords(base, '24 hours')).toBe('$0.00, no task started in the 24 hours');
  });

  test('no task started still names the older tasks worked on in that time', () => {
    expect(spendWords({ ...base, carriedOver: { tasks: 1, lifetimeUsd: 40, costKnownTasks: 1 } }, '24 hours')).toBe(
      '$0.00, no task started in the 24 hours. 1 older task was also worked on in that time: its spend is not split by day and is not in this figure',
    );
    expect(spendWords({ ...base, carriedOver: { tasks: 2, lifetimeUsd: 40, costKnownTasks: 2 } }, '24 hours')).toBe(
      '$0.00, no task started in the 24 hours. 2 older tasks were also worked on in that time: their spend is not split by day and is not in this figure',
    );
  });

  test('a prior span with no spend, and a partial coverage, are stated', () => {
    expect(spendWords({ ...base, spentUsd: 3, tasks: 4, costKnownTasks: 3, coverage: 0.75, priorUsd: 0 }, '24 hours')).toBe(
      '$3.00 from 4 tasks started in the 24 hours (nothing was spent in the span before; cost known for 75% of them)',
    );
  });

  test('a rise carries a plus sign', () => {
    expect(spendWords({ ...base, spentUsd: 15, tasks: 1, costKnownTasks: 1, coverage: 1, priorUsd: 10 }, '24 hours')).toContain('+50% against');
  });
});
