import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AgentSelection, AgentState, Playbook, PlaybookSourceIdentity, ScheduleResponse, ScheduleRollup } from '../../shared/protocol.js';
import { buildAgentSelectionOptions } from '../../shared/protocol.js';
import { SCHEDULE_LIST_LEDGER_ENTRIES } from '../../shared/schedule-list-ledger.js';
import { useKookrStore } from '../store/useStore.js';
import { useShallow } from 'zustand/react/shallow';
import { isTerminalTaskStatus } from '../agent-buckets.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { getSchedulePauseBadgeMeta } from './automation/schedule-lifecycle.js';
import { PlaybookSelector, playbookSelectionKey } from './PlaybookSelector.js';
import { matchesPlaybookSource } from '../playbook-source-identity.js';
import { PlaybookParameterForm } from './PlaybookParameterForm.js';
import { AgentTypeSelector } from './AgentTypeSelector.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import '../styles/features-r3-schedules.css';
import {
  createSchedule,
  deleteSchedule,
  listPlaybooksForCwd,
  listScheduleRollups,
  listSchedules,
  previewScheduleCron,
  runScheduleNow,
  setScheduleEnabled,
  type ScheduleApiErrorBody,
  type SchedulePreviewResponse,
} from '../schedule-api.js';
import {
  formatScheduleRelativeTime,
  formatScheduleRollupLine,
  scheduleNextRunLabel,
  scheduleRollupTooltip,
} from '../schedule-format.js';

/**
 * Seed data for opening the dialog straight into a pre-filled create form,
 * e.g. from the task-panel "schedule this playbook" button. The picker matches
 * the full source identity after its scoped catalog loads. Legacy tasks have no
 * identity and therefore require an explicit replacement selection.
 */
export interface SchedulePrefill {
  cwd: string;
  /** Exact resource used by the source task. Absent on legacy task records. */
  playbookSource?: PlaybookSourceIdentity;
  playbookParameterValues?: Record<string, string>;
  name?: string;
}

/**
 * Cron preset chips shown under the Cron field so a user can create a common
 * schedule without knowing cron syntax. Clicking a chip sets the field to
 * `expression`; the live `cronDescription` preview confirms the choice.
 */
const CRON_PRESETS: ReadonlyArray<{ label: string; expression: string }> = [
  { label: 'Daily 9am', expression: '0 9 * * *' },
  { label: 'Hourly', expression: '0 * * * *' },
  { label: 'Weekdays 9am', expression: '0 9 * * 1-5' },
  { label: 'Weekly Mon', expression: '0 9 * * 1' },
];

export const DEFAULT_DIALOG_VISIBLE_SCHEDULES = 25;
export const DIALOG_VISIBLE_SCHEDULES_STEP = 25;

function isActionNewInUrl(): boolean {
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).get('action')?.trim().toLowerCase() === 'new';
}

function clearActionNewFromUrl(): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has('action')) return;
  if (url.searchParams.get('action')?.trim().toLowerCase() !== 'new') return;
  url.searchParams.delete('action');
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

export interface SchedulesDialogProps {
  onClose: () => void;
  /** When present, opens the create form pre-seeded from a task's playbook. */
  prefill?: SchedulePrefill;
  /**
   * Called after a schedule is successfully created. `fromPrefill` is true when
   * the create came from the seeded task-panel flow — the App uses this to show
   * the one-time "where your scheduled tasks live" hint only in that case (a
   * manual create from the command palette shouldn't trigger the discovery hint).
   */
  onCreated?: (fromPrefill: boolean) => void;
  /**
   * Optional callback to jump to the consolidated `/schedules` route. When
   * supplied without a `prefill` or `?action=new` create intent, the dialog
   * retires the duplicate full list behind an explicit toggle.
   */
  onOpenSchedulesRoute?: () => void;
}

function latestExecutionLabel(schedule: ScheduleResponse): string {
  const latest = schedule.latestExecution;
  if (!latest) return 'never';
  const rel = formatScheduleRelativeTime(latest.triggeredAt ?? latest.evaluatedAt);
  const message = latest.message ? ` · ${latest.message}` : '';
  return `${outcomeLabel(latest.outcome)} · ${rel}${message}`;
}

/** Local view filter: name, playbook identifier, and working directory only. */
function scheduleMatchesSearch(schedule: ScheduleResponse, rawQuery: string): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  return [schedule.name, schedule.playbook.path, schedule.cwd]
    .some((value) => value.toLowerCase().includes(query));
}

function scheduleAgentLabel(schedule: ScheduleResponse): string {
  // `agentType` is an optional per-schedule pin; when omitted each fire uses the
  // live `settings.defaultAgentType`, so surface that as `default` on the row.
  let label: string = schedule.agentType ?? 'default';
  if (schedule.effort) label += ` · ${schedule.effort}`;
  if (schedule.model) label += ` · ${schedule.model}`;
  return label;
}

function quotaLabel(schedule: ScheduleResponse): string {
  if (schedule.maxTriggers === undefined) return 'Scheduled runs: unlimited';
  if (schedule.stopReason === 'trigger_limit_reached') return `Scheduled runs: exhausted (${schedule.maxTriggers}/${schedule.maxTriggers})`;
  return `Scheduled runs: ${schedule.remainingTriggers ?? schedule.maxTriggers} left of ${schedule.maxTriggers}`;
}

function ledgerDecisionLabel(entry: ScheduleResponse['executionLedger'][number]): string {
  switch (entry.decision) {
    case 'catch_up':
      return 'Catch-up';
    case 'manual_catch_up':
      return 'Missed run';
    case 'stale_catch_up':
      return 'Stale catch-up';
    case 'manual_run':
      return 'Manual';
    case 'cron_due':
      return 'Cron';
  }
}

function ledgerSummary(entry: ScheduleResponse['executionLedger'][number]): string {
  const task = entry.taskId ? ` · task ${entry.taskId.slice(0, 8)}` : '';
  const blocker = entry.blockingTaskId ? ` · blocked by ${entry.blockingTaskId.slice(0, 8)}` : '';
  const reason = entry.reasonCode && entry.reasonCode !== 'none' ? ` · ${reasonLabel(entry.reasonCode)}` : '';
  // Relative timestamp is rendered once by `.schedule-ledger-time` to avoid
  // redundant double-"ago" strings such as "91d ago Manual checked 92d ago".
  return `${ledgerDecisionLabel(entry)} · ${outcomeLabel(entry.outcome)}${reason}${task}${blocker}`;
}

function outcomeLabel(outcome: ScheduleResponse['executionLedger'][number]['outcome']): string {
  switch (outcome) {
    case 'queued':
    case 'queued_capacity':
      return 'queued';
    case 'parked_dependency':
      return 'parked: dependency';
    case 'running':
      return 'running';
    case 'completed':
      return 'completed';
    case 'cancelled':
      return 'cancelled';
    case 'deduplicated':
      return 'deduplicated';
    case 'dispatch_failed':
      return 'dispatch failed';
    case 'skipped_active':
      return 'skipped: active run';
    case 'skipped_capacity':
      return 'skipped: capacity';
    case 'skipped_coalesced':
      return 'skipped: already queued';
    case 'skipped_draining':
      return 'skipped: draining';
    case 'skipped_server_restarting':
      return 'skipped: server restarting';
    case 'skipped_safe_mode':
      return 'skipped: SAFE MODE';
    case 'skipped_project_automation':
      return 'skipped: project automation paused';
    case 'skipped_manual':
      return 'manual run available';
    case 'skipped_stale':
      return 'skipped: stale';
    case 'skipped_relaunch_locked':
      return 'skipped: relaunch locked';
    case 'skipped_provider_paused':
      return 'skipped: provider paused';
    case 'skipped_playbook_drift':
      return 'skipped: playbook cwd lag';
    case 'unknown_after_restart':
      return 'unknown after restart';
  }
}

function reasonLabel(reason: NonNullable<ScheduleResponse['executionLedger'][number]['reasonCode']>): string {
  switch (reason) {
    case 'none':
      return 'none';
    case 'capacity':
      return 'capacity';
    case 'dependency_degraded':
      return 'dependency degraded';
    case 'draining':
      return 'draining';
    case 'server_restarting':
      return 'server restarting';
    case 'safe_mode':
      return 'SAFE MODE';
    case 'project_automation':
      return 'project automation paused';
    case 'previous_run_active':
      return 'previous run active';
    case 'previous_run_pending':
      return 'previous run already queued';
    case 'manual_catch_up_required':
      return 'Run Now to recover';
    case 'missing_cwd':
      return 'missing working directory';
    case 'missing_playbook':
      return 'missing playbook';
    case 'validation':
      return 'validation';
    case 'deduplicated':
      return 'deduplicated';
    case 'launch_error':
      return 'launch error';
    case 'pending_queue_full':
      return 'pending queue full';
    case 'stale_catch_up':
      return 'stale catch-up';
    case 'relaunch_lease_held':
      return 'relaunch lease held';
    case 'agent_substituted':
      return 'agent substituted';
    case 'provider_backoff':
      return 'provider backoff';
    case 'provider_paused':
      return 'provider paused';
    case 'auth_expired':
      return 'Grok auth expired';
    case 'session_gone':
      return 'backing session gone';
    case 'reconciled_after_restart':
      return 'reconciled after restart';
    case 'unknown_after_restart':
      return 'unknown after restart';
    case 'probe_quiet':
      return 'probe completed (no agent)';
    case 'probe_blip':
      return 'probe failed (no agent)';
    case 'playbook_cwd_lag':
      return 'playbook cwd lags upstream';
    default: {
      // A new reason code fails to compile here instead of rendering "undefined".
      const unhandled: never = reason;
      return String(unhandled);
    }
  }
}

/**
 * The task a schedule's latest run produced (issue #2721). Clickable — a button
 * that opens the task — only while that task is still live in the current
 * snapshot: present AND non-terminal. Terminal tasks (completed / terminated /
 * cancelled) are retained in the snapshot as synthetic entries, so presence
 * alone is not enough — a terminal or absent task stays a non-actionable span
 * rather than gating navigation on a readiness signal.
 */
function ScheduleTaskRef({
  taskId,
  agents,
  onOpen,
}: {
  taskId: string;
  agents: AgentState[];
  onOpen: (agent: AgentState) => void;
}) {
  const label = `Task ${taskId.slice(0, 8)}`;
  const liveAgent = agents.find(
    (agent) => agent.taskId === taskId && !isTerminalTaskStatus(agent.taskStatus),
  );
  if (!liveAgent) {
    return <span className="schedule-task-ref">{label}</span>;
  }
  return (
    <button
      type="button"
      className="schedule-task-ref schedule-task-ref-link"
      title="Open this task"
      onClick={() => onOpen(liveAgent)}
    >
      {label}
    </button>
  );
}

export function SchedulesDialog({
  onClose,
  prefill,
  onCreated,
  onOpenSchedulesRoute,
}: SchedulesDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const openedViaActionNewRef = useRef(isActionNewInUrl());
  const dismissActionNewQuery = useCallback(() => {
    if (!openedViaActionNewRef.current) return;
    openedViaActionNewRef.current = false;
    clearActionNewFromUrl();
  }, []);
  const handleClose = useCallback(() => {
    dismissActionNewQuery();
    onClose();
  }, [dismissActionNewQuery, onClose]);
  useEscapeToClose(handleClose);
  useDialogFocus({ dialogRef });
  const {
    schedules,
    scheduleStatus,
    serverCwd,
    availableAgentTypes,
    defaultAgentType,
    roundRobinIndex,
    handleSchedules,
    agents,
    selectAgent,
  } = useKookrStore(useShallow((state) => ({
    schedules: state.schedules,
    scheduleStatus: state.scheduleStatus,
    serverCwd: state.serverCwd,
    availableAgentTypes: state.availableAgentTypes,
    defaultAgentType: state.defaultAgentType,
    roundRobinIndex: state.roundRobinIndex,
    handleSchedules: state.handleSchedules,
    agents: state.agents,
    selectAgent: state.selectAgent,
  })));
  const agentOptions = buildAgentSelectionOptions(availableAgentTypes);
  const hasCreateIntent = Boolean(prefill) || openedViaActionNewRef.current;
  const retireDuplicateListByDefault = Boolean(onOpenSchedulesRoute) && !hasCreateIntent;
  const [showCreate, setShowCreate] = useState(schedules.length === 0 || hasCreateIntent);
  const [showInlineList, setShowInlineList] = useState(!retireDuplicateListByDefault);
  const [visibleLimit, setVisibleLimit] = useState(DEFAULT_DIALOG_VISIBLE_SCHEDULES);
  const [searchQuery, setSearchQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const visibleSchedules = schedules.filter((schedule) => scheduleMatchesSearch(schedule, searchQuery));
  const displayedSchedules = visibleSchedules.slice(0, visibleLimit);
  const remainingSchedulesCount = Math.max(0, visibleSchedules.length - displayedSchedules.length);
  const nextBatchSize = Math.min(DIALOG_VISIBLE_SCHEDULES_STEP, remainingSchedulesCount);
  const initialCwd = prefill?.cwd?.trim() || serverCwd;
  const [cwd, setCwd] = useState(initialCwd);
  // A project playbook may have been launched into a different target cwd.
  // Seed discovery from its recorded source; an explicit cwd edit switches the
  // catalog to the newly-entered directory.
  const [catalogCwd, setCatalogCwd] = useState(
    prefill?.playbookSource?.scope === 'project'
      ? prefill.playbookSource.sourceCwd
      : initialCwd,
  );
  const [name, setName] = useState(prefill?.name ?? '');
  const [cron, setCron] = useState('0 9 * * *');
  const cronFieldId = useId();
  const [maxTriggers, setMaxTriggers] = useState('');
  const [playbooks, setPlaybooks] = useState<Playbook[]>([]);
  const [playbooksLoading, setPlaybooksLoading] = useState(false);
  const [playbookKey, setPlaybookKey] = useState('');
  const [parameterValues, setParameterValues] = useState<Record<string, string>>(
    () => ({ ...(prefill?.playbookParameterValues ?? {}) }),
  );
  // Exact resource to pre-select once the catalog loads. A prefill without a
  // source marks a legacy task and deliberately cannot auto-select a winner.
  const [pendingPrefill, setPendingPrefill] = useState<SchedulePrefill | null>(prefill ?? null);
  const [prefillUnavailable, setPrefillUnavailable] = useState<'missing-identity' | 'unavailable' | null>(null);
  // Empty string = no pin; fire uses settings.defaultAgentType.
  const [agentType, setAgentType] = useState<AgentSelection | ''>('');
  const [enabled, setEnabled] = useState(true);
  const [preview, setPreview] = useState<SchedulePreviewResponse | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<ScheduleResponse | null>(null);
  const [pendingResume, setPendingResume] = useState<ScheduleResponse | null>(null);
  const [rollupsById, setRollupsById] = useState<ReadonlyMap<string, ScheduleRollup>>(() => new Map());
  const selectedPlaybook = useMemo(
    () => playbooks.find((playbook) => playbookSelectionKey(playbook) === playbookKey) ?? null,
    [playbooks, playbookKey],
  );

  useEffect(() => {
    listSchedules()
      .then(handleSchedules)
      .catch(() => {});
  }, [handleSchedules]);

  useEffect(() => {
    let cancelled = false;
    listScheduleRollups()
      .then((rollups) => {
        if (cancelled) return;
        setRollupsById(new Map(rollups.map((rollup) => [rollup.scheduleId, rollup])));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    // Clear any stale "couldn't pre-select" note when the directory changes —
    // the prefill was evaluated against the previous cwd, not this one.
    setPrefillUnavailable(null);
    if (!catalogCwd.trim()) {
      setPlaybooks([]);
      setPlaybookKey('');
      setPlaybooksLoading(false);
      return;
    }
    const timeout = setTimeout(() => {
      setPlaybooksLoading(true);
      listPlaybooksForCwd(catalogCwd.trim(), cwd.trim())
        .then((items: Playbook[]) => {
          if (cancelled) return;
          // Schedules now resolve from an explicit pinned scope (project | user
          // | plugin), so offer playbooks from all three tiers and persist the
          // selected scope on create. See rfc-schedule-playbook-resolution R8.
          setPlaybooks(items);
          // Resolve a one-shot prefill against the freshly-loaded list. Done here
          // (not in a separate effect) so we never evaluate against the initial
          // empty list before the fetch returns and falsely report "unmatched".
          setPendingPrefill((pending) => {
            if (!pending) {
              setPlaybookKey((current) => (
                current && items.some((item) => playbookSelectionKey(item) === current)
                  ? current
                  : ''
              ));
              return null;
            }
            if (!pending.playbookSource) {
              setPlaybookKey('');
              setPrefillUnavailable('missing-identity');
              return null;
            }
            const matched = items.find((item) => matchesPlaybookSource(item, pending.playbookSource!));
            setPlaybookKey(matched ? playbookSelectionKey(matched) : '');
            setPrefillUnavailable(matched ? null : 'unavailable');
            return null;
          });
        })
        .catch(() => {
          if (cancelled) return;
          setPlaybooks([]);
          setPlaybookKey('');
          setPendingPrefill((pending) => {
            if (pending) {
              setPrefillUnavailable(pending.playbookSource ? 'unavailable' : 'missing-identity');
            }
            return null;
          });
        })
        .finally(() => {
          if (!cancelled) setPlaybooksLoading(false);
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timeout);
    };
  }, [catalogCwd, cwd]);

  useEffect(() => {
    if (!selectedPlaybook) {
      if (!prefill) setParameterValues({});
      return;
    }
    setParameterValues((prev) => {
      const next: Record<string, string> = {};
      for (const param of selectedPlaybook.parameters) {
        next[param.name] = Object.hasOwn(prev, param.name)
          ? prev[param.name]!
          : param.default ?? '';
      }
      return next;
    });
    if (!name.trim()) {
      setName(selectedPlaybook.name);
    }
  }, [selectedPlaybook]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!cron.trim()) {
      setPreview(null);
      return;
    }
    const timeout = setTimeout(() => {
      previewScheduleCron(cron)
        .then((data) => setPreview(data))
        .catch(() => setPreview(null));
    }, 250);
    return () => clearTimeout(timeout);
  }, [cron]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedPlaybook) {
      setFormError('Select a playbook');
      return;
    }

    try {
      setFormError(null);
      setFieldErrors({});
      const created = await createSchedule({
        name: name.trim() || selectedPlaybook.name,
        cron: cron.trim(),
        ...(maxTriggers.trim() ? { maxTriggers: Number(maxTriggers) } : {}),
        cwd: cwd.trim(),
        enabled,
        ...(agentType ? { agentType } : {}),
        playbook: {
          path: selectedPlaybook.id,
          parameters: parameterValues,
          scope: selectedPlaybook.scope,
          sourceCwd: selectedPlaybook.sourceCwd,
        },
      });
      if (created) {
        dismissActionNewQuery();
        setShowCreate(false);
        setName('');
        setMaxTriggers('');
        setFormError(null);
        // Only the seeded (task-panel) flow surfaces the "where to find your
        // scheduled tasks" hint — a manual create from the command palette
        // shouldn't trigger the discovery nudge.
        onCreated?.(Boolean(prefill));
      }
    } catch (err) {
      const body = err as ScheduleApiErrorBody;
      setFormError(body.error ?? 'Failed to create schedule');
      setFieldErrors(body.fieldErrors ?? {});
    }
  }

  async function toggleEnabled(schedule: ScheduleResponse) {
    if (!schedule.enabled) {
      const pauseMeta = getSchedulePauseBadgeMeta(schedule);
      if (pauseMeta?.category === 'timeout_paused') {
        setPendingResume(schedule);
        return;
      }
    }
    try {
      setActionError(null);
      await setScheduleEnabled(schedule.id, !schedule.enabled);
    } catch (err) {
      const body = err as ScheduleApiErrorBody;
      setActionError(body.error ?? 'Failed to update schedule');
    }
  }

  async function confirmResume() {
    if (!pendingResume) return;
    const target = pendingResume;
    setPendingResume(null);
    try {
      setActionError(null);
      await setScheduleEnabled(target.id, true);
    } catch (err) {
      const body = err as ScheduleApiErrorBody;
      setActionError(body.error ?? 'Failed to resume schedule');
    }
  }

  async function runNow(schedule: ScheduleResponse) {
    try {
      setActionError(null);
      await runScheduleNow(schedule.id);
    } catch (err) {
      const body = err as ScheduleApiErrorBody;
      setActionError(body.error ?? 'Failed to run schedule');
    }
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    const id = pendingDelete.id;
    setPendingDelete(null);
    try {
      setActionError(null);
      await deleteSchedule(id);
    } catch (err) {
      const body = err as ScheduleApiErrorBody;
      setActionError(body.error ?? 'Failed to delete schedule');
    }
  }

  function renderScheduleStatus() {
    if (!scheduleStatus) return null;
    if (scheduleStatus.loadError) {
      return <div className="settings-error">{scheduleStatus.loadError}</div>;
    }
    if (!scheduleStatus.schedulerHealthy) {
      return (
        <div className="settings-warning">
          Scheduler degraded.
          {scheduleStatus.lastError ? ` ${scheduleStatus.lastError}` : ''}
        </div>
      );
    }
    if (scheduleStatus.catchUpMode === 'off') {
      return <div className="settings-warning">Startup catch-up is disabled for this session.</div>;
    }
    if (scheduleStatus.catchUpMode === 'manual' || !scheduleStatus.catchUpEnabled) {
      return <div className="settings-warning">Automatic catch-up is off. Missed runs are recorded and can be started with Run Now.</div>;
    }
    return null;
  }

  return (
    <div className="dialog-overlay" onClick={handleClose}>
      <div
        className="dialog schedules-dialog r3-schedules-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="schedules-dialog-header r3-sched-dialog-header">
          <h3 id={titleId} className="r3-sched-dialog-title">Schedules</h3>
          <div className="r3-sched-dialog-header-actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setShowCreate((value) => {
                const next = !value;
                if (!next) dismissActionNewQuery();
                return next;
              })}
            >
              {showCreate ? 'Hide Form' : 'Create Schedule'}
            </button>
            <button
              type="button"
              className="dialog-close r3-sched-dialog-close"
              onClick={handleClose}
              aria-label="Close"
            >
              &times;
            </button>
          </div>
        </div>

        <div className="r3-sched-dialog-body">
          {schedules.length > 0 && (
            <div className="r3-sched-consolidation-banner" data-testid="schedules-dialog-route-banner">
              <span className="r3-sched-consolidation-banner__text">
                <strong>{`${schedules.length} schedule${schedules.length === 1 ? '' : 's'}`}</strong>
                {' live on the consolidated Schedules view with lifecycle tabs, project filters, and circuit breakers.'}
              </span>
              <div className="r3-sched-consolidation-banner__actions">
                {onOpenSchedulesRoute && (
                  <button
                    type="button"
                    className="btn-primary"
                    data-testid="schedules-dialog-open-route-btn"
                    onClick={() => {
                      dismissActionNewQuery();
                      onOpenSchedulesRoute();
                    }}
                  >
                    Open Schedules view
                  </button>
                )}
                {retireDuplicateListByDefault && (
                  <button
                    type="button"
                    className="btn-secondary"
                    data-testid="schedules-dialog-toggle-list-btn"
                    onClick={() => setShowInlineList((value) => !value)}
                  >
                    {showInlineList ? 'Hide list' : 'Show list here'}
                  </button>
                )}
              </div>
            </div>
          )}

          {renderScheduleStatus()}
          {actionError && <div className="settings-error">{actionError}</div>}

          {showCreate && (
            <form className="schedule-create-form" onSubmit={handleCreate}>
              <div className="schedule-form-grid">
                <label className="schedule-form-field">
                  <span>Name</span>
                  <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nightly triage" />
                  {fieldErrors.name && <span className="schedule-field-error">{fieldErrors.name}</span>}
                </label>

                <label className="schedule-form-field">
                  <span>Working Directory</span>
                  <input
                    value={cwd}
                    onChange={(e) => {
                      setCwd(e.target.value);
                      setCatalogCwd(e.target.value);
                    }}
                    placeholder={serverCwd}
                  />
                  {fieldErrors.cwd && <span className="schedule-field-error">{fieldErrors.cwd}</span>}
                </label>

                {/*
                  This field is a plain <div>, not a wrapping <label>, on purpose:
                  the preset chips below are text-bearing interactive controls, and
                  inside a <label> their text would be folded into the input's
                  accessible name (and a <button> is an invalid labelable descendant
                  of a <label>). An explicit htmlFor label keeps the name clean.
                */}
                <div className="schedule-form-field">
                  <label htmlFor={cronFieldId}>Cron</label>
                  <input id={cronFieldId} value={cron} onChange={(e) => setCron(e.target.value)} placeholder="0 9 * * *" />
                  <div className="schedule-cron-presets" role="group" aria-label="Cron presets">
                    {CRON_PRESETS.map((preset) => (
                      <button
                        key={preset.expression}
                        type="button"
                        className="schedule-cron-preset"
                        aria-pressed={cron.trim() === preset.expression}
                        onClick={() => setCron(preset.expression)}
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                  {fieldErrors.cron && <span className="schedule-field-error">{fieldErrors.cron}</span>}
                </div>

                <label className="schedule-form-field">
                  <span>Stop after N scheduled runs (optional)</span>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    value={maxTriggers}
                    onChange={(e) => setMaxTriggers(e.target.value)}
                    placeholder="Unlimited"
                  />
                  {fieldErrors.maxTriggers && <span className="schedule-field-error">{fieldErrors.maxTriggers}</span>}
                </label>

                <PlaybookSelector playbooks={playbooks} value={playbookKey} onChange={setPlaybookKey} />
              </div>

              {prefillUnavailable && !playbookKey && !playbooksLoading && (
                <div className="schedule-preview schedule-prefill-note">
                  {prefillUnavailable === 'missing-identity' ? (
                    <>This legacy task&rsquo;s playbook source was not recorded. Select a replacement before saving.</>
                  ) : (
                    <>The exact source for{prefill?.name ? <> <strong> {prefill.name}</strong></> : ' this playbook'} is no longer available. Select a replacement before saving.</>
                  )}
                </div>
              )}

              {playbooksLoading && <div className="schedule-preview">Loading playbooks…</div>}
              {!playbooksLoading && playbooks.length === 0 && catalogCwd.trim() && (
                <div className="schedule-preview">No playbooks found in <code>{catalogCwd}</code>.</div>
              )}
              {fieldErrors.playbook && <div className="schedule-field-error">{fieldErrors.playbook}</div>}

              <PlaybookParameterForm
                playbook={selectedPlaybook}
                values={parameterValues}
                onChange={(paramName, value) => setParameterValues((prev) => ({ ...prev, [paramName]: value }))}
              />
              {fieldErrors.parameters && <div className="schedule-field-error">{fieldErrors.parameters}</div>}

              <AgentTypeSelector
                value={agentType}
                onChange={setAgentType}
                options={agentOptions}
                defaultOptionLabel={
                  defaultAgentType
                    ? `Server default (${defaultAgentType})`
                    : 'Server default'
                }
                roundRobinIndex={roundRobinIndex}
              />

              <label className="schedule-enable-checkbox">
                <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
                Start enabled
              </label>

              {preview && (
                <div className="schedule-preview">
                  <div>{preview.cronDescription}</div>
                  <div>Timezone: {preview.timezone}</div>
                  <div>Next runs: {preview.nextRuns.map((item) => formatScheduleRelativeTime(item)).join(', ')}</div>
                </div>
              )}

              {formError && <div className="settings-error">{formError}</div>}

              <div className="dialog-actions">
                <button type="submit" className="btn-primary" disabled={!selectedPlaybook}>
                  Save Schedule
                </button>
              </div>
            </form>
          )}

          {showInlineList && schedules.length > 0 && (
            <div className="r3-sched-search-row">
              <label className="schedule-form-field" style={{ flex: 1, minWidth: 0 }}>
                <span>Search schedules</span>
                <input
                  ref={searchInputRef}
                  type="search"
                  value={searchQuery}
                  onChange={(e) => {
                    setSearchQuery(e.target.value);
                    setVisibleLimit(DEFAULT_DIALOG_VISIBLE_SCHEDULES);
                  }}
                  placeholder="Name, playbook, or working directory"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              {searchQuery.length > 0 && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => {
                    setSearchQuery('');
                    setVisibleLimit(DEFAULT_DIALOG_VISIBLE_SCHEDULES);
                    searchInputRef.current?.focus();
                  }}
                >
                  Clear search
                </button>
              )}
            </div>
          )}

          {showInlineList && (
            <div className="schedule-list">
              {schedules.length === 0 && !showCreate && (
                <div className="schedule-empty">
                  No schedules yet. Create one from an existing playbook.
                </div>
              )}
              {schedules.length > 0 && (
                <div role="status" aria-live="polite">
                  {visibleSchedules.length === 0 ? (
                    <div className="schedule-empty">No schedules match your search.</div>
                  ) : null}
                </div>
              )}
              {visibleSchedules.length > 0 && (
                <div className="r3-sched-pagination" data-testid="schedules-dialog-pagination-bar">
                  <span className="r3-sched-pagination__summary" data-testid="schedules-dialog-visible-summary">
                    {`Showing ${displayedSchedules.length} of ${visibleSchedules.length}`}
                  </span>
                  {remainingSchedulesCount > 0 && (
                    <button
                      type="button"
                      className="btn-secondary"
                      data-testid="schedules-dialog-show-more-btn"
                      onClick={() => setVisibleLimit((prev) => prev + DIALOG_VISIBLE_SCHEDULES_STEP)}
                    >
                      {`Show next ${nextBatchSize}`}
                    </button>
                  )}
                </div>
              )}
              {displayedSchedules.map((schedule) => {
                const rollup = rollupsById.get(schedule.id);
                const rollupLine = rollup ? formatScheduleRollupLine(rollup) : null;
                const pauseMeta = getSchedulePauseBadgeMeta(schedule);
                const failCount = schedule.consecutiveFailures ?? 0;
                const rawNextLabel = scheduleNextRunLabel(schedule);
                const nextLabel = rawNextLabel.endsWith(' ago')
                  ? `overdue (${rawNextLabel.replace(/ ago$/, '')})`
                  : rawNextLabel;
                const matchesPlaybook = Boolean(normalizedQuery)
                  && schedule.playbook.path.toLowerCase().includes(normalizedQuery);
                const matchesCwd = Boolean(normalizedQuery)
                  && schedule.cwd.toLowerCase().includes(normalizedQuery);
                const rowClasses = [
                  'schedule-manager-row',
                  schedule.enabled ? '' : 'paused',
                  pauseMeta?.category === 'timeout_paused' ? 'timeout-paused' : '',
                  pauseMeta?.category === 'auth_outage' ? 'auth-outage' : '',
                ].filter(Boolean).join(' ');
                return (
                  <div key={schedule.id} className={rowClasses}>
                    <div className="schedule-manager-main">
                      <div className="r3-sched-row-title-line">
                        <div className="schedule-manager-title">{schedule.name}</div>
                        {failCount > 0 && (
                          <span
                            className="r3-sched-fail-chip tnum"
                            data-testid={`dialog-schedule-fail-count-${schedule.id}`}
                            title={`${failCount} consecutive failure${failCount === 1 ? '' : 's'}`}
                          >
                            {`fail×${failCount}`}
                          </span>
                        )}
                      </div>
                      {(matchesPlaybook || matchesCwd) && (
                        <div className="schedule-manager-meta">
                          {matchesPlaybook && <span>Playbook: {schedule.playbook.path}</span>}
                          {matchesCwd && <span>Working directory: {schedule.cwd}</span>}
                        </div>
                      )}
                      <div className="schedule-manager-meta">
                        <span className="schedule-manager-agent">{scheduleAgentLabel(schedule)}</span>
                        <span>{schedule.cronDescription}</span>
                        <span>Next: {nextLabel}</span>
                        <span>{quotaLabel(schedule)}</span>
                        <span>Last: {latestExecutionLabel(schedule)}</span>
                        {pauseMeta?.category === 'timeout_paused' && (
                          <span>Timeout-paused</span>
                        )}
                        {schedule.latestExecution?.taskId && (
                          <ScheduleTaskRef
                            taskId={schedule.latestExecution.taskId}
                            agents={agents}
                            onOpen={(agent) => {
                              selectAgent(agent.agentId, agent.taskId);
                              handleClose();
                            }}
                          />
                        )}
                      </div>
                      {rollup && rollupLine && (
                        <div
                          className="schedule-manager-meta schedule-manager-roi"
                          title={scheduleRollupTooltip(rollup)}
                          aria-description={scheduleRollupTooltip(rollup)}
                        >
                          {rollupLine}
                        </div>
                      )}
                      {schedule.executionLedger.length > 0 && (
                        <div className="schedule-ledger">
                          {schedule.executionLedger.slice(-SCHEDULE_LIST_LEDGER_ENTRIES).reverse().map((entry) => {
                            const entryTitle = [
                              entry.message,
                              entry.scheduledFor ? `Scheduled for ${entry.scheduledFor}` : '',
                            ].filter(Boolean).join(' · ') || undefined;
                            return (
                              <div key={entry.id} className="schedule-ledger-entry" title={entryTitle}>
                                <span className="schedule-ledger-time">{formatScheduleRelativeTime(entry.completedAt ?? entry.evaluatedAt)}</span>
                                <span>{ledgerSummary(entry)}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    <div className="schedule-manager-actions">
                      <button
                        type="button"
                        className={`btn-secondary${!schedule.enabled && schedule.stopReason !== 'trigger_limit_reached' ? ' teal' : ''}`}
                        onClick={() => toggleEnabled(schedule)}
                        disabled={schedule.stopReason === 'trigger_limit_reached'}
                      >
                        {schedule.stopReason === 'trigger_limit_reached' ? 'Exhausted' : (schedule.enabled ? 'Pause' : 'Resume')}
                      </button>
                      <button type="button" className="btn-secondary" onClick={() => runNow(schedule)}>
                        Run Now
                      </button>
                      <button type="button" className="btn-secondary danger" onClick={() => setPendingDelete(schedule)}>
                        Delete
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {pendingResume && (
          <ConfirmDialog
            title="Resume Timeout-Paused Schedule"
            message={`"${pendingResume.name}" is timeout-paused${(pendingResume.consecutiveFailures ?? 0) > 0 ? ` (fail×${pendingResume.consecutiveFailures})` : ''}. Confirm the timeout cause is resolved before resuming.`}
            confirmLabel="Confirm Resume"
            confirmClass="btn-primary"
            onConfirm={confirmResume}
            onClose={() => setPendingResume(null)}
          />
        )}

        {pendingDelete && (
          <ConfirmDialog
            title="Delete Schedule"
            message={`Delete schedule "${pendingDelete.name}"?`}
            confirmLabel="Delete"
            confirmClass="btn-danger"
            onConfirm={confirmDelete}
            onClose={() => setPendingDelete(null)}
          />
        )}
      </div>
    </div>
  );
}
