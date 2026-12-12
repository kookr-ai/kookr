import { describe, expect, test } from 'vitest';
import { ServerMessageSchema } from './server-message-schema.js';
import { SERVER_MESSAGE_TYPES, type ServerMessage } from './messages.js';
import { LUCY_SAYS_KINDS } from './lucy-says.js';

function serverMessageCase<T extends ServerMessage>(message: T): T {
  return message;
}

const resourceStatus = {
  source: { kind: 'server-host' },
  sampledAt: '2026-06-10T12:00:00.000Z',
  sampleGapMs: 1000,
  timerDriftMs: 3,
  host: {
    cpuUsagePercent: 12,
    memoryUsedPercent: 50,
    memoryFreeBytes: 1024,
    memoryTotalBytes: 2048,
    dataDirectory: {
      path: '/tmp/kookr-data',
      diskFreeBytes: 1024,
      diskTotalBytes: 2048,
      diskFreePercent: 50,
      diskFreeInodes: 500,
      diskTotalInodes: 1_000,
    },
  },
  server: {
    eventLoopDelayP95Ms: 4,
    processRssBytes: 100,
    processHeapUsedBytes: 50,
    processHeapTotalBytes: 80,
  },
  unavailable: [],
};

const workspaceView = {
  projectId: 'github.com/acme/project',
  displayName: 'acme/project',
  policy: 'known_policy',
  repoPath: '/tmp/project',
  candidates: [],
  recentAttempts: [],
  activeLeases: [],
};

const serverMessageCases = [
  serverMessageCase({ type: 'dictationLaunchResult', submissionId: '5b7ee799-01a1-4e23-8e92-f049cbdd3b5d', taskId: 'task-1' }),
  serverMessageCase({
    type: 'snapshot',
    agents: [],
    serverCwd: '/tmp/project',
    drainStatus: { accepting: false, draining: true, since: '2026-05-29T12:00:00.000Z' },
  }),
  serverMessageCase({ type: 'update', agentId: 'agent-1', state: { agentId: 'agent-1', events: [], anomaly: null } }),
  serverMessageCase({ type: 'alert', agentId: 'agent-1', summary: 'Needs input', details: 'Prompt is waiting', severity: 'warning' }),
  serverMessageCase({ type: 'githubUpdate', taskId: 'task-1', prs: [], issues: [], changes: [] }),
  serverMessageCase({
    type: 'playbooks',
    cwd: '/tmp/project',
    playbooks: [{
      id: 'repair.md',
      scope: 'project',
      name: 'Repair',
      description: 'Repair issue',
      parameters: [],
      checklist: [],
      tags: [],
      body: 'Fix it',
      sourceCwd: '/tmp/project',
    }],
    capabilities: { kb: 'available', 'evolution-config': 'absent' },
  }),
  serverMessageCase({
    type: 'suggestion',
    agentId: 'agent-1',
    suggestionId: 'suggestion-1',
    suggestions: ['continue'],
    quickActions: [{ label: 'Continue', value: 'continue', shortcut: 'c' }],
  }),
  serverMessageCase({ type: 'projectSummaries', projects: [] }),
  serverMessageCase({ type: 'coordinator.snapshot', coordinator: { outputs: [], chips: [], findings: [], chains: {} } }),
  serverMessageCase({
    type: 'observed.snapshot',
    observed: {
      sessions: [
        {
          sessionId: 'hermes-obs-a',
          state: 'working',
          label: 'reviewing PR #1',
          receivedAt: 1000,
          firstSeen: 500,
          pulseCount: 3,
          effectiveState: 'working',
          ageMs: 1200,
        },
      ],
      counters: { accepted: 3, deduped: 0, rejected: {}, lastAcceptedAt: 1000, lastRejectAt: null, startedAt: 0 },
      now: 2200,
    },
  }),
  serverMessageCase({ type: 'dashboardSelection', selectedTaskId: 'task-1', selectedSessionId: 'session-1', selectionVersion: 1 }),
  serverMessageCase({
    type: 'emptyEnterDecision',
    decision: {
      intentId: 'intent-1',
      taskId: 'task-1',
      sessionId: 'session-1',
      action: 'send_enter',
      reason: 'ready',
      selectionVersion: 1,
    },
  }),
  serverMessageCase({ type: 'contributionWarning', project: 'github.com/acme/project', message: 'limit approaching', severity: 'approaching' }),
  serverMessageCase({
    type: 'achievement:unlocked',
    id: 'first-task',
    name: 'First Task',
    emoji: '*',
    description: 'Completed one task',
    unlockedAt: '2026-06-10T12:00:00.000Z',
  }),
  serverMessageCase({ type: 'achievement:reset:ack', success: true }),
  serverMessageCase({
    type: 'quotaStatus',
    quota: {
      fiveHour: { utilization: 0.1, resetsAt: '2026-06-11T00:00:00.000Z' },
      sevenDay: null,
      updatedAt: 1790000000000,
    },
  }),
  serverMessageCase({ type: 'resourceStatus', status: resourceStatus }),
  serverMessageCase({
    type: 'fleetVitals',
    sample: {
      sampledAtMs: 1790000000000,
      machine: {
        cpuUsagePercent: 66,
        loadAverage1m: 18.2,
        logicalCpuCount: 16,
        memoryUsedPercent: 32,
        memoryUsedBytes: 1024,
        memoryTotalBytes: 4096,
        gpu: null,
        gpuUnavailable: 'not_installed',
        serverLoopDelayP95Ms: 12,
      },
      fleet: {
        agents: 9,
        subagents: 6,
        tokens: { generatedPerSec: 110, readPerSec: 13860, cacheReadPerSec: 13525 },
        toolCallsPerMin: 26,
        topTools: [{ tool: 'Bash', calls: 18 }],
      },
    },
    history: [{ t: 1790000000000, gen: 110, read: 13860, tools: 26 }],
  }),
  serverMessageCase({ type: 'circuitBreakerStatus', breakers: [] }),
  serverMessageCase({
    type: 'schedules',
    schedules: [],
    revision: 1,
    status: {
      timezone: 'UTC',
      catchUpMode: 'auto',
      catchUpEnabled: true,
      schedulerHealthy: true,
    },
  }),
  serverMessageCase({ type: 'scheduleFired', scheduleId: 'schedule-1', taskId: 'task-1' }),
  serverMessageCase({ type: 'workspaceView', view: workspaceView }),
  serverMessageCase({ type: 'workspaceCleanupDetail', worktreePath: '/tmp/worktree' }),
  serverMessageCase({
    type: 'worktreeCleanupVerdicts',
    taskId: 'task-1',
    verdicts: [{
      worktreePath: '/tmp/worktree',
      worktreeName: 'worktree',
      branch: 'feat/x',
      removable: false,
      blocker: 'uncommitted-changes',
      evidence: { dirty: { modified: 1, added: 0, deleted: 0, renamed: 0, untracked: 2 }, aheadCount: 3 },
      checkedAt: '2026-06-10T12:00:00.000Z',
    }],
  }),
  serverMessageCase({
    type: 'workspaceSweepProgress',
    runId: 'run-1',
    startedAt: '2026-06-10T12:00:00.000Z',
    index: 1,
    total: 2,
    projectId: 'github.com/acme/project',
    status: 'running',
    counts: { done: 0, skipped: 0, failed: 0 },
  }),
  serverMessageCase({
    type: 'workspaceBulkRemoveProgress',
    runId: 'bulk-1',
    index: 1,
    total: 3,
    projectId: 'github.com/acme/project',
    worktreePath: '/tmp/wt',
    status: 'done',
    result: {
      branch: 'feat/x',
      disposition: 'path_removed_branch_retained',
      pathRemoved: true,
      branchRemoved: false,
      retainedReason: 'user_requested_keep_branch',
    },
  }),
  serverMessageCase({
    type: 'workspaceSweepComplete',
    runId: 'run-1',
    startedAt: '2026-06-10T12:00:00.000Z',
    finishedAt: '2026-06-10T12:00:01.000Z',
    projects: [{ kind: 'skipped', projectId: 'github.com/acme/project', reason: 'repo_path_unresolved' }],
  }),
  serverMessageCase({ type: 'workspaceSweepBusy', holderPid: 1234, heldSince: '2026-06-10T12:00:00.000Z' }),
  serverMessageCase({
    type: 'workspaceSweepReport',
    runId: 'run-1',
    report: {
      runId: 'run-1',
      generatedAt: '2026-06-10T12:00:01.000Z',
      thresholdDays: 14,
      rows: [{
        projectId: 'github.com/acme/project',
        worktreePath: '/tmp/wt',
        branch: 'feat/x',
        classification: 'merged',
        reasonCode: 'cleanup_requested',
        bucket: 'removed',
        footprintBytes: null,
        lastTouchedMs: null,
        reason: 'removed path; deleted branch',
        disposition: 'completed',
      }],
      buckets: {
        removed: { count: 1, footprintBytesUpperBound: 0, unknownFootprintCount: 1 },
        removal_failed: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
        probably_safe: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
        needs_call: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
        blocked: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
      },
      notAnalyzed: [],
      reconstructedFromLedger: true,
    },
  }),
  serverMessageCase({ type: 'diagnosticReport', report: { timestamp: 1790000000000, findings: [] } }),
  serverMessageCase({
    type: 'ossAttempts',
    store: {
      attempts: [],
      registryActiveRepos: ['owner/repo'],
      lastRefreshAt: null,
      lastRefreshIssueCheckErrors: [],
    },
    refreshStatus: { inProgress: false, lastError: null },
  }),
  serverMessageCase({
    type: 'wsBackpressureNotice',
    kind: 'loadShedActive',
    eventLoopDelayP95Ms: 1800,
  }),
  serverMessageCase({
    type: 'deployLifecycle',
    phase: 'starting',
  }),
  serverMessageCase({
    type: 'operatorAsks',
    asks: [{
      id: 'a1b2c3d4e5f6', taskId: 'task-1', taskName: 'Fix login', question: 'Ship it?', options: ['Yes', 'No'],
      allowText: true, state: 'pending', createdAt: 1790000000000, expiresAt: 1790001800000,
    }],
    announce: 'a1b2c3d4e5f6',
  }),
  serverMessageCase({ type: 'operatorAskResult', askId: 'a1b2c3d4e5f6', ok: false, reason: 'already_answered' }),
  serverMessageCase({ type: 'claudeAccountSwitchResult', requestId: 'r1', taskId: 'task-1', ok: true, outcome: 'queued', from: 'host', to: 'work' }),
  serverMessageCase({ type: 'lucyPermissionCards', cards: [], announce: { noticeId: 'perm-0123456789abcdef0123', promptIds: ['p1'], text: 'A task is waiting for your permission to use Bash. The command is on my card.' } }),
  // Delta envelope (#1754, Stage 1) — ships dark, but part of the wire contract.
  serverMessageCase({
    type: 'delta',
    epoch: '2026-08-01T00:00:00.000Z',
    seq: 42,
    agents: { upserts: [], removed: [] },
    taskRelations: [],
    aggregates: { totalSpendUsd: 5 },
  }),
  serverMessageCase({
    type: 'lucy_launch',
    conversationId: 'c1',
    outcome: { outcome: 'launched', proposalId: 'p1', taskId: 't1', project: 'kookr' },
  }),
  serverMessageCase({
    type: 'lucy_says', id: 'says-1', kind: 'task_wants_review', taskIds: ['t1'], at: 1790000000000,
    text: 'Docs link audit says it is finished and wants your review.',
  }),
  serverMessageCase({
    type: 'wisdomReview',
    review: { month: '2026-12', state: 'open', items: [{ item: '0123456789abcdef', claim: 'c', applies_when: 'a', fails_when: 'f' }], rated: 0, total: 1 },
  }),
  serverMessageCase({ type: 'wisdomReviewResult', ok: false, reason: 'already_rated' }),
  serverMessageCase({
    type: 'lucy_action',
    conversationId: 'c1',
    outcome: { outcome: 'done', proposalId: 'p1', kind: 'reply', taskId: 't1' },
  }),
] as const;

const coveredServerMessageTypes = serverMessageCases.map((message) => message.type);

describe('ServerMessageSchema', () => {
  test.each(serverMessageCases)('accepts a representative $type message', (message) => {
    const result = ServerMessageSchema.safeParse(message);
    expect(result.success).toBe(true);
  });

  test('covers every known server message type exactly once', () => {
    expect(new Set(coveredServerMessageTypes)).toEqual(new Set(SERVER_MESSAGE_TYPES));
    expect(new Set(coveredServerMessageTypes).size).toBe(coveredServerMessageTypes.length);
  });

  test.each(LUCY_SAYS_KINDS)('accepts a lucy_says line of kind %s', (kind) => {
    expect(ServerMessageSchema.safeParse({
      type: 'lucy_says', id: 'says-1', kind, text: 'Docs link audit has gone over its budget.', taskIds: ['t1'], at: 1790000000000,
    }).success).toBe(true);
  });

  test('keeps the kinds of a grouped lucy_says line, so each can be muted', () => {
    const parsed = ServerMessageSchema.parse({
      type: 'lucy_says', id: 'says-2', kind: 'several', kinds: ['task_failed', 'task_wants_review'], text: 'Two things.', taskIds: ['t1'], at: 1790000000000,
    });
    expect(parsed).toMatchObject({ kinds: ['task_failed', 'task_wants_review'] });
  });

  test('keeps the chips of a lucy_says line', () => {
    const parsed = ServerMessageSchema.parse({
      type: 'lucy_says', id: 'says-3', kind: 'task_merge_conflict', chips: ['What went wrong with A?'], text: 'A has hit a merge conflict.', taskIds: ['t1'], at: 1790000000000,
    });
    expect(parsed).toMatchObject({ chips: ['What went wrong with A?'] });
  });

  test('accepts partial playbook capability records', () => {
    const result = ServerMessageSchema.safeParse(serverMessageCase({
      type: 'playbooks',
      cwd: '/tmp/project',
      playbooks: [],
      capabilities: { kb: 'available' },
    }));

    expect(result.success).toBe(true);
  });

  test('keeps the checkout-missing playbooks on a playbooks message (#3764)', () => {
    const checkoutMissingPlaybooks = {
      defaultBranchRef: 'origin/main',
      checkoutBranch: 'feat-old',
      missing: ['nb-janitor.md'],
    };
    const result = ServerMessageSchema.safeParse(serverMessageCase({
      type: 'playbooks',
      cwd: '/tmp/project',
      playbooks: [],
      checkoutMissingPlaybooks,
    }));

    expect(result.success).toBe(true);
    expect(result.success && result.data.type === 'playbooks' && result.data.checkoutMissingPlaybooks)
      .toEqual(checkoutMissingPlaybooks);
  });

  test('accepts legacy resource status messages without inode fields', () => {
    const {
      diskFreeInodes: _diskFreeInodes,
      diskTotalInodes: _diskTotalInodes,
      ...legacyDataDirectory
    } = resourceStatus.host.dataDirectory;
    const legacyResourceStatus = {
      ...resourceStatus,
      host: { ...resourceStatus.host, dataDirectory: legacyDataDirectory },
    };

    expect(ServerMessageSchema.safeParse({
      type: 'resourceStatus',
      status: legacyResourceStatus,
    }).success).toBe(true);
  });

  test('accepts Grok Build in the advertised agent types and default selection', () => {
    const result = ServerMessageSchema.safeParse(serverMessageCase({
      type: 'snapshot',
      agents: [],
      serverCwd: '/tmp/project',
      availableAgentTypes: [{ type: 'grok-build', label: 'Grok Build' }],
      defaultAgentType: 'grok-build',
    }));

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.availableAgentTypes).toEqual([{ type: 'grok-build', label: 'Grok Build' }]);
      expect(result.data.defaultAgentType).toBe('grok-build');
    }
  });

  test('accepts workspace-unavailable sweep results with missing dependency details', () => {
    const result = ServerMessageSchema.safeParse(serverMessageCase({
      type: 'workspaceSweepComplete',
      runId: '',
      startedAt: '2026-06-10T12:00:00.000Z',
      finishedAt: '2026-06-10T12:00:00.000Z',
      projects: [{ kind: 'skipped', projectId: '', reason: 'workspace_unavailable', missingDeps: ['attemptRepository'] }],
    }));

    expect(result.success).toBe(true);
  });

  test('accepts terminal workspace sweep progress messages with result details', () => {
    const result = ServerMessageSchema.safeParse(serverMessageCase({
      type: 'workspaceSweepProgress',
      runId: 'run-1',
      startedAt: '2026-06-10T12:00:00.000Z',
      index: 1,
      total: 2,
      projectId: 'github.com/acme/project',
      status: 'skipped',
      counts: { done: 0, skipped: 1, failed: 0 },
      result: { kind: 'skipped', projectId: 'github.com/acme/project', reason: 'repo_path_unresolved' },
    }));

    expect(result.success).toBe(true);
  });

  test.each([
    {
      name: 'alert without required details',
      message: {
        type: 'alert',
        agentId: 'agent-1',
        summary: 'Needs input',
        severity: 'warning',
      },
    },
    {
      name: 'quotaStatus with legacy quota fields',
      message: {
        type: 'quotaStatus',
        quota: {
          used: 1,
          limit: 10,
          remaining: 9,
          resetsAt: '2026-06-11T00:00:00.000Z',
        },
      },
    },
    {
      name: 'lucy_says with a kind no server writes',
      message: { type: 'lucy_says', id: 'says-1', kind: 'task_on_fire', text: 'A.', taskIds: [], at: 1 },
    },
    {
      name: 'diagnosticReport without required report fields',
      message: { type: 'diagnosticReport', report: { id: 'report-1' } },
    },
    {
      name: 'observed.snapshot missing the required now timestamp',
      message: { type: 'observed.snapshot', observed: { sessions: [], counters: {} } },
    },
    {
      name: 'observed.snapshot with a non-array sessions',
      message: { type: 'observed.snapshot', observed: { sessions: {}, counters: {}, now: 1 } },
    },
  ])('rejects malformed outbound payloads: $name', ({ message }) => {
    const result = ServerMessageSchema.safeParse(message);
    expect(result.success).toBe(false);
  });

  test('round-trips representative messages through JSON and the schema', () => {
    for (const message of serverMessageCases) {
      const roundTripped = JSON.parse(JSON.stringify(message));
      const result = ServerMessageSchema.safeParse(roundTripped);
      expect(result.success, message.type).toBe(true);
      if (result.success) {
        expect(result.data).toEqual(message);
      }
    }
  });
});
