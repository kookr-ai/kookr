import { describe, expect, test } from 'vitest';
import type { AgentState, GitHubPRState } from '../../../shared/protocol.js';
import {
  classifyAgeBucket,
  computeFreshnessCue,
  groupByAgeBucket,
  isEditableKeyboardTarget,
  isMergedTask,
  toggleMultiSelectId,
} from './finished-buckets.js';

const NOW = Date.parse('2026-12-30T02:00:00.000Z');

function makeAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId: 'agent-1',
    taskId: 'task-1',
    events: [],
    anomaly: null,
    taskStatus: 'completed',
    ...overrides,
  } as AgentState;
}

function makePr(overrides: Partial<GitHubPRState> = {}): GitHubPRState {
  return {
    ref: {
      type: 'pr',
      owner: 'kookr-ai',
      repo: 'kookr',
      number: 1575,
      url: 'https://github.com/kookr-ai/kookr/pull/1575',
      detectedAt: new Date(NOW),
      detectedFrom: 'branch',
      taskId: 'task-1',
    },
    title: 'Fix five recent repo bugs',
    status: 'open',
    mergeable: 'MERGEABLE',
    author: 'dev',
    branch: 'fix/bugs',
    baseBranch: 'main',
    reviewDecision: null,
    reviewers: [],
    unresolvedThreads: [],
    totalComments: 0,
    checks: [],
    lastFetchedAt: new Date(NOW),
    ...overrides,
  };
}

describe('classifyAgeBucket', () => {
  test('classifies < 15 minutes, last hour, today (< 24h), and older', () => {
    expect(classifyAgeBucket('2026-12-30T01:55:00.000Z', NOW)).toBe('recent-15m');
    expect(classifyAgeBucket('2026-12-30T01:45:01.000Z', NOW)).toBe('recent-15m');
    expect(classifyAgeBucket('2026-12-30T01:45:00.000Z', NOW)).toBe('recent-1h');
    expect(classifyAgeBucket('2026-12-30T01:00:01.000Z', NOW)).toBe('recent-1h');
    expect(classifyAgeBucket('2026-12-30T01:00:00.000Z', NOW)).toBe('today');
    expect(classifyAgeBucket('2026-12-29T20:00:00.000Z', NOW)).toBe('today');
    expect(classifyAgeBucket('2026-12-29T02:00:00.000Z', NOW)).toBe('older');
    expect(classifyAgeBucket('2026-12-28T00:00:00.000Z', NOW)).toBe('older');
  });

  test('falls back to older when timestamp is missing or unparseable', () => {
    expect(classifyAgeBucket(undefined, NOW)).toBe('older');
    expect(classifyAgeBucket('not-a-date', NOW)).toBe('older');
  });
});

describe('groupByAgeBucket', () => {
  test('groups in canonical order, omits empty buckets, and preserves relative order', () => {
    const items = [
      { id: 'old-1', finishedAt: '2026-12-27T00:00:00.000Z' },
      { id: 'r1', finishedAt: '2026-12-30T01:58:00.000Z' },
      { id: 't1', finishedAt: '2026-12-29T23:40:00.000Z' },
      { id: 'r2', finishedAt: '2026-12-30T01:50:00.000Z' },
      { id: 't2', finishedAt: '2026-12-29T20:42:00.000Z' },
    ];
    const grouped = groupByAgeBucket(items, NOW);
    expect(grouped.map((g) => g.id)).toEqual(['recent-15m', 'today', 'older']);
    expect(grouped.map((g) => g.heading)).toEqual(['< 15 MINUTES', 'TODAY', 'OLDER']);
    expect(grouped[0]!.items.map((x) => x.id)).toEqual(['r1', 'r2']);
    expect(grouped[1]!.items.map((x) => x.id)).toEqual(['t1', 't2']);
    expect(grouped[2]!.items.map((x) => x.id)).toEqual(['old-1']);
  });
});

describe('computeFreshnessCue', () => {
  test('returns null for missing or invalid ISO timestamps', () => {
    expect(computeFreshnessCue(undefined, NOW)).toBeNull();
    expect(computeFreshnessCue('bad', NOW)).toBeNull();
  });

  test('marks fresh timestamps under 2 minutes as non-stale', () => {
    expect(computeFreshnessCue('2026-12-30T01:59:30.000Z', NOW)).toEqual({
      label: 'fresh · <1m',
      srLabel: 'Updated less than 1 minute ago',
      stale: false,
    });
    expect(computeFreshnessCue('2026-12-30T01:58:40.000Z', NOW)).toEqual({
      label: 'fresh · 1m',
      srLabel: 'Updated 1 minute ago',
      stale: false,
    });
  });

  test('produces stale · Nm cue with descriptive screen-reader label at >= 2m', () => {
    expect(computeFreshnessCue('2026-12-30T01:57:00.000Z', NOW)).toEqual({
      label: 'stale · 3m',
      srLabel: 'Stale: last updated 3 minutes ago',
      stale: true,
    });
    expect(computeFreshnessCue('2026-12-29T23:45:00.000Z', NOW)).toEqual({
      label: 'stale · 2h 15m',
      srLabel: 'Stale: last updated 2 hours 15 minutes ago',
      stale: true,
    });
    expect(computeFreshnessCue('2026-12-28T02:00:00.000Z', NOW)).toEqual({
      label: 'stale · 2d',
      srLabel: 'Stale: last updated 2 days ago',
      stale: true,
    });
  });
});

describe('isMergedTask', () => {
  test('detects merged PR status, staging/on-main delivery, delivered_then_hung, and mergeCommit', () => {
    expect(isMergedTask(makeAgent(), undefined)).toBe(false);
    expect(isMergedTask(makeAgent(), { prs: [makePr({ status: 'open' })] })).toBe(false);
    expect(isMergedTask(makeAgent(), { prs: [makePr({ status: 'closed' })] })).toBe(false);
    expect(isMergedTask(makeAgent(), { prs: [makePr({ status: 'merged' })] })).toBe(true);
    expect(
      isMergedTask(makeAgent(), {
        prs: [makePr({ status: 'open', delivery: { stage: 'on-main', integrationBranch: 'staging' } })],
      }),
    ).toBe(true);
    expect(
      isMergedTask(makeAgent(), {
        prs: [makePr({ status: 'open', delivery: { stage: 'in-staging', integrationBranch: 'staging' } })],
      }),
    ).toBe(true);
    expect(isMergedTask(makeAgent({ taskStatus: 'terminated', reapOutcome: 'delivered_then_hung' }))).toBe(true);
    expect(
      isMergedTask(makeAgent({
        completionDigest: { bullets: [], filesChanged: [], mergeCommit: 'fa7967b1234' },
      })),
    ).toBe(true);
  });
});

describe('toggleMultiSelectId', () => {
  test('returns a new Set with the id added or removed without mutating input', () => {
    const original = new Set(['task-1']);
    const added = toggleMultiSelectId(original, 'task-2');
    expect(original.has('task-2')).toBe(false);
    expect([...added]).toEqual(['task-1', 'task-2']);
    const removed = toggleMultiSelectId(added, 'task-1');
    expect(added.has('task-1')).toBe(true);
    expect([...removed]).toEqual(['task-2']);
  });
});

describe('isEditableKeyboardTarget', () => {
  test('delegates to canonical isEditableTarget including combobox, textbox, and xterm', () => {
    expect(isEditableKeyboardTarget(null)).toBe(false);
    expect(isEditableKeyboardTarget({ tagName: 'DIV' } as unknown as EventTarget)).toBe(false);
    expect(isEditableKeyboardTarget({
      tagName: 'DIV',
      getAttribute: (name: string) => (name === 'role' ? 'combobox' : null),
    } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({
      tagName: 'SPAN',
      closest: (sel: string) => (sel.includes('[role="textbox"]') ? ({} as Element) : null),
    } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({
      tagName: 'DIV',
      closest: (sel: string) => (sel.includes('.terminal-xterm') ? ({} as Element) : null),
    } as unknown as EventTarget)).toBe(true);
  });
});
