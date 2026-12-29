import { describe, test, expect, vi } from 'vitest';
import { AGENT_TYPES } from '../shared/contracts/agent-types.js';
import { ANOMALY_TYPES } from '../shared/contracts/anomalies.js';
import { agentProviderPresentation, anomalyTypeLabel, findingKindClass, archivedTaskToAgentState, cacheHitRatio, deriveTaskNextStepRecommendations, findingTypeLabel, findingWaitStartedAt, finishedOutcomeLabel, formatAge, formatCacheHit, formatCost, formatCostRate, formatDuration, formatOldestFindingWait, healthyCurrentToolLabel, healthyDotClass, healthyStatusLabel, oldestFindingWaitAgent, oldestFindingWaitStartedAt, projectLabel, projectColor, taskStatusLabel, turnStateLabel, turnStateClass, worktreeHealthLabel, worktreeHealthTitle } from './presentation.js';
import type { AgentEvent, AgentState, GitHubPRState, TokenUsage } from '../shared/protocol.js';

function makeCompletedAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId: 'agent-1',
    taskId: 'task-1',
    taskName: 'Ship issue',
    events: [],
    anomaly: null,
    cwd: '/tmp/kookr',
    taskStatus: 'completed',
    ...overrides,
  };
}

function makePr(overrides: Partial<GitHubPRState> = {}): GitHubPRState {
  const prNumber = 1151;
  return {
    ref: {
      type: 'pr',
      owner: 'kookr-ai',
      repo: 'kookr',
      number: prNumber,
      url: `https://github.com/kookr-ai/kookr/pull/${prNumber}`,
      detectedAt: new Date('2026-06-27T10:00:00.000Z'),
      detectedFrom: 'test',
      taskId: 'task-1',
    },
    title: 'Show next actions',
    status: 'merged',
    author: 'jeanibarz',
    branch: 'feat/next-actions',
    baseBranch: 'main',
    reviewDecision: 'approved',
    reviewers: [],
    unresolvedThreads: [],
    totalComments: 0,
    checks: [],
    lastFetchedAt: new Date('2026-06-27T10:05:00.000Z'),
    ...overrides,
  };
}

describe('findingKindClass', () => {
  test('maps every anomaly type to a styled finding kind (none renders as "undefined")', () => {
    for (const type of ANOMALY_TYPES) {
      expect(['permission', 'input', 'error', 'stuck'], type).toContain(findingKindClass(type, 'running'));
    }
  });

  test('a completed turn on needs_input is turn-complete; a mid-turn question is input', () => {
    expect(findingKindClass('needs_input', 'completed_turn')).toBe('turn-complete');
    expect(findingKindClass('needs_input', 'waiting_for_input')).toBe('input');
    expect(findingKindClass('needs_input', undefined)).toBe('input');
  });

  test('only needs_input becomes turn-complete', () => {
    expect(findingKindClass('stale_agent', 'completed_turn')).toBe('stuck');
    expect(findingKindClass('permission_blocked', 'completed_turn')).toBe('permission');
  });

  test('failures read as error, stalls as stuck, operator decisions as waiting', () => {
    expect(findingKindClass('repeated_error', 'running')).toBe('error');
    expect(findingKindClass('api_error', 'running')).toBe('error');
    expect(findingKindClass('backend_unreachable', 'running')).toBe('error');
    expect(findingKindClass('stale_agent', 'running')).toBe('stuck');
    expect(findingKindClass('merge_conflict', 'running')).toBe('stuck');
    expect(findingKindClass('permission_blocked', 'running')).toBe('permission');
    expect(findingKindClass('budget_exceeded', 'running')).toBe('input');
  });
});

describe('healthyDotClass', () => {
  test('returns "running" for agent with no events', () => {
    expect(healthyDotClass([])).toBe('running');
  });

  test('returns "running" for agent whose last event is tool_use', () => {
    const events: AgentEvent[] = [
      { type: 'session_start', sessionId: 's1', transcriptPath: '/tmp/t.jsonl' },
      { type: 'tool_use', sessionId: 's1', toolName: 'Bash', toolInput: { command: 'ls' } },
    ];
    expect(healthyDotClass(events)).toBe('running');
  });

  test('returns "done" for agent whose last event is stop', () => {
    const events: AgentEvent[] = [
      { type: 'session_start', sessionId: 's1', transcriptPath: '/tmp/t.jsonl' },
      { type: 'tool_use', sessionId: 's1', toolName: 'Bash', toolInput: { command: 'ls' } },
      { type: 'stop', sessionId: 's1', lastMessage: 'All done!' },
    ];
    expect(healthyDotClass(events)).toBe('done');
  });
});

describe('finding wait age', () => {
  test('formats day-old waits compactly', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-11T18:57:00Z'));

    expect(formatAge('2026-06-07T22:47:00Z')).toBe('3d');

    vi.useRealTimers();
  });

  test('uses pendingSignal.raisedAt instead of re-stamped anomaly.detectedAt', () => {
    const agent = {
      agentId: 'agent-1',
      events: [],
      turnState: 'completed_turn',
      pendingSignal: {
        kind: 'completion_ready',
        raisedAt: '2026-06-07T22:47:00Z',
      },
      anomaly: {
        agentId: 'agent-1',
        type: 'needs_input',
        severity: 'warning',
        explanation: 'Agent is waiting for review.',
        detectedAt: new Date('2026-06-11T18:49:00Z'),
      },
    } satisfies AgentState;

    expect(findingWaitStartedAt(agent)).toBe('2026-06-07T22:47:00Z');
  });

  test('picks the earliest wait among several findings', () => {
    const newer = {
      agentId: 'newer',
      events: [],
      anomaly: {
        agentId: 'newer',
        type: 'needs_input',
        severity: 'warning',
        explanation: 'newer wait',
        detectedAt: new Date('2026-06-11T18:50:00Z'),
      },
    } satisfies AgentState;
    const older = {
      agentId: 'older',
      events: [],
      turnState: 'completed_turn',
      pendingSignal: {
        kind: 'completion_ready',
        raisedAt: '2026-06-11T18:10:00Z',
      },
      anomaly: {
        agentId: 'older',
        type: 'needs_input',
        severity: 'warning',
        explanation: 'older wait',
        detectedAt: new Date('2026-06-11T18:49:00Z'),
      },
    } satisfies AgentState;

    expect(oldestFindingWaitStartedAt([newer, older])).toBe('2026-06-11T18:10:00Z');
    expect(oldestFindingWaitStartedAt([])).toBeUndefined();
    expect(oldestFindingWaitAgent([newer, older])?.agentId).toBe('older');
    expect(oldestFindingWaitAgent([])).toBeUndefined();
  });

  test('keeps the first finding when two waits share a timestamp', () => {
    const first = {
      agentId: 'first',
      events: [],
      anomaly: {
        agentId: 'first',
        type: 'needs_input',
        severity: 'warning',
        explanation: 'tied wait',
        detectedAt: new Date('2026-06-11T18:10:00Z'),
      },
    } satisfies AgentState;
    const second = {
      agentId: 'second',
      events: [],
      anomaly: {
        agentId: 'second',
        type: 'needs_input',
        severity: 'warning',
        explanation: 'tied wait',
        detectedAt: new Date('2026-06-11T18:10:00Z'),
      },
    } satisfies AgentState;

    expect(oldestFindingWaitAgent([first, second])?.agentId).toBe('first');
  });

  test('does not pick a completed or healthy row', () => {
    const healthy = {
      agentId: 'healthy',
      events: [],
      anomaly: null,
    } satisfies AgentState;
    const completed = {
      agentId: 'completed',
      events: [],
      taskStatus: 'completed',
      anomaly: {
        agentId: 'completed',
        type: 'needs_input',
        severity: 'warning',
        explanation: 'stale leftover',
        detectedAt: new Date('2026-06-11T17:00:00Z'),
      },
    } satisfies AgentState;
    const live = {
      agentId: 'live',
      events: [],
      anomaly: {
        agentId: 'live',
        type: 'needs_input',
        severity: 'warning',
        explanation: 'live wait',
        detectedAt: new Date('2026-06-11T18:50:00Z'),
      },
    } satisfies AgentState;

    expect(oldestFindingWaitAgent([completed, healthy, live])?.agentId).toBe('live');
    expect(oldestFindingWaitStartedAt([completed, healthy, live])).toEqual(
      new Date('2026-06-11T18:50:00Z'),
    );
  });

  test('formats a live oldest wait and keeps sub-two-minute findings visible', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-11T18:57:00Z'));

    expect(formatOldestFindingWait('2026-06-11T18:45:00Z')).toBe('12m');
    expect(formatOldestFindingWait('2026-06-11T18:56:00Z')).toBe('<2m');
    expect(formatOldestFindingWait(undefined)).toBeNull();
    expect(formatOldestFindingWait('not-a-date')).toBeNull();
    expect(formatOldestFindingWait('2026-06-11T19:00:00Z')).toBeNull();

    vi.useRealTimers();
  });
});

describe('agentProviderPresentation', () => {
  test('labels Claude Code as an Anthropic-backed agent', () => {
    expect(agentProviderPresentation('claude-code')).toMatchObject({
      label: 'Claude Code',
      provider: 'Anthropic',
    });
    expect(agentProviderPresentation('claude-code').iconPath).toMatch(/^M.+Z$/);
  });

  test('labels Codex CLI as an OpenAI-backed agent', () => {
    expect(agentProviderPresentation('codex-cli')).toMatchObject({
      label: 'Codex CLI',
      provider: 'OpenAI',
    });
    expect(agentProviderPresentation('codex-cli').iconPath).toMatch(/^M.+Z$/);
  });

  test('labels Grok Build as an xAI-backed agent with the product mark', () => {
    expect(agentProviderPresentation('grok-build')).toMatchObject({
      label: 'Grok Build',
      provider: 'xAI',
    });
    expect(agentProviderPresentation('grok-build').iconPath).toMatch(/^M.+Z$/);
    // Not the old placeholder X glyph
    expect(agentProviderPresentation('grok-build').iconPath).not.toContain('M3 3h3l6 8');
  });

  test('covers EVERY AGENT_TYPES member — the map is a total Record<AgentType> (jeanibarz/hermes-fleet#15)', () => {
    // tsconfig excludes src/frontend, so a new AgentType that is not added here
    // compiles but derefs undefined at render. This iterates the source of truth
    // so adding a type without its presentation entry fails loudly here.
    for (const type of AGENT_TYPES) {
      const p = agentProviderPresentation(type);
      expect(p, `missing AGENT_PROVIDER_PRESENTATION entry for ${type}`).toBeDefined();
      expect(p.label.length).toBeGreaterThan(0);
      expect(p.provider.length).toBeGreaterThan(0);
      expect(p.iconPath).toMatch(/^M.+Z$/);
    }
  });
});

describe('healthyStatusLabel', () => {
  test('returns "done" when last event is stop', () => {
    const events: AgentEvent[] = [
      { type: 'tool_use', sessionId: 's1', toolName: 'Bash', toolInput: { command: 'ls' } },
      { type: 'stop', sessionId: 's1', lastMessage: 'All done!' },
    ];
    expect(healthyStatusLabel(events, '2026-03-24T10:00:00.000Z')).toBe('done');
  });

  test('says the agent waits when its turn is still open after a stop', () => {
    const events: AgentEvent[] = [{ type: 'stop', sessionId: 's1', lastMessage: 'Waiting for the tests.' }];
    expect(healthyStatusLabel(events, undefined, 'running')).toBe('waiting on its own job');
    expect(healthyStatusLabel(events, undefined, 'completed_turn')).toBe('done');
    const ended: AgentEvent[] = [{ type: 'session_end', sessionId: 's1' }];
    expect(healthyStatusLabel(ended, undefined, 'running')).toBe('done');
  });

  test('returns formatted duration when last event is not stop', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-24T10:15:00.000Z'));
    const events: AgentEvent[] = [
      { type: 'tool_use', sessionId: 's1', toolName: 'Bash', toolInput: { command: 'ls' } },
    ];
    expect(healthyStatusLabel(events, '2026-03-24T10:00:00.000Z')).toBe('15m');
    vi.useRealTimers();
  });

  test('returns formatted duration when events are empty', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-24T10:05:00.000Z'));
    expect(healthyStatusLabel([], '2026-03-24T10:00:00.000Z')).toBe('5m');
    vi.useRealTimers();
  });
});

describe('healthyCurrentToolLabel', () => {
  test('returns a compact toolLabel when the last event is tool_use Read of auth.ts', () => {
    const events: AgentEvent[] = [
      { type: 'session_start', sessionId: 's1' },
      { type: 'tool_use', sessionId: 's1', toolName: 'Read', toolInput: { file_path: '/tmp/src/auth.ts' } },
    ];
    expect(healthyCurrentToolLabel(events)).toBe('Read auth.ts');
  });

  test('returns empty when the last event is stop', () => {
    const events: AgentEvent[] = [
      { type: 'tool_use', sessionId: 's1', toolName: 'Read', toolInput: { file_path: '/tmp/src/auth.ts' } },
      { type: 'stop', sessionId: 's1', lastMessage: 'All done!' },
    ];
    expect(healthyCurrentToolLabel(events)).toBe('');
  });

  test('returns empty when the last event is session_end', () => {
    const events: AgentEvent[] = [
      { type: 'tool_use', sessionId: 's1', toolName: 'Bash', toolInput: { command: 'pnpm test' } },
      { type: 'session_end', sessionId: 's1', reason: 'complete' },
    ];
    expect(healthyCurrentToolLabel(events)).toBe('');
  });

  test('returns empty when there is no tool event', () => {
    expect(healthyCurrentToolLabel([])).toBe('');
    expect(healthyCurrentToolLabel([{ type: 'session_start', sessionId: 's1' }])).toBe('');
  });
});

describe('projectLabel', () => {
  test('extracts last path segment from absolute path', () => {
    expect(projectLabel('/workspace/kookr')).toBe('kookr');
  });

  test('extracts last segment from deeply nested path', () => {
    expect(projectLabel('/workspace/projects/frontend/my-app')).toBe('my-app');
  });

  test('handles trailing slash', () => {
    expect(projectLabel('/workspace/kookr/')).toBe('kookr');
  });

  test('handles multiple trailing slashes', () => {
    expect(projectLabel('/workspace/kookr///')).toBe('kookr');
  });

  test('handles root path', () => {
    expect(projectLabel('/')).toBe('');
  });

  test('handles single segment (no slash)', () => {
    expect(projectLabel('kookr')).toBe('kookr');
  });

  test('returns empty string for undefined', () => {
    expect(projectLabel(undefined)).toBe('');
  });

  test('returns empty string for empty string', () => {
    expect(projectLabel('')).toBe('');
  });

  test('handles path with spaces', () => {
    expect(projectLabel('/workspace/my projects/cool app')).toBe('cool app');
  });

  test('handles path with dots', () => {
    expect(projectLabel('/workspace/.config/nvim')).toBe('nvim');
  });
});

describe('projectColor', () => {
  test('returns a number between 0 and 7', () => {
    const paths = [
      '/workspace/kookr',
      '/workspace/openclaw',
      '/workspace/aegiscore',
      '/tmp/test',
      '/usr/local/bin',
    ];
    for (const p of paths) {
      const color = projectColor(p);
      expect(color).toBeGreaterThanOrEqual(0);
      expect(color).toBeLessThan(8);
    }
  });

  test('returns the same color for the same path (deterministic)', () => {
    const path = '/workspace/kookr';
    const first = projectColor(path);
    const second = projectColor(path);
    expect(first).toBe(second);
  });

  test('returns different colors for different paths (likely)', () => {
    // Not guaranteed but with enough variety we expect at least some different colors
    const colors = new Set([
      projectColor('/workspace/kookr'),
      projectColor('/workspace/openclaw'),
      projectColor('/workspace/aegiscore'),
      projectColor('/tmp/project-a'),
      projectColor('/tmp/project-b'),
    ]);
    expect(colors.size).toBeGreaterThan(1);
  });

  test('returns 0 for undefined', () => {
    expect(projectColor(undefined)).toBe(0);
  });

  test('returns 0 for empty string', () => {
    expect(projectColor('')).toBe(0);
  });

  test('never returns negative values', () => {
    // Test a variety of paths including ones that might produce negative hashes
    const paths = ['/a', '/b', '/abc', '/xyz', '/123', '/-test', '/~user'];
    for (const p of paths) {
      expect(projectColor(p)).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('agentProviderPresentation', () => {
  test('labels Claude Code as an Anthropic-backed agent', () => {
    expect(agentProviderPresentation('claude-code')).toMatchObject({
      label: 'Claude Code',
      provider: 'Anthropic',
    });
    expect(agentProviderPresentation('claude-code').iconPath).toMatch(/^M.+Z$/);
  });

  test('labels Codex CLI as an OpenAI-backed agent', () => {
    expect(agentProviderPresentation('codex-cli')).toMatchObject({
      label: 'Codex CLI',
      provider: 'OpenAI',
    });
    expect(agentProviderPresentation('codex-cli').iconPath).toMatch(/^M.+Z$/);
  });

  test('labels Grok Build as an xAI-backed agent with the product mark', () => {
    expect(agentProviderPresentation('grok-build')).toMatchObject({
      label: 'Grok Build',
      provider: 'xAI',
    });
    expect(agentProviderPresentation('grok-build').iconPath).toMatch(/^M.+Z$/);
    expect(agentProviderPresentation('grok-build').iconPath).not.toContain('M3 3h3l6 8');
  });
});

describe('turnStateLabel (issue #358)', () => {
  test('completed_turn reads as an idle, review-ready turn', () => {
    expect(turnStateLabel('completed_turn')).toBe('Signaled complete — waiting for review');
  });

  test('running keeps active work distinct from an idle turn', () => {
    expect(turnStateLabel('running')).toBe('Running');
  });

  test('waiting_for_input and blocked have their own copy', () => {
    expect(turnStateLabel('waiting_for_input')).toBe('Waiting for your input');
    expect(turnStateLabel('blocked')).toBe('Blocked');
  });

  test('unknown and undefined render nothing', () => {
    expect(turnStateLabel('unknown')).toBe('');
    expect(turnStateLabel(undefined)).toBe('');
  });
});

describe('turnStateClass', () => {
  test('maps each turn state to a CSS suffix', () => {
    expect(turnStateClass('running')).toBe('running');
    expect(turnStateClass('waiting_for_input')).toBe('waiting');
    expect(turnStateClass('completed_turn')).toBe('complete');
    expect(turnStateClass('blocked')).toBe('blocked');
  });

  test('unknown and undefined yield no class', () => {
    expect(turnStateClass('unknown')).toBe('');
    expect(turnStateClass(undefined)).toBe('');
  });
});

describe('deriveTaskNextStepRecommendations', () => {
  test('suggests merged PR and playbook follow-up actions for a completed playbook task', () => {
    const recommendations = deriveTaskNextStepRecommendations(
      makeCompletedAgent({
        playbookId: 'oss-pr-lessons',
        playbookParameterValues: { repo: 'kookr-ai/kookr' },
      }),
      [makePr()],
    );

    expect(recommendations.map((recommendation) => recommendation.id)).toEqual([
      'merged-pr-kookr-ai-kookr-1151',
      'continue-playbook-oss-pr-lessons',
      'snapshot-reflect',
    ]);
    expect(recommendations[0]).toMatchObject({
      title: 'PR #1151 merged',
      actionLabel: 'Open PR #1151',
      action: { type: 'open-pr', href: 'https://github.com/kookr-ai/kookr/pull/1151' },
    });
    expect(recommendations[1]).toMatchObject({
      title: 'Continue the playbook',
      actionLabel: 'Launch follow-up',
      action: { type: 'relaunch' },
    });
  });

  test('suggests snapshot reflection as a maintenance action after completion', () => {
    const recommendations = deriveTaskNextStepRecommendations(makeCompletedAgent());

    expect(recommendations).toEqual([{
      id: 'snapshot-reflect',
      title: 'Capture a task snapshot',
      detail: 'Run snapshot reflection now to preserve what happened and surface reusable follow-up notes.',
      actionLabel: 'Run snapshot',
      action: { type: 'snapshot-reflect' },
    }]);
  });

  test('does not suggest next steps for active tasks', () => {
    expect(deriveTaskNextStepRecommendations(makeCompletedAgent({ taskStatus: 'inProgress' }))).toEqual([]);
  });
});

describe('worktreeHealthLabel (F14)', () => {
  test('missing states say "worktree" so the badge is unambiguous', () => {
    expect(worktreeHealthLabel('missing_unexpectedly')).toBe('worktree missing');
    expect(worktreeHealthLabel('missing')).toBe('worktree missing');
  });

  test('registry-stale flag wins over health', () => {
    expect(worktreeHealthLabel('missing_unexpectedly', true)).toBe('git stale');
  });

  test('ok and undefined render no badge', () => {
    expect(worktreeHealthLabel('ok')).toBe('');
    expect(worktreeHealthLabel(undefined)).toBe('');
  });

  test('other states keep their short labels', () => {
    expect(worktreeHealthLabel('stale')).toBe('stale');
    expect(worktreeHealthLabel('cleaned_up')).toBe('cleaned up');
  });
});

describe('worktreeHealthTitle (F14)', () => {
  test('missing_unexpectedly explains the working copy may be gone and to check before sending work', () => {
    const title = worktreeHealthTitle('missing_unexpectedly');
    expect(title).toBe(
      "Worktree directory is missing unexpectedly — the agent's working copy may have been deleted. Check the session before sending new work.",
    );
  });

  test('legacy missing carries the same working-copy warning', () => {
    expect(worktreeHealthTitle('missing')).toContain("the agent's working copy may have been deleted");
    expect(worktreeHealthTitle('missing')).toContain('Check the session before sending new work.');
  });

  test('registry-stale flag wins over health', () => {
    expect(worktreeHealthTitle('missing_unexpectedly', true)).toBe(
      'Worktree registry refresh failed; showing stale git state',
    );
  });

  test('ok and undefined render no tooltip', () => {
    expect(worktreeHealthTitle(undefined)).toBe('');
  });
});

describe('taskStatusLabel', () => {
  test('maps raw task-status enums to human labels', () => {
    expect(taskStatusLabel('open')).toBe('Open');
    expect(taskStatusLabel('pending')).toBe('Pending');
    expect(taskStatusLabel('inProgress')).toBe('In progress');
    expect(taskStatusLabel('completed')).toBe('Completed');
    expect(taskStatusLabel('terminated')).toBe('Terminated');
    expect(taskStatusLabel('cancelled')).toBe('Cancelled');
  });

  test('falls back to the raw value for unknown statuses and empty for undefined', () => {
    expect(taskStatusLabel('someFutureStatus')).toBe('someFutureStatus');
    expect(taskStatusLabel(undefined)).toBe('');
  });
});

describe('findingTypeLabel', () => {
  function agent(type: NonNullable<AgentState['anomaly']>['type'], overrides: Partial<AgentState> = {}): AgentState {
    return {
      agentId: 'agent-1',
      events: [],
      anomaly: {
        agentId: 'agent-1',
        type,
        severity: 'warning',
        explanation: 'Waiting',
        detectedAt: new Date('2026-06-21T00:00:00.000Z'),
      },
      ...overrides,
    };
  }

  test('uses curated labels for protocol anomaly types', () => {
    expect(findingTypeLabel(agent('api_error'))).toBe('API Error');
    expect(findingTypeLabel(agent('merge_conflict'))).toBe('Merge Conflict');
    expect(findingTypeLabel(agent('permission_blocked'))).toBe('Permission');
    expect(findingTypeLabel(agent('backend_unreachable'))).toBe('Backend Unreachable');
  });

  test('distinguishes completed-turn signals from explicit input requests', () => {
    expect(findingTypeLabel(agent('needs_input'))).toBe('Needs Input');
    expect(findingTypeLabel(agent('needs_input', { turnState: 'completed_turn' }))).toBe('Signaled Complete');
  });

  test('anomalyTypeLabel is type-only so chips do not split needs_input by turn state', () => {
    expect(anomalyTypeLabel('permission_blocked')).toBe('Permission');
    expect(anomalyTypeLabel('needs_input')).toBe('Needs Input');
    expect(anomalyTypeLabel('future_kind')).toBe('future kind');
  });
});

describe('cacheHitRatio / formatCacheHit', () => {
  function usage(overrides: Partial<TokenUsage> = {}): TokenUsage {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      ...overrides,
    };
  }

  test('returns null / empty string when there is no billed input (zero-cache, zero-input)', () => {
    expect(cacheHitRatio(usage())).toBeNull();
    expect(cacheHitRatio(undefined)).toBeNull();
    expect(formatCacheHit(usage())).toBe('');
    expect(formatCacheHit(undefined)).toBe('');
  });

  test('yields a well-defined 0% when input was paid in full with no cache reads', () => {
    const u = usage({ inputTokens: 1000, cacheReadTokens: 0 });
    expect(cacheHitRatio(u)).toBe(0);
    expect(formatCacheHit(u)).toBe('0%');
  });

  test('computes the mixed cache-hit ratio over inputTokens + cacheReadTokens', () => {
    // 8500 read / (1500 fresh + 8500 read) = 0.85
    const u = usage({ inputTokens: 1500, cacheReadTokens: 8500 });
    expect(cacheHitRatio(u)).toBeCloseTo(0.85, 5);
    expect(formatCacheHit(u)).toBe('85%');
  });

  test('all input served from cache reads as 100%', () => {
    const u = usage({ inputTokens: 0, cacheReadTokens: 4000 });
    expect(cacheHitRatio(u)).toBe(1);
    expect(formatCacheHit(u)).toBe('100%');
  });

  test('rounds a non-exact ratio to the nearest whole percent', () => {
    // 2 read / (1 fresh + 2 read) = 0.6666… → rounds up to 67%
    const u = usage({ inputTokens: 1, cacheReadTokens: 2 });
    expect(cacheHitRatio(u)).toBeCloseTo(2 / 3, 5);
    expect(formatCacheHit(u)).toBe('67%');
  });
});

describe('formatCost', () => {
  test('separates thousands and keeps small amounts as they were', () => {
    expect(formatCost(64280.24)).toBe('$64,280.24');
    expect(formatCost(999.5)).toBe('$999.50');
    expect(formatCost(0.5)).toBe('$0.50');
    expect(formatCost(0.0012)).toBe('$0.0012');
  });
});

describe('formatCostRate', () => {
  const START = '2026-06-11T10:00:00.000Z';

  test('one-hour fixture is total cost as $X.XX/h', () => {
    const nowMs = Date.parse('2026-06-11T11:00:00.000Z');
    expect(formatCostRate(4, START, nowMs)).toBe('$4.00/h');
  });

  test('omits the rate when the session is younger than two minutes', () => {
    const justUnderFloor = Date.parse(START) + 119_999;
    expect(formatCostRate(4, START, justUnderFloor)).toBe('');
  });

  test('shows the rate at the two-minute floor (same cutoff as formatAge)', () => {
    const atFloor = Date.parse(START) + 120_000;
    // $4 over 2 minutes = $120/h
    expect(formatCostRate(4, START, atFloor)).toBe('$120.00/h');
    vi.useFakeTimers();
    vi.setSystemTime(new Date(atFloor));
    expect(formatAge(START)).toBe('2m');
    vi.useRealTimers();
  });

  test('omits the rate when cost or start is missing, zero, or invalid', () => {
    const nowMs = Date.parse('2026-06-11T11:00:00.000Z');
    expect(formatCostRate(undefined, START, nowMs)).toBe('');
    expect(formatCostRate(0, START, nowMs)).toBe('');
    expect(formatCostRate(-1, START, nowMs)).toBe('');
    expect(formatCostRate(Number.NaN, START, nowMs)).toBe('');
    expect(formatCostRate(Number.POSITIVE_INFINITY, START, nowMs)).toBe('');
    expect(formatCostRate(4, undefined, nowMs)).toBe('');
    expect(formatCostRate(4, 'not-a-date', nowMs)).toBe('');
    expect(formatCostRate(4, START, Date.parse('2026-06-11T09:00:00.000Z'))).toBe('');
  });

  test('never returns NaN or Infinity in the string', () => {
    const nowMs = Date.parse('2026-06-11T11:00:00.000Z');
    const samples = [
      formatCostRate(4, START, nowMs),
      formatCostRate(4, START, Date.parse(START) + 119_999),
      formatCostRate(0, START, nowMs),
      formatCostRate(Number.NaN, START, nowMs),
      formatCostRate(Number.POSITIVE_INFINITY, START, nowMs),
    ];
    for (const sample of samples) {
      expect(sample).not.toMatch(/NaN|Infinity/i);
    }
  });
});

describe('formatDuration (issue #2737)', () => {
  test('freezes at finishedAt - startedAt for a completed task, unchanged across re-renders', () => {
    const startedAt = '2026-08-19T10:00:00.000Z';
    const finishedAt = '2026-08-19T12:41:00.000Z'; // 2h 41m later

    // Set "now" far past finishedAt to prove the live counter is not used.
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-20T06:00:00.000Z'));
      const first = formatDuration(startedAt, finishedAt);
      expect(first).toBe('2h 41m');

      // Advance the clock; a frozen duration must not change.
      vi.setSystemTime(new Date('2026-08-21T06:00:00.000Z'));
      const second = formatDuration(startedAt, finishedAt);
      expect(second).toBe(first);
    } finally {
      vi.useRealTimers();
    }
  });

  test('keeps ticking against now when no end time is given (live task)', () => {
    const startedAt = '2026-08-20T10:00:00.000Z';

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-20T10:30:00.000Z'));
      expect(formatDuration(startedAt)).toBe('30m');

      vi.setSystemTime(new Date('2026-08-20T11:15:00.000Z'));
      expect(formatDuration(startedAt)).toBe('1h 15m');
    } finally {
      vi.useRealTimers();
    }
  });

  test('returns empty string when startedAt is absent', () => {
    expect(formatDuration(undefined, '2026-08-20T12:00:00.000Z')).toBe('');
    expect(formatDuration()).toBe('');
  });

  test('returns empty string for an unparseable startedAt instead of "NaNh NaNm"', () => {
    expect(formatDuration('not-a-date')).toBe('');
    expect(formatDuration('not-a-date', '2026-08-20T12:00:00.000Z')).toBe('');
  });

  test('falls back to the live clock when endedAt is unparseable', () => {
    const startedAt = '2026-08-20T10:00:00.000Z';
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-20T10:45:00.000Z'));
      // A present-but-invalid finishedAt must not render "NaNh NaNm"; it ticks live.
      expect(formatDuration(startedAt, 'not-a-date')).toBe('45m');
    } finally {
      vi.useRealTimers();
    }
  });

  test('renders "<1m" for a zero or clock-skewed (finishedAt before startedAt) duration', () => {
    const startedAt = '2026-08-20T10:00:00.000Z';
    expect(formatDuration(startedAt, startedAt)).toBe('<1m');
    expect(formatDuration(startedAt, '2026-08-20T09:59:00.000Z')).toBe('<1m');
  });
});

describe('finishedOutcomeLabel', () => {
  test.each([
    [{ taskStatus: 'terminated', launchFailure: 'boom' }, 'Did not start'],
    [{ taskStatus: 'cancelled', launchFailure: 'boom' }, 'Did not start'],
    [{ taskStatus: 'terminated', reapOutcome: 'delivered_then_hung' }, 'Delivered then hung'],
    [{ taskStatus: 'terminated' }, 'Terminated'],
    [{ taskStatus: 'cancelled' }, 'Cancelled'],
    [{ taskStatus: 'completed' }, 'Completed'],
  ] as const)('%o reads "%s"', (agent, label) => {
    expect(finishedOutcomeLabel(agent)).toBe(label);
  });
});

describe('archivedTaskToAgentState (issue #2760)', () => {
  test('an archived task whose launch failed still says why', () => {
    const agent = archivedTaskToAgentState({
      archivedAt: '2026-12-24T00:00:00.000Z',
      lastActivityMs: Date.parse('2026-12-24T00:00:00.000Z'),
      task: { id: 'task-f', status: 'terminated', cwd: '/tmp/kookr', disposition: { reason: 'launch_error', detail: 'boom' } },
    });
    expect(agent.launchFailure).toBe('boom');
    expect(finishedOutcomeLabel(agent)).toBe('Did not start');
  });

  test('drops prompt openers from a prompt-derived archived name (#3561 slice 3)', () => {
    const record = (task: Record<string, unknown>) => archivedTaskToAgentState({
      archivedAt: '2026-11-01T00:00:00.000Z',
      lastActivityMs: Date.parse('2026-11-01T12:00:00.000Z'),
      task: { id: 'task-a', status: 'completed', cwd: '/tmp/kookr', ...task },
    });
    // Stored before the flag survived: the name repeats the prompt's first line.
    expect(record({
      name: 'Can you resolve the failing PR pipeline',
      userPrompt: 'Can you resolve the failing PR pipeline\nDetails…',
    }).taskName).toBe('Resolve the failing PR pipeline');
    expect(record({ name: 'Your job is to fix X', autoNamed: true, userPrompt: '' }).taskName).toBe('Fix X');
    // No name: the prompt fallback is stripped too.
    expect(record({ userPrompt: 'Please tidy the docs' }).taskName).toBe('Tidy the docs');
    // A chosen name that does not repeat the prompt is shown as written.
    expect(record({ name: 'You are here map', userPrompt: 'Draw the venue map' }).taskName).toBe('You are here map');
  });

  test('projects an archive record into a Completed-row AgentState', () => {
    const agent = archivedTaskToAgentState({
      archivedAt: '2026-08-01T00:00:00.000Z',
      lastActivityMs: Date.parse('2026-08-01T12:00:00.000Z'),
      task: {
        id: 'task-9',
        name: 'Ship archive UI',
        status: 'cancelled',
        cwd: '/tmp/kookr',
        createdAt: '2026-08-01T10:00:00.000Z',
        finishedAt: '2026-08-01T12:00:00.000Z',
        tokenUsage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.02, model: 'gpt-5.3-codex' },
        launchIntent: { schemaVersion: 1, agentType: 'codex-cli', model: 'gpt-5.3-codex' },
        sessions: [{ tmuxSession: 'sess-9', agentType: 'codex-cli', cwd: '/tmp/kookr' }],
      },
    });
    expect(agent).toMatchObject({
      agentId: 'done-task-9',
      taskId: 'task-9',
      taskName: 'Ship archive UI',
      taskStatus: 'cancelled',
      agentType: 'codex-cli',
      taskCreatedAt: '2026-08-01T10:00:00.000Z',
      finishedAt: '2026-08-01T12:00:00.000Z',
      terminalAt: '2026-08-01T12:00:00.000Z',
      terminalAtSource: 'finished_at',
      archivedAt: '2026-08-01T00:00:00.000Z',
      // The facts column's Model row (#3559) survives the archive round trip.
      tokenUsage: { model: 'gpt-5.3-codex' },
      requestedModel: 'gpt-5.3-codex',
    });
  });

  test('selects the latest dated session and labels the terminal-time fallback source', () => {
    const agent = archivedTaskToAgentState({
      archivedAt: '2026-08-03T00:00:00.000Z',
      lastActivityMs: Date.parse('2026-08-03T12:00:00.000Z'),
      task: {
        id: 'task-sessions',
        status: 'terminated',
        sessions: [
          { tmuxSession: 'old', createdAt: '2026-08-01T10:00:00.000Z', cwd: '/old' },
          { tmuxSession: 'new', createdAt: '2026-08-02T10:00:00.000Z', cwd: '/new', lastEventAt: '2026-08-02T11:00:00.000Z' },
        ],
      },
    });

    expect(agent).toMatchObject({
      cwd: '/new',
      sessionCreatedAt: '2026-08-02T10:00:00.000Z',
      terminalAt: '2026-08-02T11:00:00.000Z',
      terminalAtSource: 'last_session_activity',
    });
  });

  test.each([
    [{ terminalReceipt: { at: '2026-08-01T11:00:00.000Z' }, finishedAt: '2026-08-01T12:00:00.000Z' }, 'terminal_receipt', '2026-08-01T11:00:00.000Z'],
    [{ terminatedAt: '2026-08-01T12:00:00.000Z' }, 'terminated_at', '2026-08-01T12:00:00.000Z'],
    [{ updatedAt: '2026-08-01T13:00:00.000Z' }, 'task_updated_at', '2026-08-01T13:00:00.000Z'],
    [{}, 'archive_last_activity', '2026-08-01T14:00:00.000Z'],
  ] as const)('labels terminal time from %s', (taskFields, source, at) => {
    const agent = archivedTaskToAgentState({
      archivedAt: '2026-08-01T15:00:00.000Z',
      lastActivityMs: Date.parse('2026-08-01T14:00:00.000Z'),
      task: { id: 'task-time-source', status: 'cancelled', ...taskFields },
    });

    expect(agent).toMatchObject({ terminalAt: at, terminalAtSource: source });
  });

  test('drops a completionDigest that has no bullets array', () => {
    const agent = archivedTaskToAgentState({
      archivedAt: '2026-08-01T00:00:00.000Z',
      lastActivityMs: 1,
      task: {
        id: 'task-9',
        status: 'completed',
        completionDigest: { filesChanged: [] },
      },
    });
    expect(agent?.completionDigest).toBeUndefined();
  });

  test('returns null when the record has no task id', () => {
    expect(archivedTaskToAgentState({
      archivedAt: '2026-08-01T00:00:00.000Z',
      lastActivityMs: 1,
      task: { status: 'completed' },
    })).toBeNull();
  });

  test('carries a valid completionFeedback onto the row (issue #3097)', () => {
    const agent = archivedTaskToAgentState({
      archivedAt: '2026-08-01T00:00:00.000Z',
      lastActivityMs: 1,
      task: {
        id: 'task-9',
        status: 'completed',
        completionFeedback: { rating: 'down', note: 'regressed', downReason: 'agent_behavior' },
      },
    });
    expect(agent?.completionFeedback).toEqual({
      rating: 'down',
      note: 'regressed',
      downReason: 'agent_behavior',
    });
  });

  test('drops a completionFeedback with an invalid rating', () => {
    const agent = archivedTaskToAgentState({
      archivedAt: '2026-08-01T00:00:00.000Z',
      lastActivityMs: 1,
      task: {
        id: 'task-9',
        status: 'completed',
        completionFeedback: { rating: 'meh', note: 'x' },
      },
    });
    expect(agent?.completionFeedback).toBeUndefined();
  });
});
