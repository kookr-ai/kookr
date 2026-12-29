import type { AgentEvent, TokenUsage, AgentType, TurnState, AgentState, GitHubPRState } from '../shared/protocol.js';
import type { AnomalyType } from '../shared/contracts/anomalies.js';
import { isTerminalStatus, type TaskStatus } from '../shared/contracts/task-status.js';
import type { TaskCompletionFeedback } from '../shared/contracts/task.js';
import { AGENT_TYPES, isAgentType } from '../shared/contracts/agent-types.js';
import type { ArchivedTaskRecordJson } from './completed-history.js';
import { toolLabel } from '../shared/contracts/activity-summary.js';
import { presentTaskName, stripWorktreeGuardrailPrefix } from '../shared/task-name-display.js';
import { launchFailureText } from '../shared/launch-failure.js';
import { isCompletionPresentation } from '../shared/contracts/completion-hold.js';

/**
 * A small palette of muted background/text color pairs for project badges.
 * Each entry is a CSS class suffix applied as .project-badge.color-{N}.
 */
const PROJECT_COLOR_COUNT = 8;

interface AgentProviderPresentation {
  label: string;
  provider: string;
  iconPath: string;
}

export type NextStepAction =
  | { type: 'open-pr'; href: string }
  | { type: 'relaunch' }
  | { type: 'snapshot-reflect' };

export interface NextStepRecommendation {
  id: string;
  title: string;
  detail: string;
  actionLabel: string;
  action: NextStepAction;
}

// Brand glyphs render as currentColor so task cards can use local status colors.
// Claude / Codex paths: Simple Icons (CC0-1.0). Grok path: monochrome Grok mark
// from lobehub/lobe-icons (MIT), matching the official product logo on grok.com.
// Marks remain trademarks of their respective owners.
const AGENT_PROVIDER_PRESENTATION: Record<AgentType, AgentProviderPresentation> = {
  'claude-code': {
    label: 'Claude Code',
    provider: 'Anthropic',
    iconPath: 'M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z',
  },
  'codex-cli': {
    label: 'Codex CLI',
    provider: 'OpenAI',
    iconPath: 'M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z',
  },
  // Grok Build (xAI). Official Grok product mark (curve glyph), not the xAI
  // wordmark — matches Claude/Codex using product-family glyphs.
  'grok-build': {
    label: 'Grok Build',
    provider: 'xAI',
    iconPath: 'M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815Z',
  },
  // Antigravity CLI (Google). Monochrome chevron-arch mark matching the agy CLI emblem.
  'agy-cli': {
    label: 'Antigravity CLI',
    provider: 'Google',
    iconPath: 'M12 2L3 21h4.2l1.9-4.5h5.8l1.9 4.5H21L12 2Zm0 7.2 1.8 4.3h-3.6L12 9.2Z',
  },
  // opencode (open-source TUI agent). No official glyph vendored: a neutral
  // square-bracket terminal-prompt mark, monochrome like the others.
  opencode: {
    label: 'opencode',
    provider: 'opencode',
    iconPath: 'M3 3h18v18H3Zm3 3v12h12V6Zm2 2h8v2H8Zm0 4h5v2H8Z',
  },
  // Hermes fleet (jeanibarz/hermes-fleet#15): the operator's own DeepSeek-via-bash fleet. No
  // brand glyph — a neutral hexagon node mark. hermes-fleet is identity-only
  // (not launchable), so this is normally not rendered, but the map is a total
  // Record<AgentType> and MUST stay total: any hermes-fleet AgentState (e.g.
  // from a future ledger-observation bridge) would otherwise deref undefined
  // and crash the render. tsconfig excludes src/frontend, so tsc won't catch a
  // missing key — the presentation.test.ts totality test does.
  'hermes-fleet': {
    label: 'Hermes Fleet',
    provider: 'DeepSeek',
    iconPath: 'M12 1.5l9.5 5.5v11L12 23.5 2.5 18V7Z',
  },
};

export function agentProviderPresentation(agentType: AgentType): AgentProviderPresentation {
  return AGENT_PROVIDER_PRESENTATION[agentType];
}

/**
 * Short one-word runtime names for the no-selection overview mix line
 * (issue #2670). Deliberately terser than {@link AGENT_PROVIDER_PRESENTATION}'s
 * `label` ("Claude Code", "Codex CLI", "Grok Build") so several fit on one
 * compact line: `Claude 6 · Codex 2 · Grok 1`.
 */
const AGENT_RUNTIME_SHORT_LABEL: Record<AgentType, string> = {
  'claude-code': 'Claude',
  'codex-cli': 'Codex',
  'grok-build': 'Grok',
  'agy-cli': 'AGY',
  opencode: 'opencode',
  // Total Record<AgentType> — see the note on AGENT_PROVIDER_PRESENTATION (jeanibarz/hermes-fleet#15).
  'hermes-fleet': 'Hermes',
};

/** One runtime's tally in the overview mix line. */
export interface RuntimeMixEntry {
  /** Raw agentType key — also the React list key. */
  agentType: string;
  /** Display name: short label for a known runtime, raw agentType otherwise. */
  label: string;
  /** Number of live agents on this runtime (always > 0). */
  count: number;
}

/**
 * Tally the runtime composition of a set of live agents for the no-selection
 * overview (issue #2670). Known agent types come first in canonical order
 * (Claude → Codex → Grok) with a short label; unknown or legacy `agentType`
 * values keep their raw string and sort after, alphabetically — surfaced, not
 * dropped. Agents with no `agentType` are skipped (there is no runtime to
 * name), and a runtime with zero agents never appears.
 */
export function buildRuntimeMix(agents: AgentState[]): RuntimeMixEntry[] {
  const counts = new Map<string, number>();
  for (const agent of agents) {
    const type = agent.agentType;
    if (type === undefined) continue;
    counts.set(type, (counts.get(type) ?? 0) + 1);
  }

  const known: RuntimeMixEntry[] = [];
  for (const type of AGENT_TYPES) {
    const count = counts.get(type);
    if (count) {
      known.push({ agentType: type, label: AGENT_RUNTIME_SHORT_LABEL[type], count });
      counts.delete(type);
    }
  }

  const unknown: RuntimeMixEntry[] = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([type, count]) => ({ agentType: type, label: type, count }));

  return [...known, ...unknown];
}

export function deriveTaskNextStepRecommendations(
  agent: AgentState,
  prs: GitHubPRState[] = [],
): NextStepRecommendation[] {
  if (!agent.taskId || !agent.taskStatus || !isTerminalStatus(agent.taskStatus)) return [];

  const recommendations: NextStepRecommendation[] = [];
  const mergedPr = prs.find((pr) => pr.status === 'merged');
  const completedOrMerged = agent.taskStatus === 'completed' || Boolean(mergedPr);

  if (mergedPr) {
    recommendations.push({
      id: `merged-pr-${mergedPr.ref.owner}-${mergedPr.ref.repo}-${mergedPr.ref.number}`,
      title: `PR #${mergedPr.ref.number} merged`,
      detail: `Merged into ${mergedPr.baseBranch}. Open the PR if you need the merge record or follow-up context.`,
      actionLabel: `Open PR #${mergedPr.ref.number}`,
      action: { type: 'open-pr', href: mergedPr.ref.url },
    });
  }

  if (completedOrMerged && agent.playbookId) {
    recommendations.push({
      id: `continue-playbook-${agent.playbookId}`,
      title: 'Continue the playbook',
      detail: 'Launch a follow-up run using this task\'s playbook and saved parameters.',
      actionLabel: 'Launch follow-up',
      action: { type: 'relaunch' },
    });
  } else if (completedOrMerged && agent.description) {
    recommendations.push({
      id: 'launch-follow-up-task',
      title: 'Start a follow-up task',
      detail: 'Open the launch dialog prefilled from this task instead of typing the next directive manually.',
      actionLabel: 'Relaunch from task',
      action: { type: 'relaunch' },
    });
  }

  recommendations.push({
    id: 'snapshot-reflect',
    title: 'Capture a task snapshot',
    detail: 'Run snapshot reflection now to preserve what happened and surface reusable follow-up notes.',
    actionLabel: 'Run snapshot',
    action: { type: 'snapshot-reflect' },
  });

  return recommendations;
}

export function worktreeHealthLabel(health: string | undefined, registryStale?: boolean): string {
  if (registryStale) return 'git stale';
  switch (health) {
    case 'missing_unexpectedly':
      return 'worktree missing';
    case 'cleaned_up':
      return 'cleaned up';
    case 'missing':
      return 'worktree missing';
    case 'stale':
      return 'stale';
    case 'ok':
    case undefined:
      return '';
    default:
      return health;
  }
}

export function worktreeHealthTitle(health: string | undefined, registryStale?: boolean): string {
  if (registryStale) return 'Worktree registry refresh failed; showing stale git state';
  switch (health) {
    case 'missing_unexpectedly':
      return "Worktree directory is missing unexpectedly — the agent's working copy may have been deleted. Check the session before sending new work.";
    case 'cleaned_up':
      return 'Worktree was cleaned up after successful completion';
    case 'missing':
      return "Worktree directory is missing — the agent's working copy may have been deleted. Check the session before sending new work.";
    case 'stale':
      return 'Worktree registry entry is stale';
    default:
      return health ? `Worktree is ${health}` : '';
  }
}

/**
 * Extract a short project label from an absolute CWD path.
 * Returns the last non-empty segment (e.g., "/workspace/kookr" → "kookr").
 */
export function projectLabel(cwd: string | undefined): string {
  if (!cwd) return '';
  // Strip trailing slashes, then take the last segment
  const stripped = cwd.replace(/\/+$/, '');
  const lastSlash = stripped.lastIndexOf('/');
  return lastSlash >= 0 ? stripped.slice(lastSlash + 1) : stripped;
}

/**
 * Return a deterministic color class index (0..7) for a CWD path.
 * Uses a simple string hash so the same path always gets the same color.
 */
export function projectColor(cwd: string | undefined): number {
  if (!cwd) return 0;
  let hash = 0;
  for (let i = 0; i < cwd.length; i++) {
    hash = ((hash << 5) - hash + cwd.charCodeAt(i)) | 0;
  }
  return ((hash % PROJECT_COLOR_COUNT) + PROJECT_COLOR_COUNT) % PROJECT_COLOR_COUNT;
}

/**
 * Determine the CSS class for a healthy agent's status dot.
 * Green for running agents, grey for completed (last event is 'stop' with no anomaly).
 */
export function healthyDotClass(events: AgentEvent[]): 'done' | 'running' {
  if (events.length === 0) return 'running';
  const lastEvent = events[events.length - 1];
  const doneTypes: string[] = ['stop', 'stop_failure', 'session_end'];
  return doneTypes.includes(lastEvent.type) ? 'done' : 'running';
}

/**
 * Return the status label for a healthy agent row: the running time while the
 * agent works, and once its turn has ended "done". The server keeps the turn
 * state at `running` after a Stop only when the agent paused for work it started
 * itself (a background job, a wake-up, a subagent); such a row says so.
 */
export function healthyStatusLabel(events: AgentEvent[], startedAt?: string, turnState?: TurnState): string {
  const doneTypes: string[] = ['stop', 'stop_failure', 'session_end'];
  const last = events[events.length - 1];
  if (last?.type === 'stop' && turnState === 'running') return 'waiting on its own job';
  if (events.length > 0 && doneTypes.includes(events[events.length - 1].type)) {
    return 'done';
  }
  return formatDuration(startedAt);
}

/**
 * Compact current-tool label for a healthy rail row.
 *
 * Only the latest event counts: a live `tool_use` is what the operator
 * wants at a glance, and a later stop / session-end would otherwise leave
 * a stale tool name on an idle row.
 */
export function healthyCurrentToolLabel(events: AgentEvent[]): string {
  const last = events[events.length - 1];
  if (!last || last.type !== 'tool_use') return '';
  return toolLabel(last.toolName, last.toolInput);
}

/**
 * Human-readable label for an agent's current turn state. Empty string when
 * the turn state is absent or indeterminate so callers can skip rendering.
 * See issue #358 — `completed_turn` must read as an idle, review-ready turn
 * rather than an actively-running or hung session.
 */
export function turnStateLabel(
  turnState: TurnState | undefined,
  opts?: { completionHeld?: boolean; completionSignalReverted?: boolean },
): string {
  switch (turnState) {
    case 'running':
      return 'Running';
    case 'waiting_for_input':
      return 'Waiting for your input';
    case 'completed_turn':
      if (opts?.completionHeld) return 'Held — waiting (not complete)';
      if (opts?.completionSignalReverted) return 'Waiting for follow-up';
      return 'Signaled complete — waiting for review';
    case 'blocked':
      return 'Blocked';
    case 'unknown':
    case undefined:
      return '';
  }
}

/**
 * How a finished task ended, in the words the rail and the overview share.
 * A failed launch and a delivered-then-hung reap are both stored as
 * `terminated`, but mean opposite things to the operator.
 */
export function finishedOutcomeLabel(
  agent: Pick<AgentState, 'taskStatus' | 'reapOutcome' | 'launchFailure'>,
): string {
  if (agent.launchFailure) return 'Did not start';
  if (agent.taskStatus === 'terminated' && agent.reapOutcome === 'delivered_then_hung') return 'Delivered then hung';
  return agent.taskStatus === 'cancelled' || agent.taskStatus === 'terminated'
    ? taskStatusLabel(agent.taskStatus)
    : 'Completed';
}

/**
 * Human-readable label for a task status. Accepts a loose string (some
 * surfaces carry the status as `string | undefined`) and falls back to the
 * raw value for unknown statuses so new enum members degrade gracefully
 * instead of disappearing.
 */
export function taskStatusLabel(status: string | undefined): string {
  switch (status) {
    case 'open': return 'Open';
    case 'pending': return 'Pending';
    case 'inProgress': return 'In progress';
    case 'completed': return 'Completed';
    case 'terminated': return 'Terminated';
    case 'cancelled': return 'Cancelled';
    case undefined: return '';
    default: return status;
  }
}

/**
 * Human-readable label for an anomaly type, without per-agent turn-state
 * nuance. Used by the findings-rail type-filter chips so one type is one chip.
 */
export function anomalyTypeLabel(anomalyType: string): string {
  switch (anomalyType) {
    case 'permission_blocked': return 'Permission';
    case 'repeated_error': return 'Repeated Error';
    case 'merge_conflict': return 'Merge Conflict';
    case 'stale_agent': return 'Stale Agent';
    case 'hook_disconnected': return 'Hook Disconnected';
    case 'hook_missing': return 'Hook Missing';
    case 'hook_parse_degraded': return 'Hook Parse Degraded';
    case 'backend_unreachable': return 'Backend Unreachable';
    case 'api_error': return 'API Error';
    case 'budget_exceeded': return 'Budget Exceeded';
    case 'needs_input': return 'Needs Input';
    default: return anomalyType.replace(/_/g, ' ');
  }
}

/**
 * CSS class naming a finding's kind on the card (`.finding-card.<kind>`), its
 * severity label and the detail-header badge. The stylesheet maps each kind to
 * one of the state roles (#3561, extended for completed turns): `permission`
 * and `input` read as "waiting on you" (amber dot); `turn-complete` reads as
 * "signaled complete / ready for review" (green checkmark); `error` and
 * `stuck` read as "failed or stuck" (red diamond). The table covers every anomaly type
 * (it used to render `undefined` for eight of them); since the frontend is not
 * type-checked, the `ANOMALY_TYPES` loop in design-tokens.test.ts is what
 * enforces that. An unknown (non-canonical) type falls back to `error`.
 */
export type FindingKindClass = 'permission' | 'input' | 'turn-complete' | 'error' | 'stuck';

export const FINDING_KIND_CLASS: Record<AnomalyType, Exclude<FindingKindClass, 'turn-complete'>> = {
  needs_input: 'input',
  permission_blocked: 'permission',
  // The operator decides whether to keep spending.
  budget_exceeded: 'input',
  repeated_error: 'error',
  api_error: 'error',
  hook_disconnected: 'error',
  hook_missing: 'error',
  hook_parse_degraded: 'error',
  backend_unreachable: 'error',
  stale_agent: 'stuck',
  merge_conflict: 'stuck',
};

export function findingKindClass(
  anomalyType: AnomalyType,
  turnState: TurnState | undefined,
  opts?: { subType?: string; completionHeld?: boolean; completionSignalReverted?: boolean },
): FindingKindClass {
  // A normal completed turn is a review-ready signal, not a hung turn; an
  // explicit mid-turn AskUserQuestion still reads as `input`. See issue #358.
  if (
    isCompletionPresentation({ anomalyType, anomalySubType: opts?.subType, turnState })
    && !opts?.completionHeld
    && !opts?.completionSignalReverted
  ) {
    return 'turn-complete';
  }
  return FINDING_KIND_CLASS[anomalyType] ?? 'error';
}

/**
 * Human-readable label for a finding's action/type. Mirrors the findings rail
 * wording so navigation surfaces describe the same condition consistently.
 */
export function findingTypeLabel(agent: AgentState): string {
  const anomalyType = agent.anomaly?.type;
  if (anomalyType === undefined) return '';
  if (
    agent.completionHold
    && isCompletionPresentation({
      pendingSignalKind: agent.pendingSignal?.kind,
      anomalyType,
      anomalySubType: agent.anomaly?.subType,
      turnState: agent.turnState,
    })
  ) {
    return 'Not Complete (Held)';
  }
  // `completed_turn` => the agent signaled it is ready for review; `Needs Input`
  // is reserved for an explicit mid-turn question (or reverted turn post-expiry).
  if (
    isCompletionPresentation({
      anomalyType,
      anomalySubType: agent.anomaly?.subType,
      turnState: agent.turnState,
    })
    && !agent.completionSignalReverted
  ) {
    return 'Signaled Complete';
  }
  return anomalyTypeLabel(anomalyType);
}

/**
 * CSS class suffix for the turn-state line — applied as
 * `.finding-turn-state.turn-state--{suffix}`. Returns '' when there is
 * nothing to render.
 */
export function turnStateClass(
  turnState: TurnState | undefined,
  opts?: { completionHeld?: boolean; completionSignalReverted?: boolean },
): string {
  switch (turnState) {
    case 'running':
      return 'running';
    case 'waiting_for_input':
      return 'waiting';
    case 'completed_turn':
      if (opts?.completionHeld || opts?.completionSignalReverted) return 'waiting';
      return 'complete';
    case 'blocked':
      return 'blocked';
    case 'unknown':
    case undefined:
      return '';
  }
}

/**
 * Format a duration from an ISO 8601 startedAt timestamp.
 *
 * When `endedAt` is provided (e.g. a task's `finishedAt`), it is used as the
 * upper bound so terminal tasks show a frozen, correct run time. When omitted
 * — or unparseable — the duration is measured against `Date.now()` and keeps
 * ticking for live tasks. An absent or unparseable `startedAt` yields `''`.
 * See issue #2737.
 */
export function formatDuration(startedAt?: string, endedAt?: string): string {
  const start = parseValidDate(startedAt);
  if (!start) return '';
  const ended = endedAt ? parseValidDate(endedAt) : null;
  const end = ended ? ended.getTime() : Date.now();
  const ms = end - start.getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return '<1m';
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

/**
 * Format a USD cost value compactly.
 */
export function formatCost(costUsd: number): string {
  if (costUsd < 0.01) return `$${costUsd.toFixed(4)}`;
  // Fixed locale: "$64,280.24" on every machine, whatever the browser's language.
  return `$${costUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Two-minute floor shared by {@link formatAge} and {@link formatCostRate}.
 * Fresh launches would otherwise flash a nonsense age or dollars-per-hour.
 */
export const FRESH_SESSION_FLOOR_MS = 120_000;

/**
 * Compact dollars-per-hour from total session cost and wall-clock start.
 *
 * Rate is cost divided by hours since start, not a recent-window average.
 * Hidden when cost is missing/non-positive, start is missing/invalid, the
 * session is younger than two minutes, or the result would not be finite.
 */
export function formatCostRate(
  costUsd: number | undefined,
  startedAt: Date | string | undefined,
  nowMs: number = Date.now(),
): string {
  if (costUsd === undefined || !(costUsd > 0) || !Number.isFinite(costUsd)) return '';
  const start = parseValidDate(startedAt);
  if (!start) return '';
  const elapsedMs = nowMs - start.getTime();
  if (elapsedMs < FRESH_SESSION_FLOOR_MS) return '';
  const hours = elapsedMs / 3_600_000;
  const rate = costUsd / hours;
  if (!Number.isFinite(rate)) return '';
  return `$${rate.toFixed(2)}/h`;
}

/**
 * Format a token count compactly (e.g., 1234 → "1.2k", 12345 → "12k").
 */
export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 10_000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

/**
 * Format a branch name for display, truncating if too long.
 */
export function formatBranch(branch: string, maxLen = 30): string {
  if (branch.length <= maxLen) return branch;
  return branch.slice(0, maxLen - 1) + '\u2026';
}

/**
 * Short label for a PR link. Prefers `#<number>` parsed from a GitHub-style
 * `/pull/<n>` (or `/pulls/<n>`) path; falls back to a generic "View PR" when
 * the URL doesn't carry a recognizable number. Shared by the completed-task
 * detail pane and the idle overview's Recently finished rows so both surfaces
 * derive the visible PR label identically (each may still wrap it in its own
 * accessible name).
 */
export function prLinkLabel(url: string): string {
  const match = /\/pulls?\/(\d+)/.exec(url);
  return match ? `PR #${match[1]}` : 'View PR';
}

/**
 * Format token usage as a compact summary string.
 */
export function formatTokenUsage(usage: TokenUsage | undefined): string {
  if (!usage) return '';
  const parts: string[] = [];
  if (usage.costUsd > 0) parts.push(formatCost(usage.costUsd));
  const totalTokens = usage.inputTokens + usage.outputTokens;
  if (totalTokens > 0) parts.push(`${formatTokens(totalTokens)} tok`);
  return parts.join(' / ');
}

/**
 * Fraction of billed input tokens that were served from the prompt cache:
 * `cacheReadTokens / (inputTokens + cacheReadTokens)`, in the range [0, 1].
 *
 * Returns `null` when there is no billed input at all (both `inputTokens` and
 * `cacheReadTokens` are zero), so callers avoid a 0/0 → NaN and can render
 * cache-free sessions cleanly. A session that paid full input price with no
 * cache reads yields a well-defined `0`.
 */
export function cacheHitRatio(usage: TokenUsage | undefined): number | null {
  if (!usage) return null;
  const denominator = usage.inputTokens + usage.cacheReadTokens;
  if (denominator <= 0) return null;
  return usage.cacheReadTokens / denominator;
}

/**
 * Format the prompt-cache hit ratio as a rounded percentage (e.g. `85%`).
 * Returns `''` when {@link cacheHitRatio} is undefined (no billed input).
 */
export function formatCacheHit(usage: TokenUsage | undefined): string {
  const ratio = cacheHitRatio(usage);
  if (ratio === null) return '';
  return `${Math.round(ratio * 100)}%`;
}

/**
 * Format the age of an anomaly detection as a compact human-readable string.
 * Returns '' for age < 2 minutes (avoids flash on fresh findings).
 * Accepts Date or ISO string (JSON-serialized Date arrives as string over WebSocket).
 */
export function formatAge(detectedAt: Date | string | undefined): string {
  if (!detectedAt) return '';
  const ms = Date.now() - new Date(detectedAt).getTime();
  if (ms < FRESH_SESSION_FLOOR_MS) return '';
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m`;
  if (ms >= 86_400_000) return `${Math.floor(ms / 86_400_000)}d`;
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return `${h}h ${m}m`;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function parseValidDate(timestamp: Date | string | undefined): Date | null {
  if (!timestamp) return null;
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date : null;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/**
 * Format a timestamp for compact row display. Uses local time and includes the
 * year only when it differs from the current year.
 */
export function formatCompactDateTime(timestamp: Date | string | undefined, now: Date = new Date()): string {
  const date = parseValidDate(timestamp);
  if (!date) return '';
  const month = MONTH_NAMES[date.getMonth()] ?? '';
  const datePart = date.getFullYear() === now.getFullYear()
    ? `${month} ${date.getDate()}`
    : `${month} ${date.getDate()}, ${date.getFullYear()}`;
  return `${datePart}, ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Full local date and time for timeline details; empty when the value is invalid. */
export function formatAbsoluteDateTime(timestamp: Date | string | undefined): string {
  const date = parseValidDate(timestamp);
  return date ? date.toLocaleString() : '';
}

/**
 * Compact relative age for title text where exact date is already visible.
 */
export function formatRelativeTimeAgo(timestamp: Date | string | undefined, nowMs = Date.now()): string {
  const date = parseValidDate(timestamp);
  if (!date) return '';
  const ms = Math.max(0, nowMs - date.getTime());
  if (ms < 60_000) return 'just now';
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function findingWaitStartedAt(agent: AgentState): Date | string | undefined {
  const isSignaledCompleteFinding = isCompletionPresentation({
    anomalyType: agent.anomaly?.type,
    anomalySubType: agent.anomaly?.subType,
    turnState: agent.turnState,
  })
    && !agent.completionHold
    && !agent.completionSignalReverted
    && agent.pendingSignal?.kind === 'completion_ready';
  // Completion signals survive anomaly re-stamps across server restarts; other
  // finding types must keep their own detection time for DND and urgency.
  return isSignaledCompleteFinding ? agent.pendingSignal?.raisedAt : agent.anomaly?.detectedAt;
}

/**
 * Live finding that has been waiting the longest among `agents`.
 *
 * The status-bar chip shows this wait; clicking it should land on this
 * same agent. Skips completed and healthy rows, and when two waits share
 * a timestamp keeps the first in the given order.
 */
export function oldestFindingWaitAgent(
  agents: readonly AgentState[],
): AgentState | undefined {
  let oldest: AgentState | undefined;
  let oldestMs = Number.POSITIVE_INFINITY;
  for (const agent of agents) {
    if (agent.taskStatus !== undefined && isTerminalStatus(agent.taskStatus)) continue;
    if (agent.anomaly == null) continue;
    const started = findingWaitStartedAt(agent);
    if (started === undefined) continue;
    const ms = new Date(started).getTime();
    if (!Number.isFinite(ms)) continue;
    if (ms < oldestMs) {
      oldestMs = ms;
      oldest = agent;
    }
  }
  return oldest;
}

/**
 * Earliest live finding wait among the same agents the status bar counts.
 * Uses {@link oldestFindingWaitAgent} so the chip timestamp and the click
 * target stay the same finding.
 */
export function oldestFindingWaitStartedAt(
  agents: readonly AgentState[],
): Date | string | undefined {
  const oldest = oldestFindingWaitAgent(agents);
  return oldest ? findingWaitStartedAt(oldest) : undefined;
}

/**
 * Status-bar label for a live finding wait. Reuses {@link formatAge};
 * waits under the two-minute floor become `<2m` so the chip stays visible
 * for a brand-new finding.
 */
export function formatOldestFindingWait(
  startedAt: Date | string | undefined,
): string | null {
  if (startedAt === undefined) return null;
  const startedMs = new Date(startedAt).getTime();
  if (!Number.isFinite(startedMs)) return null;
  const ageMs = Date.now() - startedMs;
  if (!Number.isFinite(ageMs) || ageMs < 0) return null;
  return formatAge(startedAt) || '<2m';
}

/**
 * Return a CSS class suffix for the age badge color.
 * gray (<30m) → fresh, yellow (<2h) → aging, orange (≥2h) → stale.
 * Accepts Date or ISO string.
 */
export function ageColor(detectedAt: Date | string | undefined): string {
  if (!detectedAt) return 'fresh';
  const ms = Date.now() - new Date(detectedAt).getTime();
  const mins = ms / 60000;
  if (mins < 30) return 'fresh';
  if (mins < 120) return 'aging';
  return 'stale';
}

/**
 * Project one archive record into the AgentState shape CompletedRow already
 * renders. Returns null when the record has no task id — those rows cannot be
 * keyed or deduplicated, so the load path skips them rather than inventing an
 * identity.
 */
export function archivedTaskToAgentState(record: ArchivedTaskRecordJson): AgentState | null {
  const task = record.task;
  const taskId = asNonEmptyString(task.id) ?? asNonEmptyString(task.taskId);
  if (!taskId) return null;

  const sessions = Array.isArray(task.sessions) ? task.sessions : [];
  const lastSession = sessions
    .map((session) => ({ session, createdAt: toIsoTimestamp(session.createdAt) }))
    .filter((entry): entry is { session: Record<string, unknown>; createdAt: string } => Boolean(entry.createdAt))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  const session = lastSession?.session ?? lastObject(sessions);
  const cwd = asNonEmptyString(session?.cwd) ?? asNonEmptyString(task.cwd);
  const displayPrompt = asString(task.userPrompt) || asString(task.prompt);
  const taskCreatedAt = toIsoTimestamp(task.createdAt);
  const terminalReceiptAt = isRecord(task.terminalReceipt) ? toIsoTimestamp(task.terminalReceipt.at) : undefined;
  const finishedAt = toIsoTimestamp(task.finishedAt)
    ?? toIsoTimestamp(task.terminatedAt)
    ?? toIsoTimestamp(session?.lastEventAt)
    ?? toIsoTimestamp(task.updatedAt)
    ?? toIsoTimestamp(record.lastActivityMs);
  const terminalAt = terminalReceiptAt ?? finishedAt;
  const terminalAtSource: NonNullable<AgentState['terminalAtSource']> = terminalReceiptAt
    ? 'terminal_receipt'
    : toIsoTimestamp(task.finishedAt) ? 'finished_at'
    : toIsoTimestamp(task.terminatedAt) ? 'terminated_at'
    : toIsoTimestamp(session?.lastEventAt) ? 'last_session_activity'
    : toIsoTimestamp(task.updatedAt) ? 'task_updated_at'
    : 'archive_last_activity';
  const agentType = asAgentType(session?.agentType) ?? asAgentType(task.agentType);
  const agent: AgentState = {
    agentId: `done-${taskId}`,
    events: [],
    anomaly: null,
    lastEventSeq: 0,
    taskId,
    // Same opener stripping as live and terminal rows in the snapshot, so
    // archived rows from "Load older history" do not read like prompts.
    taskName: presentTaskName(
      { name: asNonEmptyString(task.name), autoNamed: task.autoNamed === true },
      stripWorktreeGuardrailPrefix(displayPrompt),
      archivePromptTitle,
    ),
    taskStatus: asTerminalTaskStatus(task.status),
    description: displayPrompt || undefined,
    cwd,
    startedAt: taskCreatedAt ?? toIsoTimestamp(record.lastActivityMs),
    taskCreatedAt,
    ...(lastSession ? { sessionCreatedAt: lastSession.createdAt } : {}),
    finishedAt,
    terminalAt,
    terminalAtSource,
    archivedAt: record.archivedAt,
    projectId: asNonEmptyString(task.projectId),
    projectDisplayLabel: cwd ? projectLabel(cwd) : undefined,
  };
  if (agentType) agent.agentType = agentType;
  const playbookId = asNonEmptyString(task.playbookId);
  if (playbookId) agent.playbookId = playbookId;
  if (isRecord(task.playbookParameterValues)) {
    agent.playbookParameterValues = stringMap(task.playbookParameterValues);
  }
  const tokenUsage = asTokenUsage(task.tokenUsage);
  if (tokenUsage) agent.tokenUsage = tokenUsage;
  const requestedModel = isRecord(task.launchIntent) ? asNonEmptyString(task.launchIntent.model) : undefined;
  if (requestedModel) agent.requestedModel = requestedModel;
  const gitBranch = asNonEmptyString(session?.gitBranch);
  if (gitBranch) agent.gitBranch = gitBranch;
  const gitCommit = asNonEmptyString(session?.gitCommit);
  if (gitCommit) agent.gitCommit = gitCommit;
  if (typeof session?.gitIsWorktree === 'boolean') agent.gitIsWorktree = session.gitIsWorktree;
  const parentTaskId = asNonEmptyString(task.parentTaskId);
  if (parentTaskId) agent.parentTaskId = parentTaskId;
  if (task.unattended === true) agent.unattended = true;
  const reapOutcome = asReapOutcome(task.disposition);
  if (reapOutcome) agent.reapOutcome = reapOutcome;
  const launchFailure = launchFailureText(task.status, task.disposition);
  if (launchFailure) agent.launchFailure = launchFailure;
  if (hasCompletionDigest(task.completionDigest)) {
    agent.completionDigest = task.completionDigest;
  }
  const completionFeedback = asCompletionFeedback(task.completionFeedback);
  if (completionFeedback) agent.completionFeedback = completionFeedback;
  if (task.ralphLoop && typeof task.ralphLoop === 'object') {
    agent.ralphLoop = task.ralphLoop as AgentState['ralphLoop'];
  }
  return agent;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asAgentType(value: unknown): AgentType | undefined {
  return isAgentType(value) ? value : undefined;
}

function asTerminalTaskStatus(value: unknown): TaskStatus {
  if (value === 'completed' || value === 'cancelled' || value === 'terminated') return value;
  return 'completed';
}

/**
 * Validate an archive record's `completionFeedback` (typed `unknown` on the
 * wire) down to the contract fields the Completed-pane pill renders (issue
 * #3097). Returns `undefined` for anything without a valid `up`/`down` rating
 * so a malformed record shows no pill rather than a mislabeled one.
 */
function asCompletionFeedback(value: unknown): TaskCompletionFeedback | undefined {
  if (!isRecord(value)) return undefined;
  if (value.rating !== 'up' && value.rating !== 'down') return undefined;
  const feedback: TaskCompletionFeedback = { rating: value.rating };
  const note = asNonEmptyString(value.note);
  if (note) feedback.note = note;
  if (value.downReason === 'agent_behavior' || value.downReason === 'my_prompt') {
    feedback.downReason = value.downReason;
  }
  return feedback;
}

function toIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  if (typeof value === 'string' && value.length > 0) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  return undefined;
}

function lastObject(values: unknown[]): Record<string, unknown> | undefined {
  for (let i = values.length - 1; i >= 0; i -= 1) {
    const value = values[i];
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function stringMap(value: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') out[key] = entry;
  }
  return out;
}

function asTokenUsage(value: unknown): TokenUsage | undefined {
  if (!isRecord(value)) return undefined;
  const inputTokens = asFiniteNumber(value.inputTokens);
  const outputTokens = asFiniteNumber(value.outputTokens);
  const cacheReadTokens = asFiniteNumber(value.cacheReadTokens) ?? 0;
  const cacheWriteTokens = asFiniteNumber(value.cacheWriteTokens) ?? 0;
  const costUsd = asFiniteNumber(value.costUsd) ?? 0;
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const model = asNonEmptyString(value.model);
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd, ...(model ? { model } : {}) };
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function hasCompletionDigest(value: unknown): value is NonNullable<AgentState['completionDigest']> {
  if (!isRecord(value) || !Array.isArray(value.bullets)) return false;
  return value.bullets.every((bullet) => typeof bullet === 'string');
}

function asReapOutcome(value: unknown): AgentState['reapOutcome'] | undefined {
  if (!isRecord(value)) return undefined;
  const outcome = value.outcome;
  if (outcome === 'delivered_then_hung' || outcome === 'terminated') return outcome;
  return undefined;
}

function archivePromptTitle(prompt: string, maxLen = 200): string {
  const collapsed = prompt.replace(/\s+/g, ' ').trim();
  if (!collapsed) return 'Completed task';
  if (collapsed.length <= maxLen) return collapsed;
  const cut = collapsed.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return `${lastSpace > 0 ? cut.slice(0, lastSpace) : cut}…`;
}
