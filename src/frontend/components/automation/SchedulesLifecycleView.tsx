/**
 * Wave 3 Slice B (I-02): Automation Lifecycle, Playbooks Hygiene & Runtime
 * Spend/Loop Circuit Breakers.
 *
 * Unifies the Schedules & Playbooks view around three concrete guarantees:
 * 1. Exact reconciliation — every schedule lands in exactly one bucket
 *    (`active`, `paused`, or `dormant`) so `A + P + D = T` always holds.
 * 2. Honest runtime protection — live spend, repeated error loops, and host
 *    CPU cooldowns feed the Incident Timeline panel with `dryRun: true` as the
 *    default rollback-safe posture. Nothing fakes dollars, trips, or runs.
 * 3. Audit traceability — Global Pause All, breaker trips, dry-run previews,
 *    and resumes each record an idempotent `GuardedEvent` in
 *    `useGuardedEventsStore`, linking straight into `System > Audit Log`.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentState,
  CheckoutMissingPlaybooks,
  CircuitBreakerSnapshot,
  Playbook,
  ProjectSummary,
  ScheduleResponse,
  ScheduleRollup,
  SystemResourceStatus,
} from '../../../shared/protocol.js';
import { listScheduleRollups, runScheduleNow, setScheduleEnabled } from '../../schedule-api.js';
import { pauseAllSchedules } from '../../api/persistence.js';
import { formatScheduleRollupLine, scheduleNextRunLabel } from '../../schedule-format.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { useKookrStore } from '../../store/useStore.js';
import { PlaybookUsageTracker, matchesUsageKey } from '../../store/playbook-usage.js';
import '../../styles/features-r3-schedules.css';
import { Badge, Button, Icon, Switch } from '../ui/index.js';
import { countUnpricedLiveAgents } from '../insights/insights-metrics.js';
import { isEditableKeyboardTarget } from '../FindingsPanel/finished-buckets.js';
import {
  formatBranchDriftChip,
  partitionPlaybooksByHygiene,
  sortPlaybooksCanonical,
  visiblePlaybookTags,
} from './playbook-hygiene.js';
import {
  CPU_COOLDOWN_THRESHOLD_PERCENT,
  IDENTICAL_ERROR_LOOP_THRESHOLD,
  RESUME_CAP_BUMP_USD,
  buildDryRunResumePreview,
  evaluateLiveHostState,
  scrubIncidentText,
  useRuntimeBreakerStore,
  type BreakerIncident,
  type DryRunResumePreview,
  type IncidentTimelineStep,
} from './runtime-circuit-breakers.js';
import {
  computePausedScheduleBreakdown,
  formatDedupedLastRun,
  formatHumanCadence,
  getAuthOutageResumeReason,
  getSchedulePauseBadgeMeta,
  isAuthOutageSchedule,
  partitionSchedules,
} from './schedule-lifecycle.js';

export type ScheduleLifecycleTab = 'active' | 'paused' | 'dormant' | 'playbooks';

export const DEFAULT_VISIBLE_SCHEDULES = 25;
export const VISIBLE_SCHEDULES_STEP = 25;

const LIFECYCLE_TABS: readonly ScheduleLifecycleTab[] = ['active', 'paused', 'dormant', 'playbooks'];

interface ScheduleUrlParams {
  status: ScheduleLifecycleTab | null;
  project: string | null;
  schedule: string | null;
  actionNew: boolean;
}

function readScheduleUrlParams(): ScheduleUrlParams {
  if (typeof window === 'undefined') {
    return { status: null, project: null, schedule: null, actionNew: false };
  }
  const params = new URLSearchParams(window.location.search);
  const rawStatus = params.get('status')?.trim().toLowerCase() ?? '';
  const status = LIFECYCLE_TABS.includes(rawStatus as ScheduleLifecycleTab)
    ? (rawStatus as ScheduleLifecycleTab)
    : null;
  const rawProject = params.get('project')?.trim() ?? '';
  const project = rawProject.length > 0 ? rawProject : null;
  const rawSchedule = params.get('schedule')?.trim() ?? '';
  const schedule = rawSchedule.length > 0 ? rawSchedule : null;
  const actionNew = params.get('action')?.trim().toLowerCase() === 'new';
  return { status, project, schedule, actionNew };
}

function replaceScheduleUrlParams(mutator: (params: URLSearchParams) => void): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  mutator(url.searchParams);
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, '', next);
}

function normalizePath(value: string): string {
  return value.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function pathMatchesProject(
  rawPath: string | undefined,
  projectFilter: string,
  matchedSummary: ProjectSummary | undefined,
): boolean {
  if (!rawPath) return false;
  const candidate = normalizePath(rawPath);
  if (!candidate) return false;
  if (matchedSummary?.localPath) {
    const summaryPath = normalizePath(matchedSummary.localPath);
    if (summaryPath) {
      return candidate === summaryPath || candidate.startsWith(`${summaryPath}/`);
    }
  }
  const needle = normalizePath(projectFilter);
  if (!needle) return false;
  if (candidate === needle || candidate.startsWith(`${needle}/`)) return true;
  if (needle.startsWith('/') || /^[a-z]:\//i.test(needle)) return false;
  const candidateSegments = candidate.split('/').filter(Boolean);
  const needleSegments = needle.split('/').filter(Boolean);
  if (needleSegments.length === 0) return false;
  for (let i = 0; i <= candidateSegments.length - needleSegments.length; i += 1) {
    let matched = true;
    for (let j = 0; j < needleSegments.length; j += 1) {
      if (candidateSegments[i + j] !== needleSegments[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

export interface GlobalPauseAllResult {
  pausedIds: string[];
  failedIds: string[];
  auditRef: string;
  dryRun: boolean;
}

export interface GlobalPauseAllButtonProps {
  schedules: readonly ScheduleResponse[];
  /** Override store `dryRun` flag (used by TopBar or tests). */
  dryRun?: boolean;
  onPaused?: (result: GlobalPauseAllResult) => void;
  onScheduleMutated?: (schedule: ScheduleResponse) => void;
  onRefreshSchedules?: () => void | Promise<void>;
  className?: string;
}

export interface SchedulesLifecycleViewProps {
  schedules: ScheduleResponse[];
  rollupsById?: Readonly<Record<string, ScheduleRollup>> | ReadonlyMap<string, ScheduleRollup>;
  /** Opt in to loading `/api/schedules/rollups` when `rollupsById` is omitted. */
  autoFetchRollups?: boolean;
  playbooks?: Playbook[];
  checkoutMissingPlaybooks?: CheckoutMissingPlaybooks | null;
  circuitBreakers?: CircuitBreakerSnapshot[];
  resourceStatus?: SystemResourceStatus | null;
  agents?: AgentState[];
  nowMs?: number;
  initialTab?: ScheduleLifecycleTab;
  onOpenSchedules?: () => void;
  /** Optional explicit create callback invoked when `?action=new` is in the URL. */
  onCreateSchedule?: () => void;
  onOpenAuditLog?: (auditRef: string, source?: 'breaker' | 'policy') => void;
  onLaunchPlaybookInDrawer?: (playbook: Playbook) => void;
  onScheduleMutated?: (schedule: ScheduleResponse) => void;
  onRefreshSchedules?: () => void | Promise<void>;
  onTogglePin?: (playbook: Playbook, nextPinned: boolean) => void;
  pinnedPlaybookIds?: ReadonlySet<string> | readonly string[];
  recentPlaybookIds?: readonly string[];
  /** Hide the inline Global Pause All button when TopBar hosts it on desktop. */
  hideHeaderPauseAll?: boolean;
}

function PauseBarsIcon() {
  return (
    <svg className="ui-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M8 5v14" />
      <path d="M16 5v14" />
    </svg>
  );
}

function PlayTriangleIcon() {
  return (
    <svg className="ui-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 5.5 18.5 12 7 18.5V5.5Z" />
    </svg>
  );
}

function ExternalArrowIcon() {
  return (
    <svg className="ui-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 17 17 7" />
      <path d="M9 7h8v8" />
    </svg>
  );
}

function lookupRollup(
  rollupsById: SchedulesLifecycleViewProps['rollupsById'],
  scheduleId: string,
): ScheduleRollup | undefined {
  if (!rollupsById) return undefined;
  if (rollupsById instanceof Map) return rollupsById.get(scheduleId);
  return (rollupsById as Readonly<Record<string, ScheduleRollup>>)[scheduleId];
}

function formatTimelineClock(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '--:--:--';
  const date = new Date(ms);
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function formatExpiredDate(date: Date): string {
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

function extractErrorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'error' in err && typeof (err as { error?: unknown }).error === 'string') {
    return scrubIncidentText((err as { error: string }).error);
  }
  if (err instanceof Error && err.message) {
    return scrubIncidentText(err.message);
  }
  return 'Request failed';
}

function safeCreateUsageTracker(): PlaybookUsageTracker | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  try {
    return new PlaybookUsageTracker(window.localStorage);
  } catch {
    return null;
  }
}

let pauseAllSequence = 0;

/**
 * Reusable `Global Pause All` control (exportable for TopBar placement on `/schedules`).
 *
 * When `dryRun` is enabled (the default rollback-safe posture), clicking logs a
 * simulated policy `GuardedEvent` without mutating backend schedules. When
 * `dryRun` is false, it pauses every active enabled schedule via
 * `setScheduleEnabled(id, false)` and reports both successes and failures.
 */
export function GlobalPauseAllButton({
  schedules,
  dryRun: dryRunProp,
  onPaused,
  onScheduleMutated,
  onRefreshSchedules,
  className,
}: GlobalPauseAllButtonProps) {
  const storeDryRun = useRuntimeBreakerStore((s) => s.dryRun);
  const pausedScheduleIds = useRuntimeBreakerStore((s) => s.pausedScheduleIds);
  const [busy, setBusy] = useState(false);

  const effectiveDryRun = dryRunProp ?? storeDryRun;
  const activeSchedules = useMemo(
    () => partitionSchedules(schedules, Date.now(), pausedScheduleIds).active,
    [schedules, pausedScheduleIds],
  );

  const handleClick = useCallback(async () => {
    if (busy) return;
    const nowMs = Date.now();
    const activeIds = activeSchedules.map((s) => s.id);
    pauseAllSequence += 1;

    if (effectiveDryRun) {
      const idempotencyKey = `global-pause-all:dry:${activeIds.length}:${nowMs}:${pauseAllSequence}`;
      try {
        const res = await pauseAllSchedules({ dryRun: true, idempotencyKey });
        if (res.ok && res.body) {
          if (res.body.event) {
            useGuardedEventsStore.getState().upsertServerEvent(res.body.event);
          }
          onPaused?.({
            pausedIds: res.body.wouldPauseIds,
            failedIds: [],
            auditRef: res.body.auditRef ?? res.body.event?.auditRef ?? 'audit-dry',
            dryRun: true,
          });
          return;
        }
      } catch {
        // Offline / unit-test host: record dry-run preview locally.
      }
      const { event } = useGuardedEventsStore.getState().recordEvent({
        idempotencyKey,
        source: 'breaker',
        actor: 'operator',
        state: 'committed',
        summary: `Dry-run: Global Pause All would pause ${activeIds.length} active schedule${activeIds.length === 1 ? '' : 's'}`,
        details: {
          dryRun: true,
          activeCount: activeIds.length,
        },
        nowMs,
      });
      onPaused?.({
        pausedIds: activeIds,
        failedIds: [],
        auditRef: event.auditRef,
        dryRun: true,
      });
      return;
    }

    if (activeIds.length === 0) return;

    setBusy(true);
    try {
      const idempotencyKey = `global-pause-all:live:${activeIds.length}:${nowMs}:${pauseAllSequence}`;
      let fallbackToLegacy = false;
      try {
        const res = await pauseAllSchedules({ dryRun: false, idempotencyKey });
        if (res.ok && res.body) {
          if (res.body.event) {
            useGuardedEventsStore.getState().upsertServerEvent(res.body.event);
          }
          onPaused?.({
            pausedIds: res.body.pausedIds,
            failedIds: res.body.failedIds,
            auditRef: res.body.auditRef ?? res.body.event?.auditRef ?? 'audit-pause',
            dryRun: false,
          });
          void onRefreshSchedules?.();
          return;
        }
        // Only fall back when the server does not implement the atomic endpoint yet.
        // Never bypass 403/400 policy refusals by issuing per-schedule PATCH calls.
        if (res.status === 404 || res.status === 405) {
          fallbackToLegacy = true;
        } else {
          const { event } = useGuardedEventsStore.getState().recordEvent({
            idempotencyKey,
            source: 'breaker',
            actor: 'operator',
            state: 'failed',
            summary: `Global Pause All refused (HTTP ${res.status})${res.body?.error ? `: ${res.body.error}` : ''}`,
            details: { dryRun: false, status: res.status },
            nowMs,
          });
          onPaused?.({
            pausedIds: [],
            failedIds: activeIds,
            auditRef: event.auditRef,
            dryRun: false,
          });
          return;
        }
      } catch {
        fallbackToLegacy = true;
      }

      if (!fallbackToLegacy) return;

      const results = await Promise.allSettled(
        activeSchedules.map((schedule) => setScheduleEnabled(schedule.id, false)),
      );
      const pausedIds: string[] = [];
      const failedIds: string[] = [];
      results.forEach((result, idx) => {
        const target = activeSchedules[idx]!;
        if (result.status === 'fulfilled') {
          pausedIds.push(target.id);
          onScheduleMutated?.(result.value);
        } else {
          failedIds.push(target.id);
        }
      });

      const { event } = useGuardedEventsStore.getState().recordEvent({
        idempotencyKey: `global-pause-all:live:${pausedIds.length}:${failedIds.length}:${nowMs}:${pauseAllSequence}`,
        source: 'breaker',
        actor: 'operator',
        state: failedIds.length > 0 && pausedIds.length === 0 ? 'failed' : 'committed',
        summary: failedIds.length > 0
          ? `Global Pause All paused ${pausedIds.length} schedule(s); ${failedIds.length} failed`
          : `Global Pause All paused ${pausedIds.length} active schedule${pausedIds.length === 1 ? '' : 's'}`,
        details: {
          dryRun: false,
          pausedCount: pausedIds.length,
          failedCount: failedIds.length,
        },
        nowMs,
      });
      onPaused?.({
        pausedIds,
        failedIds,
        auditRef: event.auditRef,
        dryRun: false,
      });
      if (pausedIds.length > 0) void onRefreshSchedules?.();
    } finally {
      setBusy(false);
    }
  }, [activeSchedules, busy, effectiveDryRun, onPaused, onRefreshSchedules, onScheduleMutated]);

  const disabled = busy || (!effectiveDryRun && activeSchedules.length === 0);

  return (
    <Button
      variant="destructive"
      size="sm"
      disabled={disabled}
      onClick={() => {
        void handleClick();
      }}
      className={['w3-global-pause-btn', className].filter(Boolean).join(' ')}
      data-testid="global-pause-all-btn"
      title={
        effectiveDryRun
          ? `Dry-run mode: previews pausing ${activeSchedules.length} active schedule(s)`
          : activeSchedules.length === 0
            ? 'No active schedules to pause'
            : `Pause ${activeSchedules.length} active schedule(s)`
      }
    >
      <PauseBarsIcon />
      <span>{busy ? 'Pausing…' : 'Global Pause All'}</span>
    </Button>
  );
}

/**
 * Unified Schedules & Playbooks lifecycle view (I-02).
 */
export function SchedulesLifecycleView({
  schedules,
  rollupsById: rollupsByIdProp,
  autoFetchRollups = false,
  playbooks = [],
  checkoutMissingPlaybooks = null,
  circuitBreakers = [],
  resourceStatus = null,
  agents = [],
  nowMs: nowMsProp,
  initialTab,
  onOpenSchedules,
  onCreateSchedule,
  onOpenAuditLog,
  onLaunchPlaybookInDrawer,
  onScheduleMutated,
  onRefreshSchedules,
  onTogglePin,
  pinnedPlaybookIds: pinnedProp,
  recentPlaybookIds: recentProp,
  hideHeaderPauseAll = false,
}: SchedulesLifecycleViewProps) {
  const [mountNowMs] = useState(() => Date.now());
  const nowMs = nowMsProp ?? mountNowMs;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const playbookCardRefs = useRef<Array<HTMLElement | null>>([]);
  const [initialUrlParams] = useState<ScheduleUrlParams>(() => readScheduleUrlParams());
  const [projectFilter, setProjectFilter] = useState<string | null>(initialUrlParams.project);
  const [visibleCount, setVisibleCount] = useState(DEFAULT_VISIBLE_SCHEDULES);
  const [highlightedScheduleId, setHighlightedScheduleId] = useState<string | null>(null);
  const [pendingConfirmResumeId, setPendingConfirmResumeId] = useState<string | null>(null);
  const scrolledScheduleRef = useRef<string | null>(null);
  const actionNewHandledRef = useRef(false);

  const projectSummaries = useKookrStore((s) => s.projectSummaries);
  const dryRun = useRuntimeBreakerStore((s) => s.dryRun);
  const setDryRun = useRuntimeBreakerStore((s) => s.setDryRun);
  const incidents = useRuntimeBreakerStore((s) => s.incidents);
  const pausedScheduleIds = useRuntimeBreakerStore((s) => s.pausedScheduleIds);
  const dryRunPreviewedIds = useRuntimeBreakerStore((s) => s.dryRunPreviewedIds);
  const capOverridesUsd = useRuntimeBreakerStore((s) => s.capOverridesUsd);
  const recordIncident = useRuntimeBreakerStore((s) => s.recordIncident);
  const markDryRunPreviewed = useRuntimeBreakerStore((s) => s.markDryRunPreviewed);
  const resumeTarget = useRuntimeBreakerStore((s) => s.resumeTarget);

  const matchedProjectSummary = useMemo(() => {
    if (!projectFilter) return undefined;
    const needle = normalizePath(projectFilter);
    return projectSummaries.find((summary) => (
      summary.project.toLowerCase() === projectFilter.toLowerCase()
      || summary.displayName.toLowerCase() === projectFilter.toLowerCase()
      || (summary.localPath ? normalizePath(summary.localPath) === needle : false)
    ));
  }, [projectFilter, projectSummaries]);

  const scopedSchedules = useMemo(() => {
    if (!projectFilter) return schedules;
    return schedules.filter((schedule) => (
      pathMatchesProject(schedule.cwd, projectFilter, matchedProjectSummary)
    ));
  }, [matchedProjectSummary, projectFilter, schedules]);

  const scopedPlaybooks = useMemo(() => {
    if (!projectFilter) return playbooks;
    return playbooks.filter((playbook) => (
      playbook.scope !== 'project'
      || pathMatchesProject(playbook.sourceCwd, projectFilter, matchedProjectSummary)
    ));
  }, [matchedProjectSummary, playbooks, projectFilter]);

  const partition = useMemo(
    () => partitionSchedules(scopedSchedules, nowMs, pausedScheduleIds),
    [scopedSchedules, nowMs, pausedScheduleIds],
  );
  const pausedBreakdown = useMemo(
    () => computePausedScheduleBreakdown(partition.paused, pausedScheduleIds),
    [partition.paused, pausedScheduleIds],
  );

  const userPickedTabRef = useRef(initialTab !== undefined || initialUrlParams.status !== null);
  const userManuallySwitchedTabRef = useRef(false);
  const [tab, setTab] = useState<ScheduleLifecycleTab>(() => (
    initialUrlParams.status
    ?? initialTab
    ?? (partition.paused.length > 0 && partition.active.length === 0 ? 'paused' : 'active')
  ));
  const selectTab = useCallback((nextTab: ScheduleLifecycleTab) => {
    userPickedTabRef.current = true;
    userManuallySwitchedTabRef.current = true;
    setTab(nextTab);
    setVisibleCount(DEFAULT_VISIBLE_SCHEDULES);
    setPendingConfirmResumeId(null);
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.has('status') || window.location.pathname.startsWith('/schedules')) {
        replaceScheduleUrlParams((nextParams) => {
          nextParams.set('status', nextTab);
        });
      }
    }
  }, []);
  const handleClearProjectScope = useCallback(() => {
    setProjectFilter(null);
    setVisibleCount(DEFAULT_VISIBLE_SCHEDULES);
    setPendingConfirmResumeId(null);
    replaceScheduleUrlParams((params) => {
      params.delete('project');
    });
  }, []);
  useEffect(() => {
    if (!userPickedTabRef.current && tab === 'active' && partition.paused.length > 0 && partition.active.length === 0) {
      setTab('paused');
    }
  }, [partition.active.length, partition.paused.length, tab]);
  useEffect(() => {
    if (actionNewHandledRef.current || !initialUrlParams.actionNew) return;
    const trigger = onCreateSchedule ?? onOpenSchedules;
    if (!trigger) return;
    actionNewHandledRef.current = true;
    trigger();
  }, [initialUrlParams.actionNew, onCreateSchedule, onOpenSchedules]);
  useEffect(() => {
    const targetId = initialUrlParams.schedule;
    if (!targetId || scrolledScheduleRef.current === targetId) return;
    const locate = (): { bucket: ScheduleLifecycleTab; index: number } | null => {
      const activeIdx = partition.active.findIndex((item) => item.id === targetId);
      if (activeIdx >= 0) return { bucket: 'active', index: activeIdx };
      const pausedIdx = partition.paused.findIndex((item) => item.id === targetId);
      if (pausedIdx >= 0) return { bucket: 'paused', index: pausedIdx };
      const dormantIdx = partition.dormant.findIndex((item) => item.id === targetId);
      if (dormantIdx >= 0) return { bucket: 'dormant', index: dormantIdx };
      return null;
    };
    const found = locate();
    if (!found) return;
    if (tab !== found.bucket) {
      if (userManuallySwitchedTabRef.current) return;
      userPickedTabRef.current = true;
      setTab(found.bucket);
      return;
    }
    if (found.index >= visibleCount) {
      setVisibleCount(Math.ceil((found.index + 1) / VISIBLE_SCHEDULES_STEP) * VISIBLE_SCHEDULES_STEP);
      return;
    }
    setHighlightedScheduleId(targetId);
    const cards = rootRef.current?.querySelectorAll<HTMLElement>('[data-schedule-id]');
    const targetCard = cards
      ? Array.from(cards).find((el) => el.getAttribute('data-schedule-id') === targetId)
      : undefined;
    if (targetCard) {
      if (typeof targetCard.scrollIntoView === 'function') {
        targetCard.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      scrolledScheduleRef.current = targetId;
    }
  }, [initialUrlParams.schedule, partition.active, partition.dormant, partition.paused, tab, visibleCount]);
  const [selectedIncidentId, setSelectedIncidentId] = useState<string | null>(null);
  const [previewResult, setPreviewResult] = useState<DryRunResumePreview | null>(null);
  const [statusNotice, setStatusNotice] = useState<{ tone: 'info' | 'ok' | 'warning' | 'critical'; text: string } | null>(null);
  const [busyScheduleId, setBusyScheduleId] = useState<string | null>(null);
  const [driftExpanded, setDriftExpanded] = useState(false);
  const [archiveExpanded, setArchiveExpanded] = useState(false);
  const [focusedPlaybookIdx, setFocusedPlaybookIdx] = useState(0);
  const [fetchedRollups, setFetchedRollups] = useState<Map<string, ScheduleRollup> | null>(null);

  // Local tracker fallback when caller does not supply pinned/recent lists.
  const trackerRef = useRef<PlaybookUsageTracker | null>(null);
  if (trackerRef.current === null) {
    trackerRef.current = safeCreateUsageTracker();
  }
  const [localPinned, setLocalPinned] = useState<string[]>(() => (
    trackerRef.current ? [...trackerRef.current.getPinned()] : []
  ));
  const [localRecent] = useState<string[]>(() => (
    trackerRef.current ? trackerRef.current.getRecent() : []
  ));

  useEffect(() => {
    if (!autoFetchRollups || rollupsByIdProp !== undefined) return;
    let cancelled = false;
    void listScheduleRollups()
      .then((rows) => {
        if (cancelled) return;
        const map = new Map<string, ScheduleRollup>();
        for (const row of rows) map.set(row.scheduleId, row);
        setFetchedRollups(map);
      })
      .catch(() => {
        if (!cancelled) setFetchedRollups(new Map());
      });
    return () => {
      cancelled = true;
    };
  }, [autoFetchRollups, rollupsByIdProp]);

  const effectiveRollups = rollupsByIdProp ?? fetchedRollups ?? undefined;
  const effectivePinned = pinnedProp ?? localPinned;
  const effectiveRecent = recentProp ?? localRecent;

  const playbookHygiene = useMemo(
    () => partitionPlaybooksByHygiene(scopedPlaybooks, nowMs),
    [scopedPlaybooks, nowMs],
  );

  const sortedActivePlaybooks = useMemo(
    () => sortPlaybooksCanonical(playbookHygiene.active, effectivePinned, effectiveRecent),
    [playbookHygiene.active, effectivePinned, effectiveRecent],
  );

  const branchDrift = useMemo(
    () => formatBranchDriftChip(checkoutMissingPlaybooks),
    [checkoutMissingPlaybooks],
  );

  const liveHost = useMemo(
    () => evaluateLiveHostState({
      resourceStatus,
      circuitBreakers,
      agents,
      dryRun,
      nowMs,
    }),
    [resourceStatus, circuitBreakers, agents, dryRun, nowMs],
  );

  const selectedIncident: BreakerIncident | null = useMemo(() => {
    if (selectedIncidentId) {
      return incidents.find((item) => item.id === selectedIncidentId) ?? incidents[0] ?? null;
    }
    return incidents[0] ?? null;
  }, [incidents, selectedIncidentId]);

  const activeTimelineSteps: IncidentTimelineStep[] = selectedIncident
    ? selectedIncident.timeline
    : liveHost.evaluation.timeline;
  const activePanelTitle = selectedIncident
    ? `${selectedIncident.targetName}${selectedIncident.reason ? ` — ${selectedIncident.enforcedPause ? 'Breaker Trip' : 'Dry-Run Evaluation'}` : ' — Check'}`
    : liveHost.evaluation.name;
  const activeAuditRef = selectedIncident?.auditRef ?? null;

  const selectedIncidentTripped = Boolean(selectedIncident && selectedIncident.reason !== null);
  const selectedIncidentSchedule = selectedIncident
    ? schedules.find((item) => item.id === selectedIncident.targetId)
    : undefined;
  const selectedIncidentAuthOutageReason = selectedIncidentSchedule
    ? getAuthOutageResumeReason(selectedIncidentSchedule)
    : null;
  const isBudgetCapTrip = selectedIncident?.reason === 'hard_cap_usd' && !selectedIncidentAuthOutageReason;
  const selectedPreviewUnlocked = selectedIncident
    ? Object.hasOwn(dryRunPreviewedIds, selectedIncident.id) && Boolean(dryRunPreviewedIds[selectedIncident.id])
    : false;

  const isPinnedPlaybook = useCallback((playbook: Playbook) => {
    if (Array.isArray(effectivePinned)) {
      return effectivePinned.some((stored) => matchesUsageKey(stored, playbook.id, playbook.sourceCwd));
    }
    for (const stored of effectivePinned) {
      if (matchesUsageKey(stored, playbook.id, playbook.sourceCwd)) return true;
    }
    return false;
  }, [effectivePinned]);

  const handleTogglePin = useCallback((playbook: Playbook) => {
    const currentlyPinned = isPinnedPlaybook(playbook);
    if (onTogglePin) {
      onTogglePin(playbook, !currentlyPinned);
      return;
    }
    if (trackerRef.current) {
      trackerRef.current.togglePin(playbook.id, playbook.sourceCwd);
      setLocalPinned([...trackerRef.current.getPinned()]);
    }
  }, [isPinnedPlaybook, onTogglePin]);

  const handleScheduleDryRun = useCallback((schedule: ScheduleResponse) => {
    const rollup = lookupRollup(effectiveRollups, schedule.id);
    const spendUsd = rollup && rollup.measuredFires > 0 ? rollup.costUsd : 0;
    const { incident, auditRef } = recordIncident({
      id: schedule.id,
      name: schedule.name,
      spendUsd,
      identicalErrorCount: schedule.consecutiveFailures ?? 0,
      cpuPercent: resourceStatus?.host.cpuUsagePercent ?? null,
      dryRun: true,
      nowMs: Date.now(),
    });
    setSelectedIncidentId(incident.id);
    setPreviewResult(buildDryRunResumePreview(incident, 0));
    setStatusNotice({
      tone: 'info',
      text: `Dry-run evaluated "${schedule.name}" (audit #${auditRef}). No live schedule was changed.`,
    });
  }, [effectiveRollups, recordIncident, resourceStatus]);

  const handleScheduleRun = useCallback(async (schedule: ScheduleResponse) => {
    if (dryRun) {
      handleScheduleDryRun(schedule);
      return;
    }
    setBusyScheduleId(schedule.id);
    try {
      await runScheduleNow(schedule.id);
      setStatusNotice({
        tone: 'ok',
        text: `Triggered "${schedule.name}" now.`,
      });
      await onRefreshSchedules?.();
    } catch (err) {
      setStatusNotice({
        tone: 'critical',
        text: `Failed to run "${schedule.name}": ${extractErrorMessage(err)}`,
      });
    } finally {
      setBusyScheduleId(null);
    }
  }, [dryRun, handleScheduleDryRun, onRefreshSchedules]);

  const handleScheduleResume = useCallback(async (schedule: ScheduleResponse) => {
    const authOutageReason = getAuthOutageResumeReason(schedule);
    if (authOutageReason) {
      setStatusNotice({
        tone: 'warning',
        text: authOutageReason,
      });
      return;
    }
    const breakerRecord = Object.hasOwn(pausedScheduleIds, schedule.id) ? pausedScheduleIds[schedule.id] : undefined;
    const matchingIncident = incidents.find((item) => item.targetId === schedule.id && item.reason !== null);
    if (breakerRecord) {
      // Fail closed even if the original incident rotated out of the 50-item ring buffer.
      if (!matchingIncident || !Object.hasOwn(dryRunPreviewedIds, matchingIncident.id) || !dryRunPreviewedIds[matchingIncident.id]) {
        if (matchingIncident) setSelectedIncidentId(matchingIncident.id);
        setStatusNotice({
          tone: 'warning',
          text: matchingIncident
            ? `Run Dry-Run Preview in the timeline panel before resuming "${schedule.name}".`
            : `Original breaker incident rotated out — review live host telemetry and run Dry-Run Preview before resuming "${schedule.name}".`,
        });
        return;
      }
    }

    setBusyScheduleId(schedule.id);
    try {
      let updated: ScheduleResponse | null = null;
      if (!schedule.enabled) {
        updated = await setScheduleEnabled(schedule.id, true);
        onScheduleMutated?.(updated);
      }
      const { auditRef } = resumeTarget(schedule.id, 0, schedule.name, {
        onServerError: (message) => setStatusNotice({
          tone: 'critical',
          text: `Failed to resume "${schedule.name}": ${message}`,
        }),
      });
      setStatusNotice({
        tone: 'ok',
        text: `Resumed "${schedule.name}" (audit #${auditRef}).`,
      });
      await onRefreshSchedules?.();
    } catch (err) {
      setStatusNotice({
        tone: 'critical',
        text: `Failed to resume "${schedule.name}": ${extractErrorMessage(err)}`,
      });
    } finally {
      setBusyScheduleId(null);
    }
  }, [dryRunPreviewedIds, incidents, onRefreshSchedules, onScheduleMutated, pausedScheduleIds, resumeTarget]);

  const handleDryRunPreviewButton = useCallback(() => {
    if (selectedIncident) {
      const capBumpUsd = isBudgetCapTrip ? RESUME_CAP_BUMP_USD : 0;
      const priorOverrideUsd = isBudgetCapTrip && Object.hasOwn(capOverridesUsd, selectedIncident.targetId)
        ? (capOverridesUsd[selectedIncident.targetId] ?? 0)
        : 0;
      const effectiveIncident = priorOverrideUsd > 0 && selectedIncident.hardCapUsd !== null
        ? { ...selectedIncident, hardCapUsd: selectedIncident.hardCapUsd + priorOverrideUsd }
        : selectedIncident;
      const preview = buildDryRunResumePreview(effectiveIncident, capBumpUsd);
      setPreviewResult(preview);
      if (preview.readyToResume) {
        const { auditRef } = markDryRunPreviewed(selectedIncident.id, {
          capBumpUsd,
          label: selectedIncident.targetName,
        });
        setStatusNotice({
          tone: 'ok',
          text: `Dry-Run Preview clear (audit #${auditRef}). Resume unlocked.`,
        });
      } else {
        setStatusNotice({
          tone: 'warning',
          text: 'Dry-Run Preview flagged blocking checks; Resume remains locked until conditions clear.',
        });
      }
      return;
    }

    const { incident, auditRef } = recordIncident({
      id: 'live-host',
      name: 'Live Host Evaluation',
      spendUsd: liveHost.totalAgentSpendUsd,
      identicalErrorCount: liveHost.maxErrorStreak,
      cpuPercent: liveHost.cpuPercent,
      dryRun: true,
      nowMs: Date.now(),
    });
    markDryRunPreviewed(incident.id, {
      capBumpUsd: 0,
      label: incident.targetName,
    });
    setSelectedIncidentId(incident.id);
    setPreviewResult(buildDryRunResumePreview(incident, 0));
    setStatusNotice({
      tone: 'info',
      text: `Live host dry-run snapshot recorded (audit #${auditRef}).`,
    });
  }, [capOverridesUsd, isBudgetCapTrip, liveHost, markDryRunPreviewed, recordIncident, selectedIncident]);

  const handleResumeWithCapBump = useCallback(async () => {
    if (!selectedIncident || !selectedPreviewUnlocked) return;
    if (selectedIncidentAuthOutageReason) {
      setStatusNotice({
        tone: 'warning',
        text: selectedIncidentAuthOutageReason,
      });
      return;
    }
    const capBumpUsd = isBudgetCapTrip ? RESUME_CAP_BUMP_USD : 0;
    const schedule = schedules.find((item) => item.id === selectedIncident.targetId);
    setBusyScheduleId(selectedIncident.targetId);
    try {
      if (schedule && !schedule.enabled) {
        const updated = await setScheduleEnabled(schedule.id, true);
        onScheduleMutated?.(updated);
      }
      const { auditRef } = resumeTarget(
        selectedIncident.targetId,
        capBumpUsd,
        selectedIncident.targetName,
        {
          onServerError: (message) => setStatusNotice({
            tone: 'critical',
            text: `Failed to resume "${selectedIncident.targetName}": ${message}`,
          }),
        },
      );
      setStatusNotice({
        tone: 'ok',
        text: capBumpUsd > 0
          ? `Resumed "${selectedIncident.targetName}" with +$${capBumpUsd} cap (audit #${auditRef}).`
          : `Resumed "${selectedIncident.targetName}" (audit #${auditRef}).`,
      });
      await onRefreshSchedules?.();
    } catch (err) {
      setStatusNotice({
        tone: 'critical',
        text: `Failed to resume "${selectedIncident.targetName}": ${extractErrorMessage(err)}`,
      });
    } finally {
      setBusyScheduleId(null);
    }
  }, [isBudgetCapTrip, onRefreshSchedules, onScheduleMutated, resumeTarget, schedules, selectedIncident, selectedIncidentAuthOutageReason, selectedPreviewUnlocked]);

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (tab !== 'playbooks') return;
    if (isEditableKeyboardTarget(event.target)) return;
    if (sortedActivePlaybooks.length === 0) return;

    if (event.key === 'j' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      setFocusedPlaybookIdx((prev) => {
        const next = Math.min(sortedActivePlaybooks.length - 1, prev + 1);
        playbookCardRefs.current[next]?.focus();
        return next;
      });
      return;
    }

    if (event.key === 'k' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      setFocusedPlaybookIdx((prev) => {
        const next = Math.max(0, prev - 1);
        playbookCardRefs.current[next]?.focus();
        return next;
      });
      return;
    }

    if (event.key === 'p' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      const target = sortedActivePlaybooks[Math.min(focusedPlaybookIdx, sortedActivePlaybooks.length - 1)];
      if (target) handleTogglePin(target);
      return;
    }

    if (event.key === 'Enter' && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      const target = sortedActivePlaybooks[Math.min(focusedPlaybookIdx, sortedActivePlaybooks.length - 1)];
      if (target && onLaunchPlaybookInDrawer) {
        onLaunchPlaybookInDrawer(target);
      }
    }
  }, [focusedPlaybookIdx, handleTogglePin, onLaunchPlaybookInDrawer, sortedActivePlaybooks, tab]);

  const visibleSchedules = tab === 'active'
    ? partition.active
    : tab === 'paused'
      ? partition.paused
      : partition.dormant;
  const displayedSchedules = visibleSchedules.slice(0, visibleCount);
  const remainingSchedulesCount = Math.max(0, visibleSchedules.length - displayedSchedules.length);
  const nextBatchSize = Math.min(VISIBLE_SCHEDULES_STEP, remainingSchedulesCount);

  const archivedCount = playbookHygiene.archived.length;
  const playbooksTabLabel = archivedCount > 0
    ? `Playbooks · ${archivedCount} archived (expired)`
    : 'Playbooks';

  const resumeDisabledReason = selectedIncidentAuthOutageReason
    ? selectedIncidentAuthOutageReason
    : !selectedIncident
      ? 'Select or dry-run a tripped target first'
      : !selectedIncidentTripped
        ? 'No breaker trip active on selected evaluation'
        : !selectedPreviewUnlocked
          ? 'Run Dry-Run Preview first to unlock resume'
          : null;

  return (
    <div
      ref={rootRef}
      className="w3-auto-view"
      onKeyDown={handleKeyDown}
      data-testid="schedules-lifecycle-view"
    >
      <header className="w3-auto-header">
        <div className="w3-auto-header__titles">
          <h2 className="w3-auto-header__heading">Schedules &amp; Playbooks</h2>
          <p className="w3-auto-header__sub">
            Automation safety, exact lifecycle reconciliation, and runtime circuit breakers
          </p>
        </div>
        <div className="w3-auto-header__actions">
          {!hideHeaderPauseAll && (
            <GlobalPauseAllButton
              schedules={schedules}
              onScheduleMutated={onScheduleMutated}
              onRefreshSchedules={onRefreshSchedules}
              onPaused={(result) => {
                setStatusNotice({
                  tone: result.failedIds.length > 0 ? 'warning' : 'info',
                  text: result.dryRun
                    ? `Dry-run: Global Pause All would pause ${result.pausedIds.length} active schedule(s) (audit #${result.auditRef}).`
                    : `Global Pause All paused ${result.pausedIds.length} schedule(s)${result.failedIds.length > 0 ? `, ${result.failedIds.length} failed` : ''} (audit #${result.auditRef}).`,
                });
              }}
            />
          )}
          {onOpenSchedules && (
            <Button
              variant="secondary"
              size="sm"
              iconLeft="settings"
              onClick={onOpenSchedules}
              data-testid="manage-schedules-btn"
            >
              Manage schedules
            </Button>
          )}
        </div>
      </header>

      <div className="w3-auto-tabbar">
        <div className="w3-auto-tabs" role="tablist" aria-label="Automation lifecycle views">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'active'}
            className={['w3-auto-tab', tab === 'active' ? 'w3-auto-tab--active-ok' : ''].filter(Boolean).join(' ')}
            onClick={() => selectTab('active')}
            data-testid="tab-active"
          >
            Active (<span className="tnum">{partition.active.length}</span>)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'paused'}
            className={['w3-auto-tab', tab === 'paused' ? 'w3-auto-tab--active-warn' : ''].filter(Boolean).join(' ')}
            onClick={() => selectTab('paused')}
            data-testid="tab-paused"
          >
            Paused (<span className="tnum">{partition.paused.length}</span>)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'dormant'}
            className={['w3-auto-tab', tab === 'dormant' ? 'w3-auto-tab--active-muted' : ''].filter(Boolean).join(' ')}
            onClick={() => selectTab('dormant')}
            data-testid="tab-dormant"
          >
            Dormant (<span className="tnum">{partition.dormant.length}</span>)
          </button>
          <span className="w3-auto-tab-divider" role="presentation" aria-hidden="true" />
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'playbooks'}
            className={['w3-auto-tab', tab === 'playbooks' ? 'w3-auto-tab--active-info' : ''].filter(Boolean).join(' ')}
            onClick={() => selectTab('playbooks')}
            data-testid="tab-playbooks"
          >
            {playbooksTabLabel}
          </button>
        </div>

        <div className="w3-auto-exact-count tnum" data-testid="exact-count-badge">
          {partition.exactCountLabel}
        </div>
        {projectFilter && (
          <div className="r3-sched-scope-chip" data-testid="schedules-project-scope-chip">
            <span>{`Scoped to ${projectFilter}`}</span>
            <button
              type="button"
              className="r3-sched-scope-clear"
              onClick={handleClearProjectScope}
              data-testid="schedules-project-scope-clear"
            >
              Show all
            </button>
          </div>
        )}
        {partition.paused.length > 0 && (
          <div className="w3-auto-exact-count tnum" data-testid="paused-breakdown-badge">
            {pausedBreakdown.label}
          </div>
        )}
      </div>

      {statusNotice && (
        <div
          className={`w3-auto-notice w3-auto-notice--${statusNotice.tone}`}
          role="status"
          aria-live="polite"
          data-testid="automation-status-notice"
        >
          <Icon
            name={
              statusNotice.tone === 'critical'
                ? 'error'
                : statusNotice.tone === 'warning'
                  ? 'warning'
                  : statusNotice.tone === 'ok'
                    ? 'check'
                    : 'clock'
            }
            size={16}
          />
          <span>{statusNotice.text}</span>
          <button
            type="button"
            className="w3-auto-notice__dismiss"
            onClick={() => setStatusNotice(null)}
            aria-label="Dismiss notice"
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      )}

      <div className="w3-auto-grid">
        <section className="w3-auto-main" role="tabpanel" aria-label={tab === 'playbooks' ? 'Playbooks hygiene list' : `${tab} schedules`}>
          {tab !== 'playbooks' ? (
            <>
              {visibleSchedules.length === 0 ? (
                <div className="w3-auto-empty" data-testid={`empty-${tab}`}>
                  <Icon name="calendar" size={20} />
                  <p className="w3-auto-empty__title">No {tab} schedules</p>
                  <p className="w3-auto-empty__desc">
                    {projectFilter
                      ? `No ${tab} schedules are scoped to ${projectFilter}. Clear the project scope to view all schedules.`
                      : scopedSchedules.length === 0
                        ? 'No schedules are configured yet. Use Manage schedules to add one.'
                        : `${partition.exactCountLabel}. Switch tabs to inspect ${partition.active.length} active, ${partition.paused.length} paused, or ${partition.dormant.length} dormant schedules.`}
                  </p>
                </div>
              ) : (
                <>
                  {tab === 'paused'
                    && partition.paused.length > 0
                    && pausedBreakdown.summary !== pausedBreakdown.label && (
                    <p className="w3-auto-kbd-hint tnum" data-testid="paused-tab-summary">
                      {pausedBreakdown.summary}
                    </p>
                  )}
                  <div className="r3-sched-pagination" data-testid="schedules-pagination-bar">
                    <span className="r3-sched-pagination__summary" data-testid="schedules-visible-summary">
                      {`Showing ${displayedSchedules.length} of ${visibleSchedules.length}`}
                    </span>
                    {remainingSchedulesCount > 0 && (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setVisibleCount((prev) => prev + VISIBLE_SCHEDULES_STEP)}
                        data-testid="schedules-show-more-btn"
                      >
                        {`Show next ${nextBatchSize}`}
                      </Button>
                    )}
                  </div>
                  <ul className="w3-auto-card-list">
                    {displayedSchedules.map((schedule) => {
                      const breakerRecord = Object.hasOwn(pausedScheduleIds, schedule.id) ? pausedScheduleIds[schedule.id] : undefined;
                      const capOverrideUsd = Object.hasOwn(capOverridesUsd, schedule.id) ? (capOverridesUsd[schedule.id] ?? 0) : 0;
                      const pauseMeta = getSchedulePauseBadgeMeta(schedule, breakerRecord?.reason ?? null);
                      const authOutageReason = getAuthOutageResumeReason(schedule);
                      const isAuthOutage = isAuthOutageSchedule(schedule);
                      const isTimeoutPaused = pauseMeta?.category === 'timeout_paused';
                      const failCount = schedule.consecutiveFailures ?? 0;
                      const confirmingResume = pendingConfirmResumeId === schedule.id;
                      const rollup = lookupRollup(effectiveRollups, schedule.id);
                      const rollupLine = rollup ? formatScheduleRollupLine(rollup) : null;
                      const cadence = formatHumanCadence(schedule);
                      const lastRun = formatDedupedLastRun(schedule, nowMs);
                      const rawNextLabel = scheduleNextRunLabel(schedule, nowMs);
                      const nextLabel = rawNextLabel.endsWith(' ago')
                        ? `overdue (${rawNextLabel.replace(/ ago$/, '')})`
                        : rawNextLabel;
                      const isPaused = tab === 'paused' || Boolean(pauseMeta);
                      const isSelected = selectedIncident?.targetId === schedule.id;
                      const isHighlighted = highlightedScheduleId === schedule.id;
                      const cardTone = pauseMeta?.category === 'auth_outage'
                        ? 'critical'
                        : isPaused
                          ? 'warn'
                          : tab === 'active'
                            ? 'ok'
                            : 'muted';
                      const isBusy = busyScheduleId === schedule.id;

                      return (
                        <li
                          key={schedule.id}
                          className={[
                            'w3-auto-card',
                            `w3-auto-card--${cardTone}`,
                            isSelected ? 'w3-auto-card--selected' : '',
                            isHighlighted ? 'r3-sched-card--highlighted' : '',
                          ].filter(Boolean).join(' ')}
                          data-testid={`schedule-card-${schedule.id}`}
                          data-schedule-id={schedule.id}
                          data-highlighted={isHighlighted ? 'true' : undefined}
                          data-pause-category={pauseMeta?.category}
                        >
                          <div className="w3-auto-card__top">
                            <div className="w3-auto-card__badge-row">
                              {pauseMeta ? (
                                <Badge
                                  tone={pauseMeta.tone}
                                  status={pauseMeta.status}
                                  icon={pauseMeta.icon}
                                  shape={pauseMeta.shape}
                                >
                                  {pauseMeta.label}
                                </Badge>
                              ) : tab === 'active' ? (
                                <Badge tone="ok" icon={false} shape="dot">{`ACTIVE · ${nextLabel}`}</Badge>
                              ) : (
                                <Badge status="neutral" icon={false} shape="ring">DORMANT</Badge>
                              )}
                              {failCount > 0 && (
                                <span
                                  className="r3-sched-fail-chip tnum"
                                  data-testid={`schedule-fail-count-${schedule.id}`}
                                  title={`${failCount} consecutive failure${failCount === 1 ? '' : 's'}`}
                                >
                                  {`fail×${failCount}`}
                                </span>
                              )}
                              {breakerRecord && (
                                <span className="w3-auto-card__audit-tag tnum">#{breakerRecord.auditRef}</span>
                              )}
                            </div>
                            <div className="w3-auto-card__actions">
                              <Button
                                variant="secondary"
                                size="sm"
                                onClick={() => handleScheduleDryRun(schedule)}
                                data-testid={`schedule-dryrun-${schedule.id}`}
                              >
                                Dry-run
                              </Button>
                              {isPaused ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={isBusy && !isAuthOutage}
                                  aria-disabled={isAuthOutage ? 'true' : undefined}
                                  aria-describedby={authOutageReason ? `schedule-oauth-reason-${schedule.id}` : undefined}
                                  onClick={() => {
                                    if (isTimeoutPaused && !isAuthOutage) {
                                      setPendingConfirmResumeId(schedule.id);
                                      return;
                                    }
                                    void handleScheduleResume(schedule);
                                  }}
                                  data-testid={`schedule-resume-${schedule.id}`}
                                >
                                  Resume
                                </Button>
                              ) : (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() => {
                                    void handleScheduleRun(schedule);
                                  }}
                                  data-testid={`schedule-run-${schedule.id}`}
                                >
                                  Run
                                </Button>
                              )}
                            </div>
                          </div>

                          <h3 className="w3-auto-card__title">{schedule.name}</h3>
                          <p className="w3-auto-card__meta tnum">
                            <span>{cadence}</span>
                            <span aria-hidden="true">·</span>
                            <span>{lastRun}</span>
                            {rollupLine && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>{rollupLine}</span>
                              </>
                            )}
                          </p>
                          <p className="w3-auto-card__submeta">
                            {breakerRecord
                              ? `Breaker paused (${breakerRecord.label}) · dry-run preview required to resume`
                              : isTimeoutPaused
                                ? `Timeout-paused after ${failCount} consecutive failure${failCount === 1 ? '' : 's'}`
                                : failCount > 0
                                  ? `${failCount} consecutive failure${failCount === 1 ? '' : 's'} · loop cap ${IDENTICAL_ERROR_LOOP_THRESHOLD}`
                                  : schedule.maxTriggers !== undefined
                                    ? `Trigger budget: ${schedule.remainingTriggers ?? 0} of ${schedule.maxTriggers} left`
                                    : `Guardrail: ${IDENTICAL_ERROR_LOOP_THRESHOLD}× error loop · CPU cooldown >= ${CPU_COOLDOWN_THRESHOLD_PERCENT}%`}
                            {capOverrideUsd > 0 && (
                              <span data-testid={`schedule-cap-override-${schedule.id}`}>
                                {` · Advisory cap override: +$${capOverrideUsd.toFixed(2)}`}
                              </span>
                            )}
                          </p>
                          {confirmingResume && (
                            <div
                              className="r3-sched-confirm-bar"
                              role="alertdialog"
                              aria-label={`Confirm resume for ${schedule.name}`}
                              data-testid={`schedule-resume-confirm-${schedule.id}`}
                            >
                              <span className="r3-sched-confirm-bar__text">
                                {`Resume after ${failCount > 0 ? `fail×${failCount}` : 'repeated'} timeout pause? Verify the underlying timeout is resolved before re-enabling.`}
                              </span>
                              <div className="r3-sched-confirm-bar__actions">
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => setPendingConfirmResumeId(null)}
                                  data-testid={`schedule-resume-confirm-cancel-${schedule.id}`}
                                >
                                  Cancel
                                </Button>
                                <Button
                                  variant="primary"
                                  size="sm"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setPendingConfirmResumeId(null);
                                    void handleScheduleResume(schedule);
                                  }}
                                  data-testid={`schedule-resume-confirm-accept-${schedule.id}`}
                                >
                                  Confirm Resume
                                </Button>
                              </div>
                            </div>
                          )}
                          {authOutageReason && (
                            <p
                              id={`schedule-oauth-reason-${schedule.id}`}
                              className="w3-auto-card__submeta"
                              data-testid={`schedule-oauth-reason-${schedule.id}`}
                            >
                              {authOutageReason}
                            </p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </>
          ) : (
            <div className="w3-auto-playbooks" data-testid="playbooks-hygiene-panel">
              {branchDrift && (
                <div className="w3-auto-drift-bar" data-testid="branch-drift-chip">
                  <button
                    type="button"
                    className="w3-auto-drift-chip"
                    aria-expanded={driftExpanded}
                    onClick={() => setDriftExpanded((prev) => !prev)}
                  >
                    <Icon name="git-branch" size={16} />
                    <span className="tnum">{branchDrift.label}</span>
                    <span className="w3-auto-drift-chip__hint">Read {branchDrift.ref}</span>
                    <Icon name={driftExpanded ? 'chevron-down' : 'chevron-right'} size={16} />
                  </button>
                  {driftExpanded && (
                    <div className="w3-auto-drift-files">
                      {branchDrift.checkoutBranch && (
                        <p className="w3-auto-drift-files__note">
                          Local branch <code>{branchDrift.checkoutBranch}</code> is missing {branchDrift.count} remote playbook{branchDrift.count === 1 ? '' : 's'}:
                        </p>
                      )}
                      <ul className="w3-auto-drift-files__list">
                        {branchDrift.files.map((file) => (
                          <li key={file}><code>{file}</code></li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {sortedActivePlaybooks.length === 0 ? (
                <div className="w3-auto-empty" data-testid="empty-playbooks">
                  <Icon name="sparkles" size={20} />
                  <p className="w3-auto-empty__title">No active playbooks</p>
                  <p className="w3-auto-empty__desc">
                    {archivedCount > 0
                      ? `All ${archivedCount} playbook(s) are expired one-time entries archived below.`
                      : 'No playbooks have been discovered for this workspace yet.'}
                  </p>
                </div>
              ) : (
                <>
                  <p className="w3-auto-kbd-hint">
                    Order: Pinned → Recent → Alpha · Keys: <code>j</code>/<code>k</code> navigate · <code>p</code> pin · <code>Shift+Enter</code> launch
                  </p>
                  <ul className="w3-auto-card-list">
                    {sortedActivePlaybooks.map((playbook, index) => {
                      const pinned = isPinnedPlaybook(playbook);
                      const tags = visiblePlaybookTags(playbook.tags, 2);
                      const isFocused = index === focusedPlaybookIdx;

                      return (
                        <li
                          key={`${playbook.sourceCwd}::${playbook.id}`}
                          ref={(node) => {
                            playbookCardRefs.current[index] = node;
                          }}
                          tabIndex={isFocused ? 0 : -1}
                          onFocus={() => setFocusedPlaybookIdx(index)}
                          className={[
                            'w3-auto-card',
                            'w3-auto-card--info',
                            isFocused ? 'w3-auto-card--selected' : '',
                          ].filter(Boolean).join(' ')}
                          data-testid={`playbook-card-${playbook.id}`}
                          data-playbook-order-index={index}
                        >
                          <div className="w3-auto-card__top">
                            <div className="w3-auto-card__badge-row">
                              <Badge tone="info" icon={false} shape="diamond">
                                {pinned ? `PLAYBOOK · pinned` : `PLAYBOOK · ${playbook.scope}`}
                              </Badge>
                              {tags.visible.map((tag) => (
                                <span key={tag} className="w3-auto-tag" data-testid={`playbook-tag-${playbook.id}`}>
                                  {tag}
                                </span>
                              ))}
                              {tags.hiddenCount > 0 && (
                                <span className="w3-auto-tag w3-auto-tag--more tnum" title={playbook.tags.join(', ')}>
                                  +{tags.hiddenCount}
                                </span>
                              )}
                            </div>
                            <div className="w3-auto-card__actions">
                              <Button
                                variant={pinned ? 'secondary' : 'ghost'}
                                size="sm"
                                iconLeft="pin"
                                aria-pressed={pinned}
                                onClick={() => handleTogglePin(playbook)}
                                data-testid={`playbook-pin-${playbook.id}`}
                              >
                                {pinned ? 'Pinned' : 'Pin'}
                              </Button>
                              {onLaunchPlaybookInDrawer && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => onLaunchPlaybookInDrawer(playbook)}
                                  data-testid={`playbook-launch-${playbook.id}`}
                                >
                                  Launch
                                </Button>
                              )}
                            </div>
                          </div>

                          <h3 className="w3-auto-card__title">{playbook.name || playbook.id}</h3>
                          <p className="w3-auto-card__meta tnum">
                            <span>{playbook.parameters.length} param{playbook.parameters.length === 1 ? '' : 's'}</span>
                            <span aria-hidden="true">·</span>
                            <span>{playbook.id}</span>
                          </p>
                          {playbook.description && (
                            <p className="w3-auto-card__submeta">{playbook.description}</p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}

              {archivedCount > 0 && (
                <div className="w3-auto-archive-banner" data-testid="expired-playbooks-banner">
                  <div className="w3-auto-archive-banner__row">
                    <span className="w3-auto-archive-banner__text">
                      Auto-archived expired one-time playbook{archivedCount === 1 ? '' : 's'}:{' '}
                      <strong>{playbookHygiene.archived[0]!.playbook.name}</strong>{' '}
                      ({formatExpiredDate(playbookHygiene.archived[0]!.expiredAt)})
                      {archivedCount > 1 ? ` +${archivedCount - 1} more` : ''}
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setArchiveExpanded((prev) => !prev)}
                      data-testid="toggle-archive-btn"
                    >
                      {archiveExpanded ? 'Hide archive' : 'View archive'}
                    </Button>
                  </div>
                  {archiveExpanded && (
                    <ul className="w3-auto-archive-list" data-testid="archived-playbooks-list">
                      {playbookHygiene.archived.map(({ playbook, expiredAt }) => (
                        <li key={`archived-${playbook.sourceCwd}::${playbook.id}`} className="w3-auto-archive-list__item">
                          <span className="w3-auto-archive-list__name">{playbook.name}</span>
                          <span className="w3-auto-archive-list__date tnum">
                            expired {formatExpiredDate(expiredAt)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        <aside className="w3-auto-breaker-panel" aria-label="Runtime circuit breaker incident timeline" data-testid="breaker-timeline-panel">
          <div className="w3-auto-breaker-panel__header">
            <div className="w3-auto-breaker-panel__headings">
              <span className="w3-auto-eyebrow">RUNTIME CIRCUIT BREAKER · INCIDENT TIMELINE</span>
              <h3 className="w3-auto-breaker-panel__title">{activePanelTitle}</h3>
            </div>
            <div className={['w3-auto-dryrun-pill', dryRun ? 'w3-auto-dryrun-pill--safe' : 'w3-auto-dryrun-pill--live'].join(' ')}>
              <Switch
                checked={dryRun}
                onChange={(next) => {
                  const { auditRef } = setDryRun(next);
                  setStatusNotice({
                    tone: next ? 'info' : 'warning',
                    text: next
                      ? `Switched to simulation mode — no live runs${auditRef ? ` (audit #${auditRef})` : ''}.`
                      : `Live breaker enforcement enabled${auditRef ? ` (audit #${auditRef})` : ''}.`,
                  });
                }}
                ariaLabel="Toggle simulation mode"
                data-testid="breaker-dryrun-switch"
              />
              <span className="w3-auto-dryrun-pill__label">
                {dryRun ? 'Simulation mode — no live runs' : 'Live enforcement'}
              </span>
            </div>
          </div>

          {!selectedIncident && incidents.length === 0 && (
            <div className="w3-auto-breaker-summary tnum" data-testid="breaker-live-summary">
              <span>
                CPU:{' '}
                <strong>{liveHost.cpuPercent !== null ? `${Math.round(liveHost.cpuPercent)}%` : 'unavailable'}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Open breakers: <strong>{liveHost.openBreakers.length}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Live spend: <strong>{`$${Math.max(0, liveHost.totalAgentSpendUsd).toFixed(2)}`}</strong>
                {countUnpricedLiveAgents(agents).agyUnpriced > 0
                  ? ' (+ unpriced AGY)'
                  : ''}
              </span>
            </div>
          )}

          {incidents.length > 1 && (
            <div className="w3-auto-incident-picker">
              {incidents.slice(0, 4).map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={[
                    'w3-auto-incident-chip',
                    selectedIncident?.id === item.id ? 'w3-auto-incident-chip--active' : '',
                  ].filter(Boolean).join(' ')}
                  onClick={() => {
                    setSelectedIncidentId(item.id);
                    setPreviewResult(null);
                  }}
                >
                  {item.targetName}
                </button>
              ))}
            </div>
          )}

          <ol className="w3-auto-timeline" data-testid="incident-timeline-list">
            {activeTimelineSteps.map((step) => (
              <li key={step.id} className={`w3-auto-timeline__item w3-auto-timeline__item--${step.severity}`}>
                <span className={`w3-auto-timeline__dot w3-auto-timeline__dot--${step.severity}`} aria-hidden="true" />
                <div className="w3-auto-timeline__content">
                  <div className="w3-auto-timeline__title">
                    <span className="w3-auto-timeline__time tnum">{formatTimelineClock(step.timestampIso)}</span>
                    <strong>{scrubIncidentText(step.label)}</strong>
                  </div>
                  <p className="w3-auto-timeline__detail">{scrubIncidentText(step.detail)}</p>
                </div>
              </li>
            ))}
          </ol>

          {previewResult && (
            <div className="w3-auto-preview-box" data-testid="dry-run-preview-box">
              <div className="w3-auto-preview-box__head">
                <Badge tone={previewResult.readyToResume ? 'ok' : 'degraded'}>
                  {previewResult.readyToResume ? 'Preview Clear' : 'Checks Flagged'}
                </Badge>
                <span className="w3-auto-preview-box__summary">{previewResult.summary}</span>
              </div>
              <ul className="w3-auto-preview-checks">
                {previewResult.checks.map((check) => (
                  <li key={check.label} className={check.ok ? 'w3-auto-preview-check--ok' : 'w3-auto-preview-check--warn'}>
                    <Icon name={check.ok ? 'check' : 'warning'} size={16} />
                    <span>
                      <strong>{check.label}:</strong> {check.detail}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="w3-auto-breaker-footer">
            <div className="w3-auto-breaker-footer__buttons">
              <Button
                variant="primary"
                size="sm"
                onClick={handleDryRunPreviewButton}
                data-testid="breaker-dryrun-preview-btn"
              >
                <PlayTriangleIcon />
                <span>Dry-Run Preview</span>
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!selectedIncidentAuthOutageReason && (resumeDisabledReason !== null || busyScheduleId !== null)}
                aria-disabled={selectedIncidentAuthOutageReason ? 'true' : undefined}
                aria-describedby={selectedIncidentAuthOutageReason ? 'breaker-resume-hint' : undefined}
                title={
                  resumeDisabledReason
                  ?? (isBudgetCapTrip
                    ? `Resume with +$${RESUME_CAP_BUMP_USD} cap bump`
                    : 'Resume target')
                }
                onClick={() => {
                  void handleResumeWithCapBump();
                }}
                data-testid="breaker-resume-btn"
              >
                {isBudgetCapTrip ? `Resume (+$${RESUME_CAP_BUMP_USD} cap)` : 'Resume'}
              </Button>
            </div>
            {activeAuditRef && (
              <button
                type="button"
                className="w3-auto-audit-link tnum"
                onClick={() => onOpenAuditLog?.(activeAuditRef, 'breaker')}
                data-testid="open-audit-link"
              >
                <span>Open Audit #{activeAuditRef}</span>
                <ExternalArrowIcon />
              </button>
            )}
          </div>

          {resumeDisabledReason && (selectedIncidentTripped || Boolean(selectedIncidentAuthOutageReason)) && (
            <p id="breaker-resume-hint" className="w3-auto-breaker-hint" data-testid="resume-disabled-hint">
              {resumeDisabledReason}
            </p>
          )}
        </aside>
      </div>

      <footer className="w3-auto-safety-footer">
        <span className="w3-auto-safety-dot" aria-hidden="true" />
        <span>
          Live enforcement guards ad-hoc &amp; cron overruns · Switch back to simulation mode anytime
        </span>
      </footer>
    </div>
  );
}
