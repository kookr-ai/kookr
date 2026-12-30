import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  generateUuidV7,
  type GuardedEvent,
} from '../../../shared/contracts/guarded-event.js';
import {
  findActiveLaunchDuplicate,
  findLiveTasksInDirectory,
  withLaunchTaskCwds,
  type LaunchDuplicateCandidate,
} from '../../../shared/launch-duplicate.js';
import type {
  AgentSelection,
  ClientMessage,
  Playbook,
  ProjectSummary,
} from '../../../shared/protocol.js';
import { copyText } from '../../clipboard.js';
import {
  DEFAULT_BACKGROUND_INERT_SELECTOR,
  useDialogFocus,
} from '../../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../../hooks/useEscapeToClose.js';
import { useLaunchTaskCwds } from '../../hooks/useLaunchTaskCwds.js';
import { useRecentPrompts } from '../../hooks/useRecentPrompts.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { useKookrStore } from '../../store/useStore.js';
import { LaunchBusyDirectoryBanner } from '../LaunchBusyDirectoryBanner.js';
import { LaunchDuplicateBanner } from '../LaunchDuplicateBanner.js';
import { PlaybookBrowser } from '../PlaybookBrowser.js';
import { RecentPromptsPicker } from '../RecentPromptsPicker.js';
import { effortOptionsForSelection } from '../launch-effort-model.js';
import { buildSpawnCommand } from '../spawn-command.js';
import { Badge, Button, Icon } from '../ui/index.js';
import {
  BatchBlastRadiusDialog,
  shouldTriggerBlastRadiusGate,
} from './BatchBlastRadiusDialog.js';

/** Storage key for the 1-release escape hatch back to the legacy modal LaunchTaskDialog. */
export const LEGACY_LAUNCH_DIALOG_STORAGE_KEY = 'kookr:legacyLaunchDialog';

/** Time-to-live for the playbook list cache, in milliseconds. */
const PLAYBOOK_CACHE_TTL_MS = 30_000;

type DrawerTab = 'manual' | 'playbooks';

/**
 * One-release fallback flag helper: returns true when `?legacyLaunch=1` is in
 * the URL or `localStorage['kookr:legacyLaunchDialog'] === '1'`.
 */
export function isLegacyLaunchDialogEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('legacyLaunch') === '1') return true;
  } catch {
    // Ignore malformed location state.
  }
  try {
    return window.localStorage.getItem(LEGACY_LAUNCH_DIALOG_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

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
  effort?: string;
  hardCapUsd: number | null;
  completionCriteria: string;
  batchCount: number;
  keepOpen: boolean;
  bypassEnabled: boolean;
  disableDedup?: boolean;
  metadataIntent?: 'keep_as_duplicate';
  guardedEvent?: GuardedEvent;
}

export interface QuickLaunchDrawerProps {
  open: boolean;
  onClose: () => void;
  /** Return `false` to keep the drawer open and preserve the draft on failure. */
  onLaunch: (submission: QuickLaunchSubmission) => boolean | void | Promise<boolean | void>;
  /** Opens the full legacy LaunchTaskDialog + PlaybookBrowser flow. */
  onOpenFullDialog?: () => void;
  /** WebSocket sender enabling the inline Playbooks tab browser. */
  send?: (msg: ClientMessage) => boolean;
  /** Optional fallback playbook list when `send` is omitted by a caller. */
  playbooks?: readonly Playbook[];
  /** Optional project context forwarded to `PlaybookBrowser`. */
  projectContext?: ProjectSummary;
  /** Optional callback invoked when `PlaybookBrowser` asks to edit cwd. */
  onRequestEditCwd?: () => void;
  /** Live agents used for duplicate and busy-directory launch collision guards. */
  agents?: readonly LaunchDuplicateCandidate[];
  /** Optional handler invoked when the operator clicks `Open existing` on a collision warning. */
  onOpenExisting?: (task: LaunchDuplicateCandidate) => void;
  /** Initial tab selection (`manual` by default). */
  initialTab?: DrawerTab;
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
  defaultEffort?: string;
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
  /** Sample size backing the estimate; values below 5 explain that there are too few runs yet. */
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

function formatCapBadgeAmount(value: number): string {
  const safe = Math.max(0, value);
  return Number.isInteger(safe) ? `$${safe}` : formatUsd(safe);
}

function QuickLaunchDrawerContent({
  onClose,
  onLaunch,
  onOpenFullDialog,
  send,
  playbooks,
  projectContext,
  onRequestEditCwd,
  agents,
  onOpenExisting,
  initialTab = 'manual',
  repos = [],
  defaultRepoId,
  agentOptions = DEFAULT_AGENT_OPTIONS,
  defaultAgentType,
  modelOptions,
  defaultModel = '',
  defaultEffort = '',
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
  const effortId = useId();
  const capId = useId();
  const criteriaId = useId();
  const mainCheckoutAlertId = useId();
  const manualTabId = useId();
  const playbooksTabId = useId();
  const drawerRef = useRef<HTMLElement>(null);
  const goalRef = useRef<HTMLTextAreaElement>(null);
  const isMobileSheet = useIsMobileSheet();
  const viewportMetrics = useVisualViewportSheetMetrics(isMobileSheet);

  const storeAgents = useKookrStore((s) => s.agents);
  const serverCwd = useKookrStore((s) => s.serverCwd);
  const effectiveAgents = agents ?? storeAgents;
  const launchCwds = useLaunchTaskCwds();

  const resolvedBatchCount = Math.max(1, Math.floor(batchCount));
  const initialRepo = defaultRepoId ?? repos[0]?.id ?? '';
  const initialAgent = defaultAgentType ?? agentOptions[0]?.value ?? 'claude-code';

  const [tab, setTab] = useState<DrawerTab>(initialTab);
  const [goal, setGoal] = useState('');
  const [repoId, setRepoId] = useState(initialRepo);
  const [newWorktree, setNewWorktree] = useState(true);
  const [agentType, setAgentType] = useState(initialAgent);
  const [model, setModel] = useState(defaultModel);
  const [effort, setEffort] = useState(defaultEffort);
  const [hardCapInput, setHardCapInput] = useState(
    defaultHardCapUsd != null && Number.isFinite(defaultHardCapUsd)
      ? String(defaultHardCapUsd)
      : '',
  );
  const [completionCriteria, setCompletionCriteria] = useState(defaultCompletionCriteria);
  const [pendingGate, setPendingGate] = useState<PendingBlastLaunch | null>(null);
  const [pendingCollisionKeepOpen, setPendingCollisionKeepOpen] = useState(false);
  const [collisionAlertNonce, setCollisionAlertNonce] = useState(0);
  const [spawnCopied, setSpawnCopied] = useState(false);

  useEscapeToClose(onClose);
  useDialogFocus({
    dialogRef: drawerRef,
    initialFocusRef: goalRef,
    inertTarget: DEFAULT_BACKGROUND_INERT_SELECTOR,
    inertActive: isMobileSheet,
  });

  useEffect(() => {
    if (!spawnCopied) return undefined;
    const id = setTimeout(() => setSpawnCopied(false), 1500);
    return () => clearTimeout(id);
  }, [spawnCopied]);

  useEffect(() => {
    setPendingCollisionKeepOpen(false);
  }, [goal, repoId, agentType]);

  useEffect(() => {
    if (collisionAlertNonce === 0) return;
    const openExistingBtn = drawerRef.current?.querySelector<HTMLButtonElement>(
      '[data-testid="launch-duplicate-open-existing"]',
    );
    openExistingBtn?.focus();
  }, [collisionAlertNonce]);

  const selectedRepo = useMemo(
    () => repos.find((repo) => repo.id === repoId) ?? repos[0],
    [repos, repoId],
  );
  const targetRepoCwd = (selectedRepo?.id ?? repoId).trim();
  const playbookSourceCwd = targetRepoCwd || serverCwd;

  const recentPrompts = useRecentPrompts({
    enabled: tab === 'manual',
    cwd: targetRepoCwd,
  });

  const duplicateCandidates = useMemo(
    () => withLaunchTaskCwds(effectiveAgents, launchCwds),
    [effectiveAgents, launchCwds],
  );
  const activeDuplicate = useMemo(
    () => findActiveLaunchDuplicate(duplicateCandidates, {
      prompt: goal,
      cwd: targetRepoCwd,
      agentType,
    }),
    [duplicateCandidates, goal, targetRepoCwd, agentType],
  );
  const busyDirectoryTasks = useMemo(
    () => findLiveTasksInDirectory(duplicateCandidates, targetRepoCwd),
    [duplicateCandidates, targetRepoCwd],
  );
  const showBusyDirectoryBanner = busyDirectoryTasks.length > 0 && !activeDuplicate;

  const effortOptions = useMemo(
    () => effortOptionsForSelection(agentType as AgentSelection, model.trim() || undefined),
    [agentType, model],
  );

  function fetchPlaybooksIfStale() {
    if (!send) return;
    const state = useKookrStore.getState();
    const isFresh =
      state.playbooksLastFetchedCwd === playbookSourceCwd
      && Date.now() - state.playbooksLastFetchedAt < PLAYBOOK_CACHE_TTL_MS
      && state.playbooks.length > 0
      && !Object.values(state.hostCapabilities).some((c) => c === 'absent');
    if (!isFresh) {
      if (send({ type: 'listPlaybooks', cwd: playbookSourceCwd })) {
        state.setPlaybooksLoading(true);
      }
    }
  }

  useEffect(() => {
    if (initialTab === 'playbooks') {
      fetchPlaybooksIfStale();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount when opened straight to playbooks
  }, []);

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
  const canCopySpawn = goal.trim().length > 0 && targetRepoCwd.length > 0;
  const capSummary = hardCapUsd !== null ? `${formatCapBadgeAmount(hardCapUsd)} cap` : 'no $ cap';
  const guardBadgeLabel = effectiveNewWorktree
    ? `Worktree guard on · ${capSummary}`
    : `Main checkout · ${capSummary}`;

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

  function handleOpenExisting(task: LaunchDuplicateCandidate | undefined) {
    if (!task) return;
    if (onOpenExisting) {
      onOpenExisting(task);
    } else if (task.agentId) {
      useKookrStore.getState().selectAgent(task.agentId, task.taskId ?? task.id ?? null);
    }
    onClose();
  }

  function attemptLaunch(keepOpen: boolean, bypassCollisionGuard = false) {
    const trimmedGoal = goal.trim();
    if (!trimmedGoal) return;

    const matchingDuplicate = findActiveLaunchDuplicate(duplicateCandidates, {
      prompt: trimmedGoal,
      cwd: targetRepoCwd,
      agentType,
    });
    if (!bypassCollisionGuard && matchingDuplicate) {
      setPendingCollisionKeepOpen(keepOpen);
      setCollisionAlertNonce((n) => n + 1);
      return;
    }
    if (bypassCollisionGuard) {
      setPendingCollisionKeepOpen(false);
    }

    const trimmedEffort = effort.trim();
    const submission: QuickLaunchSubmission = {
      goal: trimmedGoal,
      repoId: selectedRepo?.id ?? repoId,
      newWorktree: effectiveNewWorktree,
      agentType,
      model: model.trim(),
      ...(trimmedEffort ? { effort: trimmedEffort } : {}),
      hardCapUsd,
      completionCriteria: completionCriteria.trim(),
      batchCount: resolvedBatchCount,
      keepOpen,
      bypassEnabled,
      ...(bypassCollisionGuard && matchingDuplicate
        ? { disableDedup: true, metadataIntent: 'keep_as_duplicate' as const }
        : {}),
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

  async function handleCopySpawn() {
    if (!canCopySpawn) return;
    const built = buildSpawnCommand({
      prompt: goal,
      cwd: targetRepoCwd,
      agentType: agentType as AgentSelection,
      criteria: completionCriteria,
    });
    try {
      await copyText(built.command);
      setSpawnCopied(true);
      const omitted: string[] = [];
      if (model.trim()) omitted.push('model');
      if (effort.trim()) omitted.push('effort');
      if (effectiveNewWorktree) omitted.push('new worktree');
      if (hardCapUsd !== null && hardCapUsd > 0) omitted.push('cost cap');
      const omittedNote = omitted.length > 0
        ? ` Note: CLI snippet omits ${omitted.join(', ')}.`
        : '';
      useKookrStore.getState().handleAlert(
        '',
        (built.usedPromptFile
          ? 'Copied kookr spawn command. Your prompt has quotes or shell tokens, so it is written to a file and passed with --prompt-file to keep it safe.'
          : 'Copied kookr spawn command to the clipboard.') + omittedNote,
        'info',
      );
    } catch {
      useKookrStore.getState().handleAlert(
        '',
        'Could not copy the kookr spawn command to the clipboard.',
        'error',
      );
    }
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (tab !== 'manual') return;
    if (
      (event.metaKey || event.ctrlKey)
      && event.key === 'Enter'
      && !event.altKey
      && !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      event.stopPropagation();
      attemptLaunch(event.shiftKey);
    }
  }

  function switchToPlaybooks() {
    setTab('playbooks');
    fetchPlaybooksIfStale();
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
              tone={effectiveNewWorktree ? 'ok' : 'degraded'}
              icon={false}
              data-testid="quick-launch-guard-badge"
            >
              {guardBadgeLabel}
            </Badge>
            {gateCheck.triggered && (
              <Badge
                tone="degraded"
                icon={false}
                data-testid="quick-launch-gate-badge"
              >
                Gate armed
              </Badge>
            )}
            <Button
              variant="ghost"
              size="icon"
              iconLeft="close"
              aria-label="Close"
              onClick={onClose}
            />
          </div>
        </div>

        <div className="quick-launch-drawer__tabs" role="tablist" aria-label="Launch mode">
          <button
            id={manualTabId}
            type="button"
            role="tab"
            aria-selected={tab === 'manual'}
            className={`quick-launch-drawer__tab ${tab === 'manual' ? 'is-active' : ''}`}
            data-testid="quick-launch-tab-manual"
            onClick={() => setTab('manual')}
          >
            Manual
          </button>
          <button
            id={playbooksTabId}
            type="button"
            role="tab"
            aria-selected={tab === 'playbooks'}
            className={`quick-launch-drawer__tab ${tab === 'playbooks' ? 'is-active' : ''}`}
            data-testid="quick-launch-tab-playbooks"
            onClick={switchToPlaybooks}
          >
            Playbooks
          </button>
        </div>

        {tab === 'manual' ? (
          <>
            <div className="quick-launch-drawer__body" role="tabpanel" aria-labelledby={manualTabId}>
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
                <RecentPromptsPicker
                  entries={recentPrompts}
                  currentCwd={targetRepoCwd}
                  onSelect={(recalled) => {
                    setGoal(recalled);
                    goalRef.current?.focus();
                  }}
                />
              </div>

              {activeDuplicate && (
                <LaunchDuplicateBanner
                  taskName={activeDuplicate.taskName ?? undefined}
                  onOpenExisting={() => handleOpenExisting(activeDuplicate)}
                  onLaunchAnyway={() => attemptLaunch(pendingCollisionKeepOpen, true)}
                />
              )}
              {showBusyDirectoryBanner && (
                <LaunchBusyDirectoryBanner
                  tasks={busyDirectoryTasks}
                  onOpenExisting={() => handleOpenExisting(busyDirectoryTasks[0])}
                  onLaunchAnyway={() => attemptLaunch(false, true)}
                  launchAnywayDisabled={!canSubmit}
                />
              )}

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
                    aria-describedby={!effectiveNewWorktree && newWorktreeSupported ? mainCheckoutAlertId : undefined}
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

              {newWorktreeSupported && (
                <label className="quick-launch-drawer__main-checkout-toggle">
                  <input
                    type="checkbox"
                    checked={!effectiveNewWorktree}
                    aria-describedby={!effectiveNewWorktree ? mainCheckoutAlertId : undefined}
                    onChange={(event) => setNewWorktree(!event.target.checked)}
                    data-testid="quick-launch-main-checkout-toggle"
                  />
                  <span>Use main checkout</span>
                </label>
              )}

              {newWorktreeSupported && !effectiveNewWorktree && (
                <p
                  id={mainCheckoutAlertId}
                  role="alert"
                  className="quick-launch-drawer__isolation-alert"
                  data-testid="quick-launch-main-checkout-alert"
                >
                  Using the main checkout bypasses worktree isolation. Changes happen directly in the active repository checkout.
                </p>
              )}

              <div className="quick-launch-drawer__grid-3">
                <label htmlFor={agentId} className="quick-launch-drawer__compact-card">
                  <span className="quick-launch-drawer__compact-label">Agent</span>
                  <select
                    id={agentId}
                    className="quick-launch-drawer__compact-control"
                    value={agentType}
                    onChange={(event) => {
                      const nextAgent = event.target.value;
                      setAgentType(nextAgent);
                      const nextEffortOptions = effortOptionsForSelection(nextAgent as AgentSelection, model.trim() || undefined);
                      if (effort && !nextEffortOptions.includes(effort)) {
                        setEffort('');
                      }
                    }}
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
                      onChange={(event) => {
                        const nextModel = event.target.value;
                        setModel(nextModel);
                        const nextEffortOptions = effortOptionsForSelection(agentType as AgentSelection, nextModel.trim() || undefined);
                        if (effort && !nextEffortOptions.includes(effort)) {
                          setEffort('');
                        }
                      }}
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
                      onChange={(event) => {
                        const nextModel = event.target.value;
                        setModel(nextModel);
                        const nextEffortOptions = effortOptionsForSelection(agentType as AgentSelection, nextModel.trim() || undefined);
                        if (effort && !nextEffortOptions.includes(effort)) {
                          setEffort('');
                        }
                      }}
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

              <details className="quick-launch-drawer__advanced" data-testid="quick-launch-advanced">
                <summary className="quick-launch-drawer__advanced-summary">Advanced</summary>
                <div className="quick-launch-drawer__advanced-body">
                  {effortOptions.length > 0 ? (
                    <label htmlFor={effortId} className="quick-launch-drawer__compact-card">
                      <span className="quick-launch-drawer__compact-label">Effort</span>
                      <select
                        id={effortId}
                        className="quick-launch-drawer__compact-control"
                        value={effort}
                        onChange={(event) => setEffort(event.target.value)}
                        aria-label="Effort"
                      >
                        <option value="">Agent default</option>
                        {effortOptions.map((level) => (
                          <option key={level} value={level}>
                            {level}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : (
                    <p className="quick-launch-drawer__playbooks-empty">
                      No custom effort levels available for this agent and model.
                    </p>
                  )}
                </div>
              </details>

              <div className="quick-launch-drawer__secondary-row">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!canCopySpawn}
                  onClick={() => {
                    void handleCopySpawn();
                  }}
                  data-testid="quick-launch-copy-spawn"
                >
                  {spawnCopied ? 'Copied' : 'Copy kookr spawn'}
                </Button>
                {onOpenFullDialog && (
                  <Button variant="ghost" size="sm" onClick={onOpenFullDialog}>
                    Full dialog / Playbooks
                  </Button>
                )}
              </div>
            </div>

            <div className="quick-launch-drawer__footer">
              <span className="quick-launch-drawer__estimate tnum" data-testid="quick-launch-estimate">
                {hasHonestBaseline
                  ? `p50 est: ${formatUsd(estimateP50Usd)} · p95: ${formatUsd(estimateP95Usd)}`
                  : 'Too few runs for a baseline yet'}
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
          </>
        ) : (
          <div
            className="quick-launch-drawer__playbooks-panel"
            role="tabpanel"
            aria-labelledby={playbooksTabId}
            data-testid="quick-launch-playbooks-panel"
          >
            {send ? (
              <PlaybookBrowser
                send={send}
                onClose={onClose}
                cwd={targetRepoCwd || serverCwd}
                playbookSourceCwd={playbookSourceCwd}
                taskTargetCwd={targetRepoCwd || serverCwd}
                projectContext={projectContext}
                onRequestEditCwd={onRequestEditCwd ?? (() => {
                  setTab('manual');
                  setTimeout(() => goalRef.current?.focus(), 0);
                })}
              />
            ) : playbooks && playbooks.length > 0 ? (
              <ul className="quick-launch-drawer__playbooks-fallback">
                {playbooks.map((playbook) => (
                  <li key={`${playbook.sourceCwd}::${playbook.id}`} className="quick-launch-drawer__playbooks-item">
                    <strong>{playbook.name || playbook.id}</strong>
                    {playbook.description && (
                      <span className="quick-launch-drawer__playbooks-desc">{playbook.description}</span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="quick-launch-drawer__playbooks-empty">
                Playbook browsing needs an active dashboard connection.
              </p>
            )}
            {!send && onOpenFullDialog && (
              <div className="quick-launch-drawer__secondary-row">
                <Button variant="secondary" size="sm" onClick={onOpenFullDialog}>
                  Full dialog / Playbooks
                </Button>
              </div>
            )}
          </div>
        )}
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
