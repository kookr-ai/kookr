import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  generateUuidV7,
  type GuardedEvent,
} from '../../../shared/contracts/guarded-event.js';
import {
  DEFAULT_BACKGROUND_INERT_SELECTOR,
  useDialogFocus,
} from '../../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../../hooks/useEscapeToClose.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { Badge, Button, Icon } from '../ui/index.js';
import {
  BatchBlastRadiusDialog,
  shouldTriggerBlastRadiusGate,
} from './BatchBlastRadiusDialog.js';

export interface QuickLaunchRepoOption {
  id: string;
  label: string;
  liveCount?: number;
}

export interface QuickLaunchAgentOption {
  value: string;
  label: string;
}

export interface QuickLaunchModelOption {
  value: string;
  label: string;
}

export interface QuickLaunchSubmission {
  goal: string;
  repoId: string;
  newWorktree: boolean;
  agentType: string;
  model: string;
  hardCapUsd: number | null;
  completionCriteria: string;
  batchCount: number;
  keepOpen: boolean;
  bypassEnabled: boolean;
  guardedEvent?: GuardedEvent;
}

export interface QuickLaunchDrawerProps {
  open: boolean;
  onClose: () => void;
  /** Return `false` to keep the drawer open and preserve the draft on failure. */
  onLaunch: (submission: QuickLaunchSubmission) => boolean | void | Promise<boolean | void>;
  /** Opens the full legacy LaunchTaskDialog + PlaybookBrowser flow. */
  onOpenFullDialog?: () => void;
  /** False when the backend launch contract cannot yet enforce per-run hard caps. */
  hardCapSupported?: boolean;
  /** False when the backend launch contract cannot yet create isolated worktrees on launch. */
  newWorktreeSupported?: boolean;
  repos?: readonly QuickLaunchRepoOption[];
  defaultRepoId?: string;
  agentOptions?: readonly QuickLaunchAgentOption[];
  defaultAgentType?: string;
  modelOptions?: readonly QuickLaunchModelOption[];
  defaultModel?: string;
  defaultHardCapUsd?: number | null;
  defaultCompletionCriteria?: string;
  /** Number of tasks dispatched by this submission (default 1). */
  batchCount?: number;
  bypassEnabled?: boolean;
  /** Historical p90 run cost in USD for the 2x ceiling blast-radius gate. */
  p90Usd?: number | null;
  /** Honest historical p50 estimate in USD; omitted when fewer than 5 runs exist. */
  estimateP50Usd?: number | null;
  /** Honest historical p95 estimate in USD; omitted when fewer than 5 runs exist. */
  estimateP95Usd?: number | null;
  /** Sample size backing the estimate; values below 5 display `n<5 · no baseline`. */
  estimateSampleCount?: number;
}

const DEFAULT_AGENT_OPTIONS: readonly QuickLaunchAgentOption[] = [
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex-cli', label: 'Codex CLI' },
];

interface PendingBlastLaunch {
  submission: QuickLaunchSubmission;
  idempotencyKey: string;
  projectedCeilingUsd: number;
}

function parseCapUsd(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

const MOBILE_SHEET_MEDIA_QUERY = '(max-width: 768px)';

function readIsMobileSheet(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia(MOBILE_SHEET_MEDIA_QUERY).matches;
}

function useIsMobileSheet(): boolean {
  const [isMobile, setIsMobile] = useState(readIsMobileSheet);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return undefined;
    }
    const query = window.matchMedia(MOBILE_SHEET_MEDIA_QUERY);
    const update = () => setIsMobile(query.matches);
    update();
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', update);
      return () => query.removeEventListener('change', update);
    }
    query.addListener(update);
    return () => query.removeListener(update);
  }, []);

  return isMobile;
}

interface VisualViewportSheetMetrics {
  maxHeightPx: number;
  keyboardInsetPx: number;
}

function useVisualViewportSheetMetrics(active: boolean): VisualViewportSheetMetrics | null {
  const [metrics, setMetrics] = useState<VisualViewportSheetMetrics | null>(null);

  useEffect(() => {
    if (!active || typeof window === 'undefined' || !window.visualViewport) {
      setMetrics(null);
      return undefined;
    }
    const viewport = window.visualViewport;
    const update = () => {
      const keyboardInsetPx = Math.max(
        0,
        Math.round(window.innerHeight - (viewport.height + viewport.offsetTop)),
      );
      if (viewport.height >= window.innerHeight && viewport.offsetTop <= 0) {
        setMetrics(null);
        return;
      }
      setMetrics({
        maxHeightPx: Math.max(0, Math.round(viewport.height * 0.92)),
        keyboardInsetPx,
      });
    };
    update();
    viewport.addEventListener('resize', update);
    viewport.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      viewport.removeEventListener('resize', update);
      viewport.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [active]);

  return metrics;
}

function formatUsd(value: number): string {
  return `$${Math.max(0, value).toFixed(2)}`;
}

function QuickLaunchDrawerContent({
  onClose,
  onLaunch,
  onOpenFullDialog,
  repos = [],
  defaultRepoId,
  agentOptions = DEFAULT_AGENT_OPTIONS,
  defaultAgentType,
  modelOptions,
  defaultModel = '',
  defaultHardCapUsd = null,
  defaultCompletionCriteria = '',
  batchCount = 1,
  bypassEnabled = false,
  p90Usd = null,
  estimateP50Usd = null,
  estimateP95Usd = null,
  estimateSampleCount,
  hardCapSupported = true,
  newWorktreeSupported = true,
}: Omit<QuickLaunchDrawerProps, 'open'>): React.ReactElement {
  const titleId = useId();
  const goalId = useId();
  const repoIdField = useId();
  const agentId = useId();
  const modelId = useId();
  const capId = useId();
  const criteriaId = useId();
  const drawerRef = useRef<HTMLElement>(null);
  const goalRef = useRef<HTMLTextAreaElement>(null);
  const isMobileSheet = useIsMobileSheet();
  const viewportMetrics = useVisualViewportSheetMetrics(isMobileSheet);

  const resolvedBatchCount = Math.max(1, Math.floor(batchCount));
  const initialRepo = defaultRepoId ?? repos[0]?.id ?? '';
  const initialAgent = defaultAgentType ?? agentOptions[0]?.value ?? 'claude-code';

  const [goal, setGoal] = useState('');
  const [repoId, setRepoId] = useState(initialRepo);
  const [newWorktree, setNewWorktree] = useState(true);
  const [agentType, setAgentType] = useState(initialAgent);
  const [model, setModel] = useState(defaultModel);
  const [hardCapInput, setHardCapInput] = useState(
    defaultHardCapUsd != null && Number.isFinite(defaultHardCapUsd)
      ? String(defaultHardCapUsd)
      : '',
  );
  const [completionCriteria, setCompletionCriteria] = useState(defaultCompletionCriteria);
  const [pendingGate, setPendingGate] = useState<PendingBlastLaunch | null>(null);

  useEscapeToClose(onClose);
  useDialogFocus({
    dialogRef: drawerRef,
    initialFocusRef: goalRef,
    inertTarget: DEFAULT_BACKGROUND_INERT_SELECTOR,
    inertActive: isMobileSheet,
  });

  const selectedRepo = useMemo(
    () => repos.find((repo) => repo.id === repoId) ?? repos[0],
    [repos, repoId],
  );
  const hardCapUsd = hardCapSupported ? parseCapUsd(hardCapInput) : null;
  const effectiveNewWorktree = newWorktreeSupported ? newWorktree : false;
  const projectedCeilingUsd = (hardCapUsd ?? 0) * resolvedBatchCount;
  const gateCheck = useMemo(
    () => shouldTriggerBlastRadiusGate({
      taskCount: resolvedBatchCount,
      bypassEnabled,
      projectedCeilingUsd,
      p90Usd,
    }),
    [resolvedBatchCount, bypassEnabled, projectedCeilingUsd, p90Usd],
  );

  const hasHonestBaseline =
    typeof estimateP50Usd === 'number'
    && Number.isFinite(estimateP50Usd)
    && estimateP50Usd >= 0
    && typeof estimateP95Usd === 'number'
    && Number.isFinite(estimateP95Usd)
    && estimateP95Usd >= 0
    && (estimateSampleCount === undefined || estimateSampleCount >= 5);

  const canSubmit = goal.trim().length > 0;

  function applyLaunchResult(
    submission: QuickLaunchSubmission,
    result: boolean | void,
    afterSuccess?: () => void,
  ) {
    if (result === false) return;
    afterSuccess?.();
    if (submission.keepOpen) {
      setGoal('');
      goalRef.current?.focus();
    } else {
      onClose();
    }
  }

  function dispatchAndFinish(
    submission: QuickLaunchSubmission,
    afterSuccess?: () => void,
    onFailure?: () => void,
  ) {
    let raw: boolean | void | Promise<boolean | void>;
    try {
      raw = onLaunch(submission);
    } catch {
      onFailure?.();
      return;
    }
    if (raw && typeof (raw as PromiseLike<boolean | void>).then === 'function') {
      void Promise.resolve(raw).then(
        (resolved) => {
          if (resolved === false) {
            onFailure?.();
            return;
          }
          applyLaunchResult(submission, resolved, afterSuccess);
        },
        () => {
          onFailure?.();
        },
      );
      return;
    }
    if (raw === false) {
      onFailure?.();
      return;
    }
    applyLaunchResult(submission, raw as boolean | void, afterSuccess);
  }

  function finalizeLaunch(submission: QuickLaunchSubmission) {
    dispatchAndFinish(submission);
  }

  function attemptLaunch(keepOpen: boolean) {
    const trimmedGoal = goal.trim();
    if (!trimmedGoal) return;

    const submission: QuickLaunchSubmission = {
      goal: trimmedGoal,
      repoId: selectedRepo?.id ?? repoId,
      newWorktree: effectiveNewWorktree,
      agentType,
      model: model.trim(),
      hardCapUsd,
      completionCriteria: completionCriteria.trim(),
      batchCount: resolvedBatchCount,
      keepOpen,
      bypassEnabled,
    };

    if (gateCheck.triggered) {
      setPendingGate({
        submission,
        idempotencyKey: `quick-launch-gate:${generateUuidV7()}`,
        projectedCeilingUsd,
      });
      return;
    }

    if ((hardCapUsd !== null && hardCapUsd > 0) || bypassEnabled) {
      dispatchAndFinish(submission, () => {
        useGuardedEventsStore.getState().recordEvent({
          idempotencyKey: `quick-launch:${generateUuidV7()}`,
          source: 'policy',
          actor: 'operator',
          state: 'committed',
          summary: `Quick-launched ${resolvedBatchCount === 1 ? '1 task' : `${resolvedBatchCount} tasks`} (${agentType}${hardCapUsd !== null ? `, cap ${formatUsd(hardCapUsd)}` : ''})`,
          details: {
            taskCount: resolvedBatchCount,
            hardCapUsd,
            bypassEnabled,
            newWorktree: effectiveNewWorktree,
            agentType,
            repoId: submission.repoId,
          },
        });
      });
      return;
    }

    finalizeLaunch(submission);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      attemptLaunch(event.shiftKey);
    }
  }

  const liveCount = selectedRepo?.liveCount ?? 0;
  const sheetStyle = viewportMetrics
    ? ({
      '--quick-launch-vv-max-height': `${viewportMetrics.maxHeightPx}px`,
      '--quick-launch-vv-keyboard-inset': `${viewportMetrics.keyboardInsetPx}px`,
    } as React.CSSProperties)
    : undefined;

  return (
    <>
      <aside
        ref={drawerRef}
        className="quick-launch-drawer"
        role="dialog"
        aria-modal={isMobileSheet ? 'true' : 'false'}
        aria-labelledby={titleId}
        data-testid="quick-launch-drawer"
        style={sheetStyle}
        onKeyDown={handleKeyDown}
      >
        <div className="quick-launch-drawer__header">
          <div className="quick-launch-drawer__heading">
            <div className="quick-launch-drawer__title-row">
              <h2 id={titleId} className="quick-launch-drawer__title">
                Quick-Launch Drawer
              </h2>
              <kbd className="quick-launch-drawer__kbd">Alt+L</kbd>
            </div>
            <p className="quick-launch-drawer__subtitle">
              Launch a new task without leaving the dashboard.
            </p>
          </div>
          <div className="quick-launch-drawer__header-actions">
            <Badge
              tone={gateCheck.triggered ? 'degraded' : 'ok'}
              icon={false}
              data-testid="quick-launch-gate-badge"
            >
              {gateCheck.triggered ? 'Gate armed' : 'Batch ready'}
            </Badge>
            <Button
              variant="ghost"
              size="icon"
              iconLeft="close"
              aria-label="Close"
              onClick={onClose}
            />
          </div>
        </div>

        <div className="quick-launch-drawer__body">
          <div className="quick-launch-drawer__field">
            <label htmlFor={goalId} className="quick-launch-drawer__label">
              Task goal
            </label>
            <textarea
              ref={goalRef}
              id={goalId}
              className="quick-launch-drawer__textarea"
              rows={3}
              value={goal}
              onChange={(event) => setGoal(event.target.value)}
              placeholder="Describe what the agent should accomplish"
              aria-label="Task goal"
            />
          </div>

          <div className="quick-launch-drawer__repo-pill">
            <div className="quick-launch-drawer__repo-select-wrap">
              <Icon name="git-branch" size={16} className="quick-launch-drawer__repo-icon" />
              {repos.length > 0 ? (
                <select
                  id={repoIdField}
                  className="quick-launch-drawer__repo-select"
                  value={selectedRepo?.id ?? ''}
                  onChange={(event) => setRepoId(event.target.value)}
                  aria-label="Repository"
                >
                  {repos.map((repo) => (
                    <option key={repo.id} value={repo.id}>
                      {repo.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id={repoIdField}
                  type="text"
                  className="quick-launch-drawer__repo-input"
                  value={repoId}
                  onChange={(event) => setRepoId(event.target.value)}
                  placeholder="Select repository path"
                  aria-label="Repository"
                />
              )}
            </div>
            <div className="quick-launch-drawer__repo-pills">
              <span className="quick-launch-drawer__live-pill tnum" data-testid="quick-launch-live-count">
                {`${liveCount} live`}
              </span>
              <button
                type="button"
                className={`quick-launch-drawer__wt-toggle ${effectiveNewWorktree ? 'is-on' : ''}`}
                aria-pressed={effectiveNewWorktree}
                disabled={!newWorktreeSupported}
                title={newWorktreeSupported ? undefined : 'Isolated worktree creation unavailable'}
                onClick={() => setNewWorktree((current) => !current)}
              >
                {newWorktreeSupported
                  ? `+ New worktree (${effectiveNewWorktree ? 'on' : 'off'})`
                  : '+ New worktree (Unavailable)'}
              </button>
            </div>
          </div>

          <div className="quick-launch-drawer__grid-3">
            <label htmlFor={agentId} className="quick-launch-drawer__compact-card">
              <span className="quick-launch-drawer__compact-label">Agent</span>
              <select
                id={agentId}
                className="quick-launch-drawer__compact-control"
                value={agentType}
                onChange={(event) => setAgentType(event.target.value)}
                aria-label="Agent"
              >
                {agentOptions.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            <label htmlFor={modelId} className="quick-launch-drawer__compact-card">
              <span className="quick-launch-drawer__compact-label">Model</span>
              {modelOptions && modelOptions.length > 0 ? (
                <select
                  id={modelId}
                  className="quick-launch-drawer__compact-control"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  aria-label="Model"
                >
                  {modelOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id={modelId}
                  type="text"
                  className="quick-launch-drawer__compact-control"
                  value={model}
                  onChange={(event) => setModel(event.target.value)}
                  placeholder="Agent default"
                  aria-label="Model"
                />
              )}
            </label>

            <label htmlFor={capId} className="quick-launch-drawer__compact-card">
              <span className="quick-launch-drawer__compact-label">Hard cap ($/run)</span>
              <div className="quick-launch-drawer__cap-input-row tnum">
                <span aria-hidden="true">$</span>
                <input
                  id={capId}
                  type="number"
                  min={0}
                  step="0.5"
                  className="quick-launch-drawer__compact-control tnum"
                  value={hardCapSupported ? hardCapInput : ''}
                  disabled={!hardCapSupported}
                  onChange={(event) => setHardCapInput(event.target.value)}
                  placeholder={hardCapSupported ? 'None' : 'Unavailable'}
                  title={hardCapSupported ? undefined : 'Server-enforced per-run hard caps unavailable'}
                  aria-label="Hard cap ($/run)"
                />
                <span className="quick-launch-drawer__cap-unit">/ run</span>
              </div>
            </label>
          </div>

          <div className="quick-launch-drawer__field quick-launch-drawer__criteria">
            <label htmlFor={criteriaId} className="quick-launch-drawer__label">
              Completion criteria
            </label>
            <input
              id={criteriaId}
              type="text"
              className="quick-launch-drawer__input"
              value={completionCriteria}
              onChange={(event) => setCompletionCriteria(event.target.value)}
              placeholder="e.g. vitest green · tsc clean · PR opened"
              aria-label="Completion criteria"
            />
          </div>

          {onOpenFullDialog && (
            <div className="quick-launch-drawer__secondary-row">
              <Button variant="ghost" size="sm" onClick={onOpenFullDialog}>
                Full dialog / Playbooks
              </Button>
            </div>
          )}
        </div>

        <div className="quick-launch-drawer__footer">
          <span className="quick-launch-drawer__estimate tnum" data-testid="quick-launch-estimate">
            {hasHonestBaseline
              ? `p50 est: ${formatUsd(estimateP50Usd)} · p95: ${formatUsd(estimateP95Usd)}`
              : 'n<5 · no baseline'}
          </span>
          <div className="quick-launch-drawer__actions">
            <Button
              variant="secondary"
              disabled={!canSubmit}
              onClick={() => attemptLaunch(true)}
            >
              <span>Launch &amp; Keep</span>
              <kbd className="quick-launch-drawer__btn-kbd">Cmd+Shift+Enter</kbd>
            </Button>
            <Button
              variant="primary"
              disabled={!canSubmit}
              onClick={() => attemptLaunch(false)}
            >
              <span>Launch</span>
              <kbd className="quick-launch-drawer__btn-kbd quick-launch-drawer__btn-kbd--primary">
                Cmd+Enter
              </kbd>
            </Button>
          </div>
        </div>
      </aside>

      {pendingGate && (
        <BatchBlastRadiusDialog
          open
          taskCount={pendingGate.submission.batchCount}
          worktreeCount={pendingGate.submission.newWorktree ? pendingGate.submission.batchCount : 0}
          bypassEnabled={pendingGate.submission.bypassEnabled}
          projectedCeilingUsd={pendingGate.projectedCeilingUsd}
          p90Usd={p90Usd}
          idempotencyKey={pendingGate.idempotencyKey}
          onCancel={() => setPendingGate(null)}
          onConfirm={(event) => {
            const submission = pendingGate.submission;
            setPendingGate(null);
            dispatchAndFinish(
              { ...submission, guardedEvent: event },
              undefined,
              () => {
                useGuardedEventsStore.getState().updateEventState(event.eventId, 'failed', {
                  summary: `Batch dispatch failed (${submission.batchCount} task${submission.batchCount === 1 ? '' : 's'}): launch did not run`,
                });
              },
            );
          }}
        />
      )}
    </>
  );
}

/**
 * Non-blocking right-side Quick-Launch slide-over (`Alt+L`). Keeps the live
 * fleet interactive behind it on desktop (>=768px) and morphs into a `92dvh`
 * safe-area bottom sheet on mobile (<768px).
 */
export function QuickLaunchDrawer({ open, ...rest }: QuickLaunchDrawerProps): React.ReactElement | null {
  if (!open) return null;
  return <QuickLaunchDrawerContent {...rest} />;
}
