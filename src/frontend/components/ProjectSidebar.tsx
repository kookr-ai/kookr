import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useKookrStore } from '../store/useStore.js';
import { useShallow } from 'zustand/react/shallow';
import { useProjectNotificationMute } from '../hooks/useProjectNotificationMute.js';
import type { ProjectSummary } from '../../shared/protocol.js';
import { Tooltip } from './Tooltip.js';
import { formatCost } from '../presentation.js';
import { isTerminalStatus } from '../../shared/contracts/task-status.js';
import { assignMonogram, stripRepoOwner } from './command-palette-model.js';
import { ScrollPanel, ScrollPanelBody } from './ui/ScrollPanel.js';

type DropPosition = 'before' | 'after';

interface DragTarget {
  project: string | null;
  pinned: boolean;
  position: DropPosition;
}

interface ProjectContextMenuProps {
  x: number;
  y: number;
  pinned: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  muted: boolean;
  onPinToggle: () => void;
  onMuteToggle: () => void;
  onHide: () => void;
  onMoveUp: () => void;
  onMoveDown: () => void;
  onOpenOrganizer: () => void;
  onClose: (restoreFocus: boolean) => void;
}

function ProjectContextMenu({
  x,
  y,
  pinned,
  canMoveUp,
  canMoveDown,
  muted,
  onPinToggle,
  onMuteToggle,
  onHide,
  onMoveUp,
  onMoveDown,
  onOpenOrganizer,
  onClose,
}: ProjectContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    menuRef.current
      ?.querySelector<HTMLButtonElement>('.project-sidebar-menu-item:not(:disabled)')
      ?.focus();
  }, []);

  function focusMenuItem(direction: 1 | -1): void {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('.project-sidebar-menu-item:not(:disabled)') ?? [],
    );
    if (items.length === 0) return;
    const currentIndex = items.findIndex((item) => item === document.activeElement);
    const nextIndex = currentIndex < 0
      ? 0
      : (currentIndex + direction + items.length) % items.length;
    items[nextIndex]?.focus();
  }

  function focusMenuBoundary(position: 'first' | 'last'): void {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('.project-sidebar-menu-item:not(:disabled)') ?? [],
    );
    const item = position === 'first' ? items[0] : items[items.length - 1];
    item?.focus();
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        focusMenuItem(1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusMenuItem(-1);
        break;
      case 'Home':
        event.preventDefault();
        focusMenuBoundary('first');
        break;
      case 'End':
        event.preventDefault();
        focusMenuBoundary('last');
        break;
      case 'Escape':
        event.preventDefault();
        onClose(true);
        break;
    }
  }

  return createPortal(
    <div
      ref={menuRef}
      className="project-sidebar-menu"
      style={{ top: y, left: x }}
      role="menu"
      onKeyDown={handleKeyDown}
    >
      <button className="project-sidebar-menu-item" onClick={onPinToggle} role="menuitem" type="button">
        {pinned ? 'Unpin' : 'Pin to sidebar'}
      </button>
      <button className="project-sidebar-menu-item" onClick={onMuteToggle} role="menuitem" type="button">
        {muted ? 'Unmute notifications' : 'Mute notifications'}
      </button>
      <button className="project-sidebar-menu-item" onClick={onHide} role="menuitem" type="button">
        Hide from sidebar
      </button>
      <button
        className="project-sidebar-menu-item"
        disabled={!canMoveUp}
        onClick={onMoveUp}
        role="menuitem"
        type="button"
      >
        Move up
      </button>
      <button
        className="project-sidebar-menu-item"
        disabled={!canMoveDown}
        onClick={onMoveDown}
        role="menuitem"
        type="button"
      >
        Move down
      </button>
      <div className="project-sidebar-menu-divider" />
      <button className="project-sidebar-menu-item" onClick={onOpenOrganizer} role="menuitem" type="button">
        Open organizer
      </button>
    </div>,
    document.body,
  );
}

function ProjectIcon({
  summary,
  displayLabel,
  monogram,
  selected,
  pinned,
  muted,
  onClick,
  onContextMenu,
  onKeyDown,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  dragActive,
}: {
  summary: ProjectSummary;
  displayLabel: string;
  monogram: string;
  selected: boolean;
  pinned: boolean;
  muted: boolean;
  onClick: () => void;
  onContextMenu: (event: React.MouseEvent<HTMLButtonElement>) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => void;
  onDragStart: (event: React.DragEvent<HTMLButtonElement>) => void;
  onDragEnd: () => void;
  onDragOver: (event: React.DragEvent<HTMLButtonElement>) => void;
  onDrop: (event: React.DragEvent<HTMLButtonElement>) => void;
  dragActive: boolean;
}) {
  const hasFindings = summary.findingCount > 0;
  const isActive = summary.activeAgents > 0;
  const taskLoad = getTaskLoad(summary.activeAgents, summary.stalledAgents ?? 0);

  // `~` + "(partial)" marks a total that omits un-priced agents, so a missing
  // price is distinguishable from a real $0.
  const spendText = summary.costPartial
    ? `~${formatCost(summary.costUsd ?? 0)} (partial)`
    : formatCost(summary.costUsd ?? 0);

  const tooltipText = [
    summary.displayName,
    [
      pinned ? 'Pinned' : 'In sidebar',
      muted ? 'Muted' : null,
      summary.automationEnabled === false ? 'Paused' : null,
    ].filter(Boolean).join(' · '),
    `${summary.activeAgents} active (${taskLoad.runningAgents} running, ${taskLoad.stalledAgents} stalled)`,
    `${summary.findingCount} finding${summary.findingCount !== 1 ? 's' : ''}`,
    summary.dailyLimit !== undefined
      ? `PRs today: ${summary.todayPrCount}/${summary.dailyLimit}`
      : `PRs today: ${summary.todayPrCount}`,
    summary.costUsd !== undefined || (summary.budgetWarnUsd !== undefined && summary.budgetWarnUsd > 0)
      ? (summary.budgetWarnUsd !== undefined && summary.budgetWarnUsd > 0
        ? `Spend: ${spendText}/${formatCost(summary.budgetWarnUsd)}`
        : `Spend: ${spendText}`)
      : null,
  ].filter((part): part is string => Boolean(part)).join('\n');

  const ariaLabel = [
    summary.displayName,
    !summary.displayName.toLowerCase().includes(displayLabel.toLowerCase()) ? displayLabel : null,
    hasFindings ? `${summary.findingCount} finding${summary.findingCount !== 1 ? 's' : ''}` : null,
    isActive ? `${taskLoad.activeAgents} active` : null,
    muted ? 'notifications muted' : null,
    summary.automationEnabled === false ? 'automation paused' : null,
  ].filter(Boolean).join(', ');

  return (
    <Tooltip text={tooltipText}>
      <button
        aria-label={ariaLabel}
        className={`project-icon color-${summary.color}${selected ? ' selected' : ''}${!isActive && !hasFindings ? ' inactive' : ''}${dragActive ? ' drag-active' : ''}`}
        data-testid={`project-icon-${summary.project}`}
        draggable
        onClick={(event) => {
          // Dismiss pointer-clicked tooltip so it never lingers across prose.
          if (event.detail > 0) event.currentTarget.blur();
          onClick();
        }}
        onContextMenu={onContextMenu}
        onDragEnd={onDragEnd}
        onDragOver={onDragOver}
        onDragStart={onDragStart}
        onDrop={onDrop}
        onKeyDown={onKeyDown}
        type="button"
      >
        <span className="project-icon-letter" aria-hidden="true">{monogram}</span>
        <span className={`project-nav-dot color-${summary.color}`} aria-hidden="true" />
        <span className="project-nav-name">{displayLabel}</span>
        {hasFindings && (
          <span className="project-icon-badge anomaly" aria-hidden="true">{summary.findingCount}</span>
        )}
        {isActive && (
          <TaskCountBadge taskLoad={taskLoad} />
        )}
        {summary.automationEnabled === false && (
          <span
            className="project-icon-paused"
            data-testid={`project-automation-paused-${summary.project}`}
            aria-label="Project automation paused"
          />
        )}
      </button>
    </Tooltip>
  );
}

interface TaskLoad {
  activeAgents: number;
  runningAgents: number;
  stalledAgents: number;
  label: string;
}

function getTaskLoad(activeAgents: number, stalledAgents: number): TaskLoad {
  const safeActiveAgents = Math.max(0, activeAgents);
  const safeStalledAgents = Math.max(0, Math.min(stalledAgents, safeActiveAgents));
  const runningAgents = Math.max(0, safeActiveAgents - safeStalledAgents);
  return {
    activeAgents: safeActiveAgents,
    runningAgents,
    stalledAgents: safeStalledAgents,
    label: safeStalledAgents > 0 ? `${runningAgents}/${safeActiveAgents}` : `${safeActiveAgents}`,
  };
}

function TaskCountBadge({ taskLoad, pendingCount = 0 }: { taskLoad: TaskLoad; pendingCount?: number }) {
  if (taskLoad.activeAgents <= 0 && pendingCount <= 0) return null;
  const className = [
    'project-icon-task-count',
    taskLoad.stalledAgents > 0 ? 'has-stalled' : '',
    pendingCount > 0 ? 'has-pending' : '',
  ].filter(Boolean).join(' ');
  return (
    <span className={className} aria-hidden="true">
      {taskLoad.activeAgents > 0 && taskLoad.label}
      {pendingCount > 0 && (
        <span className="project-icon-task-pending">
          {taskLoad.activeAgents > 0 ? `+${pendingCount}` : pendingCount}
        </span>
      )}
    </span>
  );
}

/**
 * Decide whether a sidebar project row should stay visible for a typed query.
 *
 * Empty or whitespace-only queries match everything. Otherwise we do a
 * case-insensitive substring check against the project's display name and,
 * when present, its local checkout path — the two labels operators already
 * recognize in a dense multi-repo rail.
 */
export function projectMatchesSidebarFilter(
  summary: Pick<ProjectSummary, 'displayName' | 'localPath'>,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  if (summary.displayName.toLowerCase().includes(needle)) return true;
  const localPath = summary.localPath;
  return typeof localPath === 'string' && localPath.toLowerCase().includes(needle);
}

/**
 * Nearest neighbours a context-menu move can swap with: the closest project
 * above and below `project` in its section that the navigation actually
 * shows. Rows that `isShown` rejects (idle projects tucked behind the
 * "All N projects" toggle) are skipped, so a move never lands next to a row
 * the user cannot see (#3617).
 */
export function shownMoveNeighbours(
  section: readonly string[],
  project: string,
  isShown: (project: string) => boolean,
): { up: string | null; down: string | null } {
  const index = section.indexOf(project);
  if (index < 0) return { up: null, down: null };
  let up: string | null = null;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (isShown(section[i]!)) { up = section[i]!; break; }
  }
  let down: string | null = null;
  for (let i = index + 1; i < section.length; i += 1) {
    if (isShown(section[i]!)) { down = section[i]!; break; }
  }
  return { up, down };
}

// Width at which the labelled layout applies and hides `.project-nav-idle`
// rows; must match the `@media (min-width: 1280px)` block in styles.css.
const LABELLED_LAYOUT_QUERY = '(min-width: 1280px)';

function subscribeLabelledLayout(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {};
  const query = window.matchMedia(LABELLED_LAYOUT_QUERY);
  query.addEventListener?.('change', onChange);
  return () => query.removeEventListener?.('change', onChange);
}

function labelledLayoutMatches(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(LABELLED_LAYOUT_QUERY).matches;
}

function ProjectSidebarFilter({
  value,
  onChange,
}: {
  value: string;
  onChange: (next: string) => void;
}): React.ReactElement {
  const inputRef = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  const [anchor, setAnchor] = useState({ top: 0, left: 0 });

  function syncAnchor(): void {
    const rect = inputRef.current?.getBoundingClientRect();
    if (!rect) return;
    setAnchor({ top: rect.top, left: rect.left });
  }

  useEffect(() => {
    if (!focused) return undefined;
    function handleViewportChange(): void {
      const rect = inputRef.current?.getBoundingClientRect();
      if (!rect) return;
      setAnchor({ top: rect.top, left: rect.left });
    }
    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('scroll', handleViewportChange, true);
    return () => {
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('scroll', handleViewportChange, true);
    };
  }, [focused]);

  return (
    <label className={`project-sidebar-filter${value.trim() ? ' has-query' : ''}`}>
      <span className="sr-only">Filter projects</span>
      <input
        ref={inputRef}
        type="search"
        className="project-sidebar-filter-input"
        data-testid="project-sidebar-filter"
        placeholder="Filter"
        autoComplete="off"
        spellCheck={false}
        value={value}
        style={focused ? { position: 'fixed', top: anchor.top, left: anchor.left } : undefined}
        onChange={(event) => onChange(event.target.value)}
        onFocus={() => {
          syncAnchor();
          setFocused(true);
        }}
        onBlur={() => setFocused(false)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          onChange('');
        }}
      />
    </label>
  );
}

function OrganizerButton({ onManage }: { onManage: () => void }) {
  return (
    <Tooltip text="Organize projects">
      <button
        aria-label="Organize projects"
        className="project-sidebar-organizer"
        data-testid="project-sidebar-organizer"
        onClick={(event) => {
          if (event.detail > 0) event.currentTarget.blur();
          onManage();
        }}
        type="button"
      >
        ⋮
      </button>
    </Tooltip>
  );
}

/**
 * Queue entries at the top of the labelled navigation (#3561 slice 5a).
 * Counts come from the same buckets the task list renders, so a queue and
 * its list section always agree. A queue jumps to its section of the one
 * list (or opens Schedules); it does not filter, so none shows a selected
 * state.
 */
export interface ProjectSidebarQueues {
  needsYou: number;
  working: number;
  finished: number;
  onNeedsYou: () => void;
  onWorking: () => void;
  onFinished: () => void;
  onScheduled: () => void;
}

function NavQueue({
  id,
  label,
  count,
  need = false,
  onClick,
}: {
  id: string;
  label: string;
  count: number;
  need?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="project-nav-queue"
      data-testid={`nav-queue-${id}`}
      onClick={onClick}
    >
      <span className="project-nav-name">{label}</span>
      <span className={`project-nav-count${need ? ' need' : ''}`}>{count}</span>
    </button>
  );
}

interface Props {
  onManage: () => void;
  /** Queue entries for the labelled navigation; omitted in isolated tests. */
  queues?: ProjectSidebarQueues;
  /**
   * Allow the labelled layout at 1280 px and wider. App turns it off while a
   * project's detail drawer is open: the drawer already names the project,
   * and the 160 px the labels cost would come out of the reading pane.
   */
  labelled?: boolean;
  /**
   * Spend and quota pinned to the bottom of the navigation (#3561 slice 5b,
   * the variant B footer). Full rows in the labelled layout; the 52 px icon
   * rail keeps only the quota percentages (see styles.css).
   */
  footer?: React.ReactNode;
  /**
   * Called when the user requests to adjust the server concurrency cap (e.g.
   * via right-click on the all-projects icon). The parent owns navigation —
   * typically opens Settings deep-linked to the maxActiveTasks field.
   */
  onAdjustCap?: () => void;
}

export function ProjectSidebar({ onManage, onAdjustCap, queues, labelled = true, footer }: Props) {
  const {
    visibleProjectSummaries,
    projectSummaries,
    projectSidebarRows,
    selectedProject,
    selectProject,
    projectSidebarVisible,
    pinProjectToTop,
    unpinSidebarProject,
    hideSidebarProject,
    reorderSidebarProject,
    agents,
    maxActiveTasks,
    schedules,
  } = useKookrStore(useShallow((state) => ({
    visibleProjectSummaries: state.visibleProjectSummaries,
    projectSummaries: state.projectSummaries,
    projectSidebarRows: state.projectSidebarRows,
    selectedProject: state.selectedProject,
    selectProject: state.selectProject,
    projectSidebarVisible: state.projectSidebarVisible,
    pinProjectToTop: state.pinProjectToTop,
    unpinSidebarProject: state.unpinSidebarProject,
    hideSidebarProject: state.hideSidebarProject,
    reorderSidebarProject: state.reorderSidebarProject,
    agents: state.agents,
    maxActiveTasks: state.maxActiveTasks,
    schedules: state.schedules,
  })));
  const enabledScheduleCount = useMemo(
    () => schedules.filter((schedule) => schedule.enabled).length,
    [schedules],
  );
  // Labelled navigation lists projects with live work (and pinned or selected
  // ones); the rest sit behind one toggle, as in the variant B frames. The
  // icon rail under 1280 px still shows every project: the idle class only
  // hides rows in the labelled layout (see styles.css).
  const [showIdleProjects, setShowIdleProjects] = useState(false);
  const labelledLayoutWide = useSyncExternalStore(subscribeLabelledLayout, labelledLayoutMatches, () => false);
  const projectMute = useProjectNotificationMute();
  const pendingCount = useMemo(
    () => agents.filter((a) => a.taskStatus === 'pending').length,
    [agents],
  );
  // Count compared against `maxActiveTasks` must match the launch-service
  // gate (`TaskStore.getActiveCount()` in src/core/tasks.ts) so the indicator
  // doesn't lie. The project-summary `activeAgents` filters out snoozed
  // tasks, which would let the gauge show "9/10" while the server actually
  // queues the next launch. Count raw inProgress agents instead.
  const projectsWithOpenTasks = useMemo(
    () => new Set(
      agents
        .filter((a) => a.projectId && a.taskStatus !== undefined && !isTerminalStatus(a.taskStatus))
        .map((a) => a.projectId as string),
    ),
    [agents],
  );
  const cappedCount = useMemo(
    () => agents.filter((a) => a.taskStatus === 'inProgress' || a.launchStartedAt !== undefined).length,
    [agents],
  );
  // Capacity breakdown (issue #1526 Phase B / FM9): during the 2026-07-24
  // deadlock this exact number — cappedCount — read "12 running" while the
  // truth was 11 finished-awaiting-ack + 1 hung + 0 actually working. Derived
  // client-side from the same `agents`/`stuckReason` the WS snapshot already
  // carries (server: core/stuck-reason.ts), mirroring `GET /api/health`'s
  // `capacity.byClass` aggregate without a separate fetch.
  const finishedAwaitingAckCount = useMemo(
    () => agents.filter((a) => a.taskStatus === 'inProgress' && a.stuckReason === 'awaiting_completion_ack').length,
    [agents],
  );
  const hungSuspectCount = useMemo(
    () => agents.filter((a) => a.taskStatus === 'inProgress' && a.stuckReason === 'hung_suspect').length,
    [agents],
  );

  const [menuProjectId, setMenuProjectId] = useState<string | null>(null);
  const [menuPosition, setMenuPosition] = useState({ x: 0, y: 0 });
  const [draggingProjectId, setDraggingProjectId] = useState<string | null>(null);
  const [dragTarget, setDragTarget] = useState<DragTarget | null>(null);
  // Session-only: sidebar prefs have no filter key, and the issue allows
  // keeping the query out of persisted sidebar state.
  const [filterQuery, setFilterQuery] = useState('');
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const visibleRowMap = useMemo(() => {
    const rowMap = new Map<string, (typeof projectSidebarRows)[number]>();
    for (const row of projectSidebarRows) {
      if (!row.hidden && !row.offline) rowMap.set(row.project, row);
    }
    return rowMap;
  }, [projectSidebarRows]);
  const hiddenProjectCount = useMemo(
    () => projectSidebarRows.filter((row) => row.hidden && !row.offline).length,
    [projectSidebarRows],
  );
  // Strip owner prefixes (e.g. `jeanibarz/foo` -> `foo`) and assign collision-free
  // monograms in sorted order without deduplicating rows keyed by `summary.project`.
  // When two distinct entries share the same stripped name (e.g. local vs remote),
  // append a short source qualifier so operators can tell them apart in the rail.
  const projectDisplayMeta = useMemo(() => {
    const parsed = visibleProjectSummaries.map((summary) => ({
      project: summary.project,
      identity: stripRepoOwner(summary.displayName, summary.project),
    }));
    const nameCounts = new Map<string, number>();
    for (const entry of parsed) {
      const key = entry.identity.name.toLowerCase();
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
    const ordered = [...parsed].sort((a, b) => (
      a.identity.name.localeCompare(b.identity.name) || a.project.localeCompare(b.project)
    ));
    const used = new Set<string>();
    const meta = new Map<string, { displayLabel: string; monogram: string }>();
    for (const entry of ordered) {
      const duplicate = (nameCounts.get(entry.identity.name.toLowerCase()) ?? 0) > 1;
      let displayLabel = entry.identity.name;
      if (duplicate) {
        if (entry.project.startsWith('local/')) {
          displayLabel = `${entry.identity.name} (local)`;
        } else if (entry.identity.owner) {
          displayLabel = `${entry.identity.name} (${entry.identity.owner})`;
        } else {
          displayLabel = `${entry.identity.name} (${entry.project})`;
        }
      }
      meta.set(entry.project, {
        displayLabel,
        monogram: assignMonogram(entry.identity.name, used),
      });
    }
    return meta;
  }, [visibleProjectSummaries]);

  const pinnedSummaries = useMemo(
    () => visibleProjectSummaries.filter((summary) => visibleRowMap.get(summary.project)?.pinned),
    [visibleProjectSummaries, visibleRowMap],
  );
  const unpinnedSummaries = useMemo(
    () => visibleProjectSummaries.filter((summary) => !visibleRowMap.get(summary.project)?.pinned),
    [visibleProjectSummaries, visibleRowMap],
  );
  const filteredPinnedSummaries = useMemo(
    () => pinnedSummaries.filter((summary) => projectMatchesSidebarFilter(summary, filterQuery)),
    [pinnedSummaries, filterQuery],
  );
  const filteredUnpinnedSummaries = useMemo(
    () => unpinnedSummaries.filter((summary) => projectMatchesSidebarFilter(summary, filterQuery)),
    [unpinnedSummaries, filterQuery],
  );
  const allTaskLoad = useMemo(() => {
    return projectSummaries.reduce(
      (total, summary) => {
        const projectTaskLoad = getTaskLoad(
          summary.activeAgents,
          summary.stalledAgents ?? 0,
        );
        return getTaskLoad(
          total.activeAgents + projectTaskLoad.activeAgents,
          total.stalledAgents + projectTaskLoad.stalledAgents,
        );
      },
      getTaskLoad(0, 0),
    );
  }, [projectSummaries]);
  // Capacity context for the all-projects icon. `hasLimit` gates the cap UI
  // until the first snapshot carries `maxActiveTasks` (the store treats 0 as
  // unknown — see TransportSessionSlice.maxActiveTasks docs).
  const hasLimit = maxActiveTasks > 0;
  const atCap = hasLimit && cappedCount >= maxActiveTasks;
  const hasPending = pendingCount > 0;
  const capLabel = hasLimit ? `${cappedCount}/${maxActiveTasks} of cap` : `${cappedCount} active`;
  const queueSegment = hasPending
    ? `${pendingCount} queued${atCap ? ', waiting for a slot' : ''}`
    : (atCap ? 'at capacity, new launches will queue' : null);
  // Only rendered when at least one task isn't genuinely working — an empty
  // breakdown (the common case) adds nothing over `capLabel` alone.
  const capacityBreakdownSegment = [
    finishedAwaitingAckCount > 0 ? `${finishedAwaitingAckCount} awaiting ack` : null,
    hungSuspectCount > 0 ? `${hungSuspectCount} hung?` : null,
  ].filter((s): s is string => Boolean(s)).join(', ') || null;
  const canAdjustCap = Boolean(onAdjustCap) && hasLimit;
  const adjustHint = canAdjustCap ? 'Right-click or Shift+F10 to adjust cap' : null;
  const allTooltipText = [
    'All Projects',
    `${allTaskLoad.activeAgents} active (${allTaskLoad.runningAgents} running, ${allTaskLoad.stalledAgents} stalled)`,
    capLabel,
    capacityBreakdownSegment,
    queueSegment,
    adjustHint,
  ].filter((s): s is string => Boolean(s)).join('\n');
  // Surface the at-cap / queued state in the accessible name so SR users
  // get the same information mouse users get from the red ring + badge.
  const allAriaLabel = [
    'All projects',
    hasLimit ? capLabel : `${allTaskLoad.activeAgents} active`,
    capacityBreakdownSegment,
    hasPending ? `${pendingCount} queued` : null,
    atCap ? 'at capacity' : null,
  ].filter((s): s is string => Boolean(s)).join(', ');

  function handleAllProjectsAdjust(event: React.SyntheticEvent) {
    if (!onAdjustCap || !hasLimit) return;
    event.preventDefault();
    onAdjustCap();
  }
  function handleAllProjectsKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    // Keyboard equivalent of right-click — mirrors handleProjectMenuKey
    // below so the deep-link is reachable without a pointing device.
    if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
      handleAllProjectsAdjust(event);
    }
  }

  const filterActive = filterQuery.trim() !== '';
  const tuckIdle = !showIdleProjects && !filterActive;
  // A project with a queued or snoozed task is not idle: `activeAgents`
  // leaves both out, but the work is still coming back (#3617).
  const isIdleProject = (summary: ProjectSummary, pinned: boolean): boolean =>
    !pinned
    && summary.activeAgents <= 0
    && summary.findingCount <= 0
    && !projectsWithOpenTasks.has(summary.project)
    && selectedProject !== summary.project;
  const idleProjectCount = visibleProjectSummaries.filter(
    (summary) => isIdleProject(summary, Boolean(visibleRowMap.get(summary.project)?.pinned)),
  ).length;
  const menuRow = menuProjectId ? visibleRowMap.get(menuProjectId) ?? null : null;
  const menuSection = menuRow?.pinned ? pinnedSummaries : unpinnedSummaries;
  // Idle rows are only hidden in the labelled layout at 1280 px and wider;
  // the icon rail shows them, so moves count them there.
  const idleRowsHidden = labelled && labelledLayoutWide && tuckIdle;
  const hiddenIdleIds = new Set(
    idleRowsHidden
      ? menuSection
        .filter((summary) => isIdleProject(summary, Boolean(menuRow?.pinned)))
        .map((summary) => summary.project)
      : [],
  );
  const menuNeighbours = menuProjectId
    ? shownMoveNeighbours(
      menuSection.map((summary) => summary.project),
      menuProjectId,
      (project) => !hiddenIdleIds.has(project),
    )
    : { up: null, down: null };

  useEffect(() => {
    if (!menuProjectId) return undefined;

    function handlePointerDown(event: MouseEvent) {
      const target = event.target as HTMLElement | null;
      if (target?.closest('.project-sidebar-menu')) return;
      closeMenu(false);
    }

    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      // The menu owns this key: stop it here so the global "deselect task"
      // shortcut does not also run.
      event.stopPropagation();
      closeMenu(true);
    }

    window.addEventListener('mousedown', handlePointerDown, true);
    window.addEventListener('keydown', handleEscape, true);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown, true);
      window.removeEventListener('keydown', handleEscape, true);
    };
  }, [menuProjectId]);

  if (!projectSidebarVisible || projectSidebarRows.length === 0) return null;

  function closeMenu(restoreFocus: boolean): void {
    const trigger = menuTriggerRef.current;
    setMenuProjectId(null);
    menuTriggerRef.current = null;
    if (restoreFocus) {
      trigger?.focus();
    }
  }

  function openMenu(projectId: string, x: number, y: number, trigger: HTMLButtonElement) {
    menuTriggerRef.current = trigger;
    setMenuProjectId(projectId);
    setMenuPosition({ x, y });
  }

  function handleProjectContextMenu(projectId: string, event: React.MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    openMenu(projectId, event.clientX, event.clientY, event.currentTarget);
  }

  function handleProjectMenuKey(projectId: string, event: React.KeyboardEvent<HTMLButtonElement>) {
    if ((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      openMenu(projectId, rect.right + 8, rect.top, event.currentTarget);
    }
  }

  function handleDragStart(projectId: string, event: React.DragEvent<HTMLButtonElement>) {
    if (filterActive) {
      event.preventDefault();
      return;
    }
    setMenuProjectId(null);
    setDraggingProjectId(projectId);
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', projectId);
  }

  function handleDragEnd() {
    setDraggingProjectId(null);
    setDragTarget(null);
  }

  function updateDragTarget(
    event: React.DragEvent<HTMLElement>,
    project: string | null,
    pinned: boolean,
  ) {
    if (!draggingProjectId || draggingProjectId === project) return;
    event.preventDefault();
    const position: DropPosition = (() => {
      if (!project) return 'after';
      const rect = event.currentTarget.getBoundingClientRect();
      return event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
    })();
    setDragTarget({ project, pinned, position });
  }

  function commitDrop(targetPinned: boolean, targetProject: string | null, position: DropPosition) {
    if (!draggingProjectId || draggingProjectId === targetProject) return;
    reorderSidebarProject(draggingProjectId, targetPinned, targetProject, position);
    setDraggingProjectId(null);
    setDragTarget(null);
  }

  function renderProject(summary: ProjectSummary, pinned: boolean) {
    const isDragTarget = dragTarget?.project === summary.project;
    const targetClass = [
      isDragTarget ? `project-sidebar-drop-target ${dragTarget.position}` : '',
      tuckIdle && isIdleProject(summary, pinned) ? 'project-nav-idle' : '',
    ].filter(Boolean).join(' ');
    const displayMeta = projectDisplayMeta.get(summary.project);

    return (
      <div key={summary.project} className={targetClass || undefined}>
        <ProjectIcon
          summary={summary}
          displayLabel={displayMeta?.displayLabel ?? summary.displayName}
          monogram={displayMeta?.monogram ?? '?'}
          pinned={pinned}
          muted={projectMute.isMuted(summary.project)}
          selected={selectedProject === summary.project}
          dragActive={draggingProjectId === summary.project}
          onClick={() => selectProject(summary.project)}
          onContextMenu={(event) => handleProjectContextMenu(summary.project, event)}
          onDragEnd={handleDragEnd}
          onDragOver={(event) => updateDragTarget(event, summary.project, pinned)}
          onDragStart={(event) => handleDragStart(summary.project, event)}
          onDrop={(event) => {
            event.preventDefault();
            const position = dragTarget?.project === summary.project ? dragTarget.position : 'after';
            commitDrop(pinned, summary.project, position);
          }}
          onKeyDown={(event) => handleProjectMenuKey(summary.project, event)}
        />
      </div>
    );
  }

  function renderSectionDropZone(targetPinned: boolean) {
    if (!draggingProjectId) return null;
    const isTarget = dragTarget?.project === null && dragTarget?.pinned === targetPinned;
    return (
      <div
        className={`project-sidebar-drop-zone${isTarget ? ' active' : ''}`}
        onDragOver={(event) => updateDragTarget(event, null, targetPinned)}
        onDrop={(event) => {
          event.preventDefault();
          commitDrop(targetPinned, null, 'after');
        }}
      />
    );
  }

  const showHeaderOrganizer = labelled && labelledLayoutWide;

  return (
    <ScrollPanel
      as="nav"
      className={`project-sidebar${labelled ? ' labelled' : ''} kookr-tour-target-layout`}
      data-testid="project-sidebar"
      aria-label={labelled && labelledLayoutWide ? 'Queues and projects' : 'Projects'}
    >
      <ScrollPanelBody className="project-sidebar-body">
        {queues && (
          <div className="project-nav-queues">
            <NavQueue id="needs-you" label="Needs you" count={queues.needsYou} need={queues.needsYou > 0} onClick={queues.onNeedsYou} />
            <NavQueue id="working" label="Working" count={queues.working} onClick={queues.onWorking} />
            <NavQueue id="finished" label="Finished" count={queues.finished} onClick={queues.onFinished} />
            <NavQueue id="scheduled" label="Scheduled" count={enabledScheduleCount} onClick={queues.onScheduled} />
          </div>
        )}
        {showHeaderOrganizer ? (
          <div className="project-nav-heading-row">
            <div className="project-nav-heading">Projects</div>
            <OrganizerButton onManage={onManage} />
          </div>
        ) : (
          <div className="project-nav-heading">Projects</div>
        )}
        <Tooltip text={allTooltipText}>
          <button
            aria-label={allAriaLabel}
            className={[
              'project-icon',
              'all',
              selectedProject === null ? 'selected' : '',
              atCap ? 'at-cap' : '',
            ].filter(Boolean).join(' ')}
            data-testid="project-icon-all"
            onClick={(event) => {
              if (event.detail > 0) event.currentTarget.blur();
              selectProject(null);
            }}
            onContextMenu={canAdjustCap ? handleAllProjectsAdjust : undefined}
            onKeyDown={canAdjustCap ? handleAllProjectsKeyDown : undefined}
            type="button"
          >
            <span className="project-icon-letter" aria-hidden="true">*</span>
            <span className="project-nav-name">All projects</span>
            <TaskCountBadge taskLoad={allTaskLoad} pendingCount={pendingCount} />
          </button>
        </Tooltip>

        <ProjectSidebarFilter value={filterQuery} onChange={setFilterQuery} />
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {filterQuery.trim() === ''
            ? ''
            : `${filteredPinnedSummaries.length + filteredUnpinnedSummaries.length} of ${visibleProjectSummaries.length} projects${hiddenProjectCount > 0 ? ` (${hiddenProjectCount} hidden of ${projectSummaries.length} total)` : ''}`}
        </span>

        <div className="project-sidebar-section">
          {filteredPinnedSummaries.map((summary) => renderProject(summary, true))}
          {renderSectionDropZone(true)}
        </div>

        {filteredPinnedSummaries.length > 0 && filteredUnpinnedSummaries.length > 0 && (
          <div className="project-sidebar-divider" />
        )}

        <div className="project-sidebar-section">
          {filteredUnpinnedSummaries.map((summary) => renderProject(summary, false))}
          {renderSectionDropZone(false)}
        </div>

        {!filterActive && idleProjectCount > 0 && (
          <button
            type="button"
            className="project-nav-idle-toggle"
            data-testid="project-nav-idle-toggle"
            aria-expanded={showIdleProjects}
            onClick={() => setShowIdleProjects((shown) => !shown)}
          >
            {showIdleProjects
              ? 'Hide idle projects'
              : hiddenProjectCount > 0
                ? `All ${visibleProjectSummaries.length} visible projects`
                : `All ${visibleProjectSummaries.length} projects`}
          </button>
        )}

        {!filterActive && hiddenProjectCount > 0 && (
          <button
            type="button"
            className="project-sidebar-hidden-note"
            data-testid="project-sidebar-hidden-count"
            onClick={onManage}
          >
            {visibleProjectSummaries.length} shown · {hiddenProjectCount} hidden ({projectSummaries.length} total)
          </button>
        )}
      </ScrollPanelBody>

      {!showHeaderOrganizer && (
        <>
          <div className="project-sidebar-spacer" />
          <OrganizerButton onManage={onManage} />
        </>
      )}
      {footer}

      {menuProjectId && menuRow && (
        <ProjectContextMenu
          canMoveDown={!filterActive && menuNeighbours.down !== null}
          canMoveUp={!filterActive && menuNeighbours.up !== null}
          muted={projectMute.isMuted(menuProjectId)}
          pinned={menuRow.pinned}
          x={menuPosition.x}
          y={menuPosition.y}
          onHide={() => {
            hideSidebarProject(menuProjectId);
            closeMenu(true);
          }}
          onMoveDown={() => {
            if (menuNeighbours.down) {
              reorderSidebarProject(menuProjectId, menuRow.pinned, menuNeighbours.down, 'after');
            }
            closeMenu(true);
          }}
          onMoveUp={() => {
            if (menuNeighbours.up) {
              reorderSidebarProject(menuProjectId, menuRow.pinned, menuNeighbours.up, 'before');
            }
            closeMenu(true);
          }}
          onMuteToggle={() => {
            projectMute.toggle(menuProjectId);
            closeMenu(true);
          }}
          onOpenOrganizer={() => {
            onManage();
            closeMenu(true);
          }}
          onPinToggle={() => {
            if (menuRow.pinned) {
              unpinSidebarProject(menuProjectId);
            } else {
              pinProjectToTop(menuProjectId);
            }
            closeMenu(true);
          }}
          onClose={closeMenu}
        />
      )}
    </ScrollPanel>
  );
}
