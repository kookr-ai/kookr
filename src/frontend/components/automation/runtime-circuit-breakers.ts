/**
 * Runtime spend, loop, and host-CPU circuit breakers for automation surfaces (I-02).
 *
 * Every state transition (mode toggle, breaker trip, dry-run preview, resume)
 * records an idempotent `GuardedEvent` in `useGuardedEventsStore` so `System >
 * Audit Log` can trace and filter it with `?source=breaker&audit=<ref>`.
 *
 * `dryRun` defaults to `true` as a rollback-safe posture: simulated trips are
 * surfaced in the Incident Timeline without pausing live schedules until an
 * operator explicitly switches to Live enforcement.
 */
import { create } from 'zustand';
import type { AgentState, CircuitBreakerSnapshot, SystemResourceStatus } from '../../../shared/protocol.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';

export const SOFT_WARN_P90_MULTIPLIER = 1.5;
export const IDENTICAL_ERROR_LOOP_THRESHOLD = 3;
export const CPU_COOLDOWN_THRESHOLD_PERCENT = 90;
export const RESUME_CAP_BUMP_USD = 5;
export const RUNTIME_BREAKER_STORAGE_KEY = 'kookr:runtime-breakers:v1';
export const MAX_BREAKER_INCIDENTS = 50;

export type BreakerTripReason = 'hard_cap_usd' | 'error_loop' | 'cpu_cooldown';

export type IncidentTimelineSeverity = 'ok' | 'info' | 'warning' | 'critical';

export interface IncidentTimelineStep {
  id: string;
  timestampIso: string;
  label: string;
  detail: string;
  severity: IncidentTimelineSeverity;
}

export interface EvaluateSpendLoopBreakerInput {
  id: string;
  name: string;
  spendUsd: number;
  p90Usd?: number | null;
  hardCapUsd?: number | null;
  identicalErrorCount: number;
  cpuPercent?: number | null;
  nowMs?: number;
  /** Rollback-safe default: `true` simulates trips without auto-pausing. */
  dryRun?: boolean;
}

export interface SpendLoopBreakerEvaluation {
  id: string;
  name: string;
  dryRun: boolean;
  softWarning: boolean;
  tripped: boolean;
  reason: BreakerTripReason | null;
  wouldPause: boolean;
  enforcedPause: boolean;
  timeline: IncidentTimelineStep[];
}

export interface BreakerIncident {
  id: string;
  targetId: string;
  targetName: string;
  reason: BreakerTripReason | null;
  softWarning: boolean;
  dryRun: boolean;
  enforcedPause: boolean;
  spendUsd: number;
  p90Usd: number | null;
  hardCapUsd: number | null;
  identicalErrorCount: number;
  cpuPercent: number | null;
  auditRef: string;
  trippedAtIso: string;
  timeline: IncidentTimelineStep[];
}

export interface PausedScheduleBreakerRecord {
  reason: BreakerTripReason;
  label: string;
  auditRef: string;
  trippedAtIso: string;
}

export interface DryRunResumeCheck {
  label: string;
  ok: boolean;
  detail: string;
}

export interface DryRunResumePreview {
  incidentId: string;
  targetId: string;
  capBumpUsd: number;
  effectiveCapUsd: number | null;
  spendStaysWithinCap: boolean;
  errorLoopCleared: boolean;
  cpuReady: boolean;
  readyToResume: boolean;
  summary: string;
  checks: DryRunResumeCheck[];
}

export interface RecordBreakerIncidentInput extends EvaluateSpendLoopBreakerInput {
  incidentId?: string;
  idempotencyKey?: string;
}

const SECRET_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // Bearer headers (case-insensitive)
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, replacement: 'Bearer [REDACTED]' },
  // OpenAI / Anthropic / common sk- prefixed API keys
  { pattern: /\bsk-[A-Za-z0-9_-]{8,}\b/g, replacement: '[REDACTED_KEY]' },
  // GitHub personal/fine-grained tokens
  { pattern: /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, replacement: '[REDACTED_TOKEN]' },
  // Slack tokens
  { pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: '[REDACTED_TOKEN]' },
  // Query / env assignments such as token=..., api_key=..., api-key=..., secret=..., password=...
  {
    pattern: /\b(api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|secret|token)\s*([:=])\s*(["']?)[^\s,;'"&)]+\3/gi,
    replacement: '$1$2[REDACTED]',
  },
];

/**
 * Redact API keys, bearer headers, and token/password query parameters before
 * storing or displaying Incident Timeline messages.
 */
export function scrubIncidentText(text: string): string {
  let scrubbed = text;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    scrubbed = scrubbed.replace(pattern, replacement);
  }
  return scrubbed;
}

/** Format a human USD figure safely without crashing on NaN/Infinity. */
function formatUsd(value: number): string {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  return `$${safe.toFixed(2)}`;
}

/** Human-readable badge suffix for a breaker trip reason. */
export function breakerTripLabel(reason: BreakerTripReason): string {
  switch (reason) {
    case 'hard_cap_usd':
      return 'burn cap hit';
    case 'error_loop':
      return `${IDENTICAL_ERROR_LOOP_THRESHOLD}× error loop`;
    case 'cpu_cooldown':
      return 'CPU cooldown';
  }
}

/**
 * Evaluate spend, identical-error loop, and host-CPU cooldown thresholds for a
 * single schedule or live run. Produces a scrubbed Incident Timeline explaining
 * each checkpoint so cold readers can verify why a run would pause.
 */
export function evaluateSpendLoopBreaker(
  input: EvaluateSpendLoopBreakerInput,
): SpendLoopBreakerEvaluation {
  const dryRun = input.dryRun ?? true;
  const nowMs = input.nowMs ?? Date.now();
  const baseIso = new Date(nowMs).toISOString();
  const spendUsd = Number.isFinite(input.spendUsd) && input.spendUsd >= 0 ? input.spendUsd : 0;
  const p90Usd = typeof input.p90Usd === 'number' && Number.isFinite(input.p90Usd) && input.p90Usd > 0
    ? input.p90Usd
    : null;
  const hardCapUsd = typeof input.hardCapUsd === 'number' && Number.isFinite(input.hardCapUsd) && input.hardCapUsd > 0
    ? input.hardCapUsd
    : null;
  const identicalErrorCount = Number.isFinite(input.identicalErrorCount) && input.identicalErrorCount > 0
    ? Math.floor(input.identicalErrorCount)
    : 0;
  const cpuPercent = typeof input.cpuPercent === 'number' && Number.isFinite(input.cpuPercent)
    ? input.cpuPercent
    : null;

  const softWarning = p90Usd !== null && spendUsd >= SOFT_WARN_P90_MULTIPLIER * p90Usd;

  let reason: BreakerTripReason | null = null;
  if (hardCapUsd !== null && spendUsd >= hardCapUsd) {
    reason = 'hard_cap_usd';
  } else if (identicalErrorCount >= IDENTICAL_ERROR_LOOP_THRESHOLD) {
    reason = 'error_loop';
  } else if (cpuPercent !== null && cpuPercent >= CPU_COOLDOWN_THRESHOLD_PERCENT) {
    reason = 'cpu_cooldown';
  }

  const tripped = reason !== null;
  const wouldPause = tripped;
  const enforcedPause = tripped && !dryRun;

  const capPart = hardCapUsd !== null ? `Budget cap ${formatUsd(hardCapUsd)}` : 'No hard cap configured';
  const cpuPart = cpuPercent !== null ? `CPU ${Math.round(cpuPercent)}%` : 'CPU unavailable';

  const timeline: IncidentTimelineStep[] = [
    {
      id: `${input.id}-eval`,
      timestampIso: new Date(nowMs - 40_000).toISOString(),
      label: scrubIncidentText(`Evaluated ${input.name}`),
      detail: scrubIncidentText(`${capPart} · max ${IDENTICAL_ERROR_LOOP_THRESHOLD} loops · ${cpuPart}`),
      severity: 'ok',
    },
    {
      id: `${input.id}-checkpoint`,
      timestampIso: new Date(nowMs - 20_000).toISOString(),
      label: 'Runtime checkpoint',
      detail: scrubIncidentText(
        `${formatUsd(spendUsd)} spent · ${identicalErrorCount} identical error${identicalErrorCount === 1 ? '' : 's'} · ${cpuPart}`,
      ),
      severity: 'ok',
    },
  ];

  if (softWarning && p90Usd !== null) {
    timeline.push({
      id: `${input.id}-soft-warn`,
      timestampIso: new Date(nowMs - 10_000).toISOString(),
      label: scrubIncidentText(`Soft warning · ${SOFT_WARN_P90_MULTIPLIER}× playbook p90`),
      detail: scrubIncidentText(
        `Spend ${formatUsd(spendUsd)} reached >= ${formatUsd(SOFT_WARN_P90_MULTIPLIER * p90Usd)} (${SOFT_WARN_P90_MULTIPLIER}× p90 of ${formatUsd(p90Usd)})`,
      ),
      severity: 'warning',
    });
  }

  if (tripped && reason !== null) {
    const tripSummary = reason === 'hard_cap_usd' && hardCapUsd !== null
      ? `${formatUsd(hardCapUsd)} hard cap hit (${formatUsd(spendUsd)} spent)`
      : reason === 'error_loop'
        ? `${identicalErrorCount} identical errors reached loop threshold (${IDENTICAL_ERROR_LOOP_THRESHOLD})`
        : `Host CPU at ${Math.round(cpuPercent ?? 0)}% reached cooldown threshold (>= ${CPU_COOLDOWN_THRESHOLD_PERCENT}%)`;

    timeline.push({
      id: `${input.id}-trip`,
      timestampIso: baseIso,
      label: enforcedPause
        ? scrubIncidentText(`AUTO-PAUSED · ${breakerTripLabel(reason)}`)
        : scrubIncidentText(`DRY-RUN trip simulated · ${breakerTripLabel(reason)}`),
      detail: enforcedPause
        ? scrubIncidentText(`${tripSummary}. Schedule halted pending dry-run resume preview.`)
        : scrubIncidentText(`${tripSummary}. dryRun=true prevented auto-pause.`),
      severity: enforcedPause ? 'critical' : 'warning',
    });

    timeline.push({
      id: `${input.id}-audit`,
      timestampIso: baseIso,
      label: 'Logged to System > Audit Log',
      detail: 'dry-run preview required to resume',
      severity: 'info',
    });
  } else {
    timeline.push({
      id: `${input.id}-healthy`,
      timestampIso: baseIso,
      label: softWarning ? 'Monitoring elevated spend' : 'Breaker healthy',
      detail: softWarning
        ? 'Soft warning active; no hard cap, loop, or CPU threshold tripped.'
        : 'All spend, error-loop, and CPU guardrails are within bounds.',
      severity: 'info',
    });
  }

  return {
    id: input.id,
    name: scrubIncidentText(input.name),
    dryRun,
    softWarning,
    tripped,
    reason,
    wouldPause,
    enforcedPause,
    timeline,
  };
}

/**
 * Compute whether resuming a tripped target (optionally with an extra budget
 * cap bump) would stay inside every guardrail.
 */
export function buildDryRunResumePreview(
  incident: Pick<BreakerIncident, 'id' | 'targetId' | 'reason' | 'spendUsd' | 'hardCapUsd' | 'identicalErrorCount' | 'cpuPercent'>,
  capBumpUsd = 0,
): DryRunResumePreview {
  const safeBump = Number.isFinite(capBumpUsd) && capBumpUsd > 0 ? capBumpUsd : 0;
  const effectiveCapUsd = incident.hardCapUsd !== null && incident.hardCapUsd > 0
    ? incident.hardCapUsd + safeBump
    : null;
  const spendStaysWithinCap = effectiveCapUsd === null || incident.spendUsd < effectiveCapUsd;
  const errorLoopCleared = true;
  const cpuReady = incident.cpuPercent === null || incident.cpuPercent < CPU_COOLDOWN_THRESHOLD_PERCENT;
  const readyToResume = spendStaysWithinCap && errorLoopCleared && cpuReady;

  const checks: DryRunResumeCheck[] = [
    {
      label: 'Budget cap',
      ok: spendStaysWithinCap,
      detail: effectiveCapUsd === null
        ? 'No hard cap configured for this target.'
        : spendStaysWithinCap
          ? `${formatUsd(incident.spendUsd)} stays under ${formatUsd(effectiveCapUsd)}${safeBump > 0 ? ` (+${formatUsd(safeBump)} bump)` : ''}.`
          : `${formatUsd(incident.spendUsd)} still meets or exceeds ${formatUsd(effectiveCapUsd)}. Increase cap before resuming.`,
    },
    {
      label: 'Error loop counter',
      ok: errorLoopCleared,
      detail: incident.identicalErrorCount > 0
        ? `Resume resets the ${incident.identicalErrorCount}× identical error counter to 0.`
        : 'No repeated error loop active.',
    },
    {
      label: 'Host CPU cooldown',
      ok: cpuReady,
      detail: incident.cpuPercent === null
        ? 'Host CPU sample unavailable; proceed with dryRun=true safety.'
        : cpuReady
          ? `Host CPU ${Math.round(incident.cpuPercent)}% is below the ${CPU_COOLDOWN_THRESHOLD_PERCENT}% cooldown threshold.`
          : `Host CPU ${Math.round(incident.cpuPercent)}% is still >= ${CPU_COOLDOWN_THRESHOLD_PERCENT}%. Wait for cooldown before resuming.`,
    },
  ];

  const summary = readyToResume
    ? `Preview clear: resuming${safeBump > 0 ? ` with +${formatUsd(safeBump)} cap` : ''} passes budget, loop, and CPU checks.`
    : 'Preview flagged a remaining guardrail. Resolve highlighted checks before resuming live.';

  return {
    incidentId: incident.id,
    targetId: incident.targetId,
    capBumpUsd: safeBump,
    effectiveCapUsd,
    spendStaysWithinCap,
    errorLoopCleared,
    cpuReady,
    readyToResume,
    summary,
    checks,
  };
}

/**
 * Derive the highest identical consecutive error streak across a list of live
 * agents using real `tool_error` / `stop_failure` / `error` event messages.
 */
export function countMaxIdenticalErrorLoop(agents: readonly AgentState[]): { count: number; sampleError: string | null } {
  let maxCount = 0;
  let sampleError: string | null = null;

  for (const agent of agents) {
    let lastKey = '';
    let streak = 0;
    for (const event of agent.events) {
      let rawMessage: string | null = null;
      if (event.type === 'tool_error') rawMessage = `${event.toolName}:${event.error}`;
      else if (event.type === 'stop_failure') rawMessage = event.error;
      else if (event.type === 'error') rawMessage = event.message;
      else continue;

      const normalized = scrubIncidentText(rawMessage).trim().toLowerCase().slice(0, 120);
      if (!normalized) continue;
      if (normalized === lastKey) {
        streak += 1;
      } else {
        lastKey = normalized;
        streak = 1;
      }
      if (streak > maxCount) {
        maxCount = streak;
        sampleError = scrubIncidentText(rawMessage).slice(0, 160);
      }
    }
  }

  return { count: maxCount, sampleError };
}

/**
 * Build an honest live-host breaker summary from real server telemetry when no
 * specific incident has been selected yet. Never fabricates dollar totals or
 * synthetic trip histories.
 */
export function evaluateLiveHostState(input: {
  resourceStatus: SystemResourceStatus | null;
  circuitBreakers: readonly CircuitBreakerSnapshot[];
  agents: readonly AgentState[];
  dryRun: boolean;
  nowMs?: number;
}): {
  cpuPercent: number | null;
  openBreakers: CircuitBreakerSnapshot[];
  totalAgentSpendUsd: number;
  maxErrorStreak: number;
  sampleError: string | null;
  evaluation: SpendLoopBreakerEvaluation;
} {
  const cpuPercent = input.resourceStatus?.host.cpuUsagePercent ?? null;
  const openBreakers = input.circuitBreakers.filter((breaker) => breaker.state !== 'closed');
  const totalAgentSpendUsd = input.agents.reduce((sum, agent) => {
    const cost = agent.tokenUsage?.costUsd ?? 0;
    return Number.isFinite(cost) && cost > 0 ? sum + cost : sum;
  }, 0);
  const { count: maxErrorStreak, sampleError } = countMaxIdenticalErrorLoop(input.agents);

  const evaluation = evaluateSpendLoopBreaker({
    id: 'live-host',
    name: openBreakers.length > 0
      ? `Live Host · ${openBreakers.length} open breaker${openBreakers.length === 1 ? '' : 's'}`
      : 'Live Host Evaluation',
    spendUsd: totalAgentSpendUsd,
    identicalErrorCount: maxErrorStreak,
    cpuPercent,
    dryRun: input.dryRun,
    nowMs: input.nowMs,
  });

  if (openBreakers.length > 0) {
    const names = openBreakers.map((b) => `${b.name} (${b.state}, ${b.failureCount} fails)`).join(', ');
    evaluation.timeline.splice(2, 0, {
      id: 'live-host-open-breakers',
      timestampIso: new Date(input.nowMs ?? Date.now()).toISOString(),
      label: `Dependency breaker${openBreakers.length === 1 ? '' : 's'} non-closed`,
      detail: scrubIncidentText(names),
      severity: 'warning',
    });
  } else if (sampleError) {
    evaluation.timeline.splice(2, 0, {
      id: 'live-host-error-sample',
      timestampIso: new Date(input.nowMs ?? Date.now()).toISOString(),
      label: 'Latest repeated error sample',
      detail: sampleError,
      severity: maxErrorStreak >= IDENTICAL_ERROR_LOOP_THRESHOLD ? 'critical' : 'info',
    });
  }

  return {
    cpuPercent,
    openBreakers,
    totalAgentSpendUsd,
    maxErrorStreak,
    sampleError,
    evaluation,
  };
}

interface PersistedRuntimeBreakerState {
  dryRun: boolean;
  incidents: BreakerIncident[];
  pausedScheduleIds: Record<string, PausedScheduleBreakerRecord>;
  dryRunPreviewedIds: Record<string, true>;
}

const DEFAULT_PERSISTED_STATE: PersistedRuntimeBreakerState = {
  dryRun: true,
  incidents: [],
  pausedScheduleIds: {},
  dryRunPreviewedIds: {},
};

function loadPersistedState(): PersistedRuntimeBreakerState {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { ...DEFAULT_PERSISTED_STATE };
  }
  try {
    const raw = window.localStorage.getItem(RUNTIME_BREAKER_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PERSISTED_STATE };
    const parsed = JSON.parse(raw) as Partial<PersistedRuntimeBreakerState>;
    const dryRun = typeof parsed.dryRun === 'boolean' ? parsed.dryRun : true;
    const incidents = Array.isArray(parsed.incidents)
      ? parsed.incidents
        .filter((entry): entry is BreakerIncident => (
          Boolean(entry) &&
          typeof entry === 'object' &&
          typeof entry.id === 'string' &&
          typeof entry.targetId === 'string' &&
          typeof entry.targetName === 'string' &&
          Array.isArray(entry.timeline)
        ))
        .slice(0, MAX_BREAKER_INCIDENTS)
      : [];
    const pausedScheduleIds = parsed.pausedScheduleIds && typeof parsed.pausedScheduleIds === 'object'
      ? parsed.pausedScheduleIds
      : {};
    const dryRunPreviewedIds = parsed.dryRunPreviewedIds && typeof parsed.dryRunPreviewedIds === 'object'
      ? parsed.dryRunPreviewedIds
      : {};
    return { dryRun, incidents, pausedScheduleIds, dryRunPreviewedIds };
  } catch {
    return { ...DEFAULT_PERSISTED_STATE };
  }
}

function savePersistedState(state: PersistedRuntimeBreakerState): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(RUNTIME_BREAKER_STORAGE_KEY, JSON.stringify({
      dryRun: state.dryRun,
      incidents: state.incidents.slice(0, MAX_BREAKER_INCIDENTS),
      pausedScheduleIds: state.pausedScheduleIds,
      dryRunPreviewedIds: state.dryRunPreviewedIds,
    }));
  } catch {
    // Ignore storage quota / privacy-mode failures cleanly.
  }
}

let toggleSequence = 0;

export interface RuntimeBreakerStoreState extends PersistedRuntimeBreakerState {
  setDryRun: (enabled: boolean) => { auditRef: string | null };
  recordIncident: (input: RecordBreakerIncidentInput) => {
    incident: BreakerIncident;
    duplicate: boolean;
    auditRef: string;
  };
  markDryRunPreviewed: (
    incidentId: string,
    options?: { capBumpUsd?: number; label?: string },
  ) => { auditRef: string };
  resumeTarget: (targetId: string, capBumpUsd?: number, targetName?: string) => { ok: boolean; auditRef: string };
  clearForTests: () => void;
}

const initialState = loadPersistedState();

export const useRuntimeBreakerStore = create<RuntimeBreakerStoreState>((set, get) => ({
  ...initialState,

  setDryRun(enabled) {
    const prev = get();
    if (prev.dryRun === enabled) {
      return { auditRef: null };
    }
    toggleSequence += 1;
    const nowMs = Date.now();
    const { event } = useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: `breaker-mode:${enabled ? 'dry-run' : 'live'}:${nowMs}:${toggleSequence}`,
      source: 'policy',
      actor: 'operator',
      state: 'committed',
      summary: enabled
        ? 'Runtime circuit breakers switched to dryRun=true (rollback safe)'
        : 'Runtime circuit breakers switched to Live enforcement (dryRun=false)',
      details: { dryRun: enabled },
      nowMs,
    });
    const next: PersistedRuntimeBreakerState = {
      dryRun: enabled,
      incidents: prev.incidents,
      pausedScheduleIds: prev.pausedScheduleIds,
      dryRunPreviewedIds: prev.dryRunPreviewedIds,
    };
    savePersistedState(next);
    set({ dryRun: enabled });
    return { auditRef: event.auditRef };
  },

  recordIncident(input) {
    const current = get();
    const effectiveDryRun = input.dryRun ?? current.dryRun;
    const nowMs = input.nowMs ?? Date.now();
    const evaluation = evaluateSpendLoopBreaker({ ...input, dryRun: effectiveDryRun, nowMs });
    const reasonTag = evaluation.reason ?? (evaluation.softWarning ? 'soft-warn' : 'check');
    const idempotencyKey = input.idempotencyKey
      ?? `breaker-incident:${input.id}:${reasonTag}:${effectiveDryRun ? 'dry' : 'live'}:${Math.floor(nowMs / 60_000)}`;

    const { event, duplicate } = useGuardedEventsStore.getState().recordEvent({
      idempotencyKey,
      source: 'breaker',
      actor: 'breaker',
      state: evaluation.enforcedPause ? 'held' : 'committed',
      summary: scrubIncidentText(
        evaluation.tripped && evaluation.reason !== null
          ? `${evaluation.enforcedPause ? 'Auto-paused' : 'Dry-run trip'} ${input.name}: ${breakerTripLabel(evaluation.reason)}`
          : `Evaluated ${input.name}: ${evaluation.softWarning ? 'soft warning' : 'healthy'}`,
      ),
      details: {
        targetId: input.id,
        reason: evaluation.reason,
        dryRun: effectiveDryRun,
        spendUsd: Number.isFinite(input.spendUsd) ? Number(input.spendUsd.toFixed(2)) : 0,
        identicalErrorCount: input.identicalErrorCount,
        cpuPercent: typeof input.cpuPercent === 'number' ? Math.round(input.cpuPercent) : null,
      },
      nowMs,
    });

    if (duplicate) {
      const existing = current.incidents.find((item) => item.auditRef === event.auditRef || item.targetId === input.id);
      if (existing) {
        return { incident: existing, duplicate: true, auditRef: event.auditRef };
      }
    }

    const incidentId = input.incidentId ?? `${input.id}-${event.auditRef}`;
    const timelineWithAudit = evaluation.timeline.map((step) => (
      step.id.endsWith('-audit')
        ? { ...step, detail: scrubIncidentText(`auditRef: #${event.auditRef} · dry-run preview required to resume`) }
        : step
    ));

    const incident: BreakerIncident = {
      id: incidentId,
      targetId: input.id,
      targetName: scrubIncidentText(input.name),
      reason: evaluation.reason,
      softWarning: evaluation.softWarning,
      dryRun: effectiveDryRun,
      enforcedPause: evaluation.enforcedPause,
      spendUsd: Number.isFinite(input.spendUsd) && input.spendUsd >= 0 ? input.spendUsd : 0,
      p90Usd: typeof input.p90Usd === 'number' && Number.isFinite(input.p90Usd) ? input.p90Usd : null,
      hardCapUsd: typeof input.hardCapUsd === 'number' && Number.isFinite(input.hardCapUsd) ? input.hardCapUsd : null,
      identicalErrorCount: Math.max(0, Math.floor(input.identicalErrorCount || 0)),
      cpuPercent: typeof input.cpuPercent === 'number' && Number.isFinite(input.cpuPercent) ? input.cpuPercent : null,
      auditRef: event.auditRef,
      trippedAtIso: new Date(nowMs).toISOString(),
      timeline: timelineWithAudit,
    };

    const nextIncidents = [incident, ...current.incidents.filter((item) => item.id !== incident.id)]
      .slice(0, MAX_BREAKER_INCIDENTS);
    const nextPaused = { ...current.pausedScheduleIds };
    if (evaluation.enforcedPause && evaluation.reason !== null) {
      nextPaused[input.id] = {
        reason: evaluation.reason,
        label: breakerTripLabel(evaluation.reason),
        auditRef: event.auditRef,
        trippedAtIso: incident.trippedAtIso,
      };
    }

    const nextState: PersistedRuntimeBreakerState = {
      dryRun: current.dryRun,
      incidents: nextIncidents,
      pausedScheduleIds: nextPaused,
      dryRunPreviewedIds: current.dryRunPreviewedIds,
    };
    savePersistedState(nextState);
    set({
      incidents: nextIncidents,
      pausedScheduleIds: nextPaused,
    });

    return { incident, duplicate, auditRef: event.auditRef };
  },

  markDryRunPreviewed(incidentId, options) {
    const current = get();
    const incident = current.incidents.find((item) => item.id === incidentId);
    const safeBump = options?.capBumpUsd ?? 0;
    const targetLabel = scrubIncidentText(options?.label ?? incident?.targetName ?? incidentId);
    const nowMs = Date.now();
    const { event } = useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: `breaker-preview:${incidentId}:${safeBump}`,
      source: 'breaker',
      actor: 'operator',
      state: 'committed',
      summary: `Dry-run resume preview generated for ${targetLabel}${safeBump > 0 ? ` (+${formatUsd(safeBump)} cap)` : ''}`,
      details: {
        incidentId,
        targetId: incident?.targetId ?? null,
        capBumpUsd: safeBump,
      },
      nowMs,
    });

    const nextPreviewed: Record<string, true> = {
      ...current.dryRunPreviewedIds,
      [incidentId]: true,
    };
    savePersistedState({
      dryRun: current.dryRun,
      incidents: current.incidents,
      pausedScheduleIds: current.pausedScheduleIds,
      dryRunPreviewedIds: nextPreviewed,
    });
    set({ dryRunPreviewedIds: nextPreviewed });
    return { auditRef: event.auditRef };
  },

  resumeTarget(targetId, capBumpUsd = 0, targetName) {
    const current = get();
    const pausedRecord = current.pausedScheduleIds[targetId];
    const safeBump = Number.isFinite(capBumpUsd) && capBumpUsd > 0 ? capBumpUsd : 0;
    const nowMs = Date.now();
    const label = scrubIncidentText(targetName ?? current.incidents.find((item) => item.targetId === targetId)?.targetName ?? targetId);

    const { event } = useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: `breaker-resume:${targetId}:${pausedRecord?.auditRef ?? nowMs}:${safeBump}`,
      source: 'breaker',
      actor: 'operator',
      state: 'committed',
      summary: `Resumed ${label}${safeBump > 0 ? ` with +${formatUsd(safeBump)} cap bump` : ''}`,
      details: {
        targetId,
        capBumpUsd: safeBump,
        priorAuditRef: pausedRecord?.auditRef ?? null,
      },
      nowMs,
    });

    const nextPaused = { ...current.pausedScheduleIds };
    delete nextPaused[targetId];
    savePersistedState({
      dryRun: current.dryRun,
      incidents: current.incidents,
      pausedScheduleIds: nextPaused,
      dryRunPreviewedIds: current.dryRunPreviewedIds,
    });
    set({ pausedScheduleIds: nextPaused });
    return { ok: true, auditRef: event.auditRef };
  },

  clearForTests() {
    toggleSequence = 0;
    const empty: PersistedRuntimeBreakerState = {
      dryRun: true,
      incidents: [],
      pausedScheduleIds: {},
      dryRunPreviewedIds: {},
    };
    savePersistedState(empty);
    set(empty);
  },
}));
