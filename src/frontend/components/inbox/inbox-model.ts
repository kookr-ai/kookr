/**
 * Pure data model for the Unified Attention Inbox (`/` — I-10).
 *
 * Merges every attention source into one deterministically ranked list so the
 * operator never has to hunt across detached banners, toasts, pills, and panels:
 *   1. Task findings (live agents with active anomalies)
 *   2. Lucy / operator asks & permission prompts
 *   3. Coordinator findings (even when no matching live agent exists)
 *   4. Expiring opinions wanted (ended-task asks — reconciled against blocking count)
 *   5. Paused schedules (read-only status; never auto-resumes)
 *   6. Relay errors (explicit error severity, never collapsed to gray/unknown)
 *   7. Open or half-open circuit breakers
 *   8. Actionable open/draft PRs from GitHub state (no merged/closed noise)
 */

import type { OperatorAskView } from '../../../shared/contracts/asks.js';
import type { LucyPermissionCardView } from '../../../shared/contracts/lucy-permission.js';
import type {
  AgentState,
  CircuitBreakerSnapshot,
  CoordinatorSnapshotState,
} from '../../../shared/protocol.js';
import type { PausedSchedulesStatus, TaskGitHub } from '../../store/store-types.js';
import type { NeedsYou } from '../../store/needs-you.js';
import {
  PAUSED_SCHEDULES_TITLE_MAX_NAMES,
  formatPausedSchedulesLabel,
  shouldShowPausedSchedulesPill,
} from '../paused-schedules-pill.js';
import { shouldNotifyInboxLiveForward } from '../insights/detector-quarantine.js';

export type UnifiedInboxSource =
  | 'breaker'
  | 'opinion'
  | 'relay'
  | 'pr'
  | 'finding'
  | 'ask'
  | 'permission'
  | 'schedule'
  | 'coordinator'
  | 'lucy';

export type UnifiedInboxSeverity = 'critical' | 'action-needed' | 'warning' | 'info' | 'done';

export type UnifiedInboxRiskLevel = 'low' | 'elevated' | 'high';

export interface ReconciliationCounts {
  /** Items that block work or require an operator decision (excluding opinions and info/done). */
  blockingCount: number;
  /** Pending unexpired asks from ended tasks (`taskEnded === true`). */
  opinionsWantedCount: number;
  /** Total items currently in the unified inbox list. */
  totalCount: number;
  /** Informational or resolved items included in `totalCount`. */
  infoCount?: number;
}

export interface LucyInboxNotice {
  id: string;
  summary: string;
  rawDetail?: string;
  taskId?: string;
  agentId?: string;
  projectLabel?: string;
  timestampMs?: number;
  severity?: UnifiedInboxSeverity;
  riskLevel?: UnifiedInboxRiskLevel;
  primaryActionLabel?: string;
  secondaryActionLabel?: string;
}

export interface UnifiedInboxItem {
  /** Stable unique identifier suitable for React keys and multi-selection. */
  id: string;
  source: UnifiedInboxSource;
  /** Short badge label pairing source and reason (e.g. "Breaker · Open", "Opinion · 10h left"). */
  sourceLabel: string;
  severity: UnifiedInboxSeverity;
  /** Deterministic tie-breaker within a severity band (lower = higher urgency). */
  urgencyRank: number;
  /** Creation/detection timestamp in epoch ms (older waiting items surface first). */
  timestampMs: number;
  /** Plain-English card headline (raw tool-call syntax stripped). */
  title: string;
  /** Plain-English supporting line (raw tool-call syntax stripped). */
  summary: string;
  /** Original unedited technical text preserved for secondary disclosure. */
  rawDetail?: string;
  taskId?: string;
  agentId?: string;
  projectId?: string;
  projectLabel?: string;
  isGlobal?: boolean;
  url?: string;
  prRef?: {
    owner: string;
    repo: string;
    number: number;
    title: string;
  };
  auditRef?: string;
  expiresAt?: number;
  isOpinion?: boolean;
  /** True for Kookr-generated system asks (`ask.system`), which cannot be declined. */
  isSystem?: boolean;
  riskLevel: UnifiedInboxRiskLevel;
  primaryActionLabel: string;
  secondaryActionLabel?: string;
  askId?: string;
  permissionPromptId?: string;
  coordinatorFindingId?: string;
  breakerName?: string;
  snoozeKey: string;
}

export interface UnifiedInboxInput {
  agents?: readonly AgentState[];
  asks?: readonly OperatorAskView[];
  permissionCards?: readonly LucyPermissionCardView[];
  /** Optional pre-computed `NeedsYou` summary used only when `asks`/`permissionCards` are omitted. */
  needsYou?: NeedsYou | null;
  coordinator?: CoordinatorSnapshotState | null;
  pausedSchedules?: PausedSchedulesStatus | null;
  circuitBreakers?: readonly CircuitBreakerSnapshot[];
  githubState?: Record<string, TaskGitHub>;
  lucyNotices?: readonly LucyInboxNotice[];
  relayStatus?: 'ok' | 'error' | 'unknown' | 'disabled';
  relayErrorDetail?: string;
  /** When set, exclude items belonging to another project and tag fleet-wide items `isGlobal`. */
  selectedProject?: string | null;
  nowMs?: number;
}

export interface UnifiedInboxResult {
  items: UnifiedInboxItem[];
  reconciliation: ReconciliationCounts;
}

const SEVERITY_ORDER: Record<UnifiedInboxSeverity, number> = {
  critical: 0,
  'action-needed': 1,
  warning: 2,
  info: 3,
  done: 4,
};

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*m/g;

const UNSAFE_BATCH_RE =
  /\b(bypass|dangerously|kill|terminate|delete|drop|rm\s+-rf|force[-\s]?push|breaker|resume|permission|credential|token|rotate|merge|close\s+pr|sudo)\b/i;

const ROUTINE_APPROVAL_RE =
  /^(acknowledge|confirm read-only|approve read-only|mark read|dismiss info|review complete)\b/i;

const SAFE_BATCH_SOURCES = new Set<UnifiedInboxSource>(['lucy', 'ask', 'finding']);

const RAW_UUID_RE =
  /^(?:(?:task|agent|session|ask|sched|run)[-_])?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RAW_HEX_ID_RE = /^(?:(?:task|agent|session|ask|sched|run)[-_])?[0-9a-f]{24,}$/i;

/**
 * Return true when a label looks like a raw UUID or long hex identifier that
 * should never be shown verbatim as a human-facing inbox title or task name.
 */
export function isRawIdentifierLabel(value: string): boolean {
  const trimmed = value.trim();
  return RAW_UUID_RE.test(trimmed) || RAW_HEX_ID_RE.test(trimmed);
}

/**
 * Choose a clean display label, replacing raw UUID / hex fallbacks with a
 * readable noun (e.g. `"Untitled task"`).
 */
export function formatEntityLabel(
  primaryName: string | undefined | null,
  fallbackId: string | undefined | null,
  fallbackLabel = 'Untitled task',
): string {
  const trimmedName = primaryName?.trim();
  if (trimmedName && !isRawIdentifierLabel(trimmedName)) {
    return trimmedName;
  }
  const trimmedFallback = fallbackId?.trim();
  if (trimmedFallback && !isRawIdentifierLabel(trimmedFallback)) {
    return trimmedFallback;
  }
  return fallbackLabel;
}

function basenameFromToken(raw: string): string {
  const clean = raw.replace(/^['"]|['"]$/g, '').split(/[\\/]/).filter(Boolean).pop() ?? raw;
  return clean.slice(0, 64);
}

/**
 * Convert noisy tool-call fragments (`read_file ...`, `bash ...`, JSON blobs,
 * ANSI escapes) into calm plain English for default inbox cards. Callers
 * retain the unmodified source text in `rawDetail` as secondary metadata.
 */
export function humanizeInboxSummary(text: string): string {
  const stripped = text.replace(ANSI_ESCAPE_RE, '').trim();
  if (!stripped) return 'Status update available';

  let working = stripped
    // Remove bracketed tool-call tags.
    .replace(/\[tool[_-]?call:[^\]]*\]/gi, ' ')
    // Strip JSON object blocks containing key/value pairs.
    .replace(/\{[^{}]*"[^"]+"\s*:[^{}]*\}/g, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .trim();

  // Rewrite common leading tool invocations into readable verbs.
  working = working
    .replace(/^(?:calling|invoking|running)?\s*read_file\s+(?:path\s*=\s*)?([^\s,;]+).*/i, (_m, target: string) =>
      `Inspecting ${basenameFromToken(target)}`,
    )
    .replace(/^(?:calling|invoking|running)?\s*(?:write_file|edit_file)\s+(?:path\s*=\s*)?([^\s,;]+).*/i, (_m, target: string) =>
      `Updating ${basenameFromToken(target)}`,
    )
    .replace(/^(?:calling|invoking|running)?\s*(?:bash|sh|zsh|run_command)\b[\s:-]*.*/i, 'Running shell command')
    .replace(/^(?:calling|invoking|running)?\s*(?:grep_search|rg|ripgrep)\b[\s:-]*.*/i, 'Searching codebase')
    .replace(/^(?:calling|invoking|running)?\s*(?:glob|find_files)\b[\s:-]*.*/i, 'Finding files');

  // Remove any leftover inline tool calls inside longer sentences.
  working = working
    .replace(/\bread_file\s*\([^)]*\)/gi, 'file inspection')
    .replace(/\b(?:write_file|edit_file)\s*\([^)]*\)/gi, 'file update')
    .replace(/\bbash\s*\([^)]*\)/gi, 'shell command')
    .replace(/\brun_command\s*\([^)]*\)/gi, 'shell command')
    .replace(/\s+/g, ' ')
    .replace(/^[\s:;,\-·]+|[\s:;,\-]+$/g, '')
    .trim();

  if (!working) {
    if (/read_file/i.test(stripped)) return 'Inspecting workspace file';
    if (/write_file|edit_file/i.test(stripped)) return 'Updating workspace file';
    if (/bash|run_command/i.test(stripped)) return 'Running shell command';
    return 'Technical update recorded';
  }

  return working;
}

/**
 * Strict allow-list deciding whether an item can be included in `Approve safe (N)`.
 *
 * Only low-risk read-only or routine approvals qualify. Permission prompts,
 * permission bypasses, circuit breaker resumes, relay credential errors,
 * paused schedules, and destructive kills are always excluded.
 */
export function isSafeBatchItem(item: UnifiedInboxItem): boolean {
  if (item.severity === 'critical') return false;
  if (!SAFE_BATCH_SOURCES.has(item.source)) return false;
  if (item.riskLevel !== 'low') return false;
  if (item.source === 'finding' && item.severity !== 'info') return false;

  const combined = `${item.title} ${item.summary} ${item.rawDetail ?? ''} ${item.primaryActionLabel}`;
  if (UNSAFE_BATCH_RE.test(combined)) return false;

  return true;
}

function formatShortTimeLeft(expiresAt: number, nowMs: number): string {
  const diffMs = Math.max(0, expiresAt - nowMs);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return '<1m left';
  if (mins < 120) return `${mins}m left`;
  return `${Math.round(mins / 60)}h left`;
}

function parseTimestampMs(value: Date | string | number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function findingSeverity(agent: AgentState): UnifiedInboxSeverity {
  const anomaly = agent.anomaly;
  if (!anomaly) return 'info';
  if (anomaly.type === 'permission_blocked' || anomaly.type === 'needs_input') {
    return 'action-needed';
  }
  if (anomaly.severity === 'critical') return 'critical';
  if (anomaly.severity === 'warning') return 'warning';
  return 'info';
}

function findingSourceLabel(agent: AgentState): string {
  switch (agent.anomaly?.type) {
    case 'permission_blocked':
      return 'Permission';
    case 'needs_input':
      return 'Needs Input';
    case 'budget_exceeded':
      return 'Spend · Alert';
    case 'merge_conflict':
      return 'Merge Conflict';
    case 'repeated_error':
      return 'Repeated Error';
    case 'backend_unreachable':
      return 'Backend Down';
    case 'api_error':
      return 'API Error';
    case 'stale_agent':
      return 'Stale Task';
    case 'hook_disconnected':
    case 'hook_missing':
    case 'hook_parse_degraded':
      return 'Hook Signal';
    default:
      return 'Finding';
  }
}

function findingRiskLevel(agent: AgentState): UnifiedInboxRiskLevel {
  const anomaly = agent.anomaly;
  if (!anomaly) return 'low';
  if (
    anomaly.type === 'permission_blocked'
    || anomaly.type === 'budget_exceeded'
    || anomaly.type === 'backend_unreachable'
    || anomaly.type === 'repeated_error'
    || anomaly.type === 'merge_conflict'
    || anomaly.type === 'api_error'
    || anomaly.severity === 'critical'
  ) {
    return 'high';
  }
  if (anomaly.severity === 'warning' || anomaly.type === 'needs_input') {
    return 'elevated';
  }
  return 'low';
}

function isBreakerSpendRelated(name: string): boolean {
  return /spend|cost|budget|token|billing/i.test(name);
}

/**
 * Compute reconciliation counts so `DECISIONS · 0` and `N opinions wanted`
 * are always accounted for transparently in the inbox header.
 */
export function computeReconciliationCounts(items: readonly UnifiedInboxItem[]): ReconciliationCounts {
  let blockingCount = 0;
  let opinionsWantedCount = 0;
  let infoCount = 0;

  for (const item of items) {
    if (item.source === 'opinion' || item.isOpinion) {
      opinionsWantedCount += 1;
    } else if (item.severity === 'info' || item.severity === 'done') {
      infoCount += 1;
    } else {
      blockingCount += 1;
    }
  }

  return {
    blockingCount,
    opinionsWantedCount,
    totalCount: items.length,
    ...(infoCount > 0 ? { infoCount } : {}),
  };
}

/** Format a human reconciliation line such as `"0 blocking + 2 opinions wanted"`. */
export function formatReconciliationLine(counts: ReconciliationCounts): string {
  const base = `${counts.blockingCount} blocking + ${counts.opinionsWantedCount} ${counts.opinionsWantedCount === 1 ? 'opinion' : 'opinions'} wanted`;
  if (counts.infoCount && counts.infoCount > 0) {
    return `${base} + ${counts.infoCount} info`;
  }
  return base;
}

function sortUnifiedItems(items: UnifiedInboxItem[]): UnifiedInboxItem[] {
  return [...items].sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const urgencyDiff = a.urgencyRank - b.urgencyRank;
    if (urgencyDiff !== 0) return urgencyDiff;
    const timeDiff = a.timestampMs - b.timestampMs;
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });
}

function normalizeProjectKey(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//i, '')
    .replace(/^github\.com\//i, '')
    .replace(/\.git$/i, '');
}

function matchesSelectedProject(
  selectedProject: string,
  candidateIds: readonly (string | undefined)[],
  prRef?: { owner: string; repo: string },
): boolean {
  const needle = normalizeProjectKey(selectedProject);
  if (!needle) return true;
  for (const raw of candidateIds) {
    if (!raw) continue;
    if (normalizeProjectKey(raw) === needle) return true;
  }
  if (prRef) {
    const slug = `${prRef.owner}/${prRef.repo}`.toLowerCase();
    if (needle === slug || needle.endsWith(`/${slug}`)) return true;
  }
  return false;
}

/**
 * Build the single deterministically ranked attention list across all sources.
 */
export function buildUnifiedInboxItems(input: UnifiedInboxInput): UnifiedInboxResult {
  const nowMs = input.nowMs ?? Date.now();
  const agents = input.agents ?? [];
  const selectedProject = input.selectedProject?.trim() || null;
  const items: UnifiedInboxItem[] = [];

  const agentByTaskId = new Map<string, AgentState>();
  const taskIdsWithPermissionFinding = new Set<string>();
  for (const agent of agents) {
    if (agent.taskId) agentByTaskId.set(agent.taskId, agent);
  }

  // 1. Relay errors (explicit critical severity; never gray/unknown).
  if (input.relayStatus === 'error') {
    const rawDetail = input.relayErrorDetail?.trim();
    const isAuth = Boolean(rawDetail && /auth|token|credential|401|403|unauthorized/i.test(rawDetail));
    items.push({
      id: 'relay:error',
      source: 'relay',
      sourceLabel: isAuth ? 'Relay · Auth' : 'Relay · Error',
      severity: 'critical',
      urgencyRank: 5,
      timestampMs: nowMs,
      title: rawDetail ? humanizeInboxSummary(rawDetail) : 'Relay connection failed',
      summary: isAuth
        ? 'Error state confirmed (not offline). Review or rotate relay credentials.'
        : 'Error state confirmed (not unknown). Inspect sharing and relay logs.',
      ...(rawDetail ? { rawDetail } : {}),
      projectLabel: 'relay',
      isGlobal: true,
      riskLevel: 'high',
      primaryActionLabel: 'Open Sharing',
      secondaryActionLabel: 'Snooze',
      snoozeKey: 'relay:error',
    });
  }

  // 2. Open / half-open circuit breakers.
  for (const breaker of input.circuitBreakers ?? []) {
    if (breaker.state === 'closed') continue;
    const isOpen = breaker.state === 'open';
    const spend = isBreakerSpendRelated(breaker.name);
    items.push({
      id: `breaker:${breaker.name}`,
      source: 'breaker',
      sourceLabel: spend ? 'Breaker · Spend' : isOpen ? 'Breaker · Open' : 'Breaker · Half-open',
      severity: isOpen ? 'critical' : 'warning',
      urgencyRank: isOpen ? 10 : 25,
      timestampMs: breaker.lastStateChange || nowMs,
      title: `${breaker.name} breaker is ${breaker.state}`,
      summary: `${breaker.failureCount} failure${breaker.failureCount === 1 ? '' : 's'}, ${breaker.rejectedCalls} call${breaker.rejectedCalls === 1 ? '' : 's'} rejected`,
      rawDetail: `breaker=${breaker.name} state=${breaker.state} trips=${breaker.tripCount}`,
      projectLabel: 'system',
      isGlobal: true,
      breakerName: breaker.name,
      riskLevel: 'high',
      primaryActionLabel: 'Inspect Breaker',
      secondaryActionLabel: 'Snooze',
      snoozeKey: `breaker:${breaker.name}`,
    });
  }

  // 3. Live task findings (respect active snooze / suppression / live-forward restore baseline).
  for (const agent of agents) {
    const anomaly = agent.anomaly;
    if (!anomaly) continue;
    if (agent.suppressed) continue;
    if (agent.snoozedUntil && agent.snoozedUntil > nowMs) continue;
    if (selectedProject && !matchesSelectedProject(selectedProject, [agent.projectId])) continue;

    if (anomaly.type === 'permission_blocked' && agent.taskId) {
      taskIdsWithPermissionFinding.add(agent.taskId);
    }

    const timestampMs = parseTimestampMs(anomaly.detectedAt, nowMs);
    if (!shouldNotifyInboxLiveForward(anomaly.type, timestampMs)) {
      continue;
    }

    const sev = findingSeverity(agent);
    const label = formatEntityLabel(agent.taskName, agent.agentId, 'Untitled task');
    const rawExplanation = anomaly.explanation || `${anomaly.type} detected`;
    const humanized = humanizeInboxSummary(rawExplanation);
    const urgencyRank =
      anomaly.type === 'permission_blocked'
        ? 15
        : anomaly.type === 'budget_exceeded'
          ? 12
          : sev === 'critical'
            ? 20
            : sev === 'action-needed'
              ? 30
              : 40;

    items.push({
      id: `finding:${agent.agentId}:${agent.taskId ?? ''}`,
      source: 'finding',
      sourceLabel: findingSourceLabel(agent),
      severity: sev,
      urgencyRank,
      timestampMs,
      title: label,
      summary: humanized,
      rawDetail: rawExplanation !== humanized ? rawExplanation : undefined,
      ...(agent.taskId ? { taskId: agent.taskId } : {}),
      agentId: agent.agentId,
      ...(agent.projectId ? { projectId: agent.projectId } : {}),
      projectLabel: agent.projectDisplayLabel ?? agent.projectId,
      riskLevel: findingRiskLevel(agent),
      primaryActionLabel: 'Open Task',
      secondaryActionLabel: 'Snooze',
      snoozeKey: `finding:${agent.agentId}`,
    });
  }

  // 4. Operator asks & expiring opinions wanted (`taskEnded === true`).
  if (input.asks !== undefined) {
    for (const ask of input.asks) {
      if (ask.state !== 'pending') continue;
      if (ask.expiresAt <= nowMs) continue;

      const isSystem = ask.system !== undefined || ask.taskId.startsWith('system:');
      const matchedAgent = !isSystem ? agentByTaskId.get(ask.taskId) : undefined;
      if (selectedProject && !isSystem && !matchesSelectedProject(selectedProject, [matchedAgent?.projectId])) {
        continue;
      }
      // Reuse the matching agent's task name when the ask omits one or carries a raw ID.
      const preferredTaskName = formatEntityLabel(ask.taskName, matchedAgent?.taskName, '');
      const taskLabel = isSystem
        ? 'Kookr'
        : formatEntityLabel(preferredTaskName, ask.taskId, 'Untitled task');
      const timeLeft = formatShortTimeLeft(ask.expiresAt, nowMs);
      const humanizedQuestion = humanizeInboxSummary(ask.question);
      const hoursLeftRank = Math.max(0, Math.min(999, Math.floor((ask.expiresAt - nowMs) / 60_000)));

      if (ask.taskEnded === true) {
        // When taskLabel falls back to "Untitled task", prefer the agent's project
        // label or omit projectLabel so the card does not repeat a placeholder badge.
        const opinionProjectLabel = taskLabel !== 'Untitled task'
          ? taskLabel
          : formatEntityLabel(matchedAgent?.projectDisplayLabel, matchedAgent?.projectId, '');
        // Reconciled non-blocking opinion wanted — amber/warning, never red!
        items.push({
          id: `opinion:${ask.id}`,
          source: 'opinion',
          sourceLabel: `Opinion · ${timeLeft}`,
          severity: 'warning',
          urgencyRank: 10 + hoursLeftRank / 1000,
          timestampMs: ask.createdAt || nowMs,
          title: `Finished task asks: ${humanizedQuestion}`,
          summary: `${taskLabel} · reconciled from ended-task opinion queue`,
          rawDetail: ask.question !== humanizedQuestion ? ask.question : ask.context,
          taskId: ask.taskId,
          ...(matchedAgent?.projectId ? { projectId: matchedAgent.projectId } : {}),
          ...(opinionProjectLabel ? { projectLabel: opinionProjectLabel } : {}),
          ...(isSystem ? { isGlobal: true } : {}),
          expiresAt: ask.expiresAt,
          isOpinion: true,
          ...(isSystem ? { isSystem: true } : {}),
          askId: ask.id,
          riskLevel: 'elevated',
          // Show Review rather than pre-selecting option[0] so operators see
          // all choices, free-text input (when allowed), and Dismiss/Don't answer.
          primaryActionLabel: 'Review',
          snoozeKey: `opinion:${ask.id}`,
        });
      } else {
        const routineSafe =
          !UNSAFE_BATCH_RE.test(ask.question)
          && ROUTINE_APPROVAL_RE.test(ask.question.trim());
        items.push({
          id: `ask:${ask.id}`,
          source: 'ask',
          sourceLabel: isSystem ? `System · ${timeLeft}` : `Ask · ${timeLeft}`,
          severity: 'action-needed',
          urgencyRank: 20 + hoursLeftRank / 1000,
          timestampMs: ask.createdAt || nowMs,
          title: humanizedQuestion,
          summary: `${taskLabel} is waiting on your answer`,
          rawDetail: ask.question !== humanizedQuestion ? ask.question : ask.context,
          taskId: ask.taskId,
          ...(matchedAgent?.projectId ? { projectId: matchedAgent.projectId } : {}),
          projectLabel: taskLabel,
          ...(isSystem ? { isGlobal: true } : {}),
          expiresAt: ask.expiresAt,
          ...(isSystem ? { isSystem: true } : {}),
          askId: ask.id,
          riskLevel: routineSafe ? 'low' : 'elevated',
          primaryActionLabel: 'Answer',
          secondaryActionLabel: 'Snooze',
          snoozeKey: `ask:${ask.id}`,
        });
      }
    }
  } else if (input.needsYou) {
    // Fallback when caller supplied only the pre-built NeedsYou summary.
    for (const ny of input.needsYou.items) {
      if (ny.kind === 'finding') continue;
      if (ny.kind === 'permission' && ny.taskId && taskIdsWithPermissionFinding.has(ny.taskId)) continue;
      items.push({
        id: ny.id,
        source: ny.kind === 'question' ? 'ask' : 'permission',
        sourceLabel: ny.kind === 'question'
          ? (ny.expiresAt ? `Ask · ${formatShortTimeLeft(ny.expiresAt, nowMs)}` : 'Ask')
          : 'Permission',
        severity: 'action-needed',
        urgencyRank: ny.kind === 'permission' ? 15 : 22,
        timestampMs: nowMs,
        title: ny.kind === 'question'
          ? `${ny.taskName ?? 'Task'} asks you a question`
          : `${ny.taskName ?? 'Task'} wants permission${ny.toolName ? ` for ${ny.toolName}` : ''}`,
        summary: 'Waiting on your decision',
        ...(ny.taskId ? { taskId: ny.taskId } : {}),
        ...(ny.expiresAt ? { expiresAt: ny.expiresAt } : {}),
        riskLevel: ny.kind === 'permission' ? 'high' : 'elevated',
        primaryActionLabel: ny.kind === 'question' ? 'Answer' : 'Review',
        secondaryActionLabel: 'Snooze',
        snoozeKey: ny.id,
      });
    }
  }

  // 5. Permission cards (deduplicated against permission_blocked findings).
  for (const card of input.permissionCards ?? []) {
    if (card.taskId && taskIdsWithPermissionFinding.has(card.taskId)) continue;
    const matchedAgent = card.taskId ? agentByTaskId.get(card.taskId) : undefined;
    if (selectedProject && !matchesSelectedProject(selectedProject, [matchedAgent?.projectId])) {
      continue;
    }
    const rawCommand = card.command || card.toolName;
    const humanizedCommand = humanizeInboxSummary(rawCommand);
    items.push({
      id: `permission:${card.promptId}`,
      source: 'permission',
      sourceLabel: 'Permission',
      severity: 'action-needed',
      urgencyRank: 16,
      timestampMs: card.since || nowMs,
      title: `${formatEntityLabel(card.taskName, card.taskId, 'Untitled task')} wants ${card.toolName}`,
      summary: humanizedCommand,
      rawDetail: card.command || undefined,
      taskId: card.taskId,
      agentId: card.agentId,
      ...(matchedAgent?.projectId ? { projectId: matchedAgent.projectId } : {}),
      permissionPromptId: card.promptId,
      riskLevel: 'high',
      primaryActionLabel: 'Review',
      secondaryActionLabel: 'Snooze',
      snoozeKey: `permission:${card.promptId}`,
    });
  }

  // 6. Coordinator findings (included EVEN when no matching live agent exists).
  for (const finding of input.coordinator?.findings ?? []) {
    const resolvedAgents = finding.taskIds
      .map((id) => agentByTaskId.get(id))
      .filter((agent): agent is AgentState => Boolean(agent));
    const resolvedProjectIds = Array.from(
      new Set(resolvedAgents.map((agent) => agent.projectId).filter((id): id is string => Boolean(id))),
    );
    if (selectedProject && resolvedProjectIds.length > 0 && !matchesSelectedProject(selectedProject, resolvedProjectIds)) {
      continue;
    }
    const matchedAgent = resolvedAgents.find((agent) =>
      selectedProject ? Boolean(agent.projectId && matchesSelectedProject(selectedProject, [agent.projectId])) : true,
    ) ?? resolvedAgents[0];
    const linkedTaskId = matchedAgent?.taskId ?? finding.taskIds[0];
    const humanizedTitle = humanizeInboxSummary(finding.title);
    const missingLiveAgent = !matchedAgent;
    const kindLabel = finding.kind === 'duplicate_cluster' ? 'Duplicates' : 'Orphan Blocker';
    items.push({
      id: `coordinator:${finding.id}`,
      source: 'coordinator',
      sourceLabel: `Coordinator · ${kindLabel}`,
      severity: 'warning',
      urgencyRank: 35,
      timestampMs: nowMs,
      title: humanizedTitle,
      summary: missingLiveAgent
        ? `${finding.evidenceCount} evidence item${finding.evidenceCount === 1 ? '' : 's'} (no live agent attached)`
        : `${finding.evidenceCount} evidence item${finding.evidenceCount === 1 ? '' : 's'} across ${finding.taskIds.length} task${finding.taskIds.length === 1 ? '' : 's'}`,
      rawDetail: finding.title !== humanizedTitle ? finding.title : undefined,
      ...(linkedTaskId ? { taskId: linkedTaskId } : {}),
      ...(resolvedProjectIds.length > 0 ? { projectId: matchedAgent?.projectId ?? resolvedProjectIds[0] } : { isGlobal: true }),
      projectLabel: matchedAgent?.projectDisplayLabel ?? matchedAgent?.projectId ?? resolvedProjectIds[0] ?? 'coordinator',
      coordinatorFindingId: finding.id,
      riskLevel: 'elevated',
      primaryActionLabel: linkedTaskId ? 'Open Task' : 'Open Coordinator',
      secondaryActionLabel: 'Snooze',
      snoozeKey: `coordinator:${finding.id}`,
    });
  }

  // 7. Paused schedules (read-only notice; never offers auto-resume).
  if (shouldShowPausedSchedulesPill(input.pausedSchedules) && input.pausedSchedules) {
    const rows = input.pausedSchedules.schedulesPausedByFailure;
    const count = rows.length;
    const shown = rows
      .slice(0, PAUSED_SCHEDULES_TITLE_MAX_NAMES)
      .map((row) => `${row.name} (fail×${row.consecutiveFailures})`);
    const remaining = count - shown.length;
    if (remaining > 0) shown.push(`+${remaining} more`);
    items.push({
      id: 'schedule:paused',
      source: 'schedule',
      sourceLabel: 'Schedules · Paused',
      severity: 'info',
      urgencyRank: 30,
      timestampMs: nowMs,
      title: formatPausedSchedulesLabel(input.pausedSchedules),
      summary: `After consecutive failures: ${shown.join(' · ')}`,
      projectLabel: 'schedules',
      isGlobal: true,
      riskLevel: 'elevated',
      primaryActionLabel: 'Open Schedules',
      secondaryActionLabel: 'Snooze',
      snoozeKey: `schedule:paused:${count}`,
    });
  }

  // 8. Actionable PR items (open/draft only; deduplicated by repo#number).
  const seenPrs = new Set<string>();
  for (const [taskKey, taskGithub] of Object.entries(input.githubState ?? {})) {
    for (const pr of taskGithub.prs) {
      if (pr.status === 'merged' || pr.status === 'closed') continue;
      const prKey = `${pr.ref.owner}/${pr.ref.repo}#${pr.ref.number}`;
      if (seenPrs.has(prKey)) continue;

      const failedChecks = pr.checks.filter(
        (check) => check.conclusion === 'failure' || check.conclusion === 'timed_out',
      );
      const unresolvedThreads = pr.unresolvedThreads.filter((thread) => !thread.isResolved);
      const isConflicting = pr.mergeable === 'CONFLICTING';
      const changesRequested = pr.reviewDecision === 'changes_requested';

      if (failedChecks.length === 0 && unresolvedThreads.length === 0 && !isConflicting && !changesRequested) {
        continue;
      }

      seenPrs.add(prKey);

      const reasons: string[] = [];
      if (failedChecks.length > 0) {
        reasons.push(`${failedChecks.length} check${failedChecks.length === 1 ? '' : 's'} failed`);
      }
      if (isConflicting) reasons.push('merge conflicts');
      if (changesRequested) reasons.push('changes requested');
      if (unresolvedThreads.length > 0) {
        reasons.push(`${unresolvedThreads.length} unresolved comment${unresolvedThreads.length === 1 ? '' : 's'}`);
      }

      const sourceLabel =
        failedChecks.length > 0
          ? 'PR · Checks'
          : isConflicting
            ? 'PR · Conflicts'
            : changesRequested
              ? 'PR · Changes'
              : 'PR · Comments';

      const severity: UnifiedInboxSeverity =
        failedChecks.length > 0 && pr.status === 'open'
          ? 'critical'
          : pr.status === 'draft'
            ? 'warning'
            : 'action-needed';

      const taskId = pr.ref.taskId || taskGithub.taskId || taskKey;
      const matchedAgent = agentByTaskId.get(taskId);
      if (
        selectedProject
        && !matchesSelectedProject(
          selectedProject,
          [matchedAgent?.projectId],
          { owner: pr.ref.owner, repo: pr.ref.repo },
        )
      ) {
        continue;
      }
      const repoLabel = `${pr.ref.repo} #${pr.ref.number}`;
      const humanizedTitle = humanizeInboxSummary(pr.title);
      const primaryActionLabel = unresolvedThreads.length > 0 || changesRequested ? 'Reply' : 'Open PR';

      items.push({
        id: `pr:${prKey}`,
        source: 'pr',
        sourceLabel,
        severity,
        urgencyRank: failedChecks.length > 0 ? 18 : isConflicting ? 22 : 28,
        timestampMs: parseTimestampMs(pr.lastFetchedAt, nowMs),
        title: `${repoLabel} · ${humanizedTitle}`,
        summary: reasons.join(' · '),
        rawDetail: pr.title !== humanizedTitle ? pr.title : undefined,
        taskId,
        ...(matchedAgent?.projectId ? { projectId: matchedAgent.projectId } : {}),
        projectLabel: matchedAgent?.projectDisplayLabel ?? `${pr.ref.owner}/${pr.ref.repo}`,
        url: pr.ref.url,
        prRef: {
          owner: pr.ref.owner,
          repo: pr.ref.repo,
          number: pr.ref.number,
          title: pr.title,
        },
        riskLevel: 'elevated',
        primaryActionLabel,
        ...(primaryActionLabel !== 'Open PR' ? { secondaryActionLabel: 'Open PR' } : {}),
        snoozeKey: `pr:${prKey}`,
      });
    }
  }

  // 9. Optional humanized Lucy notices (zero WebGL, plain-English triage summaries).
  for (const notice of input.lucyNotices ?? []) {
    const matchedAgent = notice.taskId ? agentByTaskId.get(notice.taskId) : undefined;
    const hasProjectScope = Boolean(matchedAgent?.projectId || notice.projectLabel);
    if (
      selectedProject
      && hasProjectScope
      && !matchesSelectedProject(selectedProject, [matchedAgent?.projectId, notice.projectLabel])
    ) {
      continue;
    }
    const humanized = humanizeInboxSummary(notice.summary);
    const rawDetail = notice.rawDetail ?? (notice.summary !== humanized ? notice.summary : undefined);
    items.push({
      id: `lucy:${notice.id}`,
      source: 'lucy',
      sourceLabel: 'Lucy · Humanized',
      severity: notice.severity ?? 'info',
      urgencyRank: 50,
      timestampMs: notice.timestampMs ?? nowMs,
      title: humanized,
      summary: rawDetail ? 'Technical detail collapsed · policy logged in System' : 'Ready for review',
      ...(rawDetail ? { rawDetail } : {}),
      ...(notice.taskId ? { taskId: notice.taskId } : {}),
      ...(notice.agentId ? { agentId: notice.agentId } : {}),
      ...(matchedAgent?.projectId ? { projectId: matchedAgent.projectId } : {}),
      ...(notice.projectLabel ? { projectLabel: notice.projectLabel } : {}),
      ...(!hasProjectScope ? { isGlobal: true } : {}),
      riskLevel: notice.riskLevel ?? 'low',
      primaryActionLabel: notice.primaryActionLabel ?? (notice.taskId ? 'Open Task' : 'Acknowledge'),
      ...(notice.secondaryActionLabel ? { secondaryActionLabel: notice.secondaryActionLabel } : {}),
      snoozeKey: `lucy:${notice.id}`,
    });
  }

  const sorted = sortUnifiedItems(items);
  return {
    items: sorted,
    reconciliation: computeReconciliationCounts(sorted),
  };
}
