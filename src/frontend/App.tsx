import { useNeedsYou } from './store/needs-you.js';
import { isStartingAgent } from './store/finding-helpers.js';
import React, { Suspense, useState, useEffect, useLayoutEffect, useMemo, useCallback, useReducer, useRef, useSyncExternalStore } from 'react';
import { hasBackgroundInertFor, DEFAULT_BACKGROUND_INERT_SELECTOR, subscribeBackgroundInert } from './hooks/useDialogFocus.js';
import { listSchedules } from './schedule-api.js';
import { isLiveChainTip } from '../shared/contracts/playbook-chain.js';
import { lazyWithReload } from './lazy-with-reload.js';
import { useShallow } from 'zustand/react/shallow';
import type { AgentSelection, AgentState, ClientMessage, ProjectSummary } from '../shared/protocol.js';
import type { OutcomeLedgerProjectOption } from './components/OutcomeLedgerPanel.js';
import { resolveCleanupOverride } from './cleanup-override.js';
import { deriveLaunchProjectCwd } from './derive-project-cwd.js';
import { useKookrStore } from './store/useStore.js';
import { applyRoundRobinIndex } from './store/round-robin-cursor.js';
import { applyQuotaHeadroomThreshold } from './store/quota-headroom-threshold.js';
import { useWebSocket } from './hooks/useWebSocket.js';
import { useNotifications } from './hooks/useNotifications.js';
import { useTabAttentionBadge } from './hooks/useTabAttentionBadge.js';
import { useAudibleAlert } from './hooks/useAudibleAlert.js';
import { useOpsHealthPoll } from './hooks/useOpsHealthPoll.js';
import { useTaskCompletionChime } from './hooks/useTaskCompletionChime.js';
import { useDnd } from './hooks/useDnd.js';
import { sendToTerminal } from './terminal-send.js';
import { globalEnterShouldNavigate } from './global-enter-nav.js';
import { track } from './telemetry.js';
import { buildAgentBuckets, countCompletedInWindow, countLaunchedInWindow } from './agent-buckets.js';
import { activeFindingIndex, queueFocusTarget } from './queue-focus.js';
import { getSettings, getReflectionRecommendation, getRelayConnection } from './api/index.js';
import { computeChainMembership, computeDescendants } from './components/related-tasks-model.js';
import { deriveProjectPriorityRanks } from '../shared/project-sidebar.js';
import { TopBar } from './components/TopBar.js';
import { CommandPalette } from './components/CommandPalette.js';
import type {
  CommandAction,
  CommandFindingItem,
  CommandProjectItem,
  CommandTaskItem,
} from './components/command-palette-model.js';
import { FindingsPanel } from './components/FindingsPanel.js';
import { ScheduledTasksHint } from './components/ScheduledTasksHint.js';
import { shouldShow as scheduledTasksHintShouldShow } from './store/scheduled-tasks-hint-status.js';
import type { SchedulePrefill } from './components/SchedulesDialog.js';
import { DetailPanel } from './components/DetailPanel.js';
import { UsageSummary, useCost24h } from './components/UsageSummary.js';
import { ReflectionPrompt } from './components/ReflectionPrompt.js';
import { Toasts } from './components/Toasts.js';
import { PluginInstallBanner } from './components/PluginInstallBanner.js';
import { OpenArtifactsInstallBanner } from './components/OpenArtifactsInstallBanner.js';
import { OpenArtifactsWizardDialog } from './components/OpenArtifactsWizardDialog.js';
import { PluginManagerDialog } from './components/PluginManagerDialog.js';
import { relaunchFromAgent } from './relaunch-from-agent.js';
import { DrainModeBanner } from './components/DrainModeBanner.js';
import { SafeModeBanner } from './components/SafeModeBanner.js';
import { ConnectionBanner } from './components/ConnectionBanner.js';
import { WisdomReviewBanner } from './components/WisdomReviewBanner.js';
import { WisdomReviewPanel } from './components/WisdomReviewPanel.js';
import { consumeWisdomReviewQuery, openWisdomReviewPanel } from './store/wisdom-review.js';
import { BugReportDialog } from './components/BugReportDialog.js';
import { ShareViewerDialog } from './components/ShareViewerDialog.js';
import { ReadOnlyBanner } from './components/ReadOnlyBanner.js';
import { installReadOnlyNoticeListener, useViewerGuardedSend, useViewerSession } from './viewer-session.js';
import { AchievementToasts } from './components/AchievementToast.js';
import { SentOverlay } from './components/SentOverlay.js';
import { SnoozeDialog } from './components/SnoozeDialog.js';
import { ConfirmDialog } from './components/ConfirmDialog.js';
import { CompleteDialogFooter } from './components/CompleteDialogFooter.js';
import { DestructiveUndoToasts } from './components/DestructiveUndoToasts.js';
import { SweepProgress } from './components/SweepProgress.js';
import { SweepReport } from './components/SweepReport.js';
import { ProjectSidebar } from './components/ProjectSidebar.js';
import { NavResizer } from './components/NavResizer.js';
import { ProjectDetailDrawer } from './components/ProjectDetailDrawer.js';
import { FleetOverviewDrawer } from './components/FleetOverviewDrawer.js';
import type { SettingsFocusField } from './components/SettingsDialog.js';
import { OnboardingTour } from './components/OnboardingTour.js';
import { CoordinatorFindingsPane } from './components/CoordinatorSurfaces.js';
import { FooterStatusBar } from './components/FooterStatusBar.js';
import { PrimaryRail, type AppRoute } from './components/PrimaryRail.js';
import { FinishedView } from './components/FinishedView.js';
import { InsightsRouteView, SchedulesRouteView, SystemRouteView } from './components/RouteViews.js';
import { UnverifiedQueueView } from './components/UnverifiedQueueView.js';
import { CompletionReceiptSlot } from './components/CompletionReceiptCard.js';
import { FleetPrQueue, type FleetPrQueueEntry } from './components/workbench/FleetPrQueue.js';
import { UnifiedInboxView } from './components/inbox/UnifiedInboxView.js';
import { buildUnifiedInboxItems, computeReconciliationCounts } from './components/inbox/inbox-model.js';
import type { AuditLogSourceFilter } from './components/authoring/AuditLogMiniView.js';
import {
  isLegacyLaunchDialogEnabled,
  type QuickLaunchRepoOption,
  type QuickLaunchSubmission,
} from './components/authoring/QuickLaunchDrawer.js';
import type { Playbook } from '../shared/protocol.js';
import { useRuntimeBreakerStore } from './components/automation/runtime-circuit-breakers.js';
import { QuotaPill } from './components/insights/QuotaPill.js';
import { hydrateDetectorQuarantine, useAnomalyTelemetry } from './components/insights/detector-quarantine.js';
import { closeGitHubPr } from './api/persistence.js';
import { useGuardedEventsStore } from './store/guarded-events-store.js';
import { countUnpricedLiveAgents } from './components/insights/insights-metrics.js';
import { formatResetTime } from './components/QuotaRows.js';
import { useOperatorAsks } from './store/operator-asks.js';
import { useLucyPermission } from './store/lucy-permission.js';
import { useResourceStatusStale, useSystemAttentionReasons } from './components/SystemStatusDetails.js';
import { useFleetVitalsStale } from './components/FleetVitals.js';
import {
  createGChordController,
  isBannedKillChord,
  isCommandBusChord,
  isEditableTarget,
  isStopKillChord,
} from './design-system/keyboard-chords.js';
import type { CommandPlaybookItem, CommandPrItem } from './components/command-palette-model.js';
import { maybeOpenForFirstRun, open as openOnboardingTour } from './store/onboarding-store.js';
import {
  clampFindingsWidth,
  loadFindingsWidth,
  saveFindingsWidth,
  MIN_FINDINGS_WIDTH,
  MAX_FINDINGS_WIDTH,
  clearNavWidth,
  loadNavWidth,
  saveNavWidth,
  DEFAULT_NAV_WIDTH,
} from './store/dashboard-layout-prefs.js';
import {
  detectShortcutPlatform,
  formatShortcutBinding,
  matchesShortcutAction,
  resolveShortcutBindings,
  type PlatformShortcutBindingOverrides,
} from '../shared/contracts/shortcut-bindings.js';
import type { VerbosityScale } from '../shared/contracts/speech.js';
import { setSpeakVerbositySnapshot } from './hooks/useSpeakAgent.js';
import { applyAvatarRoomAddress, setAvatarRoom, updateAvatarPanelPrefs, useAvatarPageCovered, useAvatarPanelPrefs, useTrayOpenRequests } from './store/avatar-panel-prefs.js';
import { askLucyWithContext } from './store/lucy-ask-context.js';
import { buildAnswerAskMessage, markAskSubmitting, type AskAnswerChoice } from './store/operator-asks.js';
import { AvatarErrorBoundary } from './avatar/AvatarErrorBoundary.js';
import { isTerminalStatus } from '../shared/contracts/task-status.js';
import { computeAbortActiveTaskIds } from './abort-active-tasks.js';
import { buildBugReportBundle } from './bug-report-bundle.js';
import { getBugReportAlerts, getBugReportWireObservations } from './bug-report-recorder.js';
import {
  ensureLongTaskObserverStarted,
  getDebugTimelineEntries,
  isDebugTimelineEnabled,
} from './debug-timeline.js';
import { getSelectionTransitionDiagnostics } from './selection-transition-recorder.js';
import { findingTypeLabel, findingWaitStartedAt, oldestFindingWaitAgent } from './presentation.js';
import { mergeCompletedHistory, scopeArchivedAgents } from './completed-history.js';
import { activeModalReducer } from './app-modal-reducer.js';
import type { ActiveModal } from './app-modal-reducer.js';
import { useCompletionConfirmation } from './hooks/useCompletionConfirmation.js';
import type { PendingCompleteConfirmation } from './hooks/useCompletionConfirmation.js';
import './critical.css';
import './styles/tokens.css';
import './styles/primitives.css';
import './styles/features-overlays.css';
import './styles/features-cards.css';
import './styles/features-shell.css';
import './styles/features-wave2-receipts.css';
import './styles/features-wave2-workbench.css';
import './styles/features-wave2-inbox.css';
import './styles/features-wave2-authoring.css';
import './styles/features-wave3-insights.css';
import './styles/features-wave3-automation.css';
import './styles/features-r3-shell.css';

type LazyModule = Record<string, unknown> & { default?: Record<string, unknown> };

function pickLazyExport<T>(module: unknown, exportName: string): T {
  const lazyModule = module as LazyModule;
  return (lazyModule[exportName] ?? lazyModule.default?.[exportName]) as T;
}

const LaunchTaskDialog = lazyWithReload(() => import('./components/LaunchTaskDialog.js').then((m) => ({ default: pickLazyExport<typeof m.LaunchTaskDialog>(m, 'LaunchTaskDialog') })));
const QuickLaunchDrawer = lazyWithReload(() => import('./components/authoring/QuickLaunchDrawer.js').then((m) => ({ default: pickLazyExport<typeof m.QuickLaunchDrawer>(m, 'QuickLaunchDrawer') })));
const ShortcutsHelp = lazyWithReload(() => import('./components/ShortcutsHelp.js').then((m) => ({ default: pickLazyExport<typeof m.ShortcutsHelp>(m, 'ShortcutsHelp') })));
const AchievementsPanel = lazyWithReload(() => import('./components/AchievementsPanel.js').then((m) => ({ default: pickLazyExport<typeof m.AchievementsPanel>(m, 'AchievementsPanel') })));
const ProjectSidebarManager = lazyWithReload(() => import('./components/ProjectSidebarManager.js').then((m) => ({ default: pickLazyExport<typeof m.ProjectSidebarManager>(m, 'ProjectSidebarManager') })));
const SettingsDialog = lazyWithReload(() => import('./components/SettingsDialog.js').then((m) => ({ default: pickLazyExport<typeof m.SettingsDialog>(m, 'SettingsDialog') })));
const SchedulesDialog = lazyWithReload(() => import('./components/SchedulesDialog.js').then((m) => ({ default: pickLazyExport<typeof m.SchedulesDialog>(m, 'SchedulesDialog') })));
const ContributionWorkspace = lazyWithReload(() => import('./components/ContributionWorkspace.js').then((m) => ({ default: pickLazyExport<typeof m.ContributionWorkspace>(m, 'ContributionWorkspace') })));
const OssProductivityView = lazyWithReload(() => import('./components/OssProductivityView.js').then((m) => ({ default: pickLazyExport<typeof m.OssProductivityView>(m, 'OssProductivityView') })));
const CostComparisonPanel = lazyWithReload(() => import('./components/CostComparisonPanel.js').then((m) => ({ default: pickLazyExport<typeof m.CostComparisonPanel>(m, 'CostComparisonPanel') })));
const OperationsPanel = lazyWithReload(() => import('./components/OperationsPanel.js').then((m) => ({ default: pickLazyExport<typeof m.OperationsPanel>(m, 'OperationsPanel') })));
// The avatar panel pulls in three.js and a 3.6 MB avatar file. This import is only
// reached when the operator has switched the panel on, so everyone else never downloads either.
const AvatarDock = lazyWithReload(() => import('./avatar/AvatarDock.js').then((m) => ({ default: pickLazyExport<typeof m.AvatarDock>(m, 'AvatarDock') })));
const DebugTimelinePanel = lazyWithReload(() => (
  (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV === true
    ? import('./components/DebugTimelinePanel.js').then((m) => ({ default: pickLazyExport<typeof m.DebugTimelinePanel>(m, 'DebugTimelinePanel') }))
    : Promise.resolve({ default: (() => null) as React.ComponentType<{ onExport: () => void }> })
));

interface ReflectionSuggestion {
  sessionId: string;
  summary: string;
  sessionLabel: string;
  totalInterventions: number;
  totalFindings: number;
}

export const DEFAULT_DESTRUCTIVE_ACTION_UNDO_MS = 10_000;

type DestructiveClientMessage = Extract<ClientMessage, { type: 'deleteTask' }>;

interface PendingDestructiveAction {
  id: string;
  kind: 'deleteTask' | 'clearCompleted';
  summary: string;
  taskIds: string[];
  messages: DestructiveClientMessage[];
  expiresAt: number;
}

interface QueueDeleteTaskArgs {
  taskId: string;
  label: string;
}

interface QueueClearCompletedArgs {
  includeTerminated: boolean;
  projectId?: string;
  taskIds: string[];
  count: number;
}

type MobileDashboardTab = 'findings' | 'task';
type LaunchInitialTab = 'manual' | 'playbooks';

const MOBILE_BREAKPOINT_PX = 768;
const WIDE_DETAIL_BREAKPOINT_PX = 1200;
// An open dialog rendered by a component inside the dashboard: the shared `.dialog-overlay`, or a modal of its own
// (the sweep report's confirm, the dependency editor) that only says `aria-modal`.
const DASHBOARD_DIALOG_SELECTOR = '.dialog-overlay, [aria-modal="true"]';
const PORTALLED_DASHBOARD_DIALOG_SELECTOR = '[data-kookr-modal-portal="dialog"]';

function hasDashboardDialogOpen(dashboardEl: HTMLElement | null): boolean {
  if (dashboardEl?.querySelector(DASHBOARD_DIALOG_SELECTOR) != null) return true;
  if (typeof document === 'undefined' || !document.body) return false;
  return document.body.querySelector(PORTALLED_DASHBOARD_DIALOG_SELECTOR) != null;
}
// Horizontal space (project sidebar + divider + minimum terminal viewport)
// reserved when the findings panel is resized, so the terminal can never be
// squeezed to an unusable width on narrow desktops.
const MIN_TERMINAL_RESERVE_PX = 480;
// The reserve above assumes the 52 px icon rail. The labelled navigation
// (#3561 slice 5a) is wider; the difference comes off the findings panel, not
// the terminal (styles.css caps the rendered width the same way).
const ICON_RAIL_WIDTH_PX = 52;

function openExternalHttpUrl(url: string | undefined): boolean {
  if (!url || !/^https?:\/\//i.test(url)) return false;
  window.open(url, '_blank', 'noopener,noreferrer');
  return true;
}

function quotedTaskLabel(label: string): string {
  const trimmed = label.trim();
  return trimmed.length > 0 ? `"${trimmed}"` : 'task';
}

function isActiveRalphLoop(agent: AgentState | undefined): boolean {
  return agent?.ralphLoop?.status === 'running' || agent?.ralphLoop?.status === 'paused';
}


function reflectionDismissKey(sessionId: string): string {
  return `kookr-reflection-dismissed-${sessionId}`;
}

/**
 * Largest findings width the layout can currently show. Derived from the live
 * container width (which is laid out immediately) rather than the sibling pane
 * widths (the terminal pane mounts lazily and reports 0 during that window,
 * which would wrongly collapse the bound). Clamped into the absolute range.
 */
function maxFindingsWidthFor(container: HTMLElement | null): number {
  if (!container) return MAX_FINDINGS_WIDTH;
  const primaryRail = container.querySelector<HTMLElement>(':scope > .primary-rail');
  const sidebar = container.querySelector<HTMLElement>(':scope > .project-sidebar');
  const drawer = container.querySelector<HTMLElement>(':scope > .project-drawer');
  const extraNavWidth = Math.max(
    0,
    (primaryRail?.offsetWidth ?? 0) + (sidebar?.offsetWidth ?? 0) + (drawer?.offsetWidth ?? 0) - ICON_RAIL_WIDTH_PX,
  );
  return Math.max(
    MIN_FINDINGS_WIDTH,
    Math.min(MAX_FINDINGS_WIDTH, container.clientWidth - MIN_TERMINAL_RESERVE_PX - extraNavWidth),
  );
}

/**
 * Draggable, keyboard-accessible divider between the findings panel and the
 * terminal/detail viewport (issue #707). It reports the desired findings-panel
 * width back to the parent (which owns persistence and applies it as a CSS
 * variable). The panel's actual rendered width is measured from the divider's
 * previous sibling so both drag deltas and the exposed ARIA value stay accurate
 * whether the width is the CSS default or a persisted override.
 *
 * Defined inline rather than under components/ to keep the issue #707 write
 * scope narrow; it is self-contained and could be extracted later.
 */
function FindingsResizer({
  containerRef,
  onResizeStateChange,
  onResize,
  onCommit,
}: {
  containerRef: React.RefObject<HTMLElement | null>;
  onResizeStateChange: (active: boolean) => void;
  onResize: (width: number) => void;
  onCommit: (width: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [valueNow, setValueNow] = useState<number>(MIN_FINDINGS_WIDTH);
  const [valueMax, setValueMax] = useState<number>(MAX_FINDINGS_WIDTH);
  // Teardown for an in-flight pointer drag, so listeners are removed even if the
  // component unmounts mid-drag (e.g. the selected agent is cleared by a
  // WebSocket update while the user is dragging).
  const dragCleanup = useRef<(() => void) | null>(null);

  const panelWidth = useCallback((): number => {
    const panel = ref.current?.previousElementSibling as HTMLElement | null;
    return panel ? panel.getBoundingClientRect().width : valueNow;
  }, [valueNow]);

  // Observe the container so window resizes (which shrink the panes) re-evaluate
  // both the exposed ARIA bounds and the live width, and re-clamp a previously
  // committed width that no longer fits — keeping the terminal usable.
  useEffect(() => {
    const main = containerRef.current;
    if (!main || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const max = maxFindingsWidthFor(main);
      setValueMax(max);
      const width = panelWidth();
      setValueNow(Math.round(width));
      if (width > max + 0.5) onResize(max);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(main);
    // The navigation can widen without resizing `main` (the labelled layout of
    // #3561 slice 5a appears once projects load, or when a project drawer
    // closes). The panes on either side of the divider do resize then.
    for (const pane of [ref.current?.previousElementSibling, ref.current?.nextElementSibling]) {
      if (pane) observer.observe(pane);
    }
    return () => observer.disconnect();
    // panelWidth/onResize are stable across renders for our usage; observe once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerRef]);

  // Tear down any in-flight drag on unmount.
  useEffect(() => () => dragCleanup.current?.(), []);

  const beginDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = panelWidth();
    onResizeStateChange(true);

    const computeNext = (clientX: number) =>
      clampFindingsWidth(startWidth + (clientX - startX), maxFindingsWidthFor(containerRef.current));

    const handleMove = (moveEvent: PointerEvent) => onResize(computeNext(moveEvent.clientX));
    const teardown = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      onResizeStateChange(false);
      dragCleanup.current = null;
    };
    function handleUp(upEvent: PointerEvent) {
      const next = computeNext(upEvent.clientX);
      teardown();
      onCommit(next);
    }
    dragCleanup.current = teardown;
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 48 : 16;
    const current = panelWidth();
    const max = maxFindingsWidthFor(containerRef.current);
    let next: number;
    switch (event.key) {
      case 'ArrowLeft': next = current - step; break;
      case 'ArrowRight': next = current + step; break;
      case 'Home': next = MIN_FINDINGS_WIDTH; break;
      case 'End': next = max; break;
      default: return;
    }
    event.preventDefault();
    const clamped = clampFindingsWidth(next, max);
    onResize(clamped);
    onCommit(clamped);
  };

  return (
    <div
      ref={ref}
      className="findings-resizer"
      data-testid="findings-resizer"
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label="Resize findings panel"
      aria-valuenow={valueNow}
      aria-valuemin={MIN_FINDINGS_WIDTH}
      aria-valuemax={valueMax}
      onPointerDown={beginDrag}
      onKeyDown={handleKeyDown}
    />
  );
}

/** Command-palette actions hidden from read-only viewers (owner-only / mutating). */
const READ_ONLY_HIDDEN_COMMANDS: ReadonlySet<string> = new Set([
  'lucy-open',
  'lucy-desk',
  'lucy-brief',
  'launch',
  'playbooks',
  'sweep',
  'share-viewer',
  'settings',
  'schedules',
]);

export function App() {
  const { send: rawSend } = useWebSocket();
  const { isViewer } = useViewerSession();
  // #811: for a read-only viewer, neutralize every WS-driven mutation control in
  // one place — the server gate (#806) already drops viewer inbound frames, so
  // sending is pointless; we no-op and surface the read-only notice instead.
  const send = useViewerGuardedSend(rawSend, isViewer);
  // A `kookr ask` question answered in Lucy's panel (the same question is on Telegram; the server
  // closes it there). Returns whether the message left this tab.
  // Persisted locally ignored non-ask Inbox items; non-system asks are declined server-side.
  const [ignoredInboxIds, setIgnoredInboxIds] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('kookr-inbox-ignored-ids');
      if (!raw) return new Set();
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? new Set(parsed.filter((v): v is string => typeof v === 'string'))
        : new Set();
    } catch {
      return new Set();
    }
  });
  useEffect(() => {
    try {
      if (ignoredInboxIds.size === 0) localStorage.removeItem('kookr-inbox-ignored-ids');
      else localStorage.setItem('kookr-inbox-ignored-ids', JSON.stringify([...ignoredInboxIds]));
    } catch {
      // Ignore storage quota/privacy failures; in-memory state still updates.
    }
  }, [ignoredInboxIds]);
  const answerOperatorAsk = useCallback(
    (askId: string, choice: AskAnswerChoice): boolean => send(buildAnswerAskMessage(askId, choice)),
    [send],
  );
  const answerOperatorAskWithStatus = useCallback(
    (askId: string, choice: AskAnswerChoice): boolean => {
      if (isViewer) return answerOperatorAsk(askId, choice);
      const sent = answerOperatorAsk(askId, choice);
      markAskSubmitting(askId, sent);
      return sent;
    },
    [answerOperatorAsk, isViewer],
  );
  useEffect(() => {
    installReadOnlyNoticeListener();
  }, []);
  // `?wisdom-review=1` (the link in the review's Telegram messages) opens the review panel once.
  useEffect(() => {
    if (consumeWisdomReviewQuery()) openWisdomReviewPanel();
  }, []);
  useNotifications();
  useTabAttentionBadge();
  // Audible alerts. Findings are unfocused (anomaly chimes regardless of
  // which task is focused — that's when the user most needs to switch).
  // Completion-signal audio is also unfocused: it means an agent has said a
  // task is ready for review, not that the user manually completed it.
  // See docs/rfc/rfc-completion-signal-audio-cue.md.
  useAudibleAlert();
  useTaskCompletionChime();
  // Issue #2037: poll /api/health for smoke-tick streak + resourceWatchdog off
  // so the status bar can show compact pills when those unattended risks fire.
  useOpsHealthPoll();
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth <= MOBILE_BREAKPOINT_PX : false,
  );
  const [wideDetailActive, setWideDetailActive] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth > WIDE_DETAIL_BREAKPOINT_PX : false,
  );
  const [mobileTab, setMobileTab] = useState<MobileDashboardTab>('findings');
  // Persisted desktop split between the findings panel and the terminal
  // viewport. `null` means "use the CSS default width". Live drag updates state
  // for instant feedback; the value is persisted on drag-end / keyboard commit.
  const mainRef = useRef<HTMLElement>(null);
  const [findingsWidth, setFindingsWidth] = useState<number | null>(() => loadFindingsWidth());
  const [isResizingSplit, setIsResizingSplit] = useState(false);
  const commitFindingsWidth = useCallback((width: number) => {
    setFindingsWidth(width);
    saveFindingsWidth(width);
  }, []);
  // Persisted width of the left navigation (queues and named projects). `null`
  // means "use the stylesheet's default width". Same life cycle as the split
  // above: a drag updates state live, and the value is stored when it ends.
  const [navWidth, setNavWidth] = useState<number | null>(() => loadNavWidth());
  const [isResizingNav, setIsResizingNav] = useState(false);
  const commitNavWidth = useCallback((width: number) => {
    setNavWidth(width);
    saveNavWidth(width);
  }, []);
  const resetNavWidth = useCallback(() => {
    setNavWidth(null);
    clearNavWidth();
  }, []);
  // Which mutually-exclusive modal dialog is open (issue #1825). One value in
  // place of ~12 independent visibility booleans; opening any modal implicitly
  // closes the previous one. Per-modal payloads stay in their own state below.
  const [activeModal, dispatchModal] = useReducer(activeModalReducer, null);
  const openModal = useCallback((modal: ActiveModal) => dispatchModal({ type: 'open', modal }), []);
  const closeModal = useCallback(() => dispatchModal({ type: 'close' }), []);
  const toggleModal = useCallback((modal: ActiveModal) => dispatchModal({ type: 'toggle', modal }), []);
  // Shared cancel/complete confirmation selector: a single value keeps the
  // cancel and complete dialogs mutually exclusive. The complete flow's rich
  // state lives in useCompletionConfirmation (declared below, once
  // requestCleanupInspect exists); this only tracks which one is showing.
  const [confirmAction, setConfirmAction] = useState<'cancel' | 'complete' | null>(null);
  const [cleanupWorktreeOnComplete, setCleanupWorktreeOnComplete] = useState<boolean | undefined>(undefined);
  const [settingsFocus, setSettingsFocus] = useState<SettingsFocusField | undefined>(undefined);
  const openSettingsAtAccounts = () => {
    setSettingsFocus('claudeAccounts');
    openModal('settings');
  };
  // Seed for opening the Schedules dialog straight into a pre-filled create form
  // from a task-panel "schedule this playbook" button. Null = manual open.
  const [schedulePrefill, setSchedulePrefill] = useState<SchedulePrefill | null>(null);
  // One-time post-create hint pointing at the command-palette trigger.
  const [scheduleHintActive, setScheduleHintActive] = useState(false);
  // Nonce bumped by the command-palette "Share this task" action (#2754).
  // DetailPanel watches it to open the per-task TaskShareModal for the selected
  // task; the modal's own state lives there alongside the header Share button.
  const [shareTaskRequest, setShareTaskRequest] = useState(0);
  // Nonce bumped by the status-bar 24h completed chip (#3333) and the
  // overview "+N more in Finished" overflow (#3392). FindingsPanel
  // watches it to expand the Completed rail and scroll it into view; both
  // controls stay a no-op in isolated tests that omit the opener. Count
  // refreshes do not bump this, so the section stays collapsed until the
  // operator actually clicks. Switch to the findings tab first because on
  // mobile the Task tab unmounts FindingsPanel — without that, the nonce
  // bump would land on a missing rail.
  const [activeRoute, setActiveRoute] = useState<AppRoute>(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get('tab') === 'oss' ? 'insights' : 'tasks';
    } catch {
      return 'tasks';
    }
  });
  const [insightsSubTab, setInsightsSubTab] = useState<'insights' | 'oss'>(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get('tab') === 'oss' ? 'oss' : 'insights';
    } catch {
      return 'insights';
    }
  });
  const syncInsightsTabQuery = useCallback((tab: 'insights' | 'oss') => {
    try {
      const url = new URL(window.location.href);
      if (tab === 'oss') {
        if (url.searchParams.get('tab') === 'oss') return;
        url.searchParams.set('tab', 'oss');
      } else if (url.searchParams.get('tab') === 'oss') {
        url.searchParams.delete('tab');
      } else {
        return;
      }
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    } catch {
      // Ignore unavailable history APIs in minimal test hosts.
    }
  }, []);
  useEffect(() => {
    syncInsightsTabQuery(activeRoute === 'insights' && insightsSubTab === 'oss' ? 'oss' : 'insights');
  }, [activeRoute, insightsSubTab, syncInsightsTabQuery]);
  const openOssTab = useCallback(() => {
    setInsightsSubTab('oss');
    setActiveRoute('insights');
    syncInsightsTabQuery('oss');
  }, [syncInsightsTabQuery]);
  const [relayStatus, setRelayStatus] = useState<'ok' | 'error' | 'unknown' | 'disabled'>('unknown');
  const [relayErrorDetail, setRelayErrorDetail] = useState<string | undefined>(undefined);
  const [systemAuditSource, setSystemAuditSource] = useState<AuditLogSourceFilter | undefined>(undefined);
  const [systemAuditRef, setSystemAuditRef] = useState<string | null>(null);
  const [quickLaunchPrefill, setQuickLaunchPrefill] = useState<{
    repoId?: string;
    completionCriteria?: string;
    agentType?: string;
    model?: string;
    hardCapUsd?: number | null;
  } | null>(null);
  const [quietMode, setQuietMode] = useState<boolean>(() => {
    try {
      return localStorage.getItem('kookr-inbox-quiet-mode') === 'true';
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      if (quietMode) localStorage.setItem('kookr-inbox-quiet-mode', 'true');
      else localStorage.removeItem('kookr-inbox-quiet-mode');
    } catch {
      // Ignore storage quota/privacy failures; in-memory state still updates.
    }
  }, [quietMode]);
  const [verifiedTaskIds, setVerifiedTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const markTaskVerified = useCallback((taskId: string | undefined) => {
    if (!taskId) return;
    setVerifiedTaskIds((prev) => {
      if (prev.has(taskId)) return prev;
      const next = new Set(prev);
      next.add(taskId);
      return next;
    });
  }, []);
  const [waivedTaskIds, setWaivedTaskIds] = useState<ReadonlySet<string>>(() => new Set());
  const markTaskWaived = useCallback((taskId: string | undefined) => {
    if (!taskId) return;
    setWaivedTaskIds((prev) => {
      if (prev.has(taskId)) return prev;
      const next = new Set(prev);
      next.add(taskId);
      return next;
    });
  }, []);
  const openAuditLog = useCallback((auditRef?: string, source: AuditLogSourceFilter = 'all') => {
    setSystemAuditSource(source);
    setSystemAuditRef(auditRef ?? null);
    setActiveRoute('system');
  }, []);
  const gChordRef = useRef<ReturnType<typeof createGChordController> | null>(null);
  if (!gChordRef.current) gChordRef.current = createGChordController();
  const [expandCompletedNonce, setExpandCompletedNonce] = useState(0);
  const consumedExpandNonceRef = useRef(0);
  const expandCompletedRail = useCallback(() => {
    setMobileTab('findings');
    setActiveRoute('finished');
    setExpandCompletedNonce((n) => n + 1);
  }, []);
  // Sibling of expandCompletedRail for the overview "+N more in Working"
  // overflow (#3406). FindingsPanel watches this nonce to expand the Healthy
  // rail (if collapsed) and scroll it into view; the control is a no-op in
  // isolated tests that omit the opener. Switch to the findings tab first so
  // the bump lands on a mounted rail on mobile (the Task tab unmounts it).
  const [expandHealthyNonce, setExpandHealthyNonce] = useState(0);
  const consumedExpandHealthyNonceRef = useRef(0);
  const expandHealthyRail = useCallback(() => {
    setMobileTab('findings');
    setExpandHealthyNonce((n) => n + 1);
  }, []);
  // Non-modal surfaces that legitimately co-exist with a modal and with each
  // other, so they keep their own state instead of joining `activeModal`: the
  // diagnostics popover, the inline coordinator-findings pane, and the command
  // palette (a launcher toggled from anywhere, including over another surface).
  const [showOperations, setShowOperations] = useState(false);
  const [operationsFocus, setOperationsFocus] = useState<'live-friction' | null>(null);
  const closeOperations = useCallback(() => {
    setShowOperations(false);
    setOperationsFocus(null);
  }, []);
  const openLiveFrictionDiagnostics = useCallback(() => {
    setOperationsFocus('live-friction');
    setShowOperations(true);
  }, []);
  const openDiagnostics = useCallback(() => {
    setShowOperations(true);
  }, []);
  const openOutcomeScoreboard = useCallback(() => {
    setShowOperations(false);
    setInsightsSubTab('insights');
    setActiveRoute('insights');
    syncInsightsTabQuery('insights');
  }, [syncInsightsTabQuery]);
  const toggleOperations = useCallback(() => {
    setShowOperations((open) => {
      if (open) setOperationsFocus(null);
      return !open;
    });
  }, []);
  const [showCoordinatorFindings, setShowCoordinatorFindings] = useState(false);
  const [coordinatorExplicitlyOpened, setCoordinatorExplicitlyOpened] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  // DND is local-only (no WS traffic), so it stays available to read-only
  // viewers. The palette entry reuses `dnd.toggle` — the same manual-layer path
  // as the top-bar pill — so the two controls never diverge.
  const dnd = useDnd();
  const [debugTimelineEnabled] = useState(() => isDebugTimelineEnabled());
  // `/?lucy=room` opens the dashboard with Lucy in her room (and switches her panel on if it was off). Read
  // once, before the panel's preferences are, so the first paint is already the room.
  useState(() => applyAvatarRoomAddress());
  const avatarPanelEnabled = useAvatarPanelPrefs().enabled;
  // A press on a "Needs you" row asks for her panel: one that failed is tried again then (see AvatarErrorBoundary).
  const lucyOpenRequests = useTrayOpenRequests();
  // Lucy covers the whole dashboard (her room, or the full-width sheet of a narrow window) only while her dock says
  // so: a saved room flag whose dock crashed or is still loading, or that is left over while her panel is off,
  // covers nothing. While she covers it the dashboard's shortcuts are held back and it goes inert underneath her.
  const lucyCoversDashboard = useAvatarPageCovered();
  // A dialog opened by a component inside the dashboard (Share task, a confirm, the dependency editor...) is
  // painted above her dock. Her room is not entered while one is open (the dock asks `dashboardDialogOpen`), but the
  // sheet can still come up under it (a resize, the Talk shortcut). The dashboard then stays live until that
  // dialog closes, so its buttons keep working: an inert dialog on top of her would be a dead end (#4166).
  const dashboardRef = useRef<HTMLDivElement>(null);
  const dashboardDialogOpen = useCallback(
    () => hasDashboardDialogOpen(dashboardRef.current),
    [],
  );
  const [dialogOverLucy, setDialogOverLucy] = useState(false);
  useLayoutEffect(() => {
    const wrapper = dashboardRef.current;
    if (!lucyCoversDashboard || !wrapper) {
      setDialogOverLucy(false);
      return undefined;
    }
    const check = (): void => setDialogOverLucy(hasDashboardDialogOpen(wrapper));
    check();
    // Observe document.body when available so portalled dialogs (ConfirmDialog,
    // SnoozeDialog, TaskDependencyEditor, etc.) mounted outside dashboardRef
    // also keep the dashboard live above Lucy until closed.
    const target = typeof document !== 'undefined' && document.body ? document.body : wrapper;
    const observer = new MutationObserver(check);
    observer.observe(target, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [lucyCoversDashboard]);
  const modalInert = useSyncExternalStore(
    subscribeBackgroundInert,
    () => hasBackgroundInertFor(DEFAULT_BACKGROUND_INERT_SELECTOR),
    () => false,
  );
  const dashboardInert = (lucyCoversDashboard && !dialogOverLucy) || modalInert;
  useLayoutEffect(() => {
    if (dashboardRef.current) dashboardRef.current.inert = dashboardInert;
  }, [dashboardInert, modalInert, lucyCoversDashboard, dialogOverLucy]);
  useEffect(() => {
    // Optional Long Task API observer (debug/?longtask=1). Measured snapshot /
    // xterm spans sample independently of this flag.
    ensureLongTaskObserverStarted();
  }, []);
  const [bugReportNote, setBugReportNote] = useState('');
  const [shortcutOverrides, setShortcutOverrides] = useState<PlatformShortcutBindingOverrides>({});
  const [launchProjectContext, setLaunchProjectContext] = useState<ProjectSummary | null>(null);
  const [launchProjectCwd, setLaunchProjectCwd] = useState<string | null>(null);
  const [launchInitialTab, setLaunchInitialTab] = useState<LaunchInitialTab | null>(null);
  // Overview pinned/recent chips pass a catalog playbook id so Launch can
  // reuse relaunch preselect without faking a full relaunchTask.
  const [launchPlaybookId, setLaunchPlaybookId] = useState<string | undefined>(undefined);
  // Overview first-run starter chips fill Manual without a relaunch (#3397).
  const [launchSeedPrompt, setLaunchSeedPrompt] = useState<string | undefined>(undefined);
  // Bumped by palette opens so an already-mounted LaunchTaskDialog remounts
  // onto the requested tab instead of ignoring the new initialTab prop.
  const [launchDialogGeneration, setLaunchDialogGeneration] = useState(0);
  const [reflectionSuggestion, setReflectionSuggestion] = useState<ReflectionSuggestion | null>(null);
  const [pendingDestructiveActions, setPendingDestructiveActions] = useState<PendingDestructiveAction[]>([]);
  const operationsPopoverRef = useRef<HTMLDivElement>(null);
  const terminalFocusTriggerRef = useRef<HTMLButtonElement>(null);
  const destructiveTimersRef = useRef<Map<string, { timer: number | null; remainingMs: number; startedAt: number; paused: boolean; pendingAction: PendingDestructiveAction }>>(new Map());
  const destructiveActionSeqRef = useRef(0);
  const sendRef = useRef(send);
  // Restart action for the Plugin Manager's reload-drift surface: reuse the
  // existing relaunch flow (prefill Launch from the drifted session's agent).
  const setRelaunchTask = useKookrStore((s) => s.setRelaunchTask);
  const shortcutPlatform = useMemo(() => detectShortcutPlatform(), []);
  const shortcutBindings = useMemo(
    () => resolveShortcutBindings(shortcutPlatform, shortcutOverrides),
    [shortcutOverrides, shortcutPlatform],
  );
  const {
    agents,
    agentsHydrated,
    buildInfo,
    dashboardSelection,
    serverStartedAt,
    selectedAgentId,
    selectedTaskId,
    selectAgent,
    nextBottleneck,
    nextTask,
    selectNextTaskAfterCompletion,
    advanceEmptyEnter,
    previousTask,
    relaunchTask,
    clearRelaunchTask,
    selectedProject,
    selectProject,
    toggleProjectSidebar,
    projectSummaries,
    projectSummariesHydrated,
    projectSidebarPrefs,
    showAchievements,
    toggleAchievementsPanel,
    workspaceEnabled,
    clearWorkspaceView,
    handleAlert,
    ossShowView,
    closeOssView,
    coordinator,
    leftPane,
    detailPaneMode,
    terminalFocusMode,
    setNarrowTab,
    toggleTerminalFocusMode,
    setTerminalFocusMode,
    cleanupVerdicts,
    cleanupVerdictsError,
    cleanupVerdictsRefreshing,
    beginWorktreeCleanupInspect,
    clearWorktreeCleanupVerdicts,
    archivedAgents,
    githubState,
    schedules,
    pausedSchedules,
    maxActiveTasks,
    playbooks,
    playbooksCheckoutMissing,
    circuitBreakers,
    resourceStatus,
    resourceWatchdog,
    fleetVitals,
    quotaStatus,
    bypassAllPermissions,
    serverCwd,
    connected,
  } = useKookrStore(useShallow((state) => ({
    agents: state.agents,
    agentsHydrated: state.agentsHydrated,
    buildInfo: state.buildInfo,
    dashboardSelection: state.dashboardSelection,
    serverStartedAt: state.serverStartedAt,
    selectedAgentId: state.selectedAgentId,
    selectedTaskId: state.selectedTaskId,
    selectAgent: state.selectAgent,
    nextBottleneck: state.nextBottleneck,
    nextTask: state.nextTask,
    selectNextTaskAfterCompletion: state.selectNextTaskAfterCompletion,
    advanceEmptyEnter: state.advanceEmptyEnter,
    previousTask: state.previousTask,
    relaunchTask: state.relaunchTask,
    clearRelaunchTask: state.clearRelaunchTask,
    selectedProject: state.selectedProject,
    selectProject: state.selectProject,
    toggleProjectSidebar: state.toggleProjectSidebar,
    projectSummaries: state.projectSummaries,
    projectSummariesHydrated: state.projectSummariesHydrated,
    projectSidebarPrefs: state.projectSidebarPrefs,
    showAchievements: state.showAchievements,
    toggleAchievementsPanel: state.toggleAchievementsPanel,
    workspaceEnabled: state.workspaceEnabled,
    clearWorkspaceView: state.clearWorkspaceView,
    handleAlert: state.handleAlert,
    ossShowView: state.ossShowView,
    closeOssView: state.closeOssView,
    coordinator: state.coordinator,
    leftPane: state.leftPane,
    detailPaneMode: state.detailPaneMode,
    terminalFocusMode: state.terminalFocusMode,
    setNarrowTab: state.setNarrowTab,
    toggleTerminalFocusMode: state.toggleTerminalFocusMode,
    setTerminalFocusMode: state.setTerminalFocusMode,
    cleanupVerdicts: state.cleanupVerdicts,
    cleanupVerdictsError: state.cleanupVerdictsError,
    cleanupVerdictsRefreshing: state.cleanupVerdictsRefreshing,
    beginWorktreeCleanupInspect: state.beginWorktreeCleanupInspect,
    clearWorktreeCleanupVerdicts: state.clearWorktreeCleanupVerdicts,
    archivedAgents: state.archivedAgents,
    githubState: state.githubState,
    schedules: state.schedules,
    pausedSchedules: state.pausedSchedules,
    maxActiveTasks: state.maxActiveTasks,
    playbooks: state.playbooks,
    playbooksCheckoutMissing: state.playbooksCheckoutMissing,
    circuitBreakers: state.circuitBreakers,
    resourceStatus: state.resourceStatus,
    resourceWatchdog: state.resourceWatchdog,
    fleetVitals: state.fleetVitals,
    quotaStatus: state.quotaStatus,
    bypassAllPermissions: state.bypassAllPermissions,
    serverCwd: state.serverCwd,
    connected: state.connected,
  })));
  const operatorAsks = useOperatorAsks();
  const lucyPermission = useLucyPermission();
  const systemAttentionReasons = useSystemAttentionReasons();
  const resourceStale = useResourceStatusStale();
  const vitalsStale = useFleetVitalsStale();

  useEffect(() => {
    let cancelled = false;
    async function pollRelay() {
      try {
        const res = await getRelayConnection();
        if (cancelled) return;
        const st = res?.status;
        if (!st) {
          setRelayStatus('unknown');
          setRelayErrorDetail(undefined);
          return;
        }
        if (st.connectionState === 'authFailed' || st.connectionState === 'error' || Boolean(st.lastError)) {
          setRelayStatus('error');
          setRelayErrorDetail(st.lastError?.message ?? `Relay state: ${st.connectionState}`);
        } else if (!st.configured || st.connectionState === 'localOnly') {
          setRelayStatus('disabled');
          setRelayErrorDetail(undefined);
        } else if (st.relayConnected) {
          setRelayStatus('ok');
          setRelayErrorDetail(undefined);
        } else {
          setRelayStatus('unknown');
          setRelayErrorDetail(undefined);
        }
      } catch {
        if (!cancelled) {
          setRelayStatus('unknown');
          setRelayErrorDetail(undefined);
        }
      }
    }
    void pollRelay();
    const onSettingsUpdated = () => { void pollRelay(); };
    window.addEventListener('kookr:settings-updated', onSettingsUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener('kookr:settings-updated', onSettingsUpdated);
    };
  }, [activeRoute]);

  useEffect(() => {
    sendRef.current = send;
  }, [send]);

  /**
   * Ask the server whether this task's worktrees can be removed. Fires when the
   * complete dialog opens and on each manual re-check; the reply lands in the
   * store via the `worktreeCleanupVerdicts` message.
   */
  const requestCleanupInspect = useCallback((taskId: string, opts?: { refresh?: boolean }) => {
    beginWorktreeCleanupInspect(taskId, opts);
    send({ type: 'worktree:inspectCleanup', taskId });
  }, [beginWorktreeCleanupInspect, send]);

  // Task-completion confirmation flow (pending task, feedback, reflect toggle,
  // worktree-cleanup checkbox). Extracted from App into a dedicated hook per
  // issue #1825; visibility is still gated on `confirmAction === 'complete'` so
  // the cancel and complete dialogs stay mutually exclusive.
  const {
    pending: pendingComplete,
    feedback: completeFeedback,
    setFeedback: setCompleteFeedback,
    requestReflect: completeRequestReflect,
    setRequestReflect: setCompleteRequestReflect,
    cleanupWorktree: completeCleanupWorktree,
    cleanupWorktreeTouched: completeCleanupWorktreeTouched,
    setCleanupWorktree: setCompleteCleanupWorktree,
    begin: beginComplete,
    reset: resetComplete,
  } = useCompletionConfirmation({
    cleanupWorktreeOnComplete,
    isOpen: confirmAction === 'complete',
    onBegin: requestCleanupInspect,
  });

  // Open the complete confirmation for a task: seed the completion state and
  // switch the shared selector to 'complete'.
  const openCompleteConfirmation = useCallback((target: PendingCompleteConfirmation) => {
    beginComplete(target);
    setConfirmAction('complete');
  }, [beginComplete]);

  // Close the complete confirmation and clear all of its derived state.
  const closeCompleteConfirmation = useCallback(() => {
    setConfirmAction(null);
    resetComplete();
    clearWorktreeCleanupVerdicts();
  }, [resetComplete, clearWorktreeCleanupVerdicts]);

  const firePendingDestructiveAction = useCallback((id: string) => {
    const entry = destructiveTimersRef.current.get(id);
    if (!entry) return;
    destructiveTimersRef.current.delete(id);
    const { pendingAction } = entry;
    setPendingDestructiveActions((actions) => actions.filter((candidate) => candidate.id !== id));
    for (const message of pendingAction.messages) {
      const sent = sendRef.current(message);
      if (!sent) {
        useKookrStore.getState().handleAlert(
          '',
          `${pendingAction.summary} was not sent because the connection is down.`,
          'error',
        );
        break;
      }
    }
  }, []);

  const removePendingDestructiveAction = useCallback((id: string) => {
    const entry = destructiveTimersRef.current.get(id);
    if (entry?.timer !== null && entry?.timer !== undefined) {
      window.clearTimeout(entry.timer);
    }
    destructiveTimersRef.current.delete(id);
    setPendingDestructiveActions((actions) => actions.filter((action) => action.id !== id));
  }, []);

  const pausePendingDestructiveAction = useCallback((id: string, paused: boolean) => {
    const entry = destructiveTimersRef.current.get(id);
    if (!entry || entry.paused === paused) return;
    if (paused) {
      if (entry.timer !== null) {
        window.clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.remainingMs = Math.max(250, entry.remainingMs - (Date.now() - entry.startedAt));
      entry.paused = true;
      return;
    }
    entry.paused = false;
    entry.startedAt = Date.now();
    entry.timer = window.setTimeout(() => firePendingDestructiveAction(id), entry.remainingMs);
  }, [firePendingDestructiveAction]);

  const queueDestructiveAction = useCallback((action: Omit<PendingDestructiveAction, 'id' | 'expiresAt'>) => {
    const delay = DEFAULT_DESTRUCTIVE_ACTION_UNDO_MS;
    const id = `${action.kind}-${Date.now()}-${destructiveActionSeqRef.current++}`;
    const startedAt = Date.now();
    const expiresAt = startedAt + delay;
    const pendingAction: PendingDestructiveAction = { ...action, id, expiresAt };

    const timer = window.setTimeout(() => firePendingDestructiveAction(id), delay);
    destructiveTimersRef.current.set(id, { timer, remainingMs: delay, startedAt, paused: false, pendingAction });
    setPendingDestructiveActions((actions) => [...actions, pendingAction]);
  }, [firePendingDestructiveAction]);

  const queueDeleteTask = useCallback(({ taskId, label }: QueueDeleteTaskArgs) => {
    queueDestructiveAction({
      kind: 'deleteTask',
      summary: `Deleting ${quotedTaskLabel(label)}`,
      taskIds: [taskId],
      messages: [{ type: 'deleteTask', taskId }],
    });
  }, [queueDestructiveAction]);

  const queueClearCompleted = useCallback((args: QueueClearCompletedArgs) => {
    if (args.count === 0 || args.taskIds.length === 0) return;
    queueDestructiveAction({
      kind: 'clearCompleted',
      summary: `Deleting ${args.count} finished task${args.count === 1 ? '' : 's'}`,
      taskIds: args.taskIds,
      messages: args.taskIds.map((taskId) => ({ type: 'deleteTask', taskId })),
    });
  }, [queueDestructiveAction]);

  useEffect(() => {
    return () => {
      for (const entry of destructiveTimersRef.current.values()) {
        if (entry.timer !== null) window.clearTimeout(entry.timer);
      }
      destructiveTimersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    void import('./styles.css');
  }, []);

  useEffect(() => {
    let cancelled = false;
    getSettings<{
      shortcutBindings?: PlatformShortcutBindingOverrides;
      speakVerbosity?: VerbosityScale;
      cleanupWorktreeOnComplete?: boolean;
      roundRobinIndex?: number;
      quotaHeadroomThreshold?: number;
    }>()
      .then((settings) => {
        if (cancelled) return;
        setShortcutOverrides(settings.shortcutBindings ?? {});
        setSpeakVerbositySnapshot(settings.speakVerbosity);
        setCleanupWorktreeOnComplete(settings.cleanupWorktreeOnComplete);
        applyRoundRobinIndex(settings.roundRobinIndex);
        applyQuotaHeadroomThreshold(settings.quotaHeadroomThreshold);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Open launch dialog when relaunchTask is set
  useEffect(() => {
    if (relaunchTask) {
      setLaunchPlaybookId(undefined);
      setLaunchSeedPrompt(undefined);
      openModal('launch');
    }
  }, [relaunchTask, openModal]);

  // Chip preselect lives in App state, not the dialog. Leaving Launch (another
  // modal, or close without handleCloseLaunch) must drop it so a later blank
  // open cannot inherit the last chip's playbook or starter prompt.
  useEffect(() => {
    if (activeModal !== 'launch') {
      setLaunchPlaybookId(undefined);
      setLaunchSeedPrompt(undefined);
    }
  }, [activeModal]);

  // First-run onboarding tour: opens once per browser when localStorage has
  // no current onboarding seen key. Idempotent on subsequent reloads.
  useEffect(() => {
    maybeOpenForFirstRun();
  }, []);

  useEffect(() => {
    function updateViewportMode() {
      const width = window.innerWidth;
      setIsMobileViewport(width <= MOBILE_BREAKPOINT_PX);
      setWideDetailActive(width > WIDE_DETAIL_BREAKPOINT_PX);
    }

    updateViewportMode();
    window.addEventListener('resize', updateViewportMode);
    return () => window.removeEventListener('resize', updateViewportMode);
  }, []);

  useEffect(() => {
    if (!showOperations) return;

    function handlePointerDown(event: MouseEvent) {
      const target = event.target as HTMLElement | null;
      if (target?.closest('.operations-trigger')) return;
      if (operationsPopoverRef.current?.contains(event.target as Node)) return;
      closeOperations();
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        closeOperations();
      }
    }

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [showOperations, closeOperations]);

  const selectedProjectSummary = selectedProject
    ? projectSummaries.find((p) => p.project === selectedProject) ?? null
    : null;
  // Tracked projects offered in the Outcome Scoreboard scope selector (issue
  // #2850). Identity (`project`) and display (`displayName`) stay separate so a
  // project with no friendly name still shows a usable raw-ID label.
  const outcomeScoreboardProjects = useMemo<OutcomeLedgerProjectOption[]>(
    () => projectSummaries
      .filter((p) => p.tracked)
      .map((p) => ({ id: p.project, label: p.displayName || p.project })),
    [projectSummaries],
  );
  const selectedAgent = selectedAgentId
    ? agents.find((a) => (
        a.agentId === selectedAgentId
        && selectedTaskId === a.taskId
      )) ?? agents.find((a) => a.agentId === selectedAgentId)
      ?? archivedAgents.find((a) => (
        a.agentId === selectedAgentId
        && (selectedTaskId === null || selectedTaskId === a.taskId)
      )) ?? archivedAgents.find((a) => a.agentId === selectedAgentId) ?? null
    : null;
  // Read from the live agent rather than snapshotting at dialog-open: a loop can
  // finish while the dialog sits there, and a stale snapshot would make the
  // dialog's re-check control unable to ever clear the block it reports.
  const pendingCompleteRalphActive = isActiveRalphLoop(
    pendingComplete ? agents.find((a) => a.agentId === pendingComplete.agentId) : undefined,
  );
  useEffect(() => {
    const effectiveSelectedTaskId = selectedAgent?.taskId ?? null;
    const effectiveSelectedSessionId = selectedAgent?.agentId ?? null;
    if (
      dashboardSelection.selectedTaskId === effectiveSelectedTaskId
      && dashboardSelection.selectedSessionId === effectiveSelectedSessionId
    ) {
      return;
    }
    send({
      type: 'selectionChanged',
      selectedTaskId: effectiveSelectedTaskId,
      selectedSessionId: effectiveSelectedSessionId,
    });
  }, [
    dashboardSelection.selectedSessionId,
    dashboardSelection.selectedTaskId,
    selectedAgent?.agentId,
    selectedAgent?.taskId,
    selectedTaskId,
    send,
  ]);
  const selectedAgentShowsSplit = selectedAgent === null
    || !(selectedAgent.taskStatus !== undefined && isTerminalStatus(selectedAgent.taskStatus) && selectedAgent.completionDigest);
  const terminalFocusActive = terminalFocusMode && wideDetailActive && selectedAgentShowsSplit;
  const bugReportOpen = activeModal === 'bugReport';
  const bugReportDraft = useMemo(() => {
    if (!bugReportOpen) return null;
    return buildBugReportBundle({
      agents,
      selectedAgentId,
      selectedProject,
      buildInfo,
      serverStartedAt,
      alerts: getBugReportAlerts(),
      wireObservations: getBugReportWireObservations(),
      selectionDiagnostics: getSelectionTransitionDiagnostics(),
      debugTimeline: getDebugTimelineEntries(),
      note: bugReportNote,
    });
  }, [agents, bugReportNote, buildInfo, selectedAgentId, selectedProject, serverStartedAt, bugReportOpen]);

  const exportDebugTrace = useCallback(() => {
    const { bundle, serialized } = buildBugReportBundle({
      agents,
      selectedAgentId,
      selectedProject,
      buildInfo,
      serverStartedAt,
      alerts: getBugReportAlerts(),
      wireObservations: [],
      selectionDiagnostics: getSelectionTransitionDiagnostics(),
      debugTimeline: getDebugTimelineEntries(),
      note: 'Debug timeline export',
    });
    const blob = new Blob([serialized], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `kookr-debug-trace-${bundle.generatedAt.replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, [agents, buildInfo, selectedAgentId, selectedProject, serverStartedAt]);

  // Terminal focus needs a wide window; on a narrow one it falls back to the
  // tabbed layout on the Terminal tab (#3561 slice 4a).
  useEffect(() => {
    if (wideDetailActive) return;
    if (detailPaneMode === 'right') setNarrowTab('terminal');
  }, [detailPaneMode, setNarrowTab, wideDetailActive]);

  useEffect(() => {
    if (!terminalFocusActive) return;
    const raf = window.requestAnimationFrame(() => {
      terminalFocusTriggerRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [terminalFocusActive]);

  function handleCloseLaunch() {
    closeModal();
    setLaunchProjectContext(null);
    setLaunchProjectCwd(null);
    setLaunchInitialTab(null);
    setLaunchPlaybookId(undefined);
    setLaunchSeedPrompt(undefined);
    clearRelaunchTask();
  }

  function openBlankLaunch(method: string) {
    setLaunchPlaybookId(undefined);
    setLaunchSeedPrompt(undefined);
    track({ type: 'launch_dialog_opened', method });
    openModal('launch');
  }

  const handleLaunchManualTask = useCallback(() => {
    if (selectedProjectSummary) {
      setLaunchProjectContext(selectedProjectSummary);
      setLaunchProjectCwd(deriveLaunchProjectCwd(agents, selectedProjectSummary) ?? '');
      setLaunchInitialTab('manual');
      setLaunchPlaybookId(undefined);
      setLaunchSeedPrompt(undefined);
      track({ type: 'launch_dialog_opened', method: 'project_drawer_manual' });
      openModal('launch');
    }
  }, [selectedProjectSummary, agents, openModal]);

  const handleRunPlaybook = useCallback(() => {
    if (selectedProjectSummary) {
      setLaunchProjectContext(selectedProjectSummary);
      setLaunchProjectCwd(deriveLaunchProjectCwd(agents, selectedProjectSummary) ?? '');
      setLaunchInitialTab('playbooks');
      setLaunchPlaybookId(undefined);
      setLaunchSeedPrompt(undefined);
      track({ type: 'launch_dialog_opened', method: 'project_drawer' });
      openModal('launch');
    }
  }, [selectedProjectSummary, agents, openModal]);

  const openLaunchFromPalette = useCallback((tab: LaunchInitialTab, method: string, playbookId?: string) => {
    setLaunchProjectContext(null);
    setLaunchProjectCwd(null);
    setLaunchInitialTab(tab);
    setLaunchPlaybookId(playbookId);
    setLaunchSeedPrompt(undefined);
    clearRelaunchTask();
    setLaunchDialogGeneration((generation) => generation + 1);
    track({ type: 'launch_dialog_opened', method });
    openModal('launch');
  }, [clearRelaunchTask, openModal]);

  const openLaunchWithSample = useCallback((prompt: string) => {
    setLaunchProjectContext(null);
    setLaunchProjectCwd(null);
    setLaunchInitialTab('manual');
    setLaunchPlaybookId(undefined);
    setLaunchSeedPrompt(prompt);
    clearRelaunchTask();
    setLaunchDialogGeneration((generation) => generation + 1);
    track({ type: 'launch_dialog_opened', method: 'overview_sample_prompt' });
    openModal('launch');
  }, [clearRelaunchTask, openModal]);

  // Launch a manual task scoped to an arbitrary project (e.g. one surfaced by
  // command-palette search) without first navigating into its context. Reuses
  // the project drawer's manual-launch setup; no-ops if the project can't be
  // resolved to a summary so the launch dialog never opens context-less.
  const handleLaunchProjectFromPalette = useCallback((projectId: string) => {
    const projectSummary = projectSummaries.find((project) => project.project === projectId);
    if (!projectSummary) return;
    setLaunchProjectContext(projectSummary);
    setLaunchProjectCwd(deriveLaunchProjectCwd(agents, projectSummary) ?? '');
    setLaunchInitialTab('manual');
    setLaunchPlaybookId(undefined);
    setLaunchSeedPrompt(undefined);
    clearRelaunchTask();
    setLaunchDialogGeneration((generation) => generation + 1);
    track({ type: 'launch_dialog_opened', method: 'command_palette_project' });
    openModal('launch');
  }, [projectSummaries, agents, clearRelaunchTask, openModal]);

  // The bug-report and share-viewer modals swallow global shortcuts (only
  // Escape passes through). The diagnostics popover does too, but it stays a
  // separate boolean since it can co-exist with a modal.
  const modalBlocksShortcuts = activeModal === 'bugReport' || activeModal === 'shareViewer';

  // Shared opener for Ctrl+K and the TopBar trigger. Legacy --z-command-palette
  // sits at 690 (above modals 600-660, below toasts 700), matching #4154/#4166/#4361
  // so Ctrl+K always opens visibly over dialogs without discarding unsaved form edits.
  const toggleCommandPaletteSafe = useCallback(() => {
    setShowCommandPalette((value) => !value);
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      // ⌘K / Ctrl+K toggles the command palette from anywhere — including while
      // typing in a field — so it must run before the dialog/composition guards.
      if (isCommandBusChord(e)) {
        e.preventDefault();
        toggleCommandPaletteSafe();
        return;
      }
      if ((showOperations || modalBlocksShortcuts) && e.key !== 'Escape') {
        gChordRef.current?.reset();
        return;
      }
      // Lucy covers the dashboard (her room, or the full-width sheet): a key pressed there must not act on a task
      // that is out of sight (bare Enter advancing, Alt+End completing, Escape deselecting and taking focus out of
      // her text box). Her own shortcuts (Talk, the room) are handled in AvatarDock and keep working.
      if (lucyCoversDashboard) {
        gChordRef.current?.reset();
        return;
      }
      // Suppress all dashboard shortcuts during IME composition.
      if (e.isComposing) return;
      if (matchesShortcutAction(e, shortcutBindings, 'stt_toggle')) {
        e.preventDefault();
        // Voice shortcut toggles recording — target the right mic button.
        // 1. If any button is currently recording, stop it
        const recording = document.querySelector('.btn-voice.recording') as HTMLButtonElement | null;
        if (recording) {
          track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.stt_toggle), action: 'stt_toggle', context: 'global' });
          recording.click();
        } else {
          // 2. Find the mic button nearest the focused element (sibling in same row/label)
          const focused = document.activeElement as HTMLElement | null;
          const nearestMic = focused?.closest('.response-row, label, .quick-launch-bar')
            ?.querySelector('.btn-voice:not(:disabled)') as HTMLButtonElement | null;
          // 3. Fall back to the first visible non-disabled mic button
          const target = nearestMic ?? document.querySelector('.btn-voice:not(:disabled)') as HTMLButtonElement | null;
          if (target) {
            track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.stt_toggle), action: 'stt_toggle', context: 'global' });
            target.click();
          }
        }
        return;
      }
      // When any modal/dialog is open (not just bugReport/shareViewer), block global
      // dashboard shortcuts so keystrokes cannot silently replace the open modal,
      // discard unsaved form edits, or send raw PTY digits to a hidden task behind it.
      const anyDialogOpen =
        activeModal !== null
        || showCommandPalette
        || showAchievements
        || ossShowView
        || confirmAction !== null
        || hasDashboardDialogOpen(dashboardRef.current);
      if (anyDialogOpen) {
        gChordRef.current?.reset();
        // Still allow the self-toggling shortcuts to close the panel they own.
        if (activeModal === 'shortcuts' && matchesShortcutAction(e, shortcutBindings, 'toggle_shortcuts_help')) {
          if (!isEditableTarget(e.target) && !isEditableTarget(document.activeElement)) {
            e.preventDefault();
            toggleModal('shortcuts');
          }
        } else if (showAchievements && activeModal === null && matchesShortcutAction(e, shortcutBindings, 'toggle_achievements')) {
          e.preventDefault();
          track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.toggle_achievements), action: 'toggle_achievements', context: 'global' });
          toggleAchievementsPanel();
        }
        return;
      }
      if (matchesShortcutAction(e, shortcutBindings, 'next_bottleneck')) {
        e.preventDefault();
        track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.next_bottleneck), action: 'next_bottleneck', context: 'global' });
        nextBottleneck();
      }
      if (matchesShortcutAction(e, shortcutBindings, 'quick_launch')) {
        e.preventDefault();
        track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.quick_launch), action: 'quick_launch', context: 'global' });
        if (isLegacyLaunchDialogEnabled()) {
          openBlankLaunch('quick_launch_legacy_flag');
        } else {
          openModal('quickLaunch');
        }
      }
      if (matchesShortcutAction(e, shortcutBindings, 'snooze_dialog')) {
        e.preventDefault();
        const state = useKookrStore.getState();
        if (state.selectedAgentId && !(selectedAgent && isStartingAgent(selectedAgent))) {
          track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.snooze_dialog), action: 'snooze_dialog', context: 'global' });
          openModal('snooze');
        }
      }
      if (matchesShortcutAction(e, shortcutBindings, 'quick_snooze')) {
        e.preventDefault();
        const state = useKookrStore.getState();
        if (state.selectedAgentId && !(selectedAgent && isStartingAgent(selectedAgent))) {
          const durationMs = 5 * 60 * 1000; // 5-minute default snooze
          track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.quick_snooze), action: 'quick_snooze', context: 'global' });
          send({ type: 'snooze', agentId: state.selectedAgentId, taskId: selectedAgent?.taskId, durationMs });
        }
      }
      if (matchesShortcutAction(e, shortcutBindings, 'focus_reply')) {
        e.preventDefault();
        const replyInput = document.querySelector('.detail-panel .response-row textarea') as HTMLTextAreaElement | null;
        if (replyInput) {
          track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.focus_reply), action: 'focus_reply', context: 'global' });
          replyInput.focus();
        }
      }
      if (matchesShortcutAction(e, shortcutBindings, 'speak_agent')) {
        // Skip when focused in any editable field (input, textarea, select,
        // combobox, textbox, contenteditable, or xterm).
        const inEditable = isEditableTarget(e.target) || isEditableTarget(document.activeElement);
        if (!inEditable) {
          const state = useKookrStore.getState();
          const speakButton = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-testid="speak-button"]'))
            .find((button) => button.dataset.agentId === state.selectedAgentId) ?? null;
          if (speakButton && !speakButton.disabled) {
            e.preventDefault();
            track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.speak_agent), action: 'speak_agent', context: 'global' });
            speakButton.click();
          }
        }
      }
      // Explicitly ban Shift+X as a kill shortcut (Wave 1 I-03/I-04 safety invariant).
      if (isBannedKillChord(e)) {
        gChordRef.current?.reset();
        return;
      }
      // Canonical stop/kill chord (Ctrl/Cmd+Shift+Backspace) always opens the confirm dialog.
      // Suppressed in editable fields / xterm where it is a standard delete-line/word shortcut.
      if (isStopKillChord(e) && !isEditableTarget(e.target) && !isEditableTarget(document.activeElement)) {
        const state = useKookrStore.getState();
        if (state.selectedAgentId && selectedAgent?.taskId && !isStartingAgent(selectedAgent)) {
          e.preventDefault();
          track({ type: 'shortcut_used', key: 'Ctrl+Shift+Backspace', action: 'cancel_task', context: 'global' });
          setConfirmAction('cancel');
        }
        return;
      }
      // Canonical `g` navigation chords (disabled in editable fields and xterm).
      if (!isEditableTarget(e.target) && !isEditableTarget(document.activeElement) && gChordRef.current) {
        const wasArmed = gChordRef.current.isArmed();
        const target = gChordRef.current.handleKeyDown(e);
        if (target) {
          e.preventDefault();
          if (target === 'inbox') setActiveRoute('inbox');
          else if (target === 'tasks') setActiveRoute('tasks');
          else if (target === 'prs') setActiveRoute('prs');
          else if (target === 'verify') setActiveRoute('verify');
          else if (target === 'schedules') setActiveRoute('schedules');
          else if (target === 'insights') {
            setInsightsSubTab('insights');
            setActiveRoute('insights');
          }
          else if (target === 'system') setActiveRoute('system');
          else if (target === 'next-needs-you') {
            nextBottleneck();
            setActiveRoute('tasks');
          }
          return;
        }
        if (!wasArmed && gChordRef.current.isArmed()) {
          e.preventDefault();
          return;
        }
      }
      if (
        !isEditableTarget(e.target)
        && !isEditableTarget(document.activeElement)
        && matchesShortcutAction(e, shortcutBindings, 'cancel_task')
      ) {
        e.preventDefault();
        const state = useKookrStore.getState();
        if (state.selectedAgentId) {
          if (selectedAgent?.taskId && !isStartingAgent(selectedAgent)) {
            track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.cancel_task), action: 'cancel_task', context: 'global' });
            setConfirmAction('cancel');
          }
        }
      }
      if (matchesShortcutAction(e, shortcutBindings, 'complete_task')) {
        e.preventDefault();
        const state = useKookrStore.getState();
        if (state.selectedAgentId) {
          if (selectedAgent?.taskId && !isStartingAgent(selectedAgent)) {
            track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.complete_task), action: 'complete_task', context: 'global' });
            openCompleteConfirmation({
              taskId: selectedAgent.taskId,
              agentId: selectedAgent.agentId,
              label: selectedAgent.taskName ?? selectedAgent.agentId,
              method: 'shortcut',
            });
          }
        }
      }
      // Toggle project sidebar.
      if (matchesShortcutAction(e, shortcutBindings, 'toggle_project_sidebar')) {
        e.preventDefault();
        track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.toggle_project_sidebar), action: 'toggle_project_sidebar', context: 'global' });
        toggleProjectSidebar();
      }
      // Toggle Auto-Advance (follow priority project).
      if (matchesShortcutAction(e, shortcutBindings, 'toggle_auto_advance')) {
        e.preventDefault();
        track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.toggle_auto_advance), action: 'toggle_auto_advance', context: 'global' });
        useKookrStore.getState().toggleAutoAdvance();
      }
      if (matchesShortcutAction(e, shortcutBindings, 'toggle_terminal_focus')) {
        e.preventDefault();
        if (!wideDetailActive) return;
        track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.toggle_terminal_focus), action: 'toggle_terminal_focus', context: 'global' });
        toggleTerminalFocusMode();
      }
      // Toggle achievements panel.
      if (matchesShortcutAction(e, shortcutBindings, 'toggle_achievements')) {
        e.preventDefault();
        track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.toggle_achievements), action: 'toggle_achievements', context: 'global' });
        toggleAchievementsPanel();
      }
      // Select all projects.
      if (matchesShortcutAction(e, shortcutBindings, 'select_all_projects')) {
        e.preventDefault();
        selectProject(null);
      }
      // Send terminal digit, then skip to next task.
      const terminalSend = (['terminal_send_1', 'terminal_send_2', 'terminal_send_3'] as const)
        .find((action) => matchesShortcutAction(e, shortcutBindings, action));
      if (terminalSend) {
        e.preventDefault();
        const digit = terminalSend.slice(-1);
        if (!sendToTerminal(digit)) return;
        track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings[terminalSend]), action: 'terminal_send_and_next', context: 'global' });
        nextTask();
      }
      // Select project by sidebar order.
      const projectSelect = ([
        'select_project_1',
        'select_project_2',
        'select_project_3',
        'select_project_4',
        'select_project_5',
        'select_project_6',
      ] as const).find((action) => matchesShortcutAction(e, shortcutBindings, action));
      if (projectSelect) {
        e.preventDefault();
        const idx = Number(projectSelect.slice(-1)) - 1;
        const state = useKookrStore.getState();
        if (idx < state.visibleProjectSummaries.length) {
          selectProject(state.visibleProjectSummaries[idx].project);
        }
      }
      // Escape to deselect current task — works from any context except inside dialogs
      if (matchesShortcutAction(e, shortcutBindings, 'deselect_task')) {
        const inDialog = (e.target as HTMLElement)?.closest('.dialog-overlay');
        if (!inDialog) {
          const state = useKookrStore.getState();
          if (state.selectedAgentId !== null) {
            e.preventDefault();
            (document.activeElement as HTMLElement)?.blur();
            track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.deselect_task), action: 'deselect', context: 'global' });
            selectAgent(null);
          }
        }
      }
      // ? to open shortcuts help — only when not focused on an editable target
      if (matchesShortcutAction(e, shortcutBindings, 'toggle_shortcuts_help')) {
        if (!isEditableTarget(e.target) && !isEditableTarget(document.activeElement)) {
          e.preventDefault();
          toggleModal('shortcuts');
        }
      }
      // Cycle selected task.
      if (matchesShortcutAction(e, shortcutBindings, 'next_task')) {
        e.preventDefault();
        track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.next_task), action: 'next_task', context: 'global' });
        nextTask();
      }
      if (matchesShortcutAction(e, shortcutBindings, 'previous_task')) {
        e.preventDefault();
        track({ type: 'shortcut_used', key: formatShortcutBinding(shortcutBindings.previous_task), action: 'previous_task', context: 'global' });
        previousTask();
      }
      // Bare Enter is a global "advance to next task" — usable from anywhere on
      // the dashboard (no selection, or focus resting on a non-editable element)
      // so the user can skim tasks without first clicking into a pane. Enter is
      // deliberately NOT routed through `shortcutBindings`: it is a fixed,
      // non-rebindable global, so it does not use `matchesShortcutAction` like
      // the branches above. Do NOT hijack it while the user is composing: the
      // reply input and the terminal own Enter for their empty-advance / submit
      // behavior (and call preventDefault when they consume it — hence the
      // defaultPrevented guard), and an open dialog owns Enter for confirmation.
      // The interactive-control / dialog decision lives in globalEnterShouldNavigate.
      if (
        e.key === 'Enter'
        && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey
        && !e.isComposing && !e.defaultPrevented
        && globalEnterShouldNavigate(document.activeElement ?? (e.target as Element | null))
      ) {
        e.preventDefault();
        track({
          type: 'shortcut_used',
          key: 'Enter',
          action: 'advance_empty_input',
          context: 'global',
          source: 'global',
          screen: 'not_checked',
          turnState: selectedAgent?.turnState ?? null,
        });
        advanceEmptyEnter();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      gChordRef.current?.reset();
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [nextBottleneck, nextTask, advanceEmptyEnter, previousTask, send, shortcutBindings, modalBlocksShortcuts, activeModal, showCommandPalette, showAchievements, ossShowView, confirmAction, lucyCoversDashboard, showOperations, openModal, toggleModal, toggleCommandPaletteSafe, openCompleteConfirmation, toggleProjectSidebar, toggleTerminalFocusMode, selectProject, toggleAchievementsPanel, wideDetailActive, selectedAgent]);

  useEffect(() => {
    if (!selectedProject || !agentsHydrated || !projectSummariesHydrated) return;

    const timer = window.setTimeout(() => {
      const state = useKookrStore.getState();
      if (!state.selectedProject) return;

      const hasProjectSummary = state.projectSummaries.some((project) => project.project === state.selectedProject);
      const hasProjectAgent = state.agents.some((agent) => agent.projectId === state.selectedProject);

      if (!hasProjectSummary && !hasProjectAgent) {
        state.selectProject(null);
      }
    }, 150);

    return () => window.clearTimeout(timer);
  }, [agents, agentsHydrated, projectSummaries, projectSummariesHydrated, selectedProject]);

  const projectPriorityRanks = useMemo(
    () => deriveProjectPriorityRanks(projectSummaries, projectSidebarPrefs),
    [projectSummaries, projectSidebarPrefs],
  );
  const taskRelations = useKookrStore((state) => state.taskRelations);
  const relationFilter = useKookrStore((state) => state.relationFilter);
  const agentsAfterRelationFilter = useMemo(() => {
    if (relationFilter.mode === 'off' || !relationFilter.rootTaskId) return agents;
    const allowed =
      relationFilter.mode === 'chain'
        ? computeChainMembership(relationFilter.rootTaskId, taskRelations)
        : computeDescendants(relationFilter.rootTaskId, taskRelations);
    if (relationFilter.mode === 'children') allowed.add(relationFilter.rootTaskId);
    return agents.filter((a) => !a.taskId || allowed.has(a.taskId));
  }, [agents, relationFilter, taskRelations]);
  // taskId → agentId for every task still backed by a live agent. The project
  // drawer uses `liveTaskIds` to decide which recent-task rows are selectable
  // and `liveAgentByTaskId` to open the right agent in the detail panel; a
  // recent task no longer in the projection is absent here, so its row stays
  // display-only and can never open an unrelated task.
  const { liveAgentByTaskId, liveTaskIds } = useMemo(() => {
    const map = new Map<string, string>();
    for (const agent of agents) {
      if (agent.taskId) map.set(agent.taskId, agent.agentId);
    }
    return { liveAgentByTaskId: map, liveTaskIds: new Set(map.keys()) };
  }, [agents]);
  const selectRecentTask = useCallback((taskId: string) => {
    const agentId = liveAgentByTaskId.get(taskId);
    if (!agentId) return;
    selectAgent(agentId, taskId);
    // The recent-agents list lives in the project drawer; opening a task means
    // showing it in the main detail panel, so close the drawer on selection.
    selectProject(null);
  }, [liveAgentByTaskId, selectAgent, selectProject]);
  // "Open task" on a question card in Lucy's panel, and "show me the task" by voice (issue #3929).
  // Same taskId→agent resolution as selectRecentTask, but it reports whether the task could be
  // shown, so the card and Lucy can say so instead of doing nothing.
  const openAskingTask = useCallback((taskId: string): boolean => {
    const agentId = liveAgentByTaskId.get(taskId);
    if (!agentId) return false;
    // The drawer first, then the task: closing the project drawer clears the selection (`selectProject(null)`),
    // so in the other order the task was selected and deselected in the same press and nothing was shown.
    selectProject(null);
    selectAgent(agentId, taskId);
    return true;
  }, [liveAgentByTaskId, selectAgent, selectProject]);
  // Open the live task behind an Outcome Scoreboard finding (issue #2783). Same
  // taskId→agent resolution as selectRecentTask — reusing liveAgentByTaskId so a
  // finding can only ever open a task still backed by a live agent, keyed on the
  // finding taskId and never a display label — but it closes Diagnostics (where
  // the scoreboard lives) instead of the project drawer.
  const openOutcomeTask = useCallback((taskId: string) => {
    const agentId = liveAgentByTaskId.get(taskId);
    if (!agentId) return;
    selectAgent(agentId, taskId);
    closeOperations();
  }, [liveAgentByTaskId, selectAgent, closeOperations]);
  // Open the live task behind a Cost Comparison per-task row (issue #3331).
  // Same taskId→agent resolution as openOutcomeTask; the overlay close itself
  // lives in CostComparisonPanel so the terminal is visible after the click.
  const openCostComparisonTask = useCallback((taskId: string) => {
    const agentId = liveAgentByTaskId.get(taskId);
    if (!agentId) return;
    selectAgent(agentId, taskId);
  }, [liveAgentByTaskId, selectAgent]);
  const {
    filteredAgents,
    pending,
    completed,
    snoozed,
    findings,
    healthy,
    activeTaskCount,
    completedTaskCount,
  } = useMemo(
    () => buildAgentBuckets(agentsAfterRelationFilter, selectedProject, coordinator, projectPriorityRanks),
    [agentsAfterRelationFilter, selectedProject, coordinator, projectPriorityRanks],
  );
  // Findings, questions and permission prompts: the one list behind the sidebar queue and Lucy's badge.
  // Scope asks and permission cards to the active project so they match project-filtered findings and Lucy's Desk.
  const needsYou = useNeedsYou(findings, { selectedProject, agents });
  const unifiedInbox = useMemo(
    () =>
      buildUnifiedInboxItems({
        agents,
        asks: operatorAsks.asks,
        permissionCards: lucyPermission.cards,
        coordinator,
        pausedSchedules,
        circuitBreakers,
        githubState,
        relayStatus,
        relayErrorDetail,
        selectedProject,
      }),
    [
      agents,
      operatorAsks.asks,
      lucyPermission.cards,
      coordinator,
      pausedSchedules,
      circuitBreakers,
      githubState,
      relayStatus,
      relayErrorDetail,
      selectedProject,
    ],
  );
  const visibleInboxReconciliation = useMemo(() => {
    if (ignoredInboxIds.size === 0) return unifiedInbox.reconciliation;
    return computeReconciliationCounts(
      unifiedInbox.items.filter((item) => Boolean(item.askId) || !ignoredInboxIds.has(item.id)),
    );
  }, [ignoredInboxIds, unifiedInbox.items, unifiedInbox.reconciliation]);
  const clearProjectFilter = useCallback(() => selectProject(null), [selectProject]);
  const commandPaletteFindings = useMemo(
    () => buildAgentBuckets(agents, null, coordinator, projectPriorityRanks).findings,
    [agents, coordinator, projectPriorityRanks],
  );
  // Queue counts for the labelled navigation (#3561 slice 5a). Finished uses
  // the same live + archived merge as the list's Finished header, so the two
  // never disagree once older history has been loaded.
  const finishedListCount = useMemo(
    () => mergeCompletedHistory(completed, scopeArchivedAgents(archivedAgents, selectedProject)).length,
    [completed, archivedAgents, selectedProject],
  );
  // "Needs you" heads the one list, so its queue jumps back to the top.
  const jumpToNeedsYou = useCallback(() => {
    setMobileTab('findings');
    document.querySelector('[data-testid="findings-needs-you-header"]')?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  const oldestWaitingFinding = useMemo(
    () => oldestFindingWaitAgent(findings),
    [findings],
  );
  const oldestFindingWait = oldestWaitingFinding
    ? findingWaitStartedAt(oldestWaitingFinding)
    : undefined;
  const selectOldestWaitingFinding = useCallback(() => {
    if (!oldestWaitingFinding) return;
    // Switch to the findings list first. On mobile, selecting a different
    // agent still follows the existing rule and opens the Task pane.
    setMobileTab('findings');
    selectAgent(oldestWaitingFinding.agentId, oldestWaitingFinding.taskId);
  }, [oldestWaitingFinding, selectAgent]);
  // Position the top-bar queue indicator names ("Triaging X of N"), reused by
  // its focus action so the label and the click target stay in lockstep.
  const currentFindingIndex = activeFindingIndex(
    findings,
    selectedAgentId,
    Boolean(selectedAgent?.anomaly),
  );
  const [windowNowMs, setWindowNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setWindowNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const cost24h = useCost24h();
  const completedLast24h = useMemo(
    () => countCompletedInWindow(completed, windowNowMs),
    [completed, windowNowMs],
  );
  const launchedLast24h = useMemo(
    () => countLaunchedInWindow(filteredAgents, windowNowMs),
    [filteredAgents, windowNowMs],
  );

  useEffect(() => {
    if (!isMobileViewport) {
      setMobileTab('findings');
      return;
    }
    if (selectedAgentId) {
      setMobileTab('task');
    }
  }, [isMobileViewport, selectedAgentId]);

  useEffect(() => {
    if (!agentsHydrated) return;
    if (activeTaskCount > 0) {
      setReflectionSuggestion(null);
      return;
    }
    if (completedTaskCount === 0) return;

    let cancelled = false;
    getReflectionRecommendation()
      .then((payload) => {
        if (cancelled || !payload?.sessionId || !payload?.recommendation) return;
        if (payload.recommendation.shouldSuggest !== true) {
          setReflectionSuggestion(null);
          return;
        }
        if (window.localStorage.getItem(reflectionDismissKey(payload.sessionId)) === '1') {
          setReflectionSuggestion(null);
          return;
        }

        setReflectionSuggestion({
          sessionId: payload.sessionId,
          summary: payload.recommendation.summary,
          sessionLabel: payload.recommendation.sessionLabel,
          totalInterventions: payload.report?.totalInterventions ?? 0,
          totalFindings: payload.recommendation.totalFindings ?? 0,
        });
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [activeTaskCount, agentsHydrated, completedTaskCount]);

  function dismissReflectionSuggestion() {
    if (!reflectionSuggestion) return;
    window.localStorage.setItem(reflectionDismissKey(reflectionSuggestion.sessionId), '1');
    setReflectionSuggestion(null);
  }

  function triggerReflection() {
    if (!reflectionSuggestion) return;
    const sent = send({ type: 'reflect' });
    if (!sent) {
      handleAlert('', 'Reflection task was not created because the connection is down.', 'error');
      return;
    }
    window.localStorage.setItem(reflectionDismissKey(reflectionSuggestion.sessionId), '1');
    setReflectionSuggestion(null);
  }

  const pendingDestructiveTaskIdSet = useMemo(() => {
    const ids = new Set<string>();
    for (const action of pendingDestructiveActions) {
      for (const taskId of action.taskIds) ids.add(taskId);
    }
    return ids;
  }, [pendingDestructiveActions]);

  useEffect(() => {
    if (selectedAgent?.taskId && pendingDestructiveTaskIdSet.has(selectedAgent.taskId)) {
      selectAgent(null);
    }
  }, [pendingDestructiveTaskIdSet, selectAgent, selectedAgent?.taskId]);

  // Clear-completed counts must match the server-side sweep scope. The
  // all-projects panel omits projectId and sweeps globally; project panels pass
  // projectId and sweep only tasks in that project.
  const clearCompletedScopeAgents = selectedProject
    ? agents.filter((a) => a.projectId === selectedProject)
    : agents;
  // A playbook chain's live tip holds the chain's state until its next
  // iteration exists; the server refuses to delete it, so never offer it here.
  const clearCompletedFinishedAgents = clearCompletedScopeAgents.filter((a) =>
    a.taskId
    && !pendingDestructiveTaskIdSet.has(a.taskId)
    && (a.taskStatus === 'completed' || a.taskStatus === 'cancelled')
    && !isLiveChainTip(a, agents)
  );
  const clearCompletedTerminatedAgents = clearCompletedScopeAgents.filter((a) =>
    a.taskId
    && !pendingDestructiveTaskIdSet.has(a.taskId)
    && a.taskStatus === 'terminated'
    && !isLiveChainTip(a, agents)
  );
  const clearCompletedFinishedCount = clearCompletedFinishedAgents.length;
  const clearCompletedTerminatedCount = clearCompletedTerminatedAgents.length;

  // Active (non-terminal) task IDs in the current scope, deduped by task so a
  // multi-session task aborts once. Feeds the control-room "Abort all" action
  // (issue #1325): one batch request cancels these and interrupts their live
  // sessions, instead of prompting each agent to abort.
  const abortActiveTaskIds = useMemo(
    () => computeAbortActiveTaskIds(clearCompletedScopeAgents, pendingDestructiveTaskIdSet),
    [clearCompletedScopeAgents, pendingDestructiveTaskIdSet],
  );

  const findingsPanel = (
    <FindingsPanel
      findings={findings}
      healthy={healthy}
      pending={pending}
      completed={completed}
      snoozed={snoozed}
      selectedAgentId={selectedAgentId}
      selectedTaskId={selectedTaskId}
      send={send}
      clearCompletedFinishedCount={clearCompletedFinishedCount}
      clearCompletedTerminatedCount={clearCompletedTerminatedCount}
      clearCompletedFinishedTaskIds={clearCompletedFinishedAgents.map((agent) => agent.taskId!)}
      clearCompletedTerminatedTaskIds={clearCompletedTerminatedAgents.map((agent) => agent.taskId!)}
      clearCompletedProjectId={selectedProject ?? undefined}
      abortActiveTaskIds={abortActiveTaskIds}
      pendingDeletionTaskIds={pendingDestructiveTaskIdSet}
      onQueueDeleteTask={queueDeleteTask}
      onQueueClearCompleted={queueClearCompleted}
      onSchedulePlaybook={(prefill) => {
        setSchedulePrefill(prefill);
        openModal('schedules');
      }}
      shortcutBindings={shortcutBindings}
      onLaunch={() => openBlankLaunch('findings_empty')}
      expandCompletedNonce={expandCompletedNonce}
      consumedExpandNonceRef={consumedExpandNonceRef}
      expandHealthyNonce={expandHealthyNonce}
      consumedExpandHealthyNonceRef={consumedExpandHealthyNonceRef}
      totalTasks={filteredAgents.length}
      oldestFindingWaitStartedAt={oldestFindingWait}
      onSelectOldestFinding={oldestWaitingFinding ? selectOldestWaitingFinding : undefined}
      notice={reflectionSuggestion && (
        <ReflectionPrompt
          suggestion={reflectionSuggestion}
          onReflect={triggerReflection}
          onDismiss={dismissReflectionSuggestion}
        />
      )}
    />
  );

  const detailPanel = (
    <DetailPanel
      agent={selectedAgent}
      send={send}
      sendComposerDraft={send}
      onLaunch={() => openBlankLaunch('empty_panel')}
      onLaunchSample={openLaunchWithSample}
      onLaunchPlaybooks={(playbookId) => openLaunchFromPalette('playbooks', 'overview_recent_playbook', playbookId)}
      onOpenSchedules={() => openModal('schedules')}
      onOpenAccountSettings={openSettingsAtAccounts}
      onCheckSetup={() => setShowOperations(true)}
      onOpenCostComparison={() => openModal('costComparison')}
      onExpandCompleted={expandCompletedRail}
      onExpandHealthy={expandHealthyRail}
      onRequestComplete={() => {
        if (!selectedAgent?.taskId) return;
        openCompleteConfirmation({
          taskId: selectedAgent.taskId,
          agentId: selectedAgent.agentId,
          label: selectedAgent.taskName ?? selectedAgent.agentId,
          method: 'button',
        });
      }}
      detailPaneMode={detailPaneMode}
      wideDetailActive={wideDetailActive}
      terminalFocusMode={terminalFocusActive}
      shortcutBindings={shortcutBindings}
      // #2754: nonce bumped by the palette "Share this task" action; opens the
      // per-task share modal for the selected task.
      shareRequestNonce={shareTaskRequest}
      // Overview data for the no-selection state (F8) — the rail's own bucket
      // classification, so "Waiting on you" and the counts match the rail.
      overview={{ waiting: findings, running: healthy, completed }}
    />
  );

  const openSettingsAtMaxActiveTasks = () => {
    setSettingsFocus('maxActiveTasks');
    openModal('settings');
  };
  const openSettingsAtQuotaHeadroom = () => {
    setSettingsFocus('quotaHeadroomThreshold');
    openModal('settings');
  };
  // Spend and quota (#3561 slice 5b): one poll, two homes. The navigation
  // footer shows them at rest; the System detail's Usage section keeps them
  // reachable wherever the navigation is not shown.
  const renderUsage = (placement: 'nav' | 'system') => (
    <UsageSummary
      placement={placement}
      cost24h={cost24h}
      completedLast24h={completedLast24h}
      launchedLast24h={launchedLast24h}
      onOpenCostComparison={() => openModal('costComparison')}
      onOpenDiagnostics={openOutcomeScoreboard}
      onExpandCompleted={expandCompletedRail}
      onOpenQuotaSettings={openSettingsAtQuotaHeadroom}
      onOpenAccountSettings={openSettingsAtAccounts}
    />
  );
  const projectSidebar = !terminalFocusActive && (
    <ProjectSidebar
      onManage={() => openModal('projectSidebarManager')}
      onAdjustCap={openSettingsAtMaxActiveTasks}
      labelled={false}
      footer={renderUsage('nav')}
      queues={{
        needsYou: needsYou.total,
        working: healthy.length,
        finished: finishedListCount,
        onNeedsYou: jumpToNeedsYou,
        onWorking: expandHealthyRail,
        onFinished: expandCompletedRail,
        onScheduled: () => openModal('schedules'),
      }}
    />
  );

  const enabledScheduleCount = useMemo(
    () => schedules.filter((schedule) => schedule.enabled).length,
    [schedules],
  );
  const pausedSchedulesCount = pausedSchedules?.schedulesPausedByFailure?.length ?? 0;

  const projectDetailDrawer = !terminalFocusActive && (
    selectedProjectSummary ? (
      <ProjectDetailDrawer
        key={selectedProjectSummary.project}
        project={selectedProjectSummary}
        onClose={() => selectProject(null)}
        send={send}
        onOpenWorkspace={workspaceEnabled ? () => {
          openModal('workspace');
        } : undefined}
        onLaunchManual={handleLaunchManualTask}
        onRunPlaybook={handleRunPlaybook}
        onSelectTask={selectRecentTask}
        selectableTaskIds={liveTaskIds}
        compact={isMobileViewport}
      />
    ) : activeRoute === 'tasks' ? (
      <FleetOverviewDrawer
        projectSummaries={projectSummaries}
        agents={agents}
        schedulesCount={schedules.length}
        enabledSchedulesCount={enabledScheduleCount}
        pausedSchedulesCount={pausedSchedulesCount}
        needsYouCount={needsYou.total}
        findingsCount={findings.length}
        maxActiveTasks={maxActiveTasks}
        onLaunchManual={() => openLaunchFromPalette('manual', 'fleet_drawer_manual')}
        onRunPlaybook={() => openLaunchFromPalette('playbooks', 'fleet_drawer_playbook')}
        onOpenSchedules={() => setActiveRoute('schedules')}
        onOpenInbox={() => setActiveRoute('inbox')}
        onOpenSettings={() => { setSettingsFocus(undefined); openModal('settings'); }}
        onSelectTask={selectRecentTask}
        selectableTaskIds={liveTaskIds}
        compact={isMobileViewport}
      />
    ) : null
  );

  // Command-palette action registry — the single home for the actions that used
  // to be their own top-bar icons. Diagnostics + Coordinator findings stay as
  // quick icons too (they carry glanceable alert/badge state), so the palette is
  // a superset, not a replacement.
  const allCommandActions: CommandAction[] = [
    // #2754: per-task share, mirroring the DetailPanel header "Share this task"
    // button. Present only when a task is selected (bumps a nonce DetailPanel
    // watches); the instance-wide "Share read-only view" below is separate.
    // Gate on selectedAgent?.taskId — the exact condition under which the modal
    // can open — not the store's selectedTaskId, so the action's presence and
    // its effect never diverge in a transient window where the agent is
    // momentarily unresolved.
    ...(selectedAgent?.taskId
      ? [{
          id: 'share-task',
          label: 'Share this task',
          section: 'task' as const,
          keywords: ['share', 'task', 'link', 'invite', 'collaborate', 'guest'],
          run: () => setShareTaskRequest((n) => n + 1),
        }]
      : []),
    // Lucy (issue #4363). Owner only (READ_ONLY_HIDDEN_COMMANDS): her answers draw on every task.
    { id: 'lucy-open', label: 'Open Lucy', section: 'lucy', keywords: ['ask', 'assistant', 'chat', 'focus'], run: () => askLucyWithContext({}) },
    { id: 'lucy-desk', label: 'Open Lucy\u2019s Desk', section: 'lucy', ...(shortcutBindings.lucy_room_toggle ? { shortcut: formatShortcutBinding(shortcutBindings.lucy_room_toggle) } : {}), keywords: ['room', 'full window', 'decisions', 'fleet'], run: () => { updateAvatarPanelPrefs({ enabled: true, minimized: false }); setAvatarRoom(true); } },
    { id: 'lucy-brief', label: 'Brief me', section: 'lucy', keywords: ['summary', 'status', 'what needs me', 'ask lucy'], run: () => askLucyWithContext({ prompt: 'Brief me', autoSend: true }) },
    { id: 'diagnostics', label: 'Diagnostics', section: 'view', keywords: ['operations', 'health', 'circuit breaker'], run: toggleOperations },
    // The way back to the default navigation width that does not depend on
    // reaching the divider itself (double-clicking the divider does the same).
    { id: 'reset-nav-width', label: 'Reset navigation width', section: 'view', keywords: ['sidebar', 'left panel', 'projects', 'queues', 'resize', 'default'], run: resetNavWidth },
    // Operators type "scoreboard" or "outcome" expecting a jump. Diagnostics
    // keywords don't include those, so this dedicated global action reuses the
    // Diagnostics open path instead of adding a panel (issue #3281).
    { id: 'outcome-scoreboard', label: 'Outcome Scoreboard', section: 'view', keywords: ['scoreboard', 'outcome'], run: openOutcomeScoreboard },
    { id: 'coordinator-findings', label: 'Coordinator findings', section: 'view', keywords: ['chain', 'blocked', 'prior'], run: () => {
      setCoordinatorExplicitlyOpened(true);
      setShowCoordinatorFindings((value) => !value);
    } },
    { id: 'oss', label: 'OSS contribution productivity', section: 'view', keywords: ['open source', 'contributions'], run: openOssTab },
    { id: 'launch', label: 'Launch task', section: 'tools', keywords: ['spawn', 'new task'], run: () => {
      openLaunchFromPalette('manual', 'command_palette');
    } },
    { id: 'playbooks', label: 'Browse playbooks', section: 'tools', keywords: ['playbook', 'spawn', 'new task'], run: () => {
      openLaunchFromPalette('playbooks', 'command_palette_playbooks');
    } },
    ...(wideDetailActive
      ? [{
          id: 'terminal-focus',
          label: 'Terminal focus',
          section: 'tools' as const,
          shortcut: formatShortcutBinding(shortcutBindings.toggle_terminal_focus),
          keywords: ['terminal', 'focus', 'fullscreen'],
          run: () => {
            track({ type: 'shortcut_used', key: 'CommandPalette Terminal Focus', action: 'toggle_terminal_focus', context: 'click' });
            toggleTerminalFocusMode();
          },
        }]
      : []),
    { id: 'schedules', label: 'Schedules', section: 'tools', keywords: ['cron', 'routine', 'recurring'], run: () => openModal('schedules') },
    ...(workspaceEnabled && projectSummaries.length > 0
      ? [{ id: 'sweep', label: 'Sweep merged worktrees', section: 'tools' as const, keywords: ['worktree', 'cleanup', 'git', 'squash'], run: () => openModal('sweepConfirm') }]
      : []),
    { id: 'cost', label: 'Cost comparison', section: 'tools', keywords: ['claude', 'codex', 'price', 'spend'], run: () => openModal('costComparison') },
    { id: 'plugins', label: 'Manage plugins & skills', section: 'tools', keywords: ['plugin', 'skill', 'toolkit', 'marketplace', 'update'], run: () => openModal('pluginManager') },
    { id: 'open-artifacts', label: 'Open Artifacts setup wizard', section: 'tools', keywords: ['open artifacts', 'artifact', 'slides', 'design', 'whiteboard', 'docs', 'install', 'wizard'], run: () => openModal('openArtifactsWizard') },
    {
      id: 'dnd',
      // Label reflects what the toggle will do (it flips the manual layer), so
      // it reads "Turn off" only when manual DND is active and "Turn on"
      // otherwise — including during scheduled quiet hours. See toggleDnd.
      label: dnd.source === 'manual' ? 'Turn off Do Not Disturb' : 'Turn on Do Not Disturb',
      section: 'session',
      keywords: ['dnd', 'focus', 'mute', 'quiet', 'silence', 'disturb', 'notifications'],
      run: () => dnd.toggle(),
    },
    { id: 'bug-report', label: 'Bug report', section: 'session', keywords: ['feedback', 'issue', 'report'], run: () => openModal('bugReport') },
    { id: 'share-viewer', label: 'Share read-only view', section: 'session', keywords: ['viewer', 'share', 'read-only', 'guest', 'link'], run: () => openModal('shareViewer') },
    { id: 'settings', label: 'Settings', section: 'session', keywords: ['preferences', 'config', 'options'], run: () => { setSettingsFocus(undefined); openModal('settings'); } },
    // #3407: the palette's second door to the Achievements panel, beside the
    // status-bar trophy — not a replacement for it. toggleAchievementsPanel is
    // pure client state (no WS mutation), so it stays visible to read-only
    // viewers and is intentionally absent from READ_ONLY_HIDDEN_COMMANDS.
    { id: 'achievements', label: 'Achievements', section: 'session', shortcut: formatShortcutBinding(shortcutBindings.toggle_achievements), keywords: ['trophy', 'badge', 'unlock', 'awards'], run: () => toggleAchievementsPanel() },
    { id: 'tour', label: 'Take the tour', section: 'session', keywords: ['onboarding', 'walkthrough', 'product tour'], run: () => openOnboardingTour() },
    { id: 'shortcuts', label: 'Help & shortcuts', section: 'session', shortcut: formatShortcutBinding(shortcutBindings.toggle_shortcuts_help), keywords: ['help', 'keys', 'keyboard'], run: () => openModal('shortcuts') },
  ];
  const commandActions = allCommandActions.filter((action) =>
    // #811: a read-only viewer cannot run owner-only / mutating commands (the
    // server would 403 / drop them); drop them from the palette so they are not
    // active controls. View-only commands (diagnostics, findings, help, …) stay.
    !isViewer || !READ_ONLY_HIDDEN_COMMANDS.has(action.id),
  );
  const commandTasks: CommandTaskItem[] = [];
  const seenCommandTaskIds = new Set<string>();
  for (const a of agents) {
    if (!a.taskId || seenCommandTaskIds.has(a.taskId)) continue;
    seenCommandTaskIds.add(a.taskId);
    const totalTokens = a.tokenUsage
      ? a.tokenUsage.inputTokens + a.tokenUsage.outputTokens
      : 0;
    const tokenSummary = a.tokenUsage
      ? `${totalTokens >= 1000 ? `${(totalTokens / 1000).toFixed(1)}k` : String(totalTokens)} tok`
      : undefined;
    commandTasks.push({
      taskId: a.taskId,
      agentId: a.agentId,
      label: a.taskName ?? a.agentId,
      status: a.taskStatus,
      projectLabel: a.projectId,
      cwd: a.cwd,
      branch: a.gitBranch ?? undefined,
      costUsd: a.tokenUsage?.costUsd,
      tokenSummary,
      anomalySummary: a.anomaly?.explanation,
    });
  }
  const commandFindings: CommandFindingItem[] = commandPaletteFindings.map((agent) => ({
    agentId: agent.agentId,
    taskId: agent.taskId,
    label: agent.taskName ?? agent.agentId,
    severity: agent.anomaly?.severity ?? agent.effectiveAttentionSeverity ?? 'info',
    type: findingTypeLabel(agent),
    projectLabel: agent.projectId,
    explanation: agent.anomaly?.explanation,
  }));
  const commandProjects: CommandProjectItem[] = projectSummaries.map((project) => ({
    projectId: project.project,
    label: project.displayName,
    activeAgents: project.activeAgents,
    findingCount: project.findingCount,
    keywords: [
      project.localPath ?? '',
      project.notes ?? '',
      ...(project.recentTasks.map((task) => task.name ?? task.taskId)),
    ].filter((keyword) => keyword.length > 0),
  }));
  const commandPrs: CommandPrItem[] = [];
  const prTaskIdById = new Map<string, string>();
  const seenPrKeys = new Set<string>();
  for (const [taskId, taskGh] of Object.entries(githubState ?? {})) {
    for (const pr of taskGh?.prs ?? []) {
      const repoLabel = `${pr.ref.owner}/${pr.ref.repo}`;
      const id = `${repoLabel}#${pr.ref.number}`;
      if (seenPrKeys.has(id)) continue;
      seenPrKeys.add(id);
      prTaskIdById.set(id, taskId);
      const prState: CommandPrItem['state'] = pr.status === 'merged'
        ? 'merged'
        : pr.status === 'closed'
          ? 'closed'
          : pr.mergeable === 'CONFLICTING'
            ? 'conflict'
            : pr.checks.some((c) => c.conclusion === 'failure' || c.conclusion === 'timed_out')
              ? 'failing'
              : pr.reviewDecision === 'review_required'
                ? 'reviewing'
                : 'open';
      const failingChecks = pr.checks.filter((c) => c.conclusion === 'failure' || c.conclusion === 'timed_out').length;
      const checksSummary = pr.checks.length > 0
        ? failingChecks > 0
          ? `${failingChecks}/${pr.checks.length} failing`
          : `${pr.checks.length}/${pr.checks.length} ok`
        : undefined;
      commandPrs.push({
        id,
        number: pr.ref.number,
        title: pr.title ?? `PR #${pr.ref.number}`,
        repoLabel,
        state: prState,
        url: pr.ref.url,
        branch: pr.branch,
        mergeable: pr.mergeable,
        reviewDecision: pr.reviewDecision ?? undefined,
        checksSummary,
      });
    }
  }
  const commandPlaybooks: CommandPlaybookItem[] = playbooks.map((pb) => ({
    id: pb.id,
    sourceCwd: pb.sourceCwd,
    label: pb.name,
    description: pb.description,
    tags: pb.tags,
    scope: pb.scope,
    model: pb.model,
    parameterCount: pb.parameters.length,
    checklistCount: pb.checklist.length,
    cwd: pb.cwd,
  }));
  const routeLabel = activeRoute === 'inbox'
    ? 'Inbox'
    : activeRoute === 'schedules'
      ? 'Schedules'
      : activeRoute === 'insights'
        ? 'Insights'
        : activeRoute === 'system'
          ? 'System'
          : activeRoute === 'verify'
            ? 'Tasks · Unverified Receipts'
            : activeRoute === 'prs'
              ? 'Tasks · Fleet PR Queue'
              : activeRoute === 'finished'
                ? 'Tasks · Finished'
                : 'Tasks';
  const finishedViewAgents = useMemo(
    () => mergeCompletedHistory(completed, scopeArchivedAgents(archivedAgents, selectedProject)),
    [archivedAgents, completed, selectedProject],
  );
  const fleetPrEntries: FleetPrQueueEntry[] = useMemo(() => {
    const entries: FleetPrQueueEntry[] = [];
    for (const [taskId, taskGh] of Object.entries(githubState ?? {})) {
      const owner = agents.find((a) => a.taskId === taskId) ?? finishedViewAgents.find((a) => a.taskId === taskId);
      for (const pr of taskGh?.prs ?? []) {
        entries.push({
          pr,
          taskId,
          agentId: owner?.agentId,
          taskBranch: owner?.gitBranch ?? null,
          taskCreatedAt: owner?.startedAt ?? null,
          excerpt: owner?.taskName ?? pr.title,
        });
      }
    }
    return entries;
  }, [agents, finishedViewAgents, githubState]);
  const quickLaunchRepos: QuickLaunchRepoOption[] = useMemo(() => {
    const options = projectSummaries
      .filter((p) => Boolean(p.localPath))
      .map((p) => ({
        id: p.localPath!,
        label: p.displayName,
        liveCount: p.activeAgents,
      }));
    if (options.length === 0 && serverCwd) {
      options.push({ id: serverCwd, label: serverCwd, liveCount: agents.length });
    }
    return options;
  }, [agents.length, projectSummaries, serverCwd]);
  const handleQuickLaunchSubmit = useCallback((submission: QuickLaunchSubmission): boolean => {
    const count = Math.max(1, submission.batchCount);
    const cwd = submission.repoId.trim() || selectedProjectSummary?.localPath || agents[0]?.cwd || serverCwd || '';
    if (!cwd) {
      handleAlert('', 'Choose a repository directory before launching.', 'error');
      return false;
    }
    let anySent = false;
    for (let i = 0; i < count; i += 1) {
      const sent = send({
        type: 'launch',
        cwd,
        prompt: submission.goal,
        ...(submission.completionCriteria.trim() ? { criteria: submission.completionCriteria.trim() } : {}),
        ...(submission.agentType ? { agentType: submission.agentType as AgentSelection } : {}),
        ...(submission.model ? { model: submission.model } : {}),
        ...(submission.effort ? { effort: submission.effort } : {}),
        ...(submission.newWorktree ? { newWorktree: true } : {}),
        ...(submission.hardCapUsd !== null && submission.hardCapUsd > 0 ? { hardCapUsd: submission.hardCapUsd } : {}),
        ...(submission.disableDedup ? { disableDedup: true } : {}),
        ...(submission.metadataIntent ? { metadataIntent: submission.metadataIntent } : {}),
      });
      if (sent !== false) anySent = true;
    }
    if (!anySent) {
      handleAlert('', 'Launch failed — dashboard is disconnected.', 'error');
      return false;
    }
    track({ type: 'launch_submitted', method: 'quick_launch_drawer' });
    return true;
  }, [agents, handleAlert, selectedProjectSummary?.localPath, send, serverCwd]);
  // Wire real /api/anomaly-stats telemetry into worst-of health arbitration (I-06).
  const anomalyTelemetry = useAnomalyTelemetry(30_000, true);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    void useGuardedEventsStore.getState().hydrateFromServer();
    void hydrateDetectorQuarantine();
    void useRuntimeBreakerStore.getState().hydrateFromServer();
  }, []);
  const detectorFireRateHigh = anomalyTelemetry.detectorFireRateHigh;
  const freshCpuPercent = !resourceStale
    ? resourceStatus?.host.cpuUsagePercent ?? (!vitalsStale ? fleetVitals?.machine.cpuUsagePercent ?? null : null)
    : (!vitalsStale ? fleetVitals?.machine.cpuUsagePercent ?? null : null);
  const freshVramPercent = !vitalsStale ? fleetVitals?.machine.gpu?.memoryUsedPercent ?? null : null;
  const watchdogPressure = Boolean(resourceWatchdog?.enabled === false && resourceWatchdog.pressureWhileDisabled);
  const unpricedLiveAgents = useMemo(() => countUnpricedLiveAgents(agents), [agents]);
  const footerQuotaSummary = useMemo(() => {
    if (quotaStatus?.sevenDay && Number.isFinite(quotaStatus.sevenDay.utilization)) {
      const pct = Math.round(Math.max(0, Math.min(100, quotaStatus.sevenDay.utilization)));
      const reset = formatResetTime(quotaStatus.sevenDay.resetsAt);
      return `7d Claude quota: ${pct}% \u00B7 ${reset} left`;
    }
    if (quotaStatus?.fiveHour && Number.isFinite(quotaStatus.fiveHour.utilization)) {
      const pct = Math.round(Math.max(0, Math.min(100, quotaStatus.fiveHour.utilization)));
      const reset = formatResetTime(quotaStatus.fiveHour.resetsAt);
      return `5h Claude quota: ${pct}% \u00B7 ${reset} left`;
    }
    return undefined;
  }, [quotaStatus]);
  const handleLaunchPlaybookInDrawer = useCallback((playbook: Playbook) => {
    setQuickLaunchPrefill({
      repoId: playbook.cwd || playbook.sourceCwd || undefined,
      completionCriteria: playbook.checklist.join('\n'),
      agentType: undefined,
      model: playbook.model,
      hardCapUsd: playbook.effectiveLoop?.costCapUsd ?? playbook.loop?.costCapUsd ?? null,
    });
    if (isLegacyLaunchDialogEnabled()) {
      setLaunchInitialTab('playbooks');
      setLaunchPlaybookId(playbook.id);
      setLaunchProjectCwd(playbook.cwd || playbook.sourceCwd || null);
      track({ type: 'launch_dialog_opened', method: 'playbook_drawer_legacy_flag' });
      openModal('launch');
      return;
    }
    openModal('quickLaunch');
  }, [openModal]);
  const handleSelectRoute = useCallback((route: AppRoute) => {
    if (route === 'system') {
      // Direct route navigation resets stale deep-link Audit Log filters.
      setSystemAuditSource(undefined);
      setSystemAuditRef(null);
    }
    setActiveRoute(route);
    if (route === 'finished') {
      setMobileTab('findings');
    }
  }, []);
  const primaryRail = !terminalFocusActive && (
    <PrimaryRail
      activeRoute={activeRoute}
      onSelectRoute={handleSelectRoute}
      onOpenSettings={() => { setSettingsFocus(undefined); openModal('settings'); }}
      inboxCount={visibleInboxReconciliation.totalCount}
      inboxBreakdown={visibleInboxReconciliation}
      tasksCount={healthy.length}
      compact={isMobileViewport}
    />
  );
  const routeContent = activeRoute === 'finished' ? (
    <FinishedView
      agents={finishedViewAgents}
      githubState={githubState}
      verifiedTaskIds={verifiedTaskIds}
      waivedTaskIds={waivedTaskIds}
      selectedTaskId={selectedTaskId}
      selectedAgentId={selectedAgentId}
      pendingDeletionTaskIds={pendingDestructiveTaskIdSet}
      liveTaskIds={liveTaskIds}
      onOpenTask={(agent) => {
        selectAgent(agent.agentId, agent.taskId);
        setActiveRoute('tasks');
      }}
      onReopenTask={(taskId) => send({ type: 'reopenTask', taskId })}
      onRetryTask={(agent) => {
        void relaunchFromAgent(agent, setRelaunchTask);
      }}
      onOpenUnverifiedQueue={() => setActiveRoute('verify')}
      onRequestDeleteBatch={(taskIds) => {
        const liveIds = taskIds.filter((taskId) => liveTaskIds.has(taskId));
        if (liveIds.length === 0) return;
        queueClearCompleted({ includeTerminated: true, taskIds: liveIds, count: liveIds.length });
      }}
      onRequestDeleteSelected={(taskIds) => {
        const liveIds = taskIds.filter((taskId) => liveTaskIds.has(taskId));
        if (liveIds.length > 1) {
          queueClearCompleted({ includeTerminated: true, taskIds: liveIds, count: liveIds.length });
          return;
        }
        const taskId = liveIds[0];
        if (!taskId) return;
        const target = finishedViewAgents.find((a) => a.taskId === taskId);
        queueDeleteTask({ taskId, label: target?.taskName ?? taskId });
      }}
    />
  ) : activeRoute === 'verify' ? (
    <UnverifiedQueueView
      agents={finishedViewAgents}
      githubState={githubState}
      verifiedTaskIds={verifiedTaskIds}
      waivedTaskIds={waivedTaskIds}
      selectedTaskId={selectedTaskId}
      onVerify={(taskId) => markTaskVerified(taskId)}
      onWaive={(taskId) => markTaskWaived(taskId)}
      onRetry={(_taskId, _receipt, agent) => {
        void relaunchFromAgent(agent, setRelaunchTask);
      }}
      onOpenAuditLog={(ref) => openAuditLog(ref, 'policy')}
      onClose={() => setActiveRoute('finished')}
    />
  ) : activeRoute === 'prs' ? (
    <FleetPrQueue
      entries={fleetPrEntries}
      renderReceipt={(taskId, item) => {
        const match = agents.find((a) => a.taskId === taskId) ?? finishedViewAgents.find((a) => a.taskId === taskId);
        if (!match) return null;
        return (
          <CompletionReceiptSlot
            agent={match}
            githubState={githubState?.[taskId]}
            expectedPr={item.pr}
            onRetry={() => void relaunchFromAgent(match, setRelaunchTask)}
            onOpenAuditLog={(ref) => openAuditLog(ref, 'policy')}
          />
        );
      }}
      onInspectTask={(taskId, item) => {
        const match = agents.find((a) => a.taskId === taskId);
        if (match) {
          selectAgent(match.agentId, taskId);
          setActiveRoute('tasks');
        } else if (item.pr.ref.url && /^https?:\/\//i.test(item.pr.ref.url)) {
          window.open(item.pr.ref.url, '_blank', 'noopener,noreferrer');
        }
      }}
      onReplyTask={(agentId, taskId) => {
        if (agentId) {
          selectAgent(agentId, taskId);
          setActiveRoute('tasks');
        }
      }}
      onClose={() => setActiveRoute('tasks')}
    />
  ) : activeRoute === 'inbox' ? (
    <UnifiedInboxView
      agents={agents}
      asks={operatorAsks.asks}
      permissionCards={lucyPermission.cards}
      needsYou={needsYou}
      coordinator={coordinator}
      pausedSchedules={pausedSchedules}
      circuitBreakers={circuitBreakers}
      githubState={githubState}
      relayStatus={relayStatus}
      relayErrorDetail={relayErrorDetail}
      selectedProject={selectedProject}
      selectedProjectLabel={selectedProjectSummary?.displayName ?? selectedProject}
      onClearProjectScope={clearProjectFilter}
      connected={connected}
      attentionReasons={systemAttentionReasons}
      watchdogPressure={watchdogPressure}
      cpuPercent={freshCpuPercent}
      vramPercent={freshVramPercent}
      detectorFireRateHigh={detectorFireRateHigh}
      quietMode={quietMode}
      onToggleQuietMode={setQuietMode}
      onOpenLucyPolicy={() => { setSettingsFocus(undefined); openModal('settings'); }}
      onOpenAuditLog={(ref) => openAuditLog(ref, 'all')}
      onOpenSystem={() => handleSelectRoute('system')}
      onSecondaryItemAction={(item) => {
        if (item.secondaryActionLabel === 'Open PR') {
          openExternalHttpUrl(item.url);
        }
      }}
      onOpenItem={(item) => {
        if (item.source === 'relay') {
          setSettingsFocus('relayConnection');
          openModal('settings');
          return;
        }
        if (item.source === 'breaker') {
          handleSelectRoute('system');
          return;
        }
        if (item.source === 'schedule') {
          setActiveRoute('schedules');
          return;
        }
        if (item.source === 'pr') {
          if (item.primaryActionLabel === 'Open PR') {
            openExternalHttpUrl(item.url);
            return;
          }
          if (item.agentId && agents.some((a) => a.agentId === item.agentId)) {
            selectAgent(item.agentId, item.taskId);
            setActiveRoute('tasks');
            return;
          }
          if (item.taskId) {
            const match = agents.find((a) => a.taskId === item.taskId);
            if (match) {
              selectAgent(match.agentId, match.taskId);
              setActiveRoute('tasks');
              return;
            }
          }
          openExternalHttpUrl(item.url);
          return;
        }
        if (item.source === 'coordinator') {
          if (item.agentId && agents.some((a) => a.agentId === item.agentId)) {
            selectAgent(item.agentId, item.taskId);
          } else if (item.taskId) {
            const match = agents.find((a) => a.taskId === item.taskId);
            if (match) selectAgent(match.agentId, match.taskId);
          }
          if (terminalFocusMode) {
            setTerminalFocusMode(false);
          }
          setActiveRoute('tasks');
          setCoordinatorExplicitlyOpened(true);
          setShowCoordinatorFindings(true);
          return;
        }
        if (item.agentId && agents.some((a) => a.agentId === item.agentId)) {
          selectAgent(item.agentId, item.taskId);
          setActiveRoute('tasks');
          return;
        }
        if (item.taskId) {
          const match = agents.find((a) => a.taskId === item.taskId);
          if (match) {
            selectAgent(match.agentId, match.taskId);
            setActiveRoute('tasks');
            return;
          }
        }
        if (item.source === 'lucy') {
          setIgnoredInboxIds((prev) => {
            if (prev.has(item.id)) return prev;
            const next = new Set(prev);
            next.add(item.id);
            return next;
          });
        }
      }}
      canSnoozeItem={(item) => Boolean(item.agentId && agents.some((a) => a.agentId === item.agentId))}
      ignoredIds={ignoredInboxIds}
      onRestoreIgnored={() => setIgnoredInboxIds(new Set())}
      askSubmit={operatorAsks.submit}
      onAnswerAsk={answerOperatorAskWithStatus}
      onOpenAskTask={(taskId) => {
        const match = agents.find((a) => a.taskId === taskId);
        if (!match) return false;
        selectAgent(match.agentId, match.taskId);
        setActiveRoute('tasks');
        return true;
      }}
      onDismissItems={(items) => {
        const toIgnore: string[] = [];
        for (const item of items) {
          if (item.askId) {
            // System asks are non-declinable on the server; only task asks/opinions accept decline.
            if (!item.isSystem) {
              answerOperatorAskWithStatus(item.askId, { decline: true });
            }
            continue;
          }
          toIgnore.push(item.id);
        }
        if (toIgnore.length > 0) {
          setIgnoredInboxIds((prev) => {
            const next = new Set(prev);
            for (const id of toIgnore) next.add(id);
            return next;
          });
        }
      }}
      onSnoozeItems={(items, durationMs) => {
        for (const item of items) {
          if (item.agentId && agents.some((a) => a.agentId === item.agentId)) {
            send({ type: 'snooze', agentId: item.agentId, taskId: item.taskId ?? undefined, durationMs });
          }
        }
      }}
      onCommitClosePr={async ({ idempotencyKey, item }) => {
        if (!item.prRef) {
          throw new Error('This inbox item has no linked pull request.');
        }
        const res = await closeGitHubPr({
          owner: item.prRef.owner,
          repo: item.prRef.repo,
          number: item.prRef.number,
          idempotencyKey,
        });
        if (res.body?.event) {
          useGuardedEventsStore.getState().upsertServerEvent(res.body.event);
        }
        if (!res.ok || !res.body?.ok) {
          throw new Error(res.body?.error ?? `Failed to close PR #${item.prRef.number} (HTTP ${res.status})`);
        }
      }}
      onCommitGuardedAction={({ item, action }) => {
        if (action === 'cancel' && item.taskId && liveTaskIds.has(item.taskId)) {
          send({ type: 'cancelTask', taskId: item.taskId });
          return;
        }
        throw new Error(`Action "${action}" is not supported by the current server API.`);
      }}
    />
  ) : activeRoute === 'schedules' ? (
    <SchedulesRouteView
      schedules={schedules}
      autoFetchRollups
      playbooks={playbooks}
      checkoutMissingPlaybooks={playbooksCheckoutMissing}
      circuitBreakers={circuitBreakers}
      resourceStatus={resourceStatus}
      agents={agents}
      onOpenSchedules={() => openModal('schedules')}
      onOpenAuditLog={openAuditLog}
      onLaunchPlaybookInDrawer={handleLaunchPlaybookInDrawer}
      onRefreshSchedules={() => {
        void listSchedules()
          .then((res) => useKookrStore.getState().handleSchedules(res))
          .catch(() => {});
      }}
      hideHeaderPauseAll={false}
    />
  ) : activeRoute === 'insights' ? (
    <InsightsRouteView
      send={send}
      activeTab={insightsSubTab}
      onTabChange={(tab) => {
        if (tab === 'system') {
          syncInsightsTabQuery('insights');
          setActiveRoute('system');
        } else if (tab === 'audit') {
          syncInsightsTabQuery('insights');
          openAuditLog(undefined, 'all');
        } else if (tab === 'oss') {
          setInsightsSubTab('oss');
          setActiveRoute('insights');
          syncInsightsTabQuery('oss');
        } else {
          setInsightsSubTab('insights');
          setActiveRoute('insights');
          syncInsightsTabQuery('insights');
        }
      }}
      onBrowsePlaybooks={() => openLaunchFromPalette('playbooks', 'oss_empty_cta')}
      onOpenCostComparison={() => openModal('costComparison')}
      onOpenOutcomes={openDiagnostics}
      onInspectDetectorTrace={() => openDiagnostics()}
      anomalyStats={anomalyTelemetry.stats}
      liveAgents={agents}
      outcomeProjects={outcomeScoreboardProjects}
      outcomeLiveTaskIds={liveTaskIds}
      onOpenOutcomeTask={openOutcomeTask}
    />
  ) : activeRoute === 'system' ? (
    <SystemRouteView
      connected={connected}
      relayStatus={relayStatus}
      relayDetail={relayErrorDetail}
      detectorFireRateHigh={detectorFireRateHigh}
      detectorSummary={
        anomalyTelemetry.quarantine && anomalyTelemetry.quarantine.activeQuarantines.length > 0
          ? `${anomalyTelemetry.quarantine.activeQuarantines.length} shadowed (>20% fire rate)`
          : undefined
      }
      attentionReasons={systemAttentionReasons}
      anomalyStats={anomalyTelemetry.stats}
      send={send}
      auditSource={systemAuditSource}
      auditRef={systemAuditRef}
      onOpenAuditLog={openAuditLog}
      onOpenDiagnostics={openDiagnostics}
      onOpenSettings={() => { setSettingsFocus(undefined); openModal('settings'); }}
    />
  ) : null;
  const footerStatusBar = (
    <FooterStatusBar
      runningCount={healthy.length}
      completedLast24h={completedLast24h}
      launchedLast24h={launchedLast24h}
      cost24hUsd={cost24h?.costUsd ?? null}
      commitShort={buildInfo?.commitHash ?? buildInfo?.commitShort ?? null}
      quotaSummary={footerQuotaSummary}
      onExpandHealthy={() => { setActiveRoute('tasks'); expandHealthyRail(); }}
      onExpandCompleted={expandCompletedRail}
      onOpenCostComparison={() => openModal('costComparison')}
      onOpenDiagnostics={openOutcomeScoreboard}
    />
  );

  return (
    <div className={`app${isMobileViewport ? ' app-mobile' : ''}${isViewer ? ' app-read-only' : ''}`}>
      {/* The dashboard itself. While Lucy covers it (her room, or the full-width sheet of a narrow window) it is
          inert: Tab cannot reach a control nobody can see, Enter or Space cannot act on a task that is out of sight,
          and a screen reader does not read it. Everything App renders above her stays outside this wrapper and live:
          Diagnostics, App's own dialogs, the command palette, the toasts and her own dock. A dialog opened from inside
          a dashboard component is inside it, so the dashboard stays live while one is open (`dialogOverLucy`, #4166).
          `display: contents` keeps the wrapper out of the layout, so the `.app` flex column lays out its children as before. */}
      <div ref={dashboardRef} className="app-dashboard" data-testid="app-dashboard" style={{ display: 'contents' }} inert={dashboardInert}>
        <a href="#main-content" className="skip-link" data-testid="skip-to-content">
          Skip to content
        </a>
        <div className="app-banner-overlay" data-testid="app-banner-overlay">
          <ReadOnlyBanner />
          <SafeModeBanner />
          <DrainModeBanner />
          <ConnectionBanner initialGraceMs={1200} />
          <WisdomReviewBanner />
          <SweepProgress />
          <SweepReport send={send} />
        </div>
        <TopBar
          routeLabel={routeLabel}
          projectLabel={selectedProjectSummary?.displayName ?? null}
          findings={findings.length}
          currentIndex={currentFindingIndex}
          totalFindings={findings.length}
          onFocusQueue={() => {
            // Focus the finding the queue indicator names: the currently selected
            // finding if one is active, otherwise the first waiting finding.
            const target = queueFocusTarget(findings, selectedAgentId, Boolean(selectedAgent?.anomaly));
            if (target) {
              selectAgent(target.agentId, target.taskId);
              setActiveRoute('tasks');
            }
          }}
          compact={isMobileViewport}
          onLaunch={() => openBlankLaunch('button')}
          readOnly={isViewer}
          onCommandPalette={toggleCommandPaletteSafe}
          onOpenPluginManager={() => openModal('pluginManager')}
          scheduleHintActive={scheduleHintActive}
          onOperations={toggleOperations}
          operationsOpen={showOperations}
          onCoordinatorFindings={() => {
            setCoordinatorExplicitlyOpened(true);
            setShowCoordinatorFindings((value) => !value);
          }}
          coordinatorFindingsOpen={showCoordinatorFindings}
          detectorFireRateHigh={detectorFireRateHigh}
          relayStatus={relayStatus}
          quotaPill={
            <QuotaPill
              quotaStatus={quotaStatus}
              cost24hUsd={cost24h?.costUsd ?? null}
              unpricedAgyCount={unpricedLiveAgents.agyUnpriced}
              onOpenInsights={() => setActiveRoute('insights')}
            />
          }
          terminalFocusMode={terminalFocusMode}
          terminalFocusAvailable={wideDetailActive}
          terminalFocusTriggerRef={terminalFocusTriggerRef}
          onTerminalFocusToggle={() => {
            track({ type: 'shortcut_used', key: 'TopBar Terminal Focus', action: 'toggle_terminal_focus', context: 'click' });
            toggleTerminalFocusMode();
          }}
          shortcutBindings={shortcutBindings}
          usage={renderUsage('system')}
          onShowShortcuts={() => openModal('shortcuts')}
          onOpenCapacity={openSettingsAtMaxActiveTasks}
          onOpenLiveFriction={openLiveFrictionDiagnostics}
          onOpenDiagnostics={openDiagnostics}
          onOpenSchedules={() => openModal('schedules')}
        />
        {isMobileViewport ? (
          <>
            {activeRoute === 'tasks' && projectSidebar}
            {activeRoute === 'tasks' && (
              <div className="mobile-dashboard-tabs" data-testid="mobile-dashboard-tabs">
                <button
                  type="button"
                  data-testid="mobile-tab-findings"
                  className={`mobile-dashboard-tab${mobileTab === 'findings' ? ' active' : ''}`}
                  onClick={() => setMobileTab('findings')}
                >
                  Findings
                  <span className="mobile-dashboard-badge">{findings.length}</span>
                </button>
                <button
                  type="button"
                  data-testid="mobile-tab-task"
                  className={`mobile-dashboard-tab${mobileTab === 'task' ? ' active' : ''}`}
                  onClick={() => setMobileTab('task')}
                >
                  Task
                  {selectedAgent ? (
                    <span className="mobile-dashboard-badge">1</span>
                  ) : null}
                </button>
              </div>
            )}
            <main id="main-content" tabIndex={-1} className="main main-mobile">
              {activeRoute === 'tasks' ? (
                <>
                  {mobileTab === 'findings' && projectDetailDrawer}
                  {!terminalFocusActive && (
                    <CoordinatorFindingsPane
                      open={showCoordinatorFindings}
                      hideWhenEmpty={!coordinatorExplicitlyOpened}
                      onClose={() => setShowCoordinatorFindings(false)}
                    />
                  )}
                  {mobileTab === 'findings' ? findingsPanel : detailPanel}
                </>
              ) : routeContent}
            </main>
            {activeRoute === 'tasks' && mobileTab === 'findings' && (
              <div className="mobile-quick-actions" data-testid="mobile-quick-actions">
                <button
                  type="button"
                  className="mobile-action-btn"
                  data-testid="mobile-action-next-finding"
                  disabled={findings.length === 0}
                  onClick={() => {
                    track({ type: 'shortcut_used', key: 'Mobile Next Finding', action: 'next_bottleneck', context: 'touch' });
                    nextBottleneck();
                    setMobileTab('task');
                  }}
                >
                  Next finding
                </button>
                <button
                  type="button"
                  className="mobile-action-btn"
                  data-testid="mobile-action-prev-task"
                  disabled={filteredAgents.length === 0}
                  onClick={() => {
                    track({ type: 'shortcut_used', key: 'Mobile Prev Task', action: 'previous_task', context: 'touch' });
                    previousTask();
                    setMobileTab('task');
                  }}
                >
                  Prev task
                </button>
                <button
                  type="button"
                  className="mobile-action-btn"
                  data-testid="mobile-action-next-task"
                  disabled={filteredAgents.length === 0}
                  onClick={() => {
                    track({ type: 'shortcut_used', key: 'Mobile Next Task', action: 'next_task', context: 'touch' });
                    nextTask();
                    setMobileTab('task');
                  }}
                >
                  Next task
                </button>
              </div>
            )}
            {footerStatusBar}
            {primaryRail}
          </>
        ) : (
          <>
            <main
              id="main-content"
              tabIndex={-1}
              ref={mainRef}
              className={`main${isResizingSplit ? ' main-resizing' : ''}${isResizingNav ? ' main-resizing-nav' : ''}`}
              style={{
                ...(findingsWidth != null ? { '--findings-panel-width': `${findingsWidth}px` } : {}),
                ...(navWidth != null ? { '--nav-width': `${navWidth}px` } : {}),
              } as React.CSSProperties}
            >
              {primaryRail}
              {activeRoute === 'tasks' ? (
                <>
                  {projectSidebar}
                  {!terminalFocusActive && (
                    <NavResizer
                      width={navWidth ?? DEFAULT_NAV_WIDTH}
                      onResizeStateChange={setIsResizingNav}
                      onResize={setNavWidth}
                      onCommit={commitNavWidth}
                      onReset={resetNavWidth}
                    />
                  )}
                  {projectDetailDrawer}
                  {!terminalFocusActive && (
                    <CoordinatorFindingsPane
                      open={showCoordinatorFindings}
                      hideWhenEmpty={!coordinatorExplicitlyOpened}
                      onClose={() => setShowCoordinatorFindings(false)}
                    />
                  )}
                  {findingsPanel}
                  {!terminalFocusActive && selectedAgentShowsSplit && (
                    <FindingsResizer
                      containerRef={mainRef}
                      onResizeStateChange={setIsResizingSplit}
                      onResize={setFindingsWidth}
                      onCommit={commitFindingsWidth}
                    />
                  )}
                  {detailPanel}
                </>
              ) : (
                <div className="shell-content" style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
                  {routeContent}
                </div>
              )}
            </main>
            {footerStatusBar}
          </>
        )}
      </div>
      {/* Diagnostics is a dialog over the page: outside the dashboard wrapper, so it stays live while Lucy covers the page. */}
      {showOperations && (
        <div className="operations-popover-shell" ref={operationsPopoverRef}>
          <Suspense fallback={null}>
            <OperationsPanel
              send={send}
              expandLiveFriction={operationsFocus === 'live-friction'}
              onClose={closeOperations}
              onOpenAudioSettings={() => {
                closeOperations();
                window.location.hash = '#notifications';
                setSettingsFocus(undefined);
                openModal('settings');
              }}
              outcomeProjects={outcomeScoreboardProjects}
              outcomeLiveTaskIds={liveTaskIds}
              onOpenOutcomeTask={openOutcomeTask}
            />
          </Suspense>
        </div>
      )}
      <Toasts />
      <DestructiveUndoToasts
        actions={pendingDestructiveActions}
        onUndo={removePendingDestructiveAction}
        onPauseChange={pausePendingDestructiveAction}
        shortcutHint="Cmd+Z"
      />
      {debugTimelineEnabled && (
        <Suspense fallback={null}>
          <DebugTimelinePanel onExport={exportDebugTrace} />
        </Suspense>
      )}
      {avatarPanelEnabled && (
        <AvatarErrorBoundary retryKey={lucyOpenRequests}>
          <Suspense fallback={null}>
            <AvatarDock
              attentionCount={findings.length}
              needsYouCount={needsYou.total}
              permissionCount={needsYou.counts.permission}
              onAnswerAsk={answerOperatorAsk}
              onOpenTask={openAskingTask}
              onPermissionChoice={send}
              talkShortcut={shortcutBindings.lucy_talk_toggle}
              roomShortcut={shortcutBindings.lucy_room_toggle}
              shortcutsBlocked={showOperations || modalBlocksShortcuts}
              dialogOpen={showOperations || showCommandPalette || activeModal !== null || dialogOverLucy}
              dashboardDialogOpen={dashboardDialogOpen}
              findings={findings}
              running={healthy}
              completed={completed}
              selectedProject={selectedProject}
              {...(selectedProject ? { selectedProjectLabel: selectedProjectSummary?.displayName || selectedProject } : {})}
              onClearProjectFilter={clearProjectFilter}
            />
          </Suspense>
        </AvatarErrorBoundary>
      )}
      <PluginInstallBanner />
      <OpenArtifactsInstallBanner onOpenWizard={() => openModal('openArtifactsWizard')} />
      <WisdomReviewPanel send={send} />
      <AchievementToasts />
      <SentOverlay />
      {showCommandPalette && (
        <CommandPalette
          actions={commandActions}
          tasks={commandTasks}
          findings={commandFindings}
          projects={commandProjects}
          prs={commandPrs}
          playbooks={commandPlaybooks}
          onSelectTask={(agentId, taskId) => { selectAgent(agentId, taskId); setActiveRoute('tasks'); }}
          onSelectFinding={(agentId, taskId) => { selectAgent(agentId, taskId); setActiveRoute('tasks'); }}
          onSelectProject={(projectId) => { selectProject(projectId); setActiveRoute('tasks'); }}
          onSelectPr={(pr) => {
            const linkedTaskId = prTaskIdById.get(pr.id);
            if (linkedTaskId) {
              const match = agents.find((a) => a.taskId === linkedTaskId);
              if (match) { selectAgent(match.agentId, match.taskId); setActiveRoute('tasks'); return; }
            }
            if (pr.url && /^https?:\/\//i.test(pr.url)) window.open(pr.url, '_blank', 'noopener,noreferrer');
          }}
          onSelectPlaybook={(pb) => {
            const match = playbooks.find((entry) => entry.id === pb.id && (pb.sourceCwd === undefined || entry.sourceCwd === pb.sourceCwd));
            if (match) handleLaunchPlaybookInDrawer(match);
          }}
          onLaunchProject={handleLaunchProjectFromPalette}
          {...(isViewer ? {} : { onAskLucy: (text: string) => askLucyWithContext({ prompt: text, autoSend: true }) })}
          onClose={() => setShowCommandPalette(false)}
        />
      )}
      {activeModal === 'sweepConfirm' && (
        <ConfirmDialog
          title="Sweep merged worktrees"
          message={`Sweep merged and squash-merged worktrees across ${projectSummaries.length} project${projectSummaries.length !== 1 ? 's' : ''}?`}
          confirmLabel="Sweep"
          onConfirm={() => {
            // Same rule as SweepButton: no "running" state for a request that never left.
            if (send({ type: 'workspace:sweep' }) !== false) useKookrStore.getState().setSweepRunning(true);
            closeModal();
          }}
          onClose={closeModal}
        />
      )}
      {activeModal === 'shortcuts' && (
        <Suspense fallback={null}>
          <ShortcutsHelp
            bindings={shortcutBindings}
            onClose={closeModal}
            // Hidden from read-only viewers, matching the palette's
            // READ_ONLY_HIDDEN_COMMANDS gate for 'share-viewer'.
            onShareView={isViewer ? undefined : () => openModal('shareViewer')}
          />
        </Suspense>
      )}
      {showAchievements && (
        <Suspense fallback={null}>
          <AchievementsPanel onClose={toggleAchievementsPanel} send={send} shortcutBindings={shortcutBindings} />
        </Suspense>
      )}
      {activeModal === 'projectSidebarManager' && (
        <Suspense fallback={null}>
          <ProjectSidebarManager onClose={closeModal} />
        </Suspense>
      )}
      {activeModal === 'snooze' && selectedAgent && !isStartingAgent(selectedAgent) && (
        <SnoozeDialog
          agentId={selectedAgent.agentId}
          agentName={selectedAgent.taskName ?? selectedAgent.agentId}
          onSnooze={(durationMs) => {
            send({ type: 'snooze', agentId: selectedAgent.agentId, taskId: selectedAgent.taskId, durationMs });
            closeModal();
          }}
          onClose={closeModal}
        />
      )}
      {confirmAction === 'cancel' && selectedAgent?.taskId && (
        <ConfirmDialog
          title="Cancel Task"
          message={`Cancel "${selectedAgent.taskName ?? selectedAgent.agentId}"? The agent session will be terminated.`}
          confirmLabel="Cancel Task"
          confirmClass="btn-danger"
          onConfirm={() => {
            track({ type: 'task_cancelled', agentId: selectedAgent.agentId, method: 'shortcut' });
            send({ type: 'cancelTask', taskId: selectedAgent.taskId! });
            setConfirmAction(null);
          }}
          onClose={() => setConfirmAction(null)}
        />
      )}
      {confirmAction === 'complete' && pendingComplete && (
        <ConfirmDialog
          title="Complete Task"
          message={`Mark "${pendingComplete.label}" as complete?`}
          confirmLabel="Complete"
          suppressEnterToConfirm={completeFeedback !== undefined}
          footer={
            <CompleteDialogFooter
              feedback={completeFeedback}
              requestReflect={completeRequestReflect}
              cleanupWorktree={completeCleanupWorktree}
              cleanupVerdicts={cleanupVerdicts ?? undefined}
              cleanupInspectFailed={cleanupVerdictsError !== null}
              ralphActive={pendingCompleteRalphActive}
              cleanupRefreshing={cleanupVerdictsRefreshing}
              onRefreshCleanupVerdicts={() => requestCleanupInspect(pendingComplete.taskId, { refresh: true })}
              onChange={setCompleteFeedback}
              onRequestReflectChange={setCompleteRequestReflect}
              onCleanupWorktreeChange={setCompleteCleanupWorktree}
            />
          }
          onConfirm={() => {
            track({ type: 'task_completed', agentId: pendingComplete.agentId, method: pendingComplete.method });
            const cleanupOverride = resolveCleanupOverride({
              verdicts: cleanupVerdicts,
              inspectFailed: cleanupVerdictsError !== null,
              ralphActive: pendingCompleteRalphActive,
              touched: completeCleanupWorktreeTouched,
              savedDefault: cleanupWorktreeOnComplete,
              checkboxValue: completeCleanupWorktree,
            });
            const completionSent = send({
              type: 'completeTask',
              taskId: pendingComplete.taskId,
              ...(cleanupOverride === undefined ? {} : { cleanupWorktree: cleanupOverride }),
              ...(completeFeedback ? { feedback: completeFeedback } : {}),
              ...(completeFeedback ? { requestReflect: completeRequestReflect } : {}),
            });
            if (completionSent) {
              selectNextTaskAfterCompletion(pendingComplete.agentId, pendingComplete.taskId);
            }
            closeCompleteConfirmation();
          }}
          onClose={closeCompleteConfirmation}
        />
      )}
      {activeModal === 'quickLaunch' && (
        <Suspense fallback={null}>
          <QuickLaunchDrawer
            open
            onClose={() => { setQuickLaunchPrefill(null); closeModal(); }}
            onLaunch={handleQuickLaunchSubmit}
            onOpenFullDialog={() => { setQuickLaunchPrefill(null); openBlankLaunch('quick_launch_full'); }}
            send={send}
            playbooks={playbooks}
            projectContext={selectedProjectSummary ?? undefined}
            agents={agents}
            onOpenExisting={(task) => {
              if (task.agentId) {
                selectAgent(task.agentId, task.taskId ?? task.id ?? null);
              }
            }}
            repos={quickLaunchRepos}
            defaultRepoId={quickLaunchPrefill?.repoId ?? selectedProjectSummary?.localPath ?? quickLaunchRepos[0]?.id}
            defaultCompletionCriteria={quickLaunchPrefill?.completionCriteria}
            defaultModel={quickLaunchPrefill?.model}
            defaultHardCapUsd={quickLaunchPrefill?.hardCapUsd ?? undefined}
            bypassEnabled={Boolean(bypassAllPermissions)}
          />
        </Suspense>
      )}
      {activeModal === 'schedules' && (
        <Suspense fallback={null}>
          <SchedulesDialog
            onClose={() => { closeModal(); setSchedulePrefill(null); }}
            onOpenSchedulesRoute={() => {
              closeModal();
              setSchedulePrefill(null);
              handleSelectRoute('schedules');
            }}
            prefill={schedulePrefill ?? undefined}
            onCreated={(fromPrefill) => {
              if (!fromPrefill) return;
              // Close the dialog so the spotlighted command-palette trigger is
              // actually visible behind it, then show the discovery hint.
              closeModal();
              setSchedulePrefill(null);
              if (scheduledTasksHintShouldShow()) setScheduleHintActive(true);
            }}
          />
        </Suspense>
      )}
      {activeModal === 'costComparison' && (
        <Suspense fallback={null}>
          <CostComparisonPanel
            onClose={closeModal}
            liveTaskIds={liveTaskIds}
            onOpenTask={openCostComparisonTask}
          />
        </Suspense>
      )}
      {activeModal === 'pluginManager' && (
        <PluginManagerDialog
          isOpen
          onClose={closeModal}
          onOpenOpenArtifacts={() => openModal('openArtifactsWizard')}
          onRestartSession={(taskId) => {
            const agent = agents.find((a) => a.taskId === taskId);
            if (agent) {
              void relaunchFromAgent(agent, setRelaunchTask);
              closeModal();
            }
          }}
        />
      )}
      {activeModal === 'openArtifactsWizard' && (
        <OpenArtifactsWizardDialog isOpen onClose={closeModal} />
      )}
      {activeModal === 'settings' && (
        <Suspense fallback={null}>
          <SettingsDialog
            onClose={() => { closeModal(); setSettingsFocus(undefined); }}
            focusField={settingsFocus}
            onOpenPlugins={() => openModal('pluginManager')}
            onSettingsSaved={(settings) => {
              setShortcutOverrides(settings.shortcutBindings ?? {});
              setSpeakVerbositySnapshot(settings.speakVerbosity);
              setCleanupWorktreeOnComplete(settings.cleanupWorktreeOnComplete);
            }}
          />
        </Suspense>
      )}
      {activeModal === 'bugReport' && bugReportDraft && (
        <BugReportDialog
          bundle={bugReportDraft.bundle}
          serialized={bugReportDraft.serialized}
          note={bugReportNote}
          onNoteChange={setBugReportNote}
          onClose={() => {
            closeModal();
            setBugReportNote('');
          }}
        />
      )}
      {activeModal === 'shareViewer' && (
        <ShareViewerDialog
          onClose={closeModal}
          onOpenSharingSettings={() => {
            setSettingsFocus('relayConnection');
            openModal('settings');
          }}
        />
      )}
      {ossShowView && (
        <Suspense fallback={null}>
          <OssProductivityView
            onClose={closeOssView}
            onBrowsePlaybooks={() => {
              openLaunchFromPalette('playbooks', 'oss_empty_cta');
            }}
          />
        </Suspense>
      )}
      {activeModal === 'workspace' && selectedProject && (
        <Suspense fallback={null}>
          <ContributionWorkspace
            send={send}
            projectId={selectedProject}
            onClose={() => { closeModal(); clearWorkspaceView(); }}
          />
        </Suspense>
      )}
      <OnboardingTour
        onCheckSetup={openDiagnostics}
        onLaunchFirstTask={() => openLaunchFromPalette('manual', 'onboarding_tour')}
      />
      {scheduleHintActive && (
        <ScheduledTasksHint onHide={() => setScheduleHintActive(false)} />
      )}
      {activeModal === 'launch' && (
        <Suspense fallback={null}>
          <LaunchTaskDialog
            key={`launch-${launchDialogGeneration}-${launchInitialTab ?? 'manual'}`}
            send={send}
            onClose={handleCloseLaunch}
            defaultCwd={relaunchTask?.cwd}
            defaultPrompt={relaunchTask?.prompt}
            defaultCriteria={relaunchTask?.criteria}
            defaultAgentType={relaunchTask?.agentType}
            relaunchParentTaskId={relaunchTask?.sourceTaskId}
            relaunchPlaybookId={relaunchTask ? relaunchTask.playbookId : launchPlaybookId}
            relaunchParameterValues={relaunchTask?.playbookParameterValues}
            relaunchPlaybookSource={relaunchTask?.playbookSource}
            projectContext={launchProjectContext ?? undefined}
            projectCwd={launchProjectCwd ?? undefined}
            initialTab={launchInitialTab ?? undefined}
            seedPrompt={launchSeedPrompt}
            sttShortcutBinding={shortcutBindings.stt_toggle}
          />
        </Suspense>
      )}
    </div>
  );
}
