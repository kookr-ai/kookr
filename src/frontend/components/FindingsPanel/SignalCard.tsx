import React, { useEffect, useId, useRef, useState } from 'react';
import type { AgentState } from '../../../shared/protocol.js';
import {
  formatCost,
  formatDuration,
  formatTokens,
} from '../../presentation.js';
import { agentProjectLabel } from './shared.js';
import { deriveDeterministicReceipt } from '../../../shared/contracts/completion-receipt.js';
import {
  computeFreshnessCue,
  formatShortClockTime,
  isEditableKeyboardTarget,
  isMergedTask,
  type TaskGithubState,
} from './finished-buckets.js';

export type SignalPillTone = 'neutral' | 'teal' | 'green' | 'amber' | 'red';

export type SignalBadgeIcon = 'check' | 'warn' | 'error' | 'clock' | 'merge' | 'minus';

export interface SignalBadge {
  id: string;
  label: string;
  tone: SignalPillTone;
  icon?: SignalBadgeIcon;
  srLabel?: string;
  title?: string;
}

export interface SignalCardAction {
  id: string;
  label: string;
  onSelect: () => void;
  ariaLabel?: string;
  title?: string;
  disabled?: boolean;
  danger?: boolean;
  primary?: boolean;
  shortcut?: string;
}

export interface SignalCardProps {
  agent: AgentState;
  githubState?: TaskGithubState;
  /** True when this card is the active/peeked item. */
  active?: boolean;
  /** True when this card is checked for safe `x` multi-select. */
  checked?: boolean;
  /** Display the safe multi-select checkbox button in Slot 1. */
  selectable?: boolean;
  pendingDeletion?: boolean;
  /** Optional explicit badges; when omitted, badges are derived semantically from agent + PR state. */
  badges?: readonly SignalBadge[];
  /** Explicit ISO timestamp to render the `stale · Nm` freshness clock cue. */
  freshnessIso?: string;
  /** Current clock ms for deterministic freshness/duration formatting. */
  nowMs?: number;
  /** Visible primary action button (max 2 visible verbs total). */
  primaryAction?: SignalCardAction;
  /** Visible secondary action button (max 2 visible verbs total). */
  secondaryAction?: SignalCardAction;
  /** Overflow items rendered inside the `⋯` menu. */
  overflowActions?: readonly SignalCardAction[];
  onSelect?: (agent: AgentState) => void;
  /** Triggered by `Space` when focus is on the card itself (never shifts rail scroll). */
  onPeek?: (agent: AgentState) => void;
  /** Triggered by `x` or clicking the checkbox (safe multi-select, never kills). */
  onToggleCheck?: (taskId: string) => void;
  /** Triggered strictly by `Ctrl/Cmd+Shift+Backspace` (never `Shift+X`). */
  onRequestKill?: (agent: AgentState) => void;
  /** Optional extra badges (e.g. chain/loop indicators) when needed. */
  extraContent?: React.ReactNode;
}

/* -------------------------------------------------------------------------
   Crisp inline SVG icons (zero OS emojis)
   ------------------------------------------------------------------------- */

export function ClockIcon(): React.ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <polyline points="12 7 12 12 15 14" />
    </svg>
  );
}

export function CheckCircleIcon(): React.ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

export function AlertTriangleIcon(): React.ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  );
}

export function XCircleIcon(): React.ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <line x1="15" y1="9" x2="9" y2="15" />
      <line x1="9" y1="9" x2="15" y2="15" />
    </svg>
  );
}

export function MinusCircleIcon(): React.ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <line x1="8" y1="12" x2="16" y2="12" />
    </svg>
  );
}

export function GitMergeIcon(): React.ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="18" cy="18" r="3" />
      <circle cx="6" cy="6" r="3" />
      <path d="M6 21V9a9 9 0 0 0 9 9" />
    </svg>
  );
}

export function MoreHorizontalIcon(): React.ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="19" cy="12" r="2" />
    </svg>
  );
}

export function ThumbUpIcon(): React.ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3H14Z" />
      <path d="M7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3" />
    </svg>
  );
}

export function ThumbDownIcon(): React.ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 15v4a3 3 0 0 0 3 3l4-9V2H5.72a2 2 0 0 0-2 1.7l-1.38 9a2 2 0 0 0 2 2.3H10Z" />
      <path d="M17 2h2.67A2.31 2.31 0 0 1 22 4v7a2.31 2.31 0 0 1-2.33 2H17" />
    </svg>
  );
}

function CheckMarkIcon(): React.ReactElement {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

export function renderBadgeIcon(icon: SignalBadgeIcon | undefined): React.ReactElement | null {
  switch (icon) {
    case 'check': return <CheckCircleIcon />;
    case 'warn': return <AlertTriangleIcon />;
    case 'error': return <XCircleIcon />;
    case 'clock': return <ClockIcon />;
    case 'merge': return <GitMergeIcon />;
    case 'minus': return <MinusCircleIcon />;
    case undefined: return null;
  }
}

/**
 * Derive semantic status pills matching the I-03 / I-07 truth contract:
 * - Merged pills use teal/amber/neutral ONLY (never red).
 * - Verification state aligns strictly with `deriveDeterministicReceipt`
 *   (command exit codes, structured `criteriaVerdict`, and test summary
 *   failures — never raw agent prose).
 * - Missing digests surface distinctly as `missing-digest` rather than silent pass.
 * - Failed / terminated tasks use red only for genuine non-merged failures.
 */
export function deriveSignalBadges(
  agent: AgentState,
  githubState?: TaskGithubState,
  nowMs?: number,
  freshnessIso?: string,
): SignalBadge[] {
  const badges: SignalBadge[] = [];
  const merged = isMergedTask(agent, githubState);
  const pr = githubState?.prs?.[0];
  const hasFailedCheck = githubState?.prs?.some((p) => p.checks.some((c) => c.conclusion === 'failure')) ?? false;
  const digest = agent.completionDigest;

  if (merged) {
    if (agent.reapOutcome === 'delivered_then_hung') {
      badges.push({
        id: 'merged',
        label: 'merged · hung after',
        tone: 'amber',
        icon: 'merge',
        title: 'Delivered a merged PR before the session hung and was reaped',
      });
    } else if (hasFailedCheck) {
      badges.push({
        id: 'merged',
        label: 'merged · billing CI',
        tone: 'amber',
        icon: 'merge',
        title: pr ? `PR #${pr.ref.number} merged with non-blocking check notice` : 'Merged with check notice',
      });
    } else {
      badges.push({
        id: 'merged',
        label: 'merged · clean',
        tone: 'teal',
        icon: 'merge',
        title: pr ? `PR #${pr.ref.number} merged cleanly` : 'Merged cleanly',
      });
    }
  } else if (agent.taskStatus === 'cancelled') {
    badges.push({
      id: 'status',
      label: 'cancelled',
      tone: 'neutral',
      icon: 'minus',
    });
  } else if (agent.launchFailure) {
    badges.push({
      id: 'status',
      label: 'did not start',
      tone: 'red',
      icon: 'error',
      title: agent.launchFailure,
    });
  } else if (agent.taskStatus === 'terminated') {
    badges.push({
      id: 'status',
      label: 'failed',
      tone: 'red',
      icon: 'error',
    });
  }

  const receipt = deriveDeterministicReceipt({
    claimedGoal: agent.taskName ?? agent.agentId,
    hasDigest: Boolean(digest),
    commands: (digest?.verificationCommands ?? []).map((command) => ({
      command,
      exitCode: null,
      summary: 'exit code not recorded',
    })),
    criteriaSummary: digest?.criteriaVerdict?.summary ?? null,
    testSummary: digest?.testSummary ?? null,
    filesChanged: digest ? digest.filesChanged.length : null,
  });

  if (receipt.status === 'failed') {
    badges.push({
      id: 'receipt',
      label: 'failed',
      // Never render red on merged PR cards — keep non-blocking post-merge failures amber.
      tone: merged ? 'amber' : 'red',
      icon: merged ? 'warn' : 'error',
      title: receipt.gateReason,
    });
  } else if (receipt.status === 'verified') {
    badges.push({
      id: 'receipt',
      label: 'verified',
      tone: 'green',
      icon: 'check',
      title: receipt.gateReason,
    });
  } else if (receipt.status === 'missing-digest') {
    if (agent.taskStatus === 'completed') {
      badges.push({
        id: 'receipt',
        label: 'missing-digest',
        tone: 'amber',
        icon: 'warn',
        title: receipt.gateReason,
      });
    }
  } else {
    badges.push({
      id: 'receipt',
      label: 'unverified',
      tone: 'amber',
      icon: 'warn',
      title: receipt.gateReason,
    });
  }

  const cue = freshnessIso ? computeFreshnessCue(freshnessIso, nowMs) : null;
  if (cue?.stale && !merged) {
    badges.push({
      id: 'freshness',
      label: cue.label,
      tone: 'amber',
      icon: 'clock',
      srLabel: cue.srLabel,
      title: cue.srLabel,
    });
  }

  return badges;
}

function buildMetaText(agent: AgentState): string {
  const parts: string[] = [];
  const usage = agent.tokenUsage;
  if (usage) {
    const totalTokens = usage.inputTokens + usage.outputTokens;
    if (totalTokens > 0) {
      parts.push(`${formatTokens(totalTokens)} tok`);
    } else if (usage.costUsd > 0) {
      parts.push(formatCost(usage.costUsd));
    }
  }
  const duration = formatDuration(agent.startedAt, agent.finishedAt);
  if (duration) parts.push(duration);
  const clock = formatShortClockTime(agent.finishedAt);
  if (clock) parts.push(clock);
  return parts.join(' · ');
}

export function SignalCard({
  agent,
  githubState,
  active = false,
  checked = false,
  selectable = false,
  pendingDeletion = false,
  badges,
  freshnessIso,
  nowMs,
  primaryAction,
  secondaryAction,
  overflowActions = [],
  onSelect,
  onPeek,
  onToggleCheck,
  onRequestKill,
  extraContent,
}: SignalCardProps): React.ReactElement {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();

  useEffect(() => {
    if (!menuOpen) return;
    function onDocMouseDown(event: MouseEvent): void {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    }
    function onDocKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setMenuOpen(false);
        queueMicrotask(() => menuTriggerRef.current?.focus());
      }
    }
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onDocKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onDocKeyDown);
    };
  }, [menuOpen]);

  const title = agent.taskName?.trim() || agent.agentId;
  const project = agentProjectLabel(agent);
  const resolvedBadges = badges ?? deriveSignalBadges(agent, githubState, nowMs, freshnessIso);
  const metaText = buildMetaText(agent);
  const visibleActions = [primaryAction, secondaryAction].filter(
    (action): action is SignalCardAction => action !== undefined,
  );
  const taskKey = agent.taskId ?? agent.agentId;

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>): void {
    if (isEditableKeyboardTarget(event.target)) return;

    // Kill chord is strictly Ctrl/Cmd+Shift+Backspace. Shift+X is explicitly banned.
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'Backspace') {
      event.preventDefault();
      event.stopPropagation();
      if (!pendingDeletion) onRequestKill?.(agent);
      return;
    }

    if (event.key === 'X' && event.shiftKey && !event.ctrlKey && !event.metaKey) {
      return;
    }

    // Safe multi-select toggle (never kills).
    if (event.key === 'x' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      if (agent.taskId && onToggleCheck) {
        onToggleCheck(agent.taskId);
      } else if (onToggleCheck) {
        onToggleCheck(agent.agentId);
      }
      return;
    }

    // Space triggers anchored Quick-Peek only when focus sits on the card itself.
    if (event.key === ' ' && event.target === event.currentTarget) {
      event.preventDefault();
      onPeek?.(agent);
    }
  }

  const cardClass = [
    'signal-card',
    active ? 'signal-card--active' : '',
    checked ? 'signal-card--checked' : '',
    pendingDeletion ? 'signal-card--pending-deletion' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className="signal-card-container">
      <article
        className={cardClass}
        data-testid="signal-card"
        data-task-id={agent.taskId}
        data-agent-id={agent.agentId}
        data-active={active ? 'true' : undefined}
        data-checked={checked ? 'true' : undefined}
        tabIndex={0}
        aria-label={title}
        aria-current={active ? 'true' : undefined}
        onKeyDown={handleKeyDown}
        onClick={() => {
          if (pendingDeletion) return;
          onSelect?.(agent);
        }}
      >
        {/* Slot 1: Readable 2-line title + safe multi-select checkbox + max 2 verbs + overflow */}
        <div className="signal-card__slot-title">
          <div className="signal-card__title-group">
            {selectable && (
              <button
                type="button"
                className="signal-card__check"
                role="checkbox"
                aria-checked={checked}
                aria-label={`Select ${title}`}
                data-testid="signal-card-checkbox"
                disabled={pendingDeletion}
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleCheck?.(taskKey);
                }}
              >
                <span className="signal-card__check-box" aria-hidden="true">
                  {checked && <CheckMarkIcon />}
                </span>
              </button>
            )}
            <h3 className="signal-card__title" title={title}>
              {title}
            </h3>
          </div>

          {(visibleActions.length > 0 || overflowActions.length > 0) && (
            <div
              className="signal-card__actions"
              ref={menuWrapRef}
              onClick={(event) => event.stopPropagation()}
            >
              {visibleActions.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  className={[
                    'signal-card__action-btn',
                    action.primary ? 'signal-card__action-btn--primary' : '',
                    action.danger ? 'signal-card__action-btn--danger' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  aria-label={action.ariaLabel ?? action.label}
                  title={action.title}
                  disabled={pendingDeletion || action.disabled}
                  onClick={() => action.onSelect()}
                >
                  {action.label}
                </button>
              ))}

              {overflowActions.length > 0 && (
                <>
                  <button
                    ref={menuTriggerRef}
                    type="button"
                    className="signal-card__overflow-btn"
                    aria-label={`More actions for ${title}`}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen}
                    aria-controls={menuOpen ? menuId : undefined}
                    data-testid="signal-card-overflow-trigger"
                    disabled={pendingDeletion}
                    onClick={() => setMenuOpen((prev) => !prev)}
                  >
                    <MoreHorizontalIcon />
                  </button>
                  {menuOpen && (
                    <div
                      id={menuId}
                      role="menu"
                      className="signal-card__menu"
                      aria-label={`Actions for ${title}`}
                    >
                      {overflowActions.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          role="menuitem"
                          className={`signal-card__menu-item${item.danger ? ' signal-card__menu-item--danger' : ''}`}
                          aria-label={item.ariaLabel ?? item.label}
                          title={item.title}
                          disabled={item.disabled}
                          onClick={() => {
                            setMenuOpen(false);
                            item.onSelect();
                          }}
                        >
                          <span>{item.label}</span>
                          {item.shortcut && (
                            <span className="signal-card__menu-shortcut">{item.shortcut}</span>
                          )}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* Slot 2: Semantic status pills + optional freshness clock */}
        {resolvedBadges.length > 0 && (
          <div className="signal-card__slot-badges">
            {resolvedBadges.map((badge) => (
              <span
                key={badge.id}
                className={[
                  'signal-pill',
                  `signal-pill--${badge.tone}`,
                  badge.id === 'freshness' ? 'signal-pill--freshness' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                title={badge.title}
                data-badge-id={badge.id}
              >
                {badge.icon && (
                  <span className="signal-pill__icon" aria-hidden="true">
                    {renderBadgeIcon(badge.icon)}
                  </span>
                )}
                <span>{badge.label}</span>
                {badge.srLabel && <span className="sr-only">. {badge.srLabel}</span>}
              </span>
            ))}
          </div>
        )}

        {/* Slot 3: Project left, tabular-nums meta right */}
        <div className="signal-card__slot-meta">
          <span className="signal-card__project" title={agent.cwd}>
            {project}
          </span>
          {metaText && (
            <span className="signal-card__meta">
              {metaText}
            </span>
          )}
        </div>

        {extraContent && <div className="signal-card__extra">{extraContent}</div>}
      </article>
    </div>
  );
}

/**
 * Exact-height (92px) loading placeholder preventing layout shift (CLS <= 0.01).
 */
export function SignalCardSkeleton({ count = 1 }: { count?: number }): React.ReactElement {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <div
          key={index}
          className="signal-card-skeleton"
          role="status"
          aria-busy="true"
          aria-label="Loading finished task"
          data-testid="signal-card-skeleton"
        >
          <span className="signal-card-skeleton__line signal-card-skeleton__line--title" aria-hidden="true" />
          <span className="signal-card-skeleton__line signal-card-skeleton__line--badges" aria-hidden="true" />
          <span className="signal-card-skeleton__line signal-card-skeleton__line--meta" aria-hidden="true" />
        </div>
      ))}
    </>
  );
}
