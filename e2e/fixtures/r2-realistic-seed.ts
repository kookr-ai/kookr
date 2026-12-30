/**
 * Deterministic, realistic production-scale seed fixture for the R2 UI
 * overhaul Playwright gate (`e2e/ui-overhaul-r2-gate.spec.ts`).
 *
 * Uses existing `/api/test/*` reset/spend endpoints plus `page.route` and
 * `page.routeWebSocket` (mirroring `e2e/fleet-vitals-fixtures.ts`) so
 * `e2e/test-server.ts` stays unmodified and every seeded condition is
 * deterministic across developer hosts and CI runners.
 *
 * Seeded fleet profile:
 * - 25 tasks/agents: active, 2 hungSuspect, 1 permission-blocked, 9 completed
 *   with missing-digest, 1 merged delivery mismatch (PR #1478 vs receipt #1585),
 *   and 19 unpriced `agy-cli` runs.
 * - 68 repositories with long `jeanibarz/...` prefixes.
 * - 56 paused schedules (8 timeout-paused, 48 operator-paused) + 4 active.
 * - VRAM 93% (`fleetVitals` + matching `resourceStatus`).
 * - Relay auth outage (`oauth_org_not_allowed`).
 * - Shadowed noisy detector (`api_error`: 149/200 = 74.5%, TTL 7d).
 * - `bypassAllPermissions: true`, `quotaStatus`, and `cost24h` ($42.85 / 24h).
 */
import type { APIRequestContext, Page, WebSocketRoute } from '@playwright/test';
import type { AgentState } from '../../src/shared/contracts/agent-state.js';
import type { CostComparisonResponse, PerTaskRow } from '../../src/shared/contracts/cost-comparison.js';
import type { QuarantineEntry } from '../../src/shared/contracts/detector-quarantine.js';
import type { FleetVitalsHistoryPoint, FleetVitalsSample } from '../../src/shared/contracts/fleet-vitals.js';
import type { GitHubPRState } from '../../src/shared/contracts/github.js';
import type { OutcomeLedgerResponse } from '../../src/shared/contracts/outcome-ledger.js';
import type { ProjectSummary } from '../../src/shared/contracts/project-summary.js';
import type { QuotaStatus } from '../../src/shared/contracts/quota.js';
import type { RelayConnectionStatusResponse } from '../../src/shared/contracts/relay-connection.js';
import type { ScheduleResponse, ScheduleStatusSnapshot } from '../../src/shared/contracts/schedule.js';
import { resetServer } from '../reset-server.js';
import { vitalsHistory, vitalsSample } from '../fleet-vitals-fixtures.js';

const GIB = 1_073_741_824;
const ANCHOR_ISO = '2026-12-30T10:30:00.000Z';
const ANCHOR_MS = Date.parse(ANCHOR_ISO);

export const R2_SEED_COUNTS = {
  totalTasks: 25,
  repos: 68,
  pausedSchedules: 56,
  timeoutPausedSchedules: 8,
  activeSchedules: 4,
  vramPercent: 93,
  unpricedAgyRuns: 19,
  missingDigestReceipts: 9,
  prNumber: 1478,
  receiptPrNumber: 1585,
  relayErrorCode: 'oauth_org_not_allowed',
  shadowedDetector: 'api_error',
  shadowedFireRate: 0.745,
  cost24hUsd: 42.85,
} as const;

export interface SeedR2Options {
  /** Inject spend drift between Outcome Ledger and Cost Comparison (Wave 3 parity-RED check). */
  costDriftUsd?: number;
  /** Override `bypassAllPermissions` flag on the WS snapshot. Defaults to `true`. */
  bypassAllPermissions?: boolean;
  /** Override VRAM utilization percent. Defaults to `93`. */
  vramPercent?: number;
}

export interface R2SeedHandle {
  counts: typeof R2_SEED_COUNTS;
  agents: AgentState[];
  projects: ProjectSummary[];
  schedules: ScheduleResponse[];
  quotaStatus: QuotaStatus;
  vitals: FleetVitalsSample;
  pushVitals: (override?: FleetVitalsSample) => void;
}

function buildResourceStatus(sample: FleetVitalsSample) {
  const { machine } = sample;
  return {
    source: { kind: 'server-host' },
    sampledAt: new Date(sample.sampledAtMs).toISOString(),
    sampleGapMs: 2_000,
    timerDriftMs: 0,
    host: {
      cpuUsagePercent: machine.cpuUsagePercent,
      memoryUsedPercent: machine.memoryUsedPercent,
      memoryFreeBytes: machine.memoryTotalBytes === null || machine.memoryUsedBytes === null
        ? null
        : machine.memoryTotalBytes - machine.memoryUsedBytes,
      memoryTotalBytes: machine.memoryTotalBytes,
      dataDirectory: {
        path: '/data',
        diskFreeBytes: 42 * GIB,
        diskTotalBytes: 512 * GIB,
        diskFreePercent: 8.2,
      },
    },
    server: {
      eventLoopDelayP95Ms: machine.serverLoopDelayP95Ms,
      processRssBytes: 248 * 1_048_576,
      processHeapUsedBytes: 112 * 1_048_576,
      processHeapTotalBytes: 148 * 1_048_576,
    },
    unavailable: machine.cpuUsagePercent === null ? ['cpu_warming_up'] : [],
  };
}

function buildProjects(): ProjectSummary[] {
  const suffixes = [
    'kookr-control-plane',
    'kookr-ui-overhaul-workbench',
    'hermes-fleet-orchestrator',
    'agent-notebook-runtime',
    'codex-claude-compat-fork',
    'relay-edge-gateway',
    'telemetry-ingest-pipeline',
    'scheduler-recovery-daemon',
  ];
  return Array.from({ length: R2_SEED_COUNTS.repos }, (_, idx) => {
    const num = String(idx + 1).padStart(2, '0');
    const base = suffixes[idx % suffixes.length];
    const slug = idx < suffixes.length ? base : `${base}-service-${num}`;
    const repo = `jeanibarz/${slug}`;
    return {
      project: `github.com/${repo}`,
      displayName: repo,
      color: idx % 8,
      activeAgents: idx < 10 ? 1 : 0,
      stalledAgents: idx === 3 || idx === 4 ? 1 : 0,
      findingCount: idx === 3 || idx === 4 || idx === 5 ? 1 : 0,
      todayPrCount: idx < 4 ? 1 : 0,
      weekPrCount: idx < 12 ? 2 : 0,
      openContributionAttempts: idx === 1 ? 1 : 0,
      recentTasks: [],
      tracked: true,
      localPath: `/home/user/projects/${slug}`,
      costUsd: idx < 6 ? Number((4.5 + idx * 1.15).toFixed(2)) : undefined,
      costPartial: idx < 4 ? true : undefined,
    };
  });
}

function buildAgents(projects: ProjectSummary[]): AgentState[] {
  const agents: AgentState[] = [];
  const makeIso = (minutesAgo: number) => new Date(ANCHOR_MS - minutesAgo * 60_000).toISOString();

  // 1-19: Unpriced AGY CLI runs (no positive finite costUsd => counted by countUnpricedLiveAgents).
  // Indices 0..9 are active/hung/permission; indices 10..18 are 9 completed missing-digest runs.
  for (let i = 0; i < R2_SEED_COUNTS.unpricedAgyRuns; i += 1) {
    const project = projects[i % projects.length];
    const isHungSuspect = i === 3 || i === 4;
    const isPermissionBlocked = i === 5;
    const isMissingDigest = i >= 10 && i < 19;
    const id = `r2-agy-${String(i + 1).padStart(2, '0')}`;
    const taskId = `task-agy-${String(i + 1).padStart(2, '0')}`;

    const agent: Record<string, unknown> = {
      agentId: id,
      taskId,
      taskName: isMissingDigest
        ? `AGY unverified receipt #${i - 9}`
        : isHungSuspect
          ? `AGY hung-suspect worker ${i - 2}`
          : isPermissionBlocked
            ? 'AGY awaiting Bash permission'
            : `AGY active fleet task ${i + 1}`,
      description: isMissingDigest
        ? `Completed AGY task ${i + 1} without deterministic completion digest`
        : `Deterministic R2 seed task ${i + 1}`,
      cwd: project.localPath,
      projectId: project.project,
      projectDisplayLabel: project.displayName,
      agentType: 'agy-cli',
      taskStatus: isMissingDigest ? 'completed' : 'inProgress',
      turnState: isMissingDigest ? 'completed_turn' : 'working',
      taskCreatedAt: makeIso(90 + i * 7),
      sessionCreatedAt: makeIso(85 + i * 7),
      startedAt: makeIso(85 + i * 7),
      ...(isMissingDigest ? { finishedAt: makeIso(12 + i), terminalAt: makeIso(12 + i) } : {}),
      events: [],
      anomaly: isHungSuspect
        ? {
            agentId: id,
            type: 'stale_agent',
            severity: 'warning',
            explanation: 'No hook events or output updates observed for 18 minutes.',
            detectedAt: makeIso(18),
            confidence: 'medium',
          }
        : isPermissionBlocked
          ? {
              agentId: id,
              type: 'permission_blocked',
              severity: 'critical',
              explanation: 'Waiting for Bash permission on pnpm test:integration.',
              detectedAt: makeIso(7),
              confidence: 'high',
            }
          : null,
      ...(isHungSuspect ? { stuckReason: 'hung_suspect' } : {}),
      lastEventSeq: 12 + i,
    };
    agents.push(agent as unknown as AgentState);
  }

  // 20: Merged delivery with PR #1478 vs receipt #1585 mismatch (claude-code, priced).
  const mismatchProject = projects[0];
  agents.push({
    agentId: 'r2-claude-pr-mismatch',
    taskId: 'task-pr-1478-receipt-1585',
    taskName: 'Reconcile PR #1478 against receipt #1585',
    description: 'Live PR #1478 merged while stored completion receipt still references #1585.',
    cwd: mismatchProject.localPath,
    projectId: mismatchProject.project,
    projectDisplayLabel: mismatchProject.displayName,
    agentType: 'claude-code',
    taskStatus: 'terminated',
    reapOutcome: 'delivered_then_hung',
    taskCreatedAt: makeIso(180),
    startedAt: makeIso(178),
    finishedAt: makeIso(42),
    terminalAt: makeIso(42),
    events: [],
    anomaly: null,
    tokenUsage: {
      inputTokens: 84_000,
      outputTokens: 12_500,
      cacheReadTokens: 610_000,
      cacheWriteTokens: 45_000,
      costUsd: 8.40,
      model: 'claude-sonnet-4-5',
    },
    completionDigest: {
      bullets: ['Delivered changes under PR #1478; legacy receipt reference recorded #1585.'],
      filesChanged: ['src/frontend/components/TopBar.tsx'],
      testSummary: 'vitest run passed (42/42)',
      prUrls: [`https://github.com/jeanibarz/kookr-control-plane/pull/${R2_SEED_COUNTS.prNumber}`],
      mergeCommit: 'abc1234def567890',
      verificationCommands: ['pnpm typecheck'],
    },
    lastEventSeq: 41,
  } as unknown as AgentState);

  // 21-25: Priced active & completed Claude/Codex/Grok tasks.
  const pricedSpecs: Array<{
    agentId: string;
    taskId: string;
    taskName: string;
    agentType: AgentState['agentType'];
    taskStatus: AgentState['taskStatus'];
    costUsd: number;
    verified: boolean;
  }> = [
    {
      agentId: 'r2-claude-active-01',
      taskId: 'task-claude-active-01',
      taskName: 'Tighten TopBar flex wrapping budget',
      agentType: 'claude-code',
      taskStatus: 'inProgress',
      costUsd: 9.20,
      verified: false,
    },
    {
      agentId: 'r2-codex-active-01',
      taskId: 'task-codex-active-01',
      taskName: 'Audit Settings > Sharing action layout',
      agentType: 'codex-cli',
      taskStatus: 'inProgress',
      costUsd: 6.15,
      verified: false,
    },
    {
      agentId: 'r2-grok-active-01',
      taskId: 'task-grok-active-01',
      taskName: 'Inspect schedule pause-all placement',
      agentType: 'grok-build',
      taskStatus: 'inProgress',
      costUsd: 4.30,
      verified: false,
    },
    {
      agentId: 'r2-claude-done-01',
      taskId: 'task-claude-done-01',
      taskName: 'Add keyboard focus restore on Escape',
      agentType: 'claude-code',
      taskStatus: 'completed',
      costUsd: 7.45,
      verified: true,
    },
    {
      agentId: 'r2-codex-done-01',
      taskId: 'task-codex-done-01',
      taskName: 'Fix scrollable-region-focusable on scatter',
      agentType: 'codex-cli',
      taskStatus: 'completed',
      costUsd: 7.35,
      verified: true,
    },
  ];

  pricedSpecs.forEach((spec, idx) => {
    const project = projects[(idx + 1) % projects.length];
    agents.push({
      agentId: spec.agentId,
      taskId: spec.taskId,
      taskName: spec.taskName,
      description: spec.taskName,
      cwd: project.localPath,
      projectId: project.project,
      projectDisplayLabel: project.displayName,
      agentType: spec.agentType,
      taskStatus: spec.taskStatus,
      turnState: spec.taskStatus === 'completed' ? 'completed_turn' : 'working',
      taskCreatedAt: makeIso(120 + idx * 11),
      startedAt: makeIso(118 + idx * 11),
      ...(spec.taskStatus === 'completed' ? { finishedAt: makeIso(20 + idx), terminalAt: makeIso(20 + idx) } : {}),
      events: [],
      anomaly: null,
      tokenUsage: {
        inputTokens: 50_000 + idx * 4_000,
        outputTokens: 8_000 + idx * 1_000,
        cacheReadTokens: 180_000,
        cacheWriteTokens: 12_000,
        costUsd: spec.costUsd,
        model: spec.agentType === 'claude-code' ? 'claude-sonnet-4-5' : 'gpt-5-codex',
      },
      ...(spec.verified
        ? {
            completionDigest: {
              bullets: [`Verified completion for ${spec.taskName}`],
              filesChanged: ['src/frontend/components/RouteViews.tsx'],
              testSummary: 'passed',
              verificationCommands: ['pnpm check:frontend'],
            },
          }
        : {}),
      lastEventSeq: 20 + idx,
    } as unknown as AgentState);
  });

  return agents;
}

function buildSchedules(): { schedules: ScheduleResponse[]; status: ScheduleStatusSnapshot } {
  const schedules: ScheduleResponse[] = [];
  const pausedByFailure: NonNullable<ScheduleStatusSnapshot['schedulesPausedByFailure']> = [];

  // 8 timeout-paused schedules.
  for (let i = 0; i < R2_SEED_COUNTS.timeoutPausedSchedules; i += 1) {
    const id = `sched-timeout-${String(i + 1).padStart(2, '0')}`;
    const name = `Timeout-paused sweep #${i + 1}`;
    const heldAt = new Date(ANCHOR_MS - (i + 1) * 3_600_000).toISOString();
    schedules.push({
      id,
      name,
      enabled: false,
      operatorHold: true,
      holdSource: 'daemon',
      heldAt,
      stopReason: 'consecutive_failures',
      consecutiveFailures: 3,
      cron: '0 * * * *',
      cronDescription: 'Every hour',
      nextRunAt: null,
      playbook: { path: 'playbooks/nightly-audit.md', parameters: {} },
      cwd: `/home/user/projects/kookr-control-plane-${i + 1}`,
      lastRunAt: heldAt,
      lastRunStatus: 'failed',
      latestExecution: {
        receiptId: `exec-${id}`,
        executionToken: `tok-${id}`,
        trigger: 'cron',
        evaluatedAt: heldAt,
        outcome: 'cancelled',
        terminalReason: {
          reasonCode: 'timeout',
          source: 'watchdog',
          at: heldAt,
        },
      },
      executionLedger: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: heldAt,
    });
    pausedByFailure.push({
      id,
      name,
      consecutiveFailures: 3,
      lastTerminalReason: {
        reasonCode: 'timeout',
        source: 'watchdog',
        at: heldAt,
      },
    });
  }

  // 48 operator-paused schedules => 56 paused total.
  const operatorPausedCount = R2_SEED_COUNTS.pausedSchedules - R2_SEED_COUNTS.timeoutPausedSchedules;
  for (let i = 0; i < operatorPausedCount; i += 1) {
    const id = `sched-paused-${String(i + 1).padStart(2, '0')}`;
    const heldAt = new Date(ANCHOR_MS - (i + 10) * 3_600_000).toISOString();
    schedules.push({
      id,
      name: `Paused maintenance job #${i + 1}`,
      enabled: false,
      operatorHold: true,
      holdSource: 'operator',
      heldAt,
      cron: '30 2 * * *',
      cronDescription: 'Daily at 02:30',
      nextRunAt: null,
      playbook: { path: 'playbooks/repo-hygiene.md', parameters: {} },
      cwd: `/home/user/projects/service-${i + 1}`,
      executionLedger: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: heldAt,
    });
  }

  // 4 active schedules so Global Pause All has live targets.
  for (let i = 0; i < R2_SEED_COUNTS.activeSchedules; i += 1) {
    const id = `sched-active-${String(i + 1).padStart(2, '0')}`;
    schedules.push({
      id,
      name: `Active monitor #${i + 1}`,
      enabled: true,
      cron: '*/15 * * * *',
      cronDescription: 'Every 15 minutes',
      nextRunAt: new Date(ANCHOR_MS + (i + 1) * 900_000).toISOString(),
      playbook: { path: 'playbooks/health-check.md', parameters: {} },
      cwd: '/home/user/projects/kookr-control-plane',
      lastRunAt: new Date(ANCHOR_MS - 600_000).toISOString(),
      lastRunStatus: 'completed',
      executionLedger: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: ANCHOR_ISO,
    });
  }

  return {
    schedules,
    status: {
      timezone: 'UTC',
      runnerStartedAt: new Date(ANCHOR_MS - 86_400_000).toISOString(),
      lastTickCompletedAt: ANCHOR_ISO,
      catchUpMode: 'auto',
      catchUpEnabled: true,
      schedulerHealthy: true,
      schedulesPausedByFailure: pausedByFailure,
    },
  };
}

function buildOutcomeLedger(windowParam: string): OutcomeLedgerResponse {
  const windowValue = windowParam === '7d' || windowParam === '30d' || windowParam === 'all' ? windowParam : '24h';
  const totalKnownCostUsd = R2_SEED_COUNTS.cost24hUsd;
  return {
    schemaVersion: 'outcome-ledger.v1',
    generatedAt: ANCHOR_ISO,
    window: {
      value: windowValue,
      start: windowValue === 'all' ? null : new Date(ANCHOR_MS - 86_400_000).toISOString(),
      end: ANCHOR_ISO,
    },
    scope: { kind: 'all' },
    readiness: 'caution',
    summary: {
      taskCount: R2_SEED_COUNTS.totalTasks,
      terminalTaskCount: 12,
      completedTaskCount: 11,
      cancelledTaskCount: 0,
      terminatedTaskCount: 1,
      activeTaskCount: 13,
      completionRate: 11 / 12,
      prTaskCount: 1,
      verifiedTaskCount: 2,
      thumbsUp: 3,
      thumbsDown: 0,
      feedbackCoverage: 3 / 12,
      thumbsUpRate: 1,
      totalKnownCostUsd,
      totalInputTokens: 344_000,
      totalOutputTokens: 54_500,
    },
    launchSourceMix: {
      total: R2_SEED_COUNTS.totalTasks,
      counts: { manual: 17, scheduled: 6, parent: 2, unknown: 0 },
      shares: {
        manual: 17 / 25,
        scheduled: 6 / 25,
        parent: 2 / 25,
        unknown: 0,
      },
    },
    comparison: {
      available: false,
      reason: 'no_previous_data',
    },
    quality: {
      costKnownTasks: 6,
      zeroCostTasks: 0,
      missingCostTasks: R2_SEED_COUNTS.unpricedAgyRuns,
      costCoverage: 6 / 25,
      durationKnownTasks: 12,
      durationCoverage: 1,
      digestKnownCompletedTasks: 2,
      digestCoverage: 2 / 11,
      verificationKnownCompletedTasks: 2,
      verificationCoverage: 2 / 11,
      interventionKnownTasks: 12,
      interventionCoverage: 1,
      invalidTimestampTasks: 0,
      noSessionTasks: 0,
    },
    byAgent: [
      {
        agentType: 'claude-code',
        taskCount: 4,
        completedTaskCount: 1,
        terminalTaskCount: 2,
        completionRate: 0.5,
        totalKnownCostUsd: 29.35,
        costCoverage: 1,
        medianDurationMs: 240_000,
        p95DurationMs: 420_000,
        thumbsUpRate: 1,
        falseCompletionReverts: 0,
      },
      {
        agentType: 'codex-cli',
        taskCount: 2,
        completedTaskCount: 1,
        terminalTaskCount: 1,
        completionRate: 1,
        totalKnownCostUsd: 13.50,
        costCoverage: 1,
        medianDurationMs: 180_000,
        p95DurationMs: 210_000,
        thumbsUpRate: 1,
        falseCompletionReverts: 0,
      },
      {
        agentType: 'agy-cli',
        taskCount: R2_SEED_COUNTS.unpricedAgyRuns,
        completedTaskCount: R2_SEED_COUNTS.missingDigestReceipts,
        terminalTaskCount: R2_SEED_COUNTS.missingDigestReceipts,
        completionRate: 1,
        totalKnownCostUsd: 0,
        costCoverage: 0,
        medianDurationMs: 150_000,
        p95DurationMs: 360_000,
        thumbsUpRate: null,
        falseCompletionReverts: 0,
      },
    ],
    findings: [],
    tasks: [],
    notes: ['19 AGY CLI runs lack priced API billing and are marked Unpriced.'],
  };
}

function buildCostComparison(costDriftUsd: number): CostComparisonResponse {
  const claudeCost = Number((29.35 + costDriftUsd).toFixed(2));
  const codexCost = 13.50;
  const rows: PerTaskRow[] = [
    {
      taskId: 'task-pr-1478-receipt-1585',
      taskName: 'Reconcile PR #1478 against receipt #1585',
      agent: 'claude-code',
      model: 'claude-sonnet-4-5',
      playbookId: 'pr-reconcile',
      startedAt: new Date(ANCHOR_MS - 3 * 3_600_000).toISOString(),
      status: 'terminated',
      isTerminal: true,
      durationMs: 420_000,
      inputTokens: 84_000,
      outputTokens: 12_500,
      cacheReadTokens: 610_000,
      cacheWriteTokens: 45_000,
      estimatedCostUsd: Number((8.40 + costDriftUsd).toFixed(2)),
      thumb: 'up',
      dataQuality: 'complete',
    },
    {
      taskId: 'task-claude-active-01',
      taskName: 'Tighten TopBar flex wrapping budget',
      agent: 'claude-code',
      model: 'claude-sonnet-4-5',
      playbookId: 'ui-fix',
      startedAt: new Date(ANCHOR_MS - 2 * 3_600_000).toISOString(),
      status: 'inProgress',
      isTerminal: false,
      durationMs: 240_000,
      inputTokens: 54_000,
      outputTokens: 9_000,
      cacheReadTokens: 180_000,
      cacheWriteTokens: 12_000,
      estimatedCostUsd: 9.20,
      thumb: null,
      dataQuality: 'complete',
    },
    {
      taskId: 'task-claude-done-01',
      taskName: 'Add keyboard focus restore on Escape',
      agent: 'claude-code',
      model: 'claude-sonnet-4-5',
      playbookId: 'ui-fix',
      startedAt: new Date(ANCHOR_MS - 90 * 60_000).toISOString(),
      status: 'completed',
      isTerminal: true,
      durationMs: 210_000,
      inputTokens: 62_000,
      outputTokens: 10_000,
      cacheReadTokens: 180_000,
      cacheWriteTokens: 12_000,
      estimatedCostUsd: 7.45,
      thumb: 'up',
      dataQuality: 'complete',
    },
    {
      taskId: 'task-codex-active-01',
      taskName: 'Audit Settings > Sharing action layout',
      agent: 'codex-cli',
      model: 'gpt-5-codex',
      playbookId: 'ui-fix',
      startedAt: new Date(ANCHOR_MS - 75 * 60_000).toISOString(),
      status: 'inProgress',
      isTerminal: false,
      durationMs: 180_000,
      inputTokens: 58_000,
      outputTokens: 9_500,
      cacheReadTokens: 180_000,
      cacheWriteTokens: 12_000,
      estimatedCostUsd: 6.15,
      thumb: null,
      dataQuality: 'complete',
    },
    {
      taskId: 'task-codex-done-01',
      taskName: 'Fix scrollable-region-focusable on scatter',
      agent: 'codex-cli',
      model: 'gpt-5-codex',
      playbookId: 'a11y-fix',
      startedAt: new Date(ANCHOR_MS - 60 * 60_000).toISOString(),
      status: 'completed',
      isTerminal: true,
      durationMs: 195_000,
      inputTokens: 66_000,
      outputTokens: 11_000,
      cacheReadTokens: 180_000,
      cacheWriteTokens: 12_000,
      estimatedCostUsd: 7.35,
      thumb: 'up',
      dataQuality: 'complete',
    },
    {
      taskId: 'task-grok-active-01',
      taskName: 'Inspect schedule pause-all placement',
      agent: 'claude-code',
      model: 'grok-code-fast',
      playbookId: 'ui-fix',
      startedAt: new Date(ANCHOR_MS - 45 * 60_000).toISOString(),
      status: 'inProgress',
      isTerminal: false,
      durationMs: 120_000,
      inputTokens: 20_000,
      outputTokens: 2_500,
      cacheReadTokens: 40_000,
      cacheWriteTokens: 2_000,
      estimatedCostUsd: 4.30,
      thumb: null,
      dataQuality: 'complete',
    },
  ];

  return {
    scannedAt: ANCHOR_ISO,
    scanDurationMs: 18,
    perPlaybook: [],
    aggregate: {
      'claude-code': {
        agent: 'claude-code',
        taskCount: 4,
        pricedTaskCount: 4,
        totalCostUsd: claudeCost,
        inputTokens: 220_000,
        outputTokens: 34_000,
        cacheReadTokens: 1_010_000,
        cacheWriteTokens: 71_000,
        medianDurationMs: 225_000,
        p95DurationMs: 420_000,
        maxDurationMs: 420_000,
        thumbsUpRate: 1,
        thumbsCount: { up: 2, down: 0, none: 2 },
      },
      'codex-cli': {
        agent: 'codex-cli',
        taskCount: 2,
        pricedTaskCount: 2,
        totalCostUsd: codexCost,
        inputTokens: 124_000,
        outputTokens: 20_500,
        cacheReadTokens: 360_000,
        cacheWriteTokens: 24_000,
        medianDurationMs: 187_500,
        p95DurationMs: 195_000,
        maxDurationMs: 195_000,
        thumbsUpRate: 1,
        thumbsCount: { up: 1, down: 0, none: 1 },
      },
    },
    perTask: rows,
    notes: [],
    coverage: {
      taskCount: R2_SEED_COUNTS.totalTasks,
      pricedTaskCount: 6,
      excludedTaskCount: R2_SEED_COUNTS.unpricedAgyRuns,
      unboundCodexThreadCount: 0,
      abandonedCodexRolloutCount: 0,
      runningTaskCount: 13,
      liveData: true,
    },
  };
}

function buildRelayConnectionOutage(): RelayConnectionStatusResponse {
  return {
    status: {
      configured: true,
      source: 'stored',
      relayUrl: 'https://share.kookr.dev',
      displayName: 'R2 Gate Node',
      connectionState: 'authFailed',
      relayConnected: false,
      nodeId: 'node-r2-seeded-01',
      nodeMode: 'degraded',
      lastError: {
        code: R2_SEED_COUNTS.relayErrorCode,
        message: 'Relay rejected credentials: oauth_org_not_allowed',
        at: ANCHOR_ISO,
      },
      setupDiagnosis: {
        envState: 'ok',
        envMessage: 'Relay configuration present.',
        requiresRelayRestart: false,
        envFilePath: '/home/user/git/kookr/.env',
        localRelayCommands: {
          start: 'pnpm relay:start',
          status: 'pnpm relay:status',
          logs: 'pnpm relay:logs',
          restart: 'pnpm relay:restart',
          stop: 'pnpm relay:stop',
          doctor: 'pnpm relay:doctor',
        },
        recommendedAction: {
          kind: 'repairRelayPairing',
          command: 'pnpm relay:doctor',
          reason: 'OAuth organization is not allowed for the stored node token.',
        },
      },
      hostedRelay: {
        configured: true,
        relayUrl: 'https://share.kookr.dev',
        defaultEnabled: true,
        operationalGatesMet: true,
        mode: 'available',
        message: 'Hosted relay is available.',
        checkedAt: ANCHOR_ISO,
        gates: {
          deploymentOwner: true,
          environment: true,
          tlsDomain: true,
          tenantIsolation: true,
          accountDeviceAuth: true,
          nodePairingAuth: true,
          dataRetention: true,
          rateLimitAbuse: true,
          emergencyMaintenance: true,
          metricsAlerts: true,
          privacyNotice: true,
          syntheticProbes: true,
          perTenantKillSwitch: true,
          logEvidenceRedaction: true,
          incidentEscalation: true,
        },
        terminalViewing: {
          enabled: false,
          blockReason: R2_SEED_COUNTS.relayErrorCode,
          disabledTenants: 1,
        },
      },
    },
  };
}

function buildPr1478(): GitHubPRState {
  return {
    ref: {
      type: 'pr',
      owner: 'jeanibarz',
      repo: 'kookr-control-plane',
      number: R2_SEED_COUNTS.prNumber,
      url: `https://github.com/jeanibarz/kookr-control-plane/pull/${R2_SEED_COUNTS.prNumber}`,
      detectedAt: new Date(ANCHOR_MS - 3_600_000),
      detectedFrom: 'output',
      taskId: 'task-pr-1478-receipt-1585',
    },
    title: 'Reconcile completion receipt lineage across live PR updates',
    status: 'merged',
    mergeable: 'UNKNOWN',
    author: 'jeanibarz',
    branch: 'fix/receipt-lineage',
    baseBranch: 'main',
    reviewDecision: 'approved',
    reviewers: [],
    unresolvedThreads: [],
    totalComments: 0,
    checks: [],
    mergedAt: new Date(ANCHOR_MS - 300_000),
    createdAt: new Date(ANCHOR_MS - 3_600_000),
    lastFetchedAt: new Date(ANCHOR_MS),
  };
}

/**
 * Reset the worker test server and attach deterministic HTTP + WebSocket routes
 * implementing the full realistic R2 fleet snapshot. Call before `page.goto('/')`.
 */
export async function seedR2RealisticServer(
  request: APIRequestContext,
  page: Page,
  options: SeedR2Options = {},
): Promise<R2SeedHandle> {
  await resetServer(request);
  const spendRes = await request.post('/api/test/set-spend', {
    data: { lifetimeSpendUsd: 1234.56 },
  });
  if (!spendRes.ok()) {
    throw new Error(`Failed to seed spend via /api/test/set-spend: HTTP ${spendRes.status()}`);
  }

  const projects = buildProjects();
  const agents = buildAgents(projects);
  const schedulePayload = buildSchedules();

  // Pre-seed cached sidebar catalog like a returning operator browser so the
  // 212px labelled sidebar paints at frame 0 instead of shifting the dashboard
  // right after the WS snapshot arrives (empty servers keep sidebar hidden per
  // multi-project.spec.ts).
  await page.addInitScript((seedProjects) => {
    const catalog: Record<string, { project: string; displayName: string; color: number; lastSeenAt: string }> = {};
    const ordered: string[] = [];
    seedProjects.forEach((p, i) => {
      ordered.push(p.project);
      catalog[p.project] = {
        project: p.project,
        displayName: p.displayName,
        color: i % 8,
        lastSeenAt: '2026-12-30T10:00:00.000Z',
      };
    });
    window.localStorage.setItem('kookr:projectSidebarCatalog', JSON.stringify(catalog));
    window.localStorage.setItem('kookr:projectSidebarPrefs', JSON.stringify({
      version: 2,
      ordered,
      pinned: [],
      muted: [],
      collapsed: false,
      idleCollapsed: true,
    }));
  }, projects);
  const costDriftUsd = options.costDriftUsd ?? 0;
  const bypassAllPermissions = options.bypassAllPermissions ?? true;
  const vramPercent = options.vramPercent ?? R2_SEED_COUNTS.vramPercent;
  const vitals = vitalsSample({
    cpu: 72,
    loadAverage: 16.4,
    ramPercent: 68,
    gpu: true,
    gpuLoad: 96,
    gpuTemperature: 81,
    vramPercent,
    lagMs: 64,
    agents: 13,
    subagents: 9,
    generatedPerSec: 185,
    readPerSec: 21_400,
    toolCallsPerMin: 44,
  });
  const history: FleetVitalsHistoryPoint[] = vitalsHistory(vitals, 90);
  const quotaStatus: QuotaStatus = {
    fiveHour: {
      utilization: 64,
      resetsAt: new Date(Date.now() + 2 * 3_600_000).toISOString(),
    },
    sevenDay: {
      utilization: 81,
      resetsAt: new Date(Date.now() + 48 * 3_600_000).toISOString(),
    },
    updatedAt: Date.now(),
  };

  const quarantineEntries: Record<string, QuarantineEntry> = {
    [R2_SEED_COUNTS.shadowedDetector]: {
      detectorType: R2_SEED_COUNTS.shadowedDetector,
      fireRate: R2_SEED_COUNTS.shadowedFireRate,
      fires: 149,
      checks: 200,
      shadowedAtIso: new Date(ANCHOR_MS - 3_600_000).toISOString(),
      expiresAtIso: new Date(ANCHOR_MS + 7 * 86_400_000 - 3_600_000).toISOString(),
      ttlDays: 7,
    },
  };

  await page.route('**/api/outcome-ledger**', async (route) => {
    const url = new URL(route.request().url());
    const win = url.searchParams.get('window') ?? '24h';
    await route.fulfill({ json: buildOutcomeLedger(win) });
  });

  await page.route('**/api/cost-comparison**', async (route) => {
    await route.fulfill({ json: buildCostComparison(costDriftUsd) });
  });

  await page.route('**/api/schedules', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.continue();
      return;
    }
    await route.fulfill({
      json: {
        revision: 42,
        schedules: schedulePayload.schedules,
        status: schedulePayload.status,
      },
    });
  });

  await page.route('**/api/schedules/rollups', async (route) => {
    await route.fulfill({ json: { rollups: [] } });
  });

  await page.route('**/api/anomaly-stats', async (route) => {
    await route.fulfill({
      json: {
        checks: { [R2_SEED_COUNTS.shadowedDetector]: 200, stale_agent: 80, permission_blocked: 60 },
        fires: { [R2_SEED_COUNTS.shadowedDetector]: 149, stale_agent: 6, permission_blocked: 4 },
        falsePositives: { [R2_SEED_COUNTS.shadowedDetector]: 120, stale_agent: 1, permission_blocked: 0 },
        falseNegatives: { [R2_SEED_COUNTS.shadowedDetector]: 0, stale_agent: 0, permission_blocked: 0 },
      },
    });
  });

  await page.route('**/api/detector-quarantine', async (route) => {
    await route.fulfill({ json: { entries: quarantineEntries } });
  });

  await page.route('**/api/relay-connection', async (route) => {
    await route.fulfill({ json: buildRelayConnectionOutage() });
  });

  const sockets = new Set<WebSocketRoute>();
  const pushVitals = (override?: FleetVitalsSample) => {
    const sample = override ?? vitals;
    const sampleWithNow: FleetVitalsSample = { ...sample, sampledAtMs: Date.now() };
    const resourceMsg = JSON.stringify({
      type: 'resourceStatus',
      status: buildResourceStatus(sampleWithNow),
    });
    const vitalsMsg = JSON.stringify({
      type: 'fleetVitals',
      sample: sampleWithNow,
      history,
    });
    for (const socket of sockets) {
      socket.send(resourceMsg);
      socket.send(vitalsMsg);
    }
  };

  await page.routeWebSocket(/\/ws(\?.*)?$/, (socket) => {
    const server = socket.connectToServer();
    sockets.add(socket);
    let injectedInitialBurst = false;

    const sendSeedBurst = () => {
      socket.send(JSON.stringify({ type: 'projectSummaries', projects }));
      socket.send(JSON.stringify({ type: 'quotaStatus', quota: quotaStatus }));
      socket.send(JSON.stringify({
        type: 'schedules',
        schedules: schedulePayload.schedules,
        revision: 42,
        status: schedulePayload.status,
      }));
      socket.send(JSON.stringify({
        type: 'githubUpdate',
        taskId: 'task-pr-1478-receipt-1585',
        prs: [buildPr1478()],
        issues: [],
        changes: [],
      }));
      pushVitals();
    };

    socket.onMessage((message) => {
      server.send(message);
    });

    server.onMessage((message) => {
      if (typeof message !== 'string') {
        socket.send(message);
        return;
      }

      if (
        message.startsWith('{"type":"fleetVitals"')
        || message.startsWith('{"type":"resourceStatus"')
        || message.startsWith('{"type":"projectSummaries"')
        || message.startsWith('{"type":"schedules"')
        || message.startsWith('{"type":"delta"')
      ) {
        return;
      }

      if (message.startsWith('{"type":"snapshot"')) {
        let base: Record<string, unknown> = {};
        try {
          base = JSON.parse(message) as Record<string, unknown>;
        } catch {
          base = {};
        }
        socket.send(JSON.stringify({
          ...base,
          type: 'snapshot',
          agents,
          bypassAllPermissions,
          totalSpendUsd: 1234.56,
        }));
        if (!injectedInitialBurst) {
          injectedInitialBurst = true;
          sendSeedBurst();
        }
        return;
      }

      socket.send(message);
    });

    socket.onClose(() => {
      sockets.delete(socket);
      server.close();
    });
  });

  return {
    counts: R2_SEED_COUNTS,
    agents,
    projects,
    schedules: schedulePayload.schedules,
    quotaStatus,
    vitals,
    pushVitals,
  };
}
