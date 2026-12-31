import { describe, expect, test } from 'vitest';
import type { OperatorAskView } from '../../../shared/contracts/asks.js';
import type { LucyPermissionCardView } from '../../../shared/contracts/lucy-permission.js';
import type {
  AgentState,
  CircuitBreakerSnapshot,
  CoordinatorSnapshotState,
} from '../../../shared/protocol.js';
import type { PausedSchedulesStatus, TaskGitHub } from '../../store/store-types.js';
import {
  buildUnifiedInboxItems,
  formatEntityLabel,
  formatReconciliationLine,
  humanizeInboxSummary,
  isSafeBatchItem,
  type UnifiedInboxItem,
} from './inbox-model.js';

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

function makeAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId: 'agent-1',
    taskId: 'task-1',
    taskName: 'Investigate build',
    projectId: 'kookr',
    events: [],
    anomaly: null,
    ...overrides,
  };
}

function makeAsk(overrides: Partial<OperatorAskView> = {}): OperatorAskView {
  return {
    id: 'ask-1',
    taskId: 'task-1',
    taskName: 'Investigate build',
    question: 'Which approach should we take?',
    options: ['Option A', 'Option B'],
    allowText: true,
    state: 'pending',
    createdAt: NOW - 30 * 60_000,
    expiresAt: NOW + 10 * 60 * 60_000,
    ...overrides,
  };
}

function makeBreaker(overrides: Partial<CircuitBreakerSnapshot> = {}): CircuitBreakerSnapshot {
  return {
    name: 'anthropic-spend',
    state: 'open',
    failureCount: 4,
    successCount: 0,
    rejectedCalls: 7,
    tripCount: 2,
    lastFailureTime: NOW - 60_000,
    lastStateChange: NOW - 120_000,
    resetTimeoutMs: 60_000,
    ...overrides,
  };
}

describe('inbox-model', () => {
  test('merges all attention sources into one deterministically ranked list', () => {
    const agents: AgentState[] = [
      makeAgent({
        agentId: 'a-perm',
        taskId: 't-perm',
        taskName: 'Permission task',
        anomaly: {
          agentId: 'a-perm',
          type: 'permission_blocked',
          severity: 'warning',
          explanation: 'read_file /home/jean/git/kookr/src/secret.ts',
          detectedAt: new Date(NOW - 5 * 60_000),
        },
      }),
      makeAgent({
        agentId: 'a-snoozed',
        taskId: 't-snoozed',
        taskName: 'Snoozed task',
        snoozedUntil: NOW + 60_000,
        anomaly: {
          agentId: 'a-snoozed',
          type: 'stale_agent',
          severity: 'warning',
          explanation: 'Should stay hidden while snoozed',
          detectedAt: new Date(NOW - 60_000),
        },
      }),
    ];

    const asks: OperatorAskView[] = [
      makeAsk({
        id: 'ask-live',
        taskId: 't-live',
        taskName: 'Active task',
        question: 'Approve strategy?',
        expiresAt: NOW + 45 * 60_000,
      }),
      makeAsk({
        id: 'ask-opinion',
        taskId: 't-ended',
        taskName: 'tactiswarm-jepa',
        question: 'Promote Wave 0 default lr_mult?',
        taskEnded: true,
        expiresAt: NOW + 10 * 60 * 60_000,
      }),
    ];

    const permissionCards: LucyPermissionCardView[] = [
      // Duplicate of a-perm's permission_blocked finding -> deduplicated.
      {
        promptId: 'p-dup',
        taskId: 't-perm',
        agentId: 'a-perm',
        taskName: 'Permission task',
        toolName: 'Bash',
        command: 'git status',
        since: NOW - 10_000,
      },
      // Unique permission card -> kept.
      {
        promptId: 'p-unique',
        taskId: 't-other-perm',
        agentId: 'a-other-perm',
        taskName: 'Deploy helper',
        toolName: 'Bash',
        command: 'bash -lc "pnpm test"',
        since: NOW - 20_000,
      },
    ];

    const coordinator: CoordinatorSnapshotState = {
      outputs: [],
      chips: [],
      chains: {},
      findings: [
        {
          id: 'coord-orphan',
          kind: 'orphan_blocker',
          title: 'Orphan blocker without live agent',
          taskIds: ['ghost-task-404'],
          evidenceGlyph: '!',
          evidenceCount: 3,
        },
      ],
    };

    const pausedSchedules: PausedSchedulesStatus = {
      schedulesPausedByFailure: [
        { id: 's1', name: 'nightly-audit', consecutiveFailures: 4 },
        { id: 's2', name: 'pr-sweep', consecutiveFailures: 3 },
      ],
    };

    const githubState: Record<string, TaskGitHub> = {
      't-pr': {
        taskId: 't-pr',
        issues: [],
        changes: [],
        prs: [
          {
            ref: {
              type: 'pr',
              owner: 'kookr-ai',
              repo: 'kookr',
              number: 1511,
              url: 'https://github.com/kookr-ai/kookr/pull/1511',
              detectedAt: new Date(NOW - 10_000),
              detectedFrom: 'hook',
              taskId: 't-pr',
            },
            title: 'Tighten inbox triage',
            status: 'open',
            mergeable: 'MERGEABLE',
            author: 'dev',
            branch: 'feat/inbox',
            baseBranch: 'main',
            reviewDecision: 'commented' as 'approved',
            reviewers: [],
            unresolvedThreads: [
              { id: 'th-1', isResolved: false, author: 'alice', body: 'Check mobile height', createdAt: new Date(NOW).toISOString() },
            ],
            totalComments: 2,
            checks: [{ name: 'vitest', status: 'completed', conclusion: 'success' }],
            lastFetchedAt: new Date(NOW - 10_000),
          },
          // Merged PR must NEVER appear in the inbox.
          {
            ref: {
              type: 'pr',
              owner: 'kookr-ai',
              repo: 'kookr',
              number: 1500,
              url: 'https://github.com/kookr-ai/kookr/pull/1500',
              detectedAt: new Date(NOW - 10_000),
              detectedFrom: 'hook',
              taskId: 't-pr',
            },
            title: 'Already merged',
            status: 'merged',
            mergeable: 'MERGEABLE',
            author: 'dev',
            branch: 'feat/old',
            baseBranch: 'main',
            reviewDecision: 'approved',
            reviewers: [],
            unresolvedThreads: [],
            totalComments: 0,
            checks: [{ name: 'vitest', status: 'completed', conclusion: 'failure' }],
            lastFetchedAt: new Date(NOW - 10_000),
          },
        ],
      },
    };

    const result = buildUnifiedInboxItems({
      agents,
      asks,
      permissionCards,
      coordinator,
      pausedSchedules,
      circuitBreakers: [
        makeBreaker(),
        makeBreaker({ name: 'healthy-breaker', state: 'closed' }),
      ],
      githubState,
      relayStatus: 'error',
      relayErrorDetail: 'Relay credential validation failed on localhost:8080',
      lucyNotices: [
        {
          id: 'lucy-1',
          summary: 'read_file /home/jean/git/kookr/src/settings.ts',
          timestampMs: NOW - 30_000,
        },
      ],
      nowMs: NOW,
    });

    const ids = result.items.map((item) => item.id);
    // Snoozed finding, closed breaker, duplicate permission, and merged PR are excluded.
    expect(ids).not.toContain('finding:a-snoozed:t-snoozed');
    expect(ids).not.toContain('breaker:healthy-breaker');
    expect(ids).not.toContain('permission:p-dup');
    expect(ids).not.toContain('pr:kookr-ai/kookr#1500');

    // Relay error and open breaker are ranked at the top (critical).
    expect(result.items[0]?.id).toBe('relay:error');
    expect(result.items[0]?.severity).toBe('critical');
    expect(result.items[0]?.sourceLabel).toBe('Relay · Auth');

    expect(result.items[1]?.id).toBe('breaker:anthropic-spend');
    expect(result.items[1]?.severity).toBe('critical');

    // Coordinator finding without live agent is included with fallback metadata.
    const coordItem = result.items.find((item) => item.id === 'coordinator:coord-orphan');
    expect(coordItem).toBeDefined();
    expect(coordItem?.taskId).toBe('ghost-task-404');
    expect(coordItem?.projectLabel).toBe('coordinator');
    expect(coordItem?.summary).toContain('no live agent attached');

    // Ended-task opinion is amber/warning (never red!) and reconciled.
    const opinionItem = result.items.find((item) => item.id === 'opinion:ask-opinion');
    expect(opinionItem).toBeDefined();
    expect(opinionItem?.severity).toBe('warning');
    expect(opinionItem?.sourceLabel).toContain('Opinion · 10h left');

    // Paused schedules reuses pill formatters, stays info-only, and never auto-resumes.
    const scheduleItem = result.items.find((item) => item.id === 'schedule:paused');
    expect(scheduleItem?.severity).toBe('info');
    expect(scheduleItem?.title).toBe('2 schedules paused');
    expect(scheduleItem?.summary).toContain('nightly-audit (fail×4)');
    expect(scheduleItem?.summary).toContain('pr-sweep (fail×3)');

    // PR with unresolved comment is included inline.
    const prItem = result.items.find((item) => item.id === 'pr:kookr-ai/kookr#1511');
    expect(prItem?.sourceLabel).toBe('PR · Comments');
    expect(prItem?.prRef?.number).toBe(1511);

    // Raw tool syntax humanized while rawDetail preserves the original.
    const lucyItem = result.items.find((item) => item.id === 'lucy:lucy-1');
    expect(lucyItem?.title).toBe('Inspecting settings.ts');
    expect(lucyItem?.rawDetail).toBe('read_file /home/jean/git/kookr/src/settings.ts');

    expect(result.reconciliation.opinionsWantedCount).toBe(1);
    expect(result.reconciliation.totalCount).toBe(result.items.length);
  });

  test('reconciles 0 blocking + 2 opinions wanted cleanly', () => {
    const result = buildUnifiedInboxItems({
      asks: [
        makeAsk({ id: 'op-1', taskEnded: true, expiresAt: NOW + 3 * 60 * 60_000 }),
        makeAsk({ id: 'op-2', taskEnded: true, expiresAt: NOW + 8 * 60 * 60_000 }),
      ],
      nowMs: NOW,
    });

    expect(result.reconciliation).toEqual({
      blockingCount: 0,
      opinionsWantedCount: 2,
      totalCount: 2,
    });
    expect(formatReconciliationLine(result.reconciliation)).toBe('0 blocking + 2 opinions wanted');
  });

  test('formatReconciliationLine keeps the numeral for singular opinion wanted', () => {
    expect(
      formatReconciliationLine({ blockingCount: 1, opinionsWantedCount: 1, totalCount: 2 }),
    ).toBe('1 blocking + 1 opinion wanted');
    expect(
      formatReconciliationLine({ blockingCount: 0, opinionsWantedCount: 1, totalCount: 1 }),
    ).toBe('0 blocking + 1 opinion wanted');
  });

  test('ended-task opinion resolves agent labels and omits redundant Untitled task badge', () => {
    const uuidA = '550e8400-e29b-41d4-a716-446655440001';
    const uuidB = '550e8400-e29b-41d4-a716-446655440002';
    const uuidC = '550e8400-e29b-41d4-a716-446655440003';

    const result = buildUnifiedInboxItems({
      agents: [
        makeAgent({
          agentId: 'agent-a',
          taskId: uuidA,
          taskName: 'Release prep',
          projectDisplayLabel: 'kookr-ai/kookr',
        }),
        makeAgent({
          agentId: 'agent-b',
          taskId: uuidB,
          taskName: undefined,
          projectDisplayLabel: 'kookr-ai/kookr',
        }),
      ],
      asks: [
        makeAsk({ id: 'op-a', taskId: uuidA, taskName: undefined, taskEnded: true }),
        makeAsk({ id: 'op-b', taskId: uuidB, taskName: undefined, taskEnded: true }),
        makeAsk({ id: 'op-c', taskId: uuidC, taskName: undefined, taskEnded: true }),
      ],
      nowMs: NOW,
    });

    const opA = result.items.find((item) => item.id === 'opinion:op-a');
    expect(opA?.projectLabel).toBe('Release prep');
    expect(opA?.summary).toContain('Release prep');

    const opB = result.items.find((item) => item.id === 'opinion:op-b');
    expect(opB?.projectLabel).toBe('kookr-ai/kookr');
    expect(opB?.summary).toContain('Untitled task');

    const opC = result.items.find((item) => item.id === 'opinion:op-c');
    expect(opC?.projectLabel).toBeUndefined();
    expect(opC?.summary).toContain('Untitled task');
  });

  test('classifies paused schedules as info so reconciliation stays 0 blocking + 1 opinion wanted + 1 info (R10-F19)', () => {
    const result = buildUnifiedInboxItems({
      asks: [makeAsk({ id: 'op-1', taskEnded: true, expiresAt: NOW + 3 * 60 * 60_000 })],
      pausedSchedules: {
        schedulesPausedByFailure: [{ id: 's1', name: 'nightly-audit', consecutiveFailures: 3 }],
      },
      nowMs: NOW,
    });

    expect(result.reconciliation).toEqual({
      blockingCount: 0,
      opinionsWantedCount: 1,
      infoCount: 1,
      totalCount: 2,
    });
    expect(formatReconciliationLine(result.reconciliation)).toBe('0 blocking + 1 opinion wanted + 1 info');
  });

  test('humanizeInboxSummary strips raw tool-call syntax, JSON blobs, and ANSI codes', () => {
    expect(humanizeInboxSummary('\u001b[32mread_file /home/jean/src/app/Foo.tsx\u001b[0m')).toBe('Inspecting Foo.tsx');
    expect(humanizeInboxSummary('bash -lc "rm -rf /tmp/cache"')).toBe('Running shell command');
    expect(humanizeInboxSummary('{"tool":"read_file","path":"/tmp/x"}')).toBe('Inspecting workspace file');
    expect(humanizeInboxSummary('{"status":500,"code":"ECONNRESET"}')).toBe('Technical update recorded');
    expect(humanizeInboxSummary('Deploy stalled [tool_call: grep_search foo] waiting on checks')).toBe(
      'Deploy stalled waiting on checks',
    );
  });

  test('isSafeBatchItem allows only low-risk routine items and blocks unsafe categories', () => {
    const base: UnifiedInboxItem = {
      id: 'lucy:ok',
      source: 'lucy',
      sourceLabel: 'Lucy · Humanized',
      severity: 'info',
      urgencyRank: 50,
      timestampMs: NOW,
      title: 'Inspecting settings summary',
      summary: 'Read-only status check complete',
      riskLevel: 'low',
      primaryActionLabel: 'Acknowledge',
      snoozeKey: 'lucy:ok',
    };

    expect(isSafeBatchItem(base)).toBe(true);
    expect(isSafeBatchItem({ ...base, source: 'breaker', title: 'Resume breaker' })).toBe(false);
    expect(isSafeBatchItem({ ...base, source: 'permission', title: 'Allow bash' })).toBe(false);
    expect(isSafeBatchItem({ ...base, source: 'relay', title: 'Relay auth failed' })).toBe(false);
    expect(isSafeBatchItem({ ...base, source: 'schedule', title: '2 schedules paused' })).toBe(false);
    expect(isSafeBatchItem({ ...base, title: 'Approve --dangerously-skip-permissions bypass' })).toBe(false);
    expect(isSafeBatchItem({ ...base, summary: 'Kill stalled process immediately' })).toBe(false);
    expect(isSafeBatchItem({ ...base, riskLevel: 'elevated' })).toBe(false);
    expect(isSafeBatchItem({ ...base, severity: 'critical' })).toBe(false);
  });

  test('replaces raw UUID fallback labels across findings, asks, and permission cards', () => {
    const rawUuid = '550e8400-e29b-41d4-a716-446655440000';
    expect(formatEntityLabel(undefined, rawUuid, 'Untitled task')).toBe('Untitled task');
    expect(formatEntityLabel(`task-${rawUuid}`, rawUuid, 'Untitled task')).toBe('Untitled task');
    expect(formatEntityLabel('Readable task', rawUuid, 'Untitled task')).toBe('Readable task');

    const result = buildUnifiedInboxItems({
      agents: [
        makeAgent({
          agentId: rawUuid,
          taskId: `task-${rawUuid}`,
          taskName: undefined,
          anomaly: {
            agentId: rawUuid,
            type: 'stale_agent',
            severity: 'warning',
            explanation: 'No output',
            detectedAt: new Date(NOW - 5_000),
          },
        }),
      ],
      asks: [
        makeAsk({
          id: 'ask-uuid',
          taskId: rawUuid,
          taskName: undefined,
          taskEnded: true,
          options: ['Promote Wave 0 default hyperparameters immediately'],
          expiresAt: NOW + 3_600_000,
        }),
      ],
      permissionCards: [
        {
          promptId: 'perm-uuid',
          taskId: rawUuid,
          agentId: rawUuid,
          taskName: undefined,
          toolName: 'Bash',
          command: 'ls',
          since: NOW - 1_000,
        },
      ],
      nowMs: NOW,
    });

    for (const item of result.items) {
      expect(item.title).not.toContain(rawUuid);
      expect(item.summary).not.toContain(rawUuid);
    }
    const opinion = result.items.find((item) => item.id === 'opinion:ask-uuid');
    expect(opinion?.primaryActionLabel).toBe('Review');
    expect(opinion?.secondaryActionLabel).toBeUndefined();
    expect(opinion?.summary).toContain('Untitled task');
  });

  test('marks system asks with isSystem so Inbox never treats them as declinable', () => {
    const result = buildUnifiedInboxItems({
      asks: [
        makeAsk({ id: 'sys-1', taskId: 'system:interrupted-tasks', system: 'interrupted-tasks', taskEnded: true }),
        makeAsk({ id: 'task-1', taskId: 't-1', taskEnded: true }),
      ],
      nowMs: NOW,
    });

    expect(result.items.find((item) => item.id === 'opinion:sys-1')?.isSystem).toBe(true);
    expect(result.items.find((item) => item.id === 'opinion:task-1')?.isSystem).toBeUndefined();
  });

  test('removes dev copy and duplicate Open PR action on PR items, and scopes foreign PRs out', () => {
    const result = buildUnifiedInboxItems({
      agents: [
        makeAgent({ agentId: 'a-kookr', taskId: 't-kookr', projectId: 'github.com/kookr-ai/kookr' }),
        makeAgent({ agentId: 'a-other', taskId: 't-other', projectId: 'github.com/jeanibarz/tactiswarm-jepa' }),
      ],
      pausedSchedules: {
        schedulesPausedByFailure: [{ id: 's-1', name: 'Nightly', consecutiveFailures: 3 }],
      } as never,
      githubState: {
        't-kookr': {
          taskId: 't-kookr',
          issues: [],
          prs: [{
            ref: { owner: 'kookr-ai', repo: 'kookr', number: 42, url: 'https://github.com/kookr-ai/kookr/pull/42', taskId: 't-kookr' },
            title: 'Fix drawer layout',
            status: 'open',
            mergeable: 'MERGEABLE',
            reviewDecision: null,
            unresolvedThreads: [],
            totalComments: 0,
            checks: [{ name: 'vitest', status: 'completed', conclusion: 'failure' }],
            lastFetchedAt: new Date(NOW - 5_000),
          }],
        },
        't-other': {
          taskId: 't-other',
          issues: [],
          prs: [{
            ref: { owner: 'jeanibarz', repo: 'tactiswarm-jepa', number: 1552, url: 'https://github.com/jeanibarz/tactiswarm-jepa/pull/1552', taskId: 't-other' },
            title: 'Foreign PR',
            status: 'open',
            mergeable: 'MERGEABLE',
            reviewDecision: null,
            unresolvedThreads: [{ id: 'th-1', author: 'rev', body: 'nit', url: '', isResolved: false }],
            totalComments: 1,
            checks: [],
            lastFetchedAt: new Date(NOW - 5_000),
          }],
        },
      },
      selectedProject: 'github.com/kookr-ai/kookr',
      nowMs: NOW,
    });

    const ids = result.items.map((item) => item.id);
    expect(ids).toContain('pr:kookr-ai/kookr#42');
    expect(ids).not.toContain('pr:jeanibarz/tactiswarm-jepa#1552');
    expect(ids).toContain('schedule:paused');

    const kookrPr = result.items.find((item) => item.id === 'pr:kookr-ai/kookr#42')!;
    expect(kookrPr.summary).not.toContain('inline, no floating toast');
    expect(kookrPr.primaryActionLabel).toBe('Open PR');
    expect(kookrPr.secondaryActionLabel).toBeUndefined();
    expect(result.items.find((item) => item.id === 'schedule:paused')?.isGlobal).toBe(true);
  });

  test('excludes coordinator findings whose live task belongs to another project even when taskIds[0] ended', () => {
    const result = buildUnifiedInboxItems({
      findings: [],
      agents: [
        makeAgent({
          agentId: 'other-agent',
          taskId: 'task-other',
          projectId: 'github.com/jeanibarz/tactiswarm-jepa',
          projectDisplayLabel: 'tactiswarm-jepa',
        }),
      ],
      coordinator: {
        findings: [
          {
            id: 'cf-cross-repo',
            kind: 'duplicate_cluster',
            title: 'Cluster across ended and live task',
            taskIds: ['task-ended', 'task-other'],
            evidenceCount: 2,
          },
          {
            id: 'cf-unlinked',
            kind: 'orphan_blocker',
            title: 'Unlinked orphan finding',
            taskIds: ['task-gone'],
            evidenceCount: 1,
          },
        ],
        summary: { activeFindings: 2 },
      } as unknown as Parameters<typeof buildUnifiedInboxItems>[0]['coordinator'],
      selectedProject: 'github.com/kookr-ai/kookr',
      nowMs: NOW,
    });

    const ids = result.items.map((item) => item.id);
    expect(ids).not.toContain('coordinator:cf-cross-repo');
    expect(ids).toContain('coordinator:cf-unlinked');
    expect(result.items.find((item) => item.id === 'coordinator:cf-unlinked')?.isGlobal).toBe(true);
  });

  test('links multi-task coordinator findings to the matched project task rather than taskIds[0]', () => {
    const result = buildUnifiedInboxItems({
      findings: [],
      agents: [
        makeAgent({
          agentId: 'kookr-agent',
          taskId: 'task-kookr',
          projectId: 'github.com/kookr-ai/kookr',
          projectDisplayLabel: 'kookr',
        }),
      ],
      coordinator: {
        findings: [
          {
            id: 'cf-multi',
            kind: 'duplicate_cluster',
            title: 'Cluster with ended first task and live kookr task',
            taskIds: ['task-other-ended', 'task-kookr'],
            evidenceCount: 2,
          },
        ],
        summary: { activeFindings: 1 },
      } as unknown as Parameters<typeof buildUnifiedInboxItems>[0]['coordinator'],
      selectedProject: 'github.com/kookr-ai/kookr',
      nowMs: NOW,
    });

    const coord = result.items.find((item) => item.id === 'coordinator:cf-multi');
    expect(coord?.taskId).toBe('task-kookr');
  });

  test('deduplicates paused schedules summary without repeating count or CTA text', () => {
    const result = buildUnifiedInboxItems({
      pausedSchedules: {
        schedulesPausedByFailure: [
          { id: 's1', name: 'nightly-audit', consecutiveFailures: 4 },
          { id: 's2', name: 'pr-sweep', consecutiveFailures: 3 },
          { id: 's3', name: 'quota-watch', consecutiveFailures: 2 },
          { id: 's4', name: 'doc-sync', consecutiveFailures: 5 },
        ],
      },
      nowMs: NOW,
    });

    const item = result.items.find((entry) => entry.id === 'schedule:paused');
    expect(item?.severity).toBe('info');
    expect(item?.title).toBe('4 schedules paused');
    expect(item?.summary).toBe(
      'After consecutive failures: nightly-audit (fail×4) · pr-sweep (fail×3) · quota-watch (fail×2) · +1 more',
    );
    expect(item?.summary).not.toContain('4 schedules paused');
    expect(item?.summary).not.toContain('Open Schedules to review paused jobs');
  });
});
