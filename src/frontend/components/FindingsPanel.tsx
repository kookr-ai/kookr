import React, { useState, useRef, useEffect, useMemo } from 'react';
import { useNeedsYou, waitingOnLucyItems, needsYouHint } from '../store/needs-you.js';
import { WaitingOnLucyRow } from './WaitingOnLucyRow.js';
import { useKookrStore } from '../store/useStore.js';
import type { AgentState, ClientMessage } from '../../shared/protocol.js';
import type { AnomalySeverity } from '../../shared/contracts/anomalies.js';
import { track } from '../telemetry.js';
import { anomalyTypeLabel, formatCompactDateTime } from '../presentation.js';
import {
  activeFindingTypeFilter,
  countFindingsByType,
  filterFindingsBySelectedTypes,
  presentFindingTypes,
  useFindingTypeFilter,
} from '../finding-type-filter.js';
import { filterFindingsByName, useFindingNameFilter } from '../finding-name-filter.js';
import { ReapWarningBanners } from './ReapWarningBanner.js';
import { ScheduleSection } from './ScheduleSection.js';
import { ShortcutKeys } from './ShortcutKeys.js';
import {
  detectShortcutPlatform,
  getDefaultShortcutBindings,
  type ShortcutBindingMap,
} from '../../shared/contracts/shortcut-bindings.js';
import type { SchedulePrefill } from './SchedulesDialog.js';
import { usePersistedCollapsed, useAutoExpandOnItemGain } from '../hooks/usePersistedCollapsed.js';
import { mergeCompletedHistory, scopeArchivedAgents } from '../completed-history.js';
import { LoadOlderHistoryControl } from './FindingsPanel/LoadOlderHistory.js';
import {
  HEALTHY_SECTION_COLLAPSED_KEY,
  PENDING_SECTION_COLLAPSED_KEY,
  SNOOZED_SECTION_COLLAPSED_KEY,
  COMPLETED_SECTION_COLLAPSED_KEY,
  isSelectedAgent,
  agentRowKey,
  buildFindingDisplayItems,
  groupHealthyAgents,
  type QueueDeleteTaskHandler,
  type QueueClearCompletedHandler,
} from './FindingsPanel/shared.js';
import { FindingCard } from './FindingsPanel/FindingCard.js';
import { RootCauseFindingGroup } from './FindingsPanel/RootCauseFindingGroup.js';
import { FindingGroup } from './FindingsPanel/FindingGroup.js';
import { HealthyRow } from './FindingsPanel/HealthyRow.js';
import { PlaybookGroup } from './FindingsPanel/PlaybookGroup.js';
import { PendingRow } from './FindingsPanel/PendingRow.js';
import { SnoozedRow } from './FindingsPanel/SnoozedRow.js';
import { CompletedRow } from './FindingsPanel/CompletedRow.js';
import { ClearCompletedButton } from './FindingsPanel/ClearCompletedButton.js';
import { RailActionsMenu } from './FindingsPanel/RailActionsMenu.js';
import { SnoozeAllButton } from './FindingsPanel/SnoozeAllButton.js';
import { ResumeAllButton } from './FindingsPanel/ResumeAllButton.js';
import { SectionToggleButton } from './FindingsPanel/SectionToggleButton.js';
import { OldestFindingWaitChip } from './OldestFindingWaitChip.js';

// Re-export the section-collapsed storage keys so existing importers
// (App.tsx, the collapsed/keyboard tests) keep resolving them from this module.
export {
  HEALTHY_SECTION_COLLAPSED_KEY,
  PENDING_SECTION_COLLAPSED_KEY,
  SNOOZED_SECTION_COLLAPSED_KEY,
  COMPLETED_SECTION_COLLAPSED_KEY,
} from './FindingsPanel/shared.js';

const FINDINGS_SECTION_COLLAPSED_KEYS = [
  HEALTHY_SECTION_COLLAPSED_KEY,
  PENDING_SECTION_COLLAPSED_KEY,
  SNOOZED_SECTION_COLLAPSED_KEY,
  COMPLETED_SECTION_COLLAPSED_KEY,
] as const;

/**
 * Severity display order, most-urgent first. Kept identical to the CLI's
 * `SEVERITIES` (`bin/kookr-status.js`) so the dashboard header and
 * `kookr status` break the attention queue down in the same order (#3088).
 */
const FINDINGS_SEVERITY_ORDER = ['critical', 'warning', 'info'] as const satisfies readonly AnomalySeverity[];

export interface FindingSeverityCount {
  severity: AnomalySeverity;
  count: number;
}

/**
 * Count active findings by anomaly severity, returning only the non-zero
 * severities in CLI order. Counts `anomaly.severity` (the same field the CLI
 * aggregates) so the two surfaces agree; findings without an anomaly are
 * skipped. Pure, so the header summary can be unit-tested in isolation.
 */
export function summarizeFindingSeverities(findings: readonly AgentState[]): FindingSeverityCount[] {
  const counts = new Map<AnomalySeverity, number>();
  for (const finding of findings) {
    const severity = finding.anomaly?.severity;
    if (severity) counts.set(severity, (counts.get(severity) ?? 0) + 1);
  }
  return FINDINGS_SEVERITY_ORDER
    .filter((severity) => (counts.get(severity) ?? 0) > 0)
    .map((severity) => ({ severity, count: counts.get(severity) ?? 0 }));
}

interface Props {
  findings: AgentState[];
  healthy: AgentState[];
  pending: AgentState[];
  completed: AgentState[];
  snoozed: AgentState[];
  selectedAgentId: string | null;
  selectedTaskId: string | null;
  send: (msg: ClientMessage) => void;
  /**
   * Counts used by the "Clear completed" confirm dialog. They must match the
   * server-side clear scope: all projects from the all-projects view, or the
   * selected project from a project panel.
   */
  clearCompletedFinishedCount: number;
  clearCompletedTerminatedCount: number;
  clearCompletedFinishedTaskIds?: string[];
  clearCompletedTerminatedTaskIds?: string[];
  clearCompletedProjectId?: string;
  /**
   * Task IDs of the active (non-terminal) tasks in the current scope, used by
   * the control-room "Abort all" action (issue #1325). One batch request
   * interrupts every live session and cancels these tasks — no per-agent prose.
   */
  abortActiveTaskIds?: string[];
  pendingDeletionTaskIds?: ReadonlySet<string>;
  onQueueDeleteTask?: QueueDeleteTaskHandler;
  onQueueClearCompleted?: QueueClearCompletedHandler;
  /**
   * Open the Schedules dialog pre-seeded to schedule a playbook-backed task.
   * Optional so non-App call sites (tests) can omit it; when absent the
   * per-row schedule button is simply not wired.
   */
  onSchedulePlaybook?: (prefill: SchedulePrefill) => void;
  /**
   * Open the launch modal from the cold empty rail (issue #2394). Optional so
   * non-App call sites (tests) can omit it; when absent the empty rail shows
   * only the muted copy, with no primary CTA.
   */
  onLaunch?: () => void;
  /**
   * Bindings used to render the quick-launch shortcut hint under the cold-start
   * CTA. Defaults to the platform defaults so the hint mirrors OverviewEmptyState
   * when the caller doesn't thread the user's custom bindings through.
   */
  shortcutBindings?: ShortcutBindingMap;
  /**
   * Nonce bumped by the status-bar 24h completed chip (issue #3333). Each
   * increase expands the Completed rail (if it was collapsed) and scrolls it
   * into view. Unchanged values, including the default 0, are ignored so a
   * count refresh never pops the section open.
   */
  expandCompletedNonce?: number;
  /**
   * App-owned high-water for {@link expandCompletedNonce}. Survives this
   * panel's mobile-tab remount (App stays mounted) but resets when App itself
   * remounts (error-boundary recovery). Isolated tests may omit it; they get
   * a per-instance ref.
   */
  consumedExpandNonceRef?: { current: number };
  /**
   * Nonce bumped by the overview "+N more in Working" overflow (issue #3406).
   * Each increase expands the Healthy rail (if it was collapsed) and scrolls
   * it into view. Unchanged values, including the default 0, are ignored so a
   * count refresh never pops the section open. Sibling of
   * {@link expandCompletedNonce}.
   */
  expandHealthyNonce?: number;
  /**
   * App-owned high-water for {@link expandHealthyNonce}, mirroring
   * {@link consumedExpandNonceRef}. Isolated tests may omit it; they get a
   * per-instance ref.
   */
  consumedExpandHealthyNonceRef?: { current: number };
  /**
   * Task total for the header's "N tasks · M findings" line, which replaced
   * the status bar's counts (#3561 slice 5b). App passes its filtered agent
   * count; isolated tests fall back to the rows this list holds.
   */
  totalTasks?: number;
  /** Earliest live wait among {@link findings}, for the "Needs you" header. */
  oldestFindingWaitStartedAt?: Date | string;
  /** Select the oldest unanswered finding from the header's wait chip. */
  onSelectOldestFinding?: () => void;
  /** A moment-only notice (the reflection prompt) shown above the list. */
  notice?: React.ReactNode;
}

/** Class names of the state sections that follow the findings in the list. */
const STATE_SECTION_SELECTOR = '.healthy-section, .pending-section, .snoozed-section, .completed-section';

/**
 * True while the top of the visible list is still above the first state
 * section, i.e. the reader is looking at findings rather than at Working,
 * Pending, Snoozed or Finished rows further down.
 */
function isReadingFindings(area: HTMLElement): boolean {
  const firstSection = area.querySelector<HTMLElement>(STATE_SECTION_SELECTOR);
  if (!firstSection) return true;
  const sectionTop = firstSection.getBoundingClientRect().top - area.getBoundingClientRect().top + area.scrollTop;
  return area.scrollTop < sectionTop;
}

function persistAllSectionsCollapsed(collapsed: boolean): void {
  try {
    for (const key of FINDINGS_SECTION_COLLAPSED_KEYS) {
      localStorage.setItem(key, collapsed ? '1' : '0');
    }
  } catch {
    // localStorage may be unavailable (private mode, quota); preference is best-effort.
  }
}

export function FindingsPanel({
  findings,
  healthy,
  pending,
  completed,
  snoozed,
  selectedAgentId,
  selectedTaskId,
  send,
  clearCompletedFinishedCount,
  clearCompletedTerminatedCount,
  clearCompletedFinishedTaskIds = [],
  clearCompletedTerminatedTaskIds = [],
  clearCompletedProjectId,
  abortActiveTaskIds = [],
  pendingDeletionTaskIds = new Set<string>(),
  onQueueDeleteTask,
  onQueueClearCompleted,
  onSchedulePlaybook,
  onLaunch,
  shortcutBindings = getDefaultShortcutBindings(detectShortcutPlatform()),
  expandCompletedNonce = 0,
  consumedExpandNonceRef,
  expandHealthyNonce = 0,
  consumedExpandHealthyNonceRef,
  totalTasks,
  oldestFindingWaitStartedAt,
  onSelectOldestFinding,
  notice,
}: Props) {
  const { standalone, groups } = useMemo(() => groupHealthyAgents(healthy), [healthy]);
  const archivedAgents = useKookrStore((s) => s.archivedAgents);
  const archiveHasMore = useKookrStore((s) => s.archiveHasMore);
  const archiveLoading = useKookrStore((s) => s.archiveLoading);
  const archiveError = useKookrStore((s) => s.archiveError);
  const archiveLoadedOnce = useKookrStore((s) => s.archiveLoadedOnce);
  const loadOlderHistory = useKookrStore((s) => s.loadOlderHistory);
  const selectedProject = useKookrStore((s) => s.selectedProject);
  const agents = useKookrStore((s) => s.agents);
  const scopedArchived = useMemo(
    () => scopeArchivedAgents(archivedAgents, selectedProject),
    [archivedAgents, selectedProject],
  );
  const visibleCompleted = useMemo(
    () => mergeCompletedHistory(completed, scopedArchived),
    [completed, scopedArchived],
  );
  const archiveEmpty = archiveLoadedOnce
    && visibleCompleted.length === completed.length
    && !archiveHasMore
    && !archiveError
    && !archiveLoading;
  const totalAgents = findings.length + healthy.length + pending.length + visibleCompleted.length + snoozed.length;
  const taskTotal = totalTasks ?? totalAgents;
  // One list (#3561 slice 3): findings ("Needs you") and every other state
  // section share this single scroll container, so the rail fills with tasks
  // whatever the mix instead of reserving space for findings that are absent.
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const prevFindingIds = useRef<Set<string>>(new Set());
  const [healthyCollapsed, toggleHealthy, expandHealthy] = usePersistedCollapsed(HEALTHY_SECTION_COLLAPSED_KEY, false);
  const [pendingCollapsed, togglePending, expandPending] = usePersistedCollapsed(PENDING_SECTION_COLLAPSED_KEY, false);
  const [snoozedCollapsed, toggleSnoozed] = usePersistedCollapsed(SNOOZED_SECTION_COLLAPSED_KEY, true);
  const [completedCollapsed, toggleCompleted, expandCompleted] = usePersistedCollapsed(COMPLETED_SECTION_COLLAPSED_KEY, true);
  // Pending auto-expands when it gains items so a "waiting on you" task is
  // never hidden (F19). Completed auto-expands when archive pages arrive so
  // Load older history results are visible without a second click.
  useAutoExpandOnItemGain(pending.length, expandPending);
  useAutoExpandOnItemGain(scopedArchived.length, expandCompleted);
  const completedSectionRef = useRef<HTMLDivElement>(null);
  const fallbackConsumedExpandNonceRef = useRef(0);
  const consumedNonceRef = consumedExpandNonceRef ?? fallbackConsumedExpandNonceRef;
  // Status-bar 24h chip click: expand immediately, then scroll after paint.
  // Mark the nonce handled only when the timer fires so React StrictMode's
  // effect replay (cleanup cancels the first timer) still scrolls. The
  // high-water lives on App's ref so a FindingsPanel remount (mobile tabs)
  // does not replay the last click, while an App remount (error recovery)
  // starts clean. Count-only re-renders leave the nonce unchanged.
  useEffect(() => {
    if (!expandCompletedNonce || expandCompletedNonce <= consumedNonceRef.current) return;
    expandCompleted();
    const timer = window.setTimeout(() => {
      consumedNonceRef.current = expandCompletedNonce;
      completedSectionRef.current?.scrollIntoView?.({ block: 'nearest' });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [expandCompletedNonce, expandCompleted, consumedNonceRef]);
  const healthySectionRef = useRef<HTMLDivElement>(null);
  const fallbackConsumedExpandHealthyNonceRef = useRef(0);
  const consumedHealthyNonceRef = consumedExpandHealthyNonceRef ?? fallbackConsumedExpandHealthyNonceRef;
  // Overview "+N more in Working" overflow click (#3406): expand immediately,
  // then scroll after paint. Mirrors the Completed effect above, including the
  // StrictMode-safe deferred high-water mark. Healthy defaults to expanded, so
  // most clicks only scroll; `expandHealthy` never collapses the section.
  useEffect(() => {
    if (!expandHealthyNonce || expandHealthyNonce <= consumedHealthyNonceRef.current) return;
    expandHealthy();
    const timer = window.setTimeout(() => {
      consumedHealthyNonceRef.current = expandHealthyNonce;
      healthySectionRef.current?.scrollIntoView?.({ block: 'nearest' });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [expandHealthyNonce, expandHealthy, consumedHealthyNonceRef]);
  const [selectedFindingTypes, toggleFindingType, clearFindingTypes] = useFindingTypeFilter();
  const [nameQuery, setNameQuery] = useFindingNameFilter();
  const [isInitialLoad, setIsInitialLoad] = useState(true);
  const showCompletedSection = visibleCompleted.length > 0;
  const hasStateSections = healthy.length > 0 || pending.length > 0 || snoozed.length > 0 || showCompletedSection;
  const renderedSectionCollapsedStates = [
    ...(healthy.length > 0 ? [healthyCollapsed] : []),
    ...(pending.length > 0 ? [pendingCollapsed] : []),
    ...(snoozed.length > 0 ? [snoozedCollapsed] : []),
    ...(showCompletedSection ? [completedCollapsed] : []),
  ];
  const allRenderedSectionsCollapsed = renderedSectionCollapsedStates.length > 0
    && renderedSectionCollapsedStates.every(Boolean);

  // Single tick counter to refresh age badges across all cards (every 60s)
  const [, setAgeTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setAgeTick(t => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);

  // Auto-scroll to top when a genuinely new finding arrives (ID-set comparison)
  // Suppressed during initial load so the user sees oldest-first without jarring scroll.
  // The list also holds Working/Pending/Snoozed/Finished rows below the findings,
  // so it only jumps while the reader is still in the findings part; someone
  // reading a lower section keeps their place.
  useEffect(() => {
    const currentIds = new Set(findings.map(f => f.agentId));
    const hasNew = findings.some(f => !prevFindingIds.current.has(f.agentId));
    prevFindingIds.current = currentIds;

    if (hasNew && !isInitialLoad) {
      const timer = setTimeout(() => {
        const area = scrollAreaRef.current;
        if (!area || !isReadingFindings(area)) return;
        area.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [findings, isInitialLoad]);

  useEffect(() => {
    if (!selectedAgentId) return;
    const timer = window.setTimeout(() => {
      scrollAreaRef.current
        ?.querySelector<HTMLElement>('[aria-current="true"]')
        ?.scrollIntoView?.({ block: 'nearest' });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [selectedAgentId]);

  const presentTypes = useMemo(() => presentFindingTypes(findings), [findings]);
  const typeCounts = useMemo(() => countFindingsByType(findings), [findings]);
  // Severity breakdown of the active queue, mirroring the CLI's header (#3088).
  // Subordinate to the "N active" count; hidden entirely when no finding
  // carries a severity.
  const severitySummary = useMemo(() => summarizeFindingSeverities(findings), [findings]);
  const activeTypeFilter = useMemo(
    () => activeFindingTypeFilter(selectedFindingTypes, presentTypes),
    [selectedFindingTypes, presentTypes],
  );
  const typeFilteredFindings = useMemo(
    () => filterFindingsBySelectedTypes(findings, selectedFindingTypes),
    [findings, selectedFindingTypes],
  );
  // Compose the free-text name filter on top of the type chips: the visible
  // list is what both survives the chips AND matches the name query.
  const visibleFindings = useMemo(
    () => filterFindingsByName(typeFilteredFindings, nameQuery),
    [typeFilteredFindings, nameQuery],
  );
  const findingDisplayItems = useMemo(
    () => buildFindingDisplayItems(visibleFindings),
    [visibleFindings],
  );
  // Questions and permission prompts wait on the operator too, so the header counts them with the findings.
  const needsYou = useNeedsYou(findings, { selectedProject, agents });
  const waitingOnLucy = useMemo(() => waitingOnLucyItems(needsYou), [needsYou]);
  const nothingWaiting = findings.length === 0 && waitingOnLucy.length === 0;
  // The type and name filters narrow the findings only; the questions and prompts always show.
  const shownCounts = { ...needsYou.counts, finding: visibleFindings.length };
  const shownTotal = shownCounts.question + shownCounts.permission + shownCounts.finding;
  const hint = needsYouHint(shownCounts);
  const hasNameQuery = nameQuery.trim().length > 0;
  // Attribute the empty state to the name query only when the type-filtered set
  // was itself non-empty — so the message reads truthfully as "no name match".
  const nameFilterMatchedNothing = hasNameQuery && typeFilteredFindings.length > 0 && visibleFindings.length === 0;
  const latestCompletedLabel = visibleCompleted[0]?.finishedAt
    ? formatCompactDateTime(visibleCompleted[0].finishedAt)
    : '';
  const olderHistoryControl = (
    <LoadOlderHistoryControl
      canLoad={archiveHasMore}
      loading={archiveLoading}
      error={archiveError}
      empty={archiveEmpty}
      onLoad={() => { void loadOlderHistory(); }}
    />
  );

  function handlePanelClick(e: React.MouseEvent) {
    if (isInitialLoad) setIsInitialLoad(false);
    // Only deselect if clicking directly on the panel background, not on a child card/row
    if (e.target === e.currentTarget && selectedAgentId) {
      track({ type: 'agent_deselected', method: 'panel_click' });
      useKookrStore.getState().selectAgent(null);
    }
  }

  function toggleAllSections() {
    const nextCollapsed = !allRenderedSectionsCollapsed;
    persistAllSectionsCollapsed(nextCollapsed);
    if (healthyCollapsed !== nextCollapsed) toggleHealthy();
    if (pendingCollapsed !== nextCollapsed) togglePending();
    if (snoozedCollapsed !== nextCollapsed) toggleSnoozed();
    if (completedCollapsed !== nextCollapsed) toggleCompleted();
  }

  return (
    <div className="findings-panel kookr-tour-target-findings kookr-tour-target-layout" onClick={handlePanelClick}>
      <div className="findings-header">
        <div className="findings-header-main">
          {/* Title and counts first, so crowded actions wrap below them
              instead of pushing the counts out of view (#3561 slice 5b). */}
          <span className="findings-header-heading">
            <span className="findings-header-title">Tasks</span>
            <span
              className={`findings-count${findings.length === 0 ? ' findings-count-empty' : ''}`}
              data-testid="task-counts"
            >
              {taskTotal} task{taskTotal !== 1 ? 's' : ''} · {findings.length} finding{findings.length !== 1 ? 's' : ''}
            </span>
          </span>
          <span className="findings-header-actions">
            <SnoozeAllButton findings={visibleFindings} send={send} />
            {/* Collapse all, Migrate interrupted… and Abort all sit in this
                one menu so the header leaves room for the title (#3617). */}
            <RailActionsMenu
              taskIds={abortActiveTaskIds}
              send={send}
              sections={hasStateSections ? { allCollapsed: allRenderedSectionsCollapsed, onToggle: toggleAllSections } : null}
            />
            {severitySummary.length > 0 && (
              <span
                className="findings-severity-summary"
                data-testid="findings-severity-summary"
                // role="img" collapses the fragmented child spans into one
                // coherent announcement; a bare generic span ignores an
                // author-supplied aria-label, leaving the crafted breakdown
                // inert (#3088 a11y review).
                role="img"
                aria-label={`Severity breakdown: ${severitySummary.map(({ severity, count }) => `${count} ${severity}`).join(', ')}`}
              >
                {severitySummary.map(({ severity, count }, index) => (
                  <React.Fragment key={severity}>
                    {index > 0 && (
                      <span className="findings-severity-summary-sep" aria-hidden="true"> · </span>
                    )}
                    <span
                      className={`findings-severity-summary-item findings-severity-${severity}`}
                      data-testid={`findings-severity-summary-${severity}`}
                    >
                      {count} {severity}
                    </span>
                  </React.Fragment>
                ))}
              </span>
            )}
          </span>
        </div>
        {findings.length > 0 && (
          <div className="findings-name-filter">
            <input
              type="search"
              className="findings-name-filter-input"
              data-testid="findings-name-filter-input"
              placeholder="Search findings by name…"
              aria-label="Filter findings by name"
              value={nameQuery}
              onChange={(e) => setNameQuery(e.target.value)}
            />
            {hasNameQuery && (
              <button
                type="button"
                className="findings-name-filter-clear"
                data-testid="findings-name-filter-clear"
                aria-label="Clear name filter"
                onClick={() => setNameQuery('')}
              >
                ×
              </button>
            )}
          </div>
        )}
        {presentTypes.length > 0 && (
          <div className="findings-type-filters" role="group" aria-label="Filter findings by type">
            {presentTypes.map((type) => {
              const pressed = activeTypeFilter.includes(type);
              const count = typeCounts.get(type) ?? 0;
              return (
                <button
                  key={type}
                  type="button"
                  className={`findings-type-chip${pressed ? ' selected' : ''}`}
                  data-testid={`finding-type-chip-${type}`}
                  aria-pressed={pressed}
                  aria-label={`${anomalyTypeLabel(type)}, ${count} ${count === 1 ? 'finding' : 'findings'}`}
                  onClick={() => toggleFindingType(type)}
                >
                  {anomalyTypeLabel(type)}{' '}
                  <span className="findings-type-chip-count">{count}</span>
                </button>
              );
            })}
            {activeTypeFilter.length > 0 && (
              <button
                type="button"
                className="findings-type-filters-clear"
                data-testid="findings-type-filters-clear"
                aria-label="Clear type filter"
                onClick={clearFindingTypes}
              >
                Clear
              </button>
            )}
          </div>
        )}
      </div>
      <ReapWarningBanners agents={[...findings, ...healthy]} send={send} />
      {notice}
      <div className="findings-scroll-area" ref={scrollAreaRef}>
        {findings.length === 0 && totalAgents === 0 && (
          <div className="findings-empty">
            No agents running yet — launch one to begin.
            {onLaunch && (
              <div className="findings-empty-cta">
                <button className="btn-primary" onClick={onLaunch}>Launch New Task</button>
                <p className="findings-empty-hint">
                  <ShortcutKeys binding={shortcutBindings.quick_launch} /> quick launch
                </p>
              </div>
            )}
          </div>
        )}
        {(totalAgents > 0 || waitingOnLucy.length > 0) && (
          // "Needs you" heads the list in every state; with nothing waiting it
          // takes one line instead of holding space (#3561 slice 3). It is not a
          // toggle: findings always stay expanded.
          <div
            className={`findings-needs-you${nothingWaiting ? ' findings-needs-you-empty' : ''}`}
            data-testid="findings-needs-you-header"
          >
            {/* The finding count follows the type and name filters so it matches the
                rows below (#3617); "nothing waiting" stays truthful only when
                the unfiltered queue, the questions and the permission prompts are all empty. */}
            <span className="findings-needs-you-label">Needs you ({shownTotal})</span>
            {nothingWaiting && <span className="findings-needs-you-hint">nothing waiting</span>}
            {!nothingWaiting && hint && <span className="findings-needs-you-hint" data-testid="findings-needs-you-kinds">{hint}</span>}
            <OldestFindingWaitChip
              findings={findings.length}
              startedAt={oldestFindingWaitStartedAt}
              onSelect={onSelectOldestFinding}
            />
          </div>
        )}
        {waitingOnLucy.map((item) => (
          <WaitingOnLucyRow key={item.id} item={item} variant="rail" />
        ))}
        {nameFilterMatchedNothing && (
          <div className="findings-empty findings-empty-no-match" data-testid="findings-name-filter-empty">
            No findings match “{nameQuery.trim()}”.
          </div>
        )}
        {findingDisplayItems.map((item) => {
          if (item.kind === 'rootCauseGroup') {
            return (
              <RootCauseFindingGroup
                key={`root-cause-${agentRowKey(item.root)}`}
                root={item.root}
                related={item.related}
                selectedAgentId={selectedAgentId}
                selectedTaskId={selectedTaskId}
                send={send}
              />
            );
          }
          if (item.kind === 'duplicateGroup') {
            return (
              <FindingGroup
                key={`group-${item.key}`}
                type={item.type}
                agents={item.agents}
                selectedAgentId={selectedAgentId}
                selectedTaskId={selectedTaskId}
                send={send}
              />
            );
          }
          return (
            <FindingCard
              key={agentRowKey(item.agent)}
              agent={item.agent}
              selected={isSelectedAgent(item.agent, selectedAgentId, selectedTaskId)}
              send={send}
            />
          );
        })}
        {healthy.length > 0 && (
          <div className="healthy-section" ref={healthySectionRef}>
            <SectionToggleButton
              collapsed={healthyCollapsed}
              label="Working"
              count={healthy.length}
              labelClassName="healthy-label"
              onToggle={toggleHealthy}
            />
            {!healthyCollapsed && (
              <>
                {Array.from(groups.entries()).map(([playbookId, agents]) => (
                  <PlaybookGroup
                    key={playbookId}
                    playbookId={playbookId}
                    agents={agents}
                    selectedAgentId={selectedAgentId}
                    selectedTaskId={selectedTaskId}
                    send={send}
                    onSchedulePlaybook={onSchedulePlaybook}
                  />
                ))}
                {standalone.map((agent) => (
                  <HealthyRow
                    key={agentRowKey(agent)}
                    agent={agent}
                    selected={isSelectedAgent(agent, selectedAgentId, selectedTaskId)}
                    send={send}
                    onSchedulePlaybook={onSchedulePlaybook}
                  />
                ))}
              </>
            )}
          </div>
        )}
        {pending.length > 0 && (
          <div className="pending-section">
            <SectionToggleButton
              collapsed={pendingCollapsed}
              label="Pending"
              count={pending.length}
              labelClassName="pending-label"
              onToggle={togglePending}
            />
            {!pendingCollapsed && pending.map((agent) => (
              <PendingRow
                key={agentRowKey(agent)}
                agent={agent}
                selected={isSelectedAgent(agent, selectedAgentId, selectedTaskId)}
                send={send}
                onSchedulePlaybook={onSchedulePlaybook}
              />
            ))}
          </div>
        )}
        {snoozed.length > 0 && (
          <div className="snoozed-section">
            <div className="snoozed-section-header-row">
              <SectionToggleButton
                collapsed={snoozedCollapsed}
                label="Snoozed"
                count={snoozed.length}
                labelClassName="snoozed-label"
                onToggle={toggleSnoozed}
              />
              <ResumeAllButton snoozed={snoozed} send={send} />
            </div>
            {!snoozedCollapsed && snoozed.map((agent) => (
              <SnoozedRow
                key={agentRowKey(agent)}
                agent={agent}
                selected={isSelectedAgent(agent, selectedAgentId, selectedTaskId)}
                send={send}
              />
            ))}
          </div>
        )}
        {showCompletedSection && (
          <div className="completed-section" ref={completedSectionRef}>
            <div className="completed-section-header-row">
              <SectionToggleButton
                collapsed={completedCollapsed}
                label="Finished"
                count={visibleCompleted.length}
                labelClassName="completed-label"
                onToggle={toggleCompleted}
              />
              <span className="completed-sort-hint">
                Newest first{latestCompletedLabel ? ` · latest ${latestCompletedLabel}` : ''}
              </span>
              {olderHistoryControl}
              <ClearCompletedButton
                finishedCount={clearCompletedFinishedCount}
                terminatedCount={clearCompletedTerminatedCount}
                finishedTaskIds={clearCompletedFinishedTaskIds}
                terminatedTaskIds={clearCompletedTerminatedTaskIds}
                projectId={clearCompletedProjectId}
                onQueueClearCompleted={onQueueClearCompleted}
              />
            </div>
            {!completedCollapsed && visibleCompleted.map((agent) => (
              <CompletedRow
                key={agentRowKey(agent)}
                agent={agent}
                selected={isSelectedAgent(agent, selectedAgentId, selectedTaskId)}
                send={send}
                pendingDeletion={Boolean(agent.taskId && pendingDeletionTaskIds.has(agent.taskId))}
                onQueueDeleteTask={onQueueDeleteTask}
                onSchedulePlaybook={onSchedulePlaybook}
              />
            ))}
          </div>
        )}
        {!showCompletedSection && olderHistoryControl}
      </div>
      <ScheduleSection schedules={useKookrStore((s) => s.schedules)} />
    </div>
  );
}
