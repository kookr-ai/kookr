import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { isAnyGChordArmed } from '../design-system/keyboard-chords.js';
import type { AgentState } from '../../shared/protocol.js';
import { computeReceiptVerificationStats } from '../../shared/contracts/completion-receipt.js';
import { buildReceiptFromAgent } from './CompletionReceiptCard.js';
import {
  finishedTaskKey,
  groupByAgeBucket,
  isEditableKeyboardTarget,
  isMergedTask,
  toggleMultiSelectId,
  type TaskGithubState,
} from './FindingsPanel/finished-buckets.js';
import {
  deriveSignalBadges,
  MoreHorizontalIcon,
  renderBadgeIcon,
  SignalCard,
  SignalCardSkeleton,
} from './FindingsPanel/SignalCard.js';

export interface FinishedViewProps {
  /** Finished/terminal tasks to group by age bucket. */
  agents: readonly AgentState[];
  /** Optional GitHub PR/issue state keyed by taskId (drives merged badges and `Select merged`). */
  githubState?: Readonly<Record<string, TaskGithubState | undefined>>;
  /** Currently selected task ID from parent navigation state. */
  selectedTaskId?: string | null;
  /** Currently selected agent ID from parent navigation state. */
  selectedAgentId?: string | null;
  /** Show exact-height aria-busy skeletons while loading initial history. */
  loading?: boolean;
  /** Task IDs currently pending deletion. */
  pendingDeletionTaskIds?: ReadonlySet<string>;
  /** Optional live task ID set gating live-only actions (`Reopen`, `Delete`). */
  liveTaskIds?: ReadonlySet<string>;
  /** Tasks already signed off by the operator so counts match UnverifiedQueueView. */
  verifiedTaskIds?: ReadonlySet<string>;
  /** Tasks waived unverified (excluded from Verified numerator and denominator). */
  waivedTaskIds?: ReadonlySet<string>;
  /** Invoked when the operator clicks a card or clicks `Open task`. */
  onOpenTask?: (agent: AgentState) => void;
  /** Invoked when the operator clicks `Reopen` on a task. */
  onReopenTask?: (taskId: string) => void;
  /** Invoked when the operator clicks `Retry` or presses `r` on the peeked task. */
  onRetryTask?: (agent: AgentState) => void;
  /** Invoked to open a confirmation dialog before deleting/killing 1+ tasks. */
  onRequestDeleteSelected?: (taskIds: string[]) => void;
  /** Invoked when deleting 2+ selected live tasks so parent can emit ONE batched undo toast. */
  onRequestDeleteBatch?: (taskIds: string[]) => void;
  /** Optional handler to open the `g v` Unverified Receipt Queue view. */
  onOpenUnverifiedQueue?: () => void;
  /** Optional clock override (ms since epoch) for deterministic rendering/tests. */
  nowMs?: number;
  /** Optional extra class name on the outer view wrapper. */
  className?: string;
}

interface PeekOutputLine {
  text: string;
  tone: 'default' | 'ok' | 'warn' | 'error';
  href?: string;
}

function buildPeekLines(agent: AgentState, githubState?: TaskGithubState): PeekOutputLine[] {
  const lines: PeekOutputLine[] = [];
  const digest = agent.completionDigest;

  const seenPrUrls = new Set<string>();
  const primaryPr = githubState?.prs?.[0];
  if (primaryPr) {
    const href = primaryPr.ref.url && /^https?:\/\//i.test(primaryPr.ref.url)
      ? primaryPr.ref.url
      : undefined;
    if (href) seenPrUrls.add(href);
    lines.push({
      text: `PR #${primaryPr.ref.number} (${primaryPr.status})`,
      href,
      tone: primaryPr.status === 'merged' ? 'ok' : 'default',
    });
  }
  if (digest?.prUrls && digest.prUrls.length > 0) {
    for (const rawUrl of digest.prUrls) {
      if (typeof rawUrl !== 'string' || !/^https?:\/\//i.test(rawUrl) || seenPrUrls.has(rawUrl)) continue;
      seenPrUrls.add(rawUrl);
      const prMatch = rawUrl.match(/\/pull\/(\d+)\b/);
      lines.push({
        text: prMatch ? `PR #${prMatch[1]}` : rawUrl,
        href: rawUrl,
        tone: 'default',
      });
    }
  }
  if (digest?.filesChanged && digest.filesChanged.length > 0) {
    const count = digest.filesChanged.length;
    lines.push({
      text: `${count} file${count === 1 ? '' : 's'} changed`,
      tone: 'default',
    });
  }
  if (digest?.verificationCommands && digest.verificationCommands.length > 0) {
    for (const cmd of digest.verificationCommands) {
      lines.push({ text: `${cmd} (exit code not recorded)`, tone: 'default' });
    }
  }
  if (digest?.testSummary) {
    const failed = /\b([1-9]\d*)\s+fail/i.test(digest.testSummary);
    lines.push({ text: digest.testSummary, tone: failed ? 'error' : 'ok' });
  }
  if (digest?.mergeCommit) {
    lines.push({
      text: `Merged commit ${digest.mergeCommit.slice(0, 7)}`,
      tone: 'default',
    });
  }
  if (digest?.bullets && digest.bullets.length > 0) {
    for (const bullet of digest.bullets) {
      lines.push({ text: bullet, tone: 'default' });
    }
  }
  if (digest?.criteriaVerdict) {
    const { pass, fail, unknown } = digest.criteriaVerdict.summary;
    if (fail > 0) {
      lines.push({
        text: `Receipt check: ${fail} failed, ${pass} passed, ${unknown} unverified`,
        tone: 'error',
      });
    } else if (unknown > 0 || pass === 0) {
      lines.push({
        text: 'Completion digest awaiting operator sign-off (unverified)',
        tone: 'warn',
      });
    } else {
      lines.push({
        text: `Completion receipt verified (${pass}/${pass} checks passed)`,
        tone: 'ok',
      });
    }
  } else if (agent.launchFailure) {
    lines.push({ text: `Did not start: ${agent.launchFailure}`, tone: 'error' });
  } else if (agent.taskStatus === 'terminated' && agent.reapOutcome === 'delivered_then_hung') {
    lines.push({ text: 'Delivered merged PR before session hung and was reaped', tone: 'warn' });
  }

  if (lines.length === 0 && agent.description) {
    const rawLines = agent.description.split('\n').map((l) => l.trim()).filter(Boolean);
    for (const line of rawLines) {
      lines.push({ text: line, tone: 'default' });
    }
  }

  if (lines.length === 0 && agent.events.length > 0) {
    for (const event of agent.events.slice(-20)) {
      const text = event.type === 'tool_use'
        ? `tool: ${event.toolName}`
        : event.type;
      lines.push({ text, tone: 'default' });
    }
  }

  if (lines.length === 0) {
    lines.push({ text: 'No digest or output lines recorded yet.', tone: 'default' });
  }

  return lines.slice(-20);
}

/**
 * Full main-canvas view for finished tasks (I-03).
 * Swaps cleanly into `#main-content` when the operator selects `Finished`,
 * pairing age-bucketed `@container` Signal Cards with an anchored `Space`
 * Quick-Peek pane and safe multi-select (`x` selects; `Ctrl/Cmd+Shift+Backspace`
 * requests delete confirmation; `Shift+X` is never bound to kill).
 */
export function FinishedView({
  agents,
  githubState,
  selectedTaskId = null,
  selectedAgentId = null,
  loading = false,
  pendingDeletionTaskIds,
  liveTaskIds,
  verifiedTaskIds,
  waivedTaskIds,
  onOpenTask,
  onReopenTask,
  onRetryTask,
  onRequestDeleteSelected,
  onRequestDeleteBatch,
  onOpenUnverifiedQueue,
  nowMs,
  className,
}: FinishedViewProps): React.ReactElement {
  const buckets = useMemo(() => groupByAgeBucket(agents, nowMs), [agents, nowMs]);
  const orderedAgents = useMemo(() => buckets.flatMap((bucket) => bucket.items), [buckets]);

  const [focusedKey, setFocusedKey] = useState<string | null>(() => {
    if (selectedTaskId) return selectedTaskId;
    if (selectedAgentId) return selectedAgentId;
    return orderedAgents[0] ? finishedTaskKey(orderedAgents[0]) : null;
  });
  const [peekOpen, setPeekOpen] = useState(true);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false);

  const headerMenuRef = useRef<HTMLDivElement>(null);
  const headerMenuTriggerRef = useRef<HTMLButtonElement>(null);
  const headerMenuId = useId();

  useEffect(() => {
    if (!headerMenuOpen) return;
    function onDocMouseDown(event: MouseEvent): void {
      if (headerMenuRef.current && !headerMenuRef.current.contains(event.target as Node)) {
        setHeaderMenuOpen(false);
      }
    }
    function onDocKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setHeaderMenuOpen(false);
        queueMicrotask(() => headerMenuTriggerRef.current?.focus());
      }
    }
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onDocKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onDocKeyDown);
    };
  }, [headerMenuOpen]);

  // Sync focus when the externally selected task changes.
  useEffect(() => {
    if (selectedTaskId && orderedAgents.some((a) => finishedTaskKey(a) === selectedTaskId)) {
      setFocusedKey(selectedTaskId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only re-sync on external selection change
  }, [selectedTaskId]);

  // Fall back to the first task only when the list changes and focusedKey disappears.
  useEffect(() => {
    setFocusedKey((current) => {
      if (current && orderedAgents.some((a) => finishedTaskKey(a) === current)) {
        return current;
      }
      if (selectedTaskId && orderedAgents.some((a) => finishedTaskKey(a) === selectedTaskId)) {
        return selectedTaskId;
      }
      return orderedAgents[0] ? finishedTaskKey(orderedAgents[0]) : null;
    });
  }, [orderedAgents, selectedTaskId]);

  const focusedIndex = orderedAgents.findIndex((a) => finishedTaskKey(a) === focusedKey);
  const peekedAgent = focusedIndex >= 0 ? orderedAgents[focusedIndex]! : orderedAgents[0] ?? null;

  const mergedIds = useMemo(() => {
    const ids: string[] = [];
    for (const agent of orderedAgents) {
      const gh = agent.taskId ? githubState?.[agent.taskId] : undefined;
      if (isMergedTask(agent, gh)) {
        ids.push(finishedTaskKey(agent));
      }
    }
    return ids;
  }, [orderedAgents, githubState]);

  const isLiveTaskId = (taskId: string | undefined): boolean => {
    if (!taskId) return false;
    return liveTaskIds ? liveTaskIds.has(taskId) : true;
  };

  const isLiveAgent = (agent: AgentState): boolean => {
    return liveTaskIds ? Boolean(agent.taskId && liveTaskIds.has(agent.taskId)) : true;
  };

  const receiptStats = useMemo(() => {
    return computeReceiptVerificationStats(
      orderedAgents.map((agent) => {
        const gh = agent.taskId ? githubState?.[agent.taskId] : undefined;
        const operatorVerified = Boolean(agent.taskId && verifiedTaskIds?.has(agent.taskId));
        const receipt = buildReceiptFromAgent(agent, gh, { operatorVerified });
        const waived = Boolean(agent.taskId && waivedTaskIds?.has(agent.taskId));
        return { status: receipt.status, waived };
      }),
    );
  }, [orderedAgents, githubState, verifiedTaskIds, waivedTaskIds]);

  const liveSelectedIds = useMemo(() => {
    const candidateIds = selectedIds.size > 0
      ? [...selectedIds]
      : peekedAgent && peekedAgent.taskId
        ? [peekedAgent.taskId]
        : [];
    return liveTaskIds ? candidateIds.filter((id) => liveTaskIds.has(id)) : candidateIds;
  }, [selectedIds, peekedAgent, liveTaskIds]);

  function dispatchDeleteIds(liveIds: string[]): void {
    if (liveIds.length === 0) return;
    if (liveIds.length >= 2 && onRequestDeleteBatch) {
      onRequestDeleteBatch(liveIds);
      return;
    }
    onRequestDeleteSelected?.(liveIds);
  }

  function handleToggleCheck(taskId: string): void {
    setSelectedIds((prev) => toggleMultiSelectId(prev, taskId));
  }

  function handleSelectMerged(): void {
    setSelectedIds(new Set(mergedIds));
  }

  function handleSelectAll(): void {
    setSelectedIds(new Set(orderedAgents.map((a) => finishedTaskKey(a))));
    setHeaderMenuOpen(false);
  }

  function handleClearSelection(): void {
    setSelectedIds(new Set());
    setHeaderMenuOpen(false);
  }

  function handleDeleteSelected(): void {
    if (liveSelectedIds.length === 0) return;
    setHeaderMenuOpen(false);
    dispatchDeleteIds(liveSelectedIds);
  }

  function handleCardRequestKill(killTarget: AgentState): void {
    if (selectedIds.size > 0) {
      const ids = liveTaskIds
        ? [...selectedIds].filter((id) => liveTaskIds.has(id))
        : [...selectedIds];
      dispatchDeleteIds(ids);
      return;
    }
    if (killTarget.taskId && isLiveTaskId(killTarget.taskId)) {
      dispatchDeleteIds([killTarget.taskId]);
    }
  }

  function handleViewKeyDown(event: React.KeyboardEvent<HTMLElement>): void {
    if (isEditableKeyboardTarget(event.target)) return;

    // Kill chord: strictly Ctrl/Cmd+Shift+Backspace (Shift+X is banned).
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      handleDeleteSelected();
      return;
    }

    if (event.key === 'X' && event.shiftKey && !event.ctrlKey && !event.metaKey) {
      return;
    }

    if (event.key === 'Escape') {
      if (headerMenuOpen) {
        event.preventDefault();
        event.stopPropagation();
        setHeaderMenuOpen(false);
        return;
      }
      if (selectedIds.size > 0) {
        event.preventDefault();
        event.stopPropagation();
        setSelectedIds(new Set());
        return;
      }
      if (peekOpen) {
        event.preventDefault();
        event.stopPropagation();
        setPeekOpen(false);
      }
      return;
    }

    if (event.key === 'ArrowDown' || (event.key === 'j' && !event.ctrlKey && !event.metaKey && !event.altKey)) {
      if (orderedAgents.length === 0) return;
      event.preventDefault();
      const nextIdx = focusedIndex < 0 ? 0 : Math.min(orderedAgents.length - 1, focusedIndex + 1);
      setFocusedKey(finishedTaskKey(orderedAgents[nextIdx]!));
      return;
    }

    if (event.key === 'ArrowUp' || (event.key === 'k' && !event.ctrlKey && !event.metaKey && !event.altKey)) {
      if (orderedAgents.length === 0) return;
      event.preventDefault();
      const prevIdx = focusedIndex <= 0 ? 0 : focusedIndex - 1;
      setFocusedKey(finishedTaskKey(orderedAgents[prevIdx]!));
      return;
    }

    if (event.key === ' ') {
      const targetEl = event.target instanceof Element ? event.target : null;
      if (targetEl?.closest('button, a, [role="menuitem"], [role="checkbox"]')) return;
      // Card-level Space handler invokes onPeek directly; avoid double-toggling here.
      if (targetEl?.matches('[data-testid="signal-card"]')) return;
      event.preventDefault();
      setPeekOpen((prev) => !prev);
      return;
    }

    if (event.key === 'x' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const targetEl = event.target instanceof Element ? event.target : null;
      // Card-level `x` handler already toggles via onToggleCheck; avoid double-toggling.
      if (targetEl?.closest('[data-testid="signal-card"]')) return;
      if (!peekedAgent) return;
      event.preventDefault();
      handleToggleCheck(finishedTaskKey(peekedAgent));
      return;
    }

    if (event.key === 'r' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      if (isAnyGChordArmed()) return;
      if (!peekedAgent || !onRetryTask) return;
      event.preventDefault();
      onRetryTask(peekedAgent);
    }
  }

  const peekGithubState = peekedAgent?.taskId ? githubState?.[peekedAgent.taskId] : undefined;
  const peekBadges = peekedAgent
    ? deriveSignalBadges(peekedAgent, peekGithubState, nowMs)
    : [];
  const peekLines = peekedAgent ? buildPeekLines(peekedAgent, peekGithubState) : [];

  return (
    <section
      className={`finished-view${className ? ` ${className}` : ''}`}
      data-testid="finished-view"
      aria-label="Finished tasks"
      tabIndex={-1}
      onKeyDown={handleViewKeyDown}
    >
      {/* Left rail: header + selection toolbar + age-bucketed Signal Cards */}
      <div className="finished-rail">
        <header className="finished-rail__header">
          <h1 className="finished-rail__title" data-testid="finished-view-heading">
            FINISHED · {agents.length}
          </h1>
          <div className="finished-rail__controls" ref={headerMenuRef}>
            <button
              type="button"
              className="signal-card__action-btn"
              data-testid="finished-select-merged"
              disabled={mergedIds.length === 0}
              onClick={handleSelectMerged}
            >
              Select merged
            </button>
            <button
              ref={headerMenuTriggerRef}
              type="button"
              className="signal-card__overflow-btn"
              aria-label="Finished list actions"
              aria-haspopup="menu"
              aria-expanded={headerMenuOpen}
              aria-controls={headerMenuOpen ? headerMenuId : undefined}
              data-testid="finished-header-overflow"
              onClick={() => setHeaderMenuOpen((prev) => !prev)}
            >
              <MoreHorizontalIcon />
            </button>
            {headerMenuOpen && (
              <div
                id={headerMenuId}
                role="menu"
                className="signal-card__menu"
                aria-label="Finished list actions"
              >
                <button
                  type="button"
                  role="menuitem"
                  className="signal-card__menu-item"
                  disabled={orderedAgents.length === 0}
                  onClick={handleSelectAll}
                >
                  <span>Select all</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="signal-card__menu-item"
                  disabled={selectedIds.size === 0}
                  onClick={handleClearSelection}
                >
                  <span>Clear selection</span>
                  <span className="signal-card__menu-shortcut">Esc</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="signal-card__menu-item signal-card__menu-item--danger"
                  disabled={selectedIds.size === 0 || liveSelectedIds.length === 0}
                  title={selectedIds.size > 0 && liveSelectedIds.length === 0 ? 'Selected tasks are archive-only' : undefined}
                  onClick={handleDeleteSelected}
                >
                  <span>Delete selected</span>
                </button>
              </div>
            )}
          </div>
        </header>

        {selectedIds.size > 0 && (
          <div
            className="finished-selection-bar"
            role="toolbar"
            aria-label="Selected tasks"
            data-testid="finished-selection-toolbar"
          >
            <span className="finished-selection-bar__count">
              {selectedIds.size} selected
            </span>
            <div className="finished-selection-bar__actions">
              <button
                type="button"
                className="signal-card__action-btn"
                onClick={handleClearSelection}
              >
                Clear (Esc)
              </button>
              <button
                type="button"
                className="signal-card__action-btn signal-card__action-btn--danger"
                data-testid="finished-delete-selected"
                disabled={liveSelectedIds.length === 0}
                title={liveSelectedIds.length === 0 ? 'Selected tasks are archive-only' : undefined}
                onClick={handleDeleteSelected}
              >
                Stop/Delete
              </button>
            </div>
          </div>
        )}

        <div className="finished-rail__scroll" aria-busy={loading || undefined}>
          {loading ? (
            <div className="finished-bucket__list" data-testid="finished-skeleton-list">
              <SignalCardSkeleton count={4} />
            </div>
          ) : buckets.length === 0 ? (
            <div className="finished-empty" data-testid="finished-empty-state">
              No finished tasks yet.
            </div>
          ) : (
            buckets.map((bucket) => (
              <section
                key={bucket.id}
                className="finished-bucket"
                aria-label={bucket.heading}
                data-testid={`finished-bucket-${bucket.id}`}
              >
                <h2 className="finished-bucket__heading">{bucket.heading}</h2>
                <ul role="list" className="finished-bucket__list">
                  {bucket.items.map((agent) => {
                    const key = finishedTaskKey(agent);
                    const gh = agent.taskId ? githubState?.[agent.taskId] : undefined;
                    const isSelected = focusedKey === key;
                    const isChecked = selectedIds.has(key);
                    const isPendingDelete = Boolean(
                      agent.taskId && pendingDeletionTaskIds?.has(agent.taskId),
                    );
                    const isLive = isLiveAgent(agent);
                    const showFreshness = !isMergedTask(agent, gh)
                      && deriveSignalBadges(agent, gh, nowMs)
                        .some((badge) => badge.id === 'receipt' && (badge.label === 'unverified' || badge.label === 'missing-digest'));

                    return (
                      <li key={key} className="finished-bucket__item">
                        <SignalCard
                          agent={agent}
                          githubState={gh}
                          active={isSelected}
                          checked={isChecked}
                          selectable
                          pendingDeletion={isPendingDelete}
                          freshnessIso={showFreshness ? agent.finishedAt : undefined}
                          nowMs={nowMs}
                          primaryAction={
                            agent.taskId && onReopenTask
                              ? {
                                id: 'reopen',
                                label: 'Reopen',
                                disabled: !isLive,
                                title: isLive ? undefined : 'Archive-only task — reopen unavailable',
                                onSelect: () => {
                                  if (isLive) onReopenTask(agent.taskId!);
                                },
                              }
                              : undefined
                          }
                          overflowActions={[
                            ...(onOpenTask
                              ? [{
                                id: 'open',
                                label: 'Open task',
                                onSelect: () => onOpenTask(agent),
                              }]
                              : []),
                            ...(onRetryTask
                              ? [{
                                id: 'retry',
                                label: 'Retry',
                                shortcut: 'r',
                                onSelect: () => onRetryTask(agent),
                              }]
                              : []),
                            ...((onRequestDeleteSelected || onRequestDeleteBatch) && agent.taskId
                              ? [{
                                id: 'delete',
                                label: 'Delete',
                                danger: true,
                                disabled: !isLive,
                                title: isLive ? undefined : 'Archive-only task — delete unavailable',
                                onSelect: () => {
                                  if (isLive) dispatchDeleteIds([agent.taskId!]);
                                },
                              }]
                              : []),
                          ]}
                          onSelect={(selected) => {
                            setFocusedKey(finishedTaskKey(selected));
                            onOpenTask?.(selected);
                          }}
                          onPeek={(peekTarget) => {
                            const targetKey = finishedTaskKey(peekTarget);
                            if (focusedKey === targetKey) {
                              setPeekOpen((prev) => !prev);
                            } else {
                              setFocusedKey(targetKey);
                              setPeekOpen(true);
                            }
                          }}
                          onToggleCheck={handleToggleCheck}
                          onRequestKill={handleCardRequestKill}
                        />
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))
          )}
        </div>
      </div>

      {/* Right canvas: anchored Space Quick-Peek pane + 3 KPI summary tiles */}
      <div className="finished-canvas">
        <div className="finished-peek-anchor">
          <div className="finished-peek-intro">
            <div className="finished-peek-intro__row">
              <h2 className="finished-peek-intro__heading">
                <span>Quick-Peek</span>
                <kbd className="finished-kbd">Space</kbd>
              </h2>
            </div>
            <p className="finished-peek-intro__hint">
              Press <kbd className="finished-kbd">Space</kbd> to peek, <kbd className="finished-kbd">x</kbd> to select, or{' '}
              <kbd className="finished-kbd">Ctrl+Shift+Backspace</kbd> to stop or delete.
            </p>
          </div>

          {!peekOpen ? (
            <div className="finished-peek-card finished-peek-card--closed" data-testid="finished-peek-closed">
              Quick-Peek collapsed. Press <kbd className="finished-kbd">Space</kbd> to reopen.
            </div>
          ) : peekedAgent ? (
            <div className="finished-peek-card" data-testid="finished-peek-pane">
              <div className="finished-peek-card__head">
                <div className="finished-peek-card__titles">
                  <span className="finished-peek-card__eyebrow">
                    QUICK-PEEK · LAST 20 LINES
                  </span>
                  <h3 className="finished-peek-card__title">
                    {peekedAgent.taskName?.trim() || peekedAgent.agentId}
                  </h3>
                  {peekBadges.length > 0 && (
                    <div className="signal-card__slot-badges">
                      {peekBadges.map((badge) => (
                        <span
                          key={badge.id}
                          className={`signal-pill signal-pill--${badge.tone}`}
                        >
                          {badge.icon && (
                            <span className="signal-pill__icon" aria-hidden="true">
                              {renderBadgeIcon(badge.icon)}
                            </span>
                          )}
                          <span>{badge.label}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="finished-peek-card__actions">
                  {onOpenTask && (
                    <button
                      type="button"
                      className="signal-card__action-btn signal-card__action-btn--primary"
                      onClick={() => onOpenTask(peekedAgent)}
                    >
                      Open task
                    </button>
                  )}
                  {peekedAgent.taskId && onReopenTask && (
                    <button
                      type="button"
                      className="signal-card__action-btn"
                      data-testid="finished-peek-reopen"
                      disabled={!isLiveAgent(peekedAgent)}
                      title={isLiveAgent(peekedAgent) ? undefined : 'Archive-only task — reopen unavailable'}
                      onClick={() => {
                        if (isLiveAgent(peekedAgent)) onReopenTask(peekedAgent.taskId!);
                      }}
                    >
                      Reopen
                    </button>
                  )}
                  {onRetryTask && (
                    <button
                      type="button"
                      className="signal-card__action-btn"
                      onClick={() => onRetryTask(peekedAgent)}
                    >
                      Retry (r)
                    </button>
                  )}
                </div>
              </div>

              <ul className="finished-peek-card__output" aria-label="Task digest and output lines">
                {peekLines.map((line, index) => (
                  <li
                    key={index}
                    className={`finished-peek-card__line${line.tone !== 'default' ? ` finished-peek-card__line--${line.tone}` : ''}`}
                  >
                    {line.href ? (
                      <a
                        href={line.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="finished-peek-card__link"
                      >
                        {line.text}
                      </a>
                    ) : (
                      line.text
                    )}
                  </li>
                ))}
              </ul>

              <div className="finished-peek-card__legend">
                <span className="finished-peek-card__keys">
                  <span className="finished-peek-card__key-item">
                    <kbd className="finished-kbd">Space</kbd> close peek
                  </span>
                  <span className="finished-peek-card__key-item">
                    <kbd className="finished-kbd">x</kbd> multi-select
                  </span>
                  <span className="finished-peek-card__key-item">
                    <kbd className="finished-kbd">Ctrl+Shift+Backspace</kbd> stop/kill
                  </span>
                </span>
              </div>
            </div>
          ) : (
            <div className="finished-peek-card finished-peek-card--closed" data-testid="finished-peek-empty">
              Select a finished task to inspect its digest and output summary.
            </div>
          )}
        </div>

        {/* Bottom 3 summary KPI tiles */}
        <div className="finished-kpis" aria-label="Finished view metrics">
          <div className="finished-kpi">
            <span className="finished-kpi__label">Verified receipts</span>
            <span className="finished-kpi__value">{receiptStats.verified}</span>
            <span className="finished-kpi__sub">
              {agents.length === 0
                ? 'No finished tasks yet'
                : receiptStats.attention > 0
                  ? `${receiptStats.attention} awaiting review`
                  : 'All receipts verified'}
            </span>
          </div>
          <div className="finished-kpi">
            <span className="finished-kpi__label">Awaiting review</span>
            <span className="finished-kpi__value">{receiptStats.attention}</span>
            <span className="finished-kpi__sub">
              {`${receiptStats.missingDigest} missing digest · ${receiptStats.unverified} unverified · ${receiptStats.failed} failed`}
            </span>
          </div>
          <div className="finished-kpi">
            <span className="finished-kpi__label">Total / Merged</span>
            <span className="finished-kpi__value" data-testid="finished-kpi-total-merged">
              {agents.length} / {mergedIds.length}
            </span>
            <span className="finished-kpi__sub">
              {receiptStats.attention} unverified ({receiptStats.missingDigest}+{receiptStats.unverified}+{receiptStats.failed}) · {receiptStats.verified} verified{receiptStats.waived > 0 ? ` · ${receiptStats.waived} waived` : ''}
            </span>
            {receiptStats.attention > 0 && onOpenUnverifiedQueue && (
              <button
                type="button"
                className="finished-kpi__action"
                data-testid="finished-open-unverified-queue"
                onClick={onOpenUnverifiedQueue}
              >
                Unverified queue (g v)
              </button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
