import React, { useEffect, useMemo, useState } from 'react';
import type { AgentState } from '../../shared/protocol.js';
import {
  computeReceiptVerificationStats,
  type DeterministicCompletionReceipt,
  type ReceiptStatus,
} from '../../shared/contracts/completion-receipt.js';
import { agentProjectLabel } from './FindingsPanel/shared.js';
import { isEditableKeyboardTarget, type TaskGithubState } from './FindingsPanel/finished-buckets.js';
import {
  buildReceiptFromAgent,
  CompletionReceiptCard,
  formatReceiptCost,
  recordReceiptFeedbackEvent,
  type BuildReceiptFromAgentOptions,
} from './CompletionReceiptCard.js';
import { Badge, type BadgeProps } from './ui/index.js';

export interface UnverifiedQueueViewProps {
  agents: readonly AgentState[];
  githubState?: Readonly<Record<string, TaskGithubState | undefined>>;
  /** Optional pre-built receipts keyed by `taskId` or `agentId`. */
  receiptsByKey?: Readonly<Record<string, DeterministicCompletionReceipt | undefined>>;
  /** Optional per-task builder options (hydrated commands, diffstat, cap). */
  receiptOptionsByKey?: Readonly<Record<string, BuildReceiptFromAgentOptions | undefined>>;
  /** Tasks already signed off by the operator upstream. */
  verifiedTaskIds?: ReadonlySet<string>;
  /** Tasks waived unverified upstream (excluded from Verified numerator and denominator). */
  waivedTaskIds?: ReadonlySet<string>;
  selectedTaskId?: string | null;
  onVerify?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt) => void;
  onRetry?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt, agent: AgentState) => void;
  onFlagHallucination?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt) => void;
  onWaive?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt, reason: string) => void;
  onOpenAuditLog?: (auditRef?: string) => void;
  onClose?: () => void;
  className?: string;
}

interface QueueEntry {
  key: string;
  title: string;
  project: string;
  agent: AgentState;
  receipt: DeterministicCompletionReceipt;
  costLabel: string;
  waived: boolean;
  waivedReason: string | null;
}

function entryKey(agent: Pick<AgentState, 'agentId' | 'taskId'>): string {
  return agent.taskId ?? agent.agentId;
}

function queuePillMeta(status: ReceiptStatus): {
  label: string;
  badgeProps: Pick<BadgeProps, 'tone' | 'status' | 'icon'>;
} {
  switch (status) {
    case 'verified':
      return { label: 'verified', badgeProps: { status: 'verified', icon: 'check' } };
    case 'failed':
      return { label: 'failed', badgeProps: { tone: 'critical', icon: 'error' } };
    case 'missing-digest':
      return { label: 'missing-digest', badgeProps: { status: 'unverified', icon: 'warning' } };
    case 'unverified':
      return { label: 'unverified', badgeProps: { status: 'unverified', icon: 'warning' } };
  }
}

/**
 * `g v` Unverified Receipt Queue view (I-07).
 * Pairs a left rail of tasks whose deterministic receipt is not yet verified
 * (with an optional toggle to include verified tasks) with an expanded
 * {@link CompletionReceiptCard} on the right.
 */
export function UnverifiedQueueView({
  agents,
  githubState,
  receiptsByKey,
  receiptOptionsByKey,
  verifiedTaskIds,
  waivedTaskIds,
  selectedTaskId = null,
  onVerify,
  onRetry,
  onFlagHallucination,
  onWaive,
  onOpenAuditLog,
  onClose,
  className,
}: UnverifiedQueueViewProps): React.ReactElement {
  const [showVerified, setShowVerified] = useState(false);
  const [localWaivedReasons, setLocalWaivedReasons] = useState<Readonly<Record<string, string>>>({});

  const allEntries = useMemo<QueueEntry[]>(() => {
    return agents.map((agent) => {
      const key = entryKey(agent);
      const gh = agent.taskId ? githubState?.[agent.taskId] : undefined;
      const providedOptions = receiptsByKey?.[key] ? undefined : receiptOptionsByKey?.[key];
      const operatorVerified = Boolean(
        (agent.taskId && verifiedTaskIds?.has(agent.taskId))
        || providedOptions?.operatorVerified,
      );
      const receipt = receiptsByKey?.[key] ?? buildReceiptFromAgent(agent, gh, {
        ...providedOptions,
        operatorVerified,
      });
      const localReason = localWaivedReasons[key] ?? (agent.taskId ? localWaivedReasons[agent.taskId] : undefined);
      const waived = Boolean(
        (agent.taskId && waivedTaskIds?.has(agent.taskId))
        || localReason !== undefined,
      );
      const cost = formatReceiptCost(receipt.actualCostUsd, receipt.capCostUsd);
      return {
        key,
        title: agent.taskName?.trim() || agent.agentId,
        project: agentProjectLabel(agent),
        agent,
        receipt,
        costLabel: cost.actualLabel,
        waived,
        waivedReason: localReason ?? null,
      };
    });
  }, [agents, githubState, receiptsByKey, receiptOptionsByKey, verifiedTaskIds, waivedTaskIds, localWaivedReasons]);

  const counts = useMemo(
    () => computeReceiptVerificationStats(
      allEntries.map((entry) => ({ status: entry.receipt.status, waived: entry.waived })),
    ),
    [allEntries],
  );

  const visibleEntries = useMemo(() => {
    return showVerified
      ? allEntries
      : allEntries.filter((entry) => entry.receipt.status !== 'verified' && !entry.waived);
  }, [allEntries, showVerified]);

  const [focusedKey, setFocusedKey] = useState<string | null>(() => {
    if (selectedTaskId && visibleEntries.some((entry) => entry.key === selectedTaskId)) {
      return selectedTaskId;
    }
    return visibleEntries[0]?.key ?? null;
  });

  useEffect(() => {
    if (selectedTaskId && visibleEntries.some((entry) => entry.key === selectedTaskId)) {
      setFocusedKey(selectedTaskId);
    }
  }, [selectedTaskId, visibleEntries]);

  useEffect(() => {
    setFocusedKey((current) => {
      if (current && visibleEntries.some((entry) => entry.key === current)) {
        return current;
      }
      return visibleEntries[0]?.key ?? null;
    });
  }, [visibleEntries]);

  const focusedIndex = visibleEntries.findIndex((entry) => entry.key === focusedKey);
  const focusedEntry = focusedIndex >= 0 ? visibleEntries[focusedIndex]! : visibleEntries[0] ?? null;

  function handleVerifyEntry(entry: QueueEntry): void {
    if (entry.receipt.status === 'missing-digest' || entry.waived) return;
    recordReceiptFeedbackEvent('verify', entry.receipt, entry.agent.taskId, entry.title);
    onVerify?.(entry.agent.taskId, entry.receipt);
  }

  function handleWaiveEntry(entry: QueueEntry, reason: string): void {
    setLocalWaivedReasons((prev) => ({
      ...prev,
      [entry.key]: reason,
      ...(entry.agent.taskId ? { [entry.agent.taskId]: reason } : {}),
    }));
    onWaive?.(entry.agent.taskId, entry.receipt, reason);
  }

  function handleFlagEntry(entry: QueueEntry): void {
    recordReceiptFeedbackEvent('flag-hallucination', entry.receipt, entry.agent.taskId, entry.title);
    onFlagHallucination?.(entry.agent.taskId, entry.receipt);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLElement>): void {
    if (isEditableKeyboardTarget(event.target)) return;

    if (event.key === 'Escape') {
      if (onClose) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
      return;
    }

    if (event.ctrlKey || event.metaKey || event.altKey) return;

    if (event.key === 'j' || event.key === 'ArrowDown') {
      if (visibleEntries.length === 0) return;
      event.preventDefault();
      const nextIndex = focusedIndex < 0 ? 0 : Math.min(visibleEntries.length - 1, focusedIndex + 1);
      setFocusedKey(visibleEntries[nextIndex]!.key);
      return;
    }

    if (event.key === 'k' || event.key === 'ArrowUp') {
      if (visibleEntries.length === 0) return;
      event.preventDefault();
      const prevIndex = focusedIndex <= 0 ? 0 : focusedIndex - 1;
      setFocusedKey(visibleEntries[prevIndex]!.key);
      return;
    }

    if (!focusedEntry) return;

    if (event.key === 'v') {
      event.preventDefault();
      handleVerifyEntry(focusedEntry);
      return;
    }

    if (event.key === 'r') {
      event.preventDefault();
      onRetry?.(focusedEntry.agent.taskId, focusedEntry.receipt, focusedEntry.agent);
      return;
    }

    if (event.key === 'f') {
      event.preventDefault();
      handleFlagEntry(focusedEntry);
    }
  }

  return (
    <section
      className={`unverified-queue${className ? ` ${className}` : ''}`}
      data-testid="unverified-queue-view"
      aria-label="Unverified receipt queue"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      <aside className="unverified-queue__rail scroll-pane-shell">
        <header className="unverified-queue__rail-header">
          <div className="unverified-queue__rail-top">
            <h1 className="unverified-queue__heading" data-testid="unverified-queue-heading">
              {counts.attention > 0
                ? `UNVERIFIED QUEUE · ${counts.attention} (${counts.missingDigest}+${counts.unverified}+${counts.failed})`
                : 'UNVERIFIED QUEUE · 0'}
            </h1>
            <kbd className="receipt-kbd">g v</kbd>
          </div>
          <div className="unverified-queue__rail-actions">
            <button
              type="button"
              className="unverified-queue__toggle"
              aria-pressed={showVerified}
              data-testid="unverified-queue-toggle-verified"
              onClick={() => setShowVerified((prev) => !prev)}
            >
              {showVerified ? `Hide verified (${counts.verified})` : `Show verified (${counts.verified})`}
            </button>
          </div>
        </header>

        <ul className="unverified-queue__list scroll-pane-body" aria-label="Receipt queue items">
          {visibleEntries.length === 0 ? (
            <li className="receipt-card__empty-note" data-testid="unverified-queue-rail-empty">
              No unverified receipts remaining.
            </li>
          ) : (
            visibleEntries.map((entry) => {
              const isActive = focusedEntry?.key === entry.key;
              const pill = entry.waived
                ? { label: 'waived', badgeProps: { tone: 'degraded' as const, icon: 'warning' as const } }
                : queuePillMeta(entry.receipt.status);
              return (
                <li key={entry.key}>
                  <button
                    type="button"
                    className={`unverified-queue__item${isActive ? ' unverified-queue__item--active' : ''}`}
                    aria-current={isActive ? 'true' : undefined}
                    data-testid="unverified-queue-item"
                    data-task-key={entry.key}
                    data-receipt-status={entry.waived ? 'waived' : entry.receipt.status}
                    onClick={() => setFocusedKey(entry.key)}
                  >
                    <span className="unverified-queue__item-title">{entry.title}</span>
                    <span className="unverified-queue__item-meta">
                      <span className="unverified-queue__item-left">
                        <Badge {...pill.badgeProps}>{pill.label}</Badge>
                        {entry.project && (
                          <span className="unverified-queue__item-project">{entry.project}</span>
                        )}
                      </span>
                      <span className="unverified-queue__item-cost">{entry.costLabel}</span>
                    </span>
                  </button>
                </li>
              );
            })
          )}
        </ul>

        <div className="unverified-queue__summary-box scroll-pane-foot" data-testid="unverified-queue-summary">
          <p className="unverified-queue__summary-title">Receipt Gate Summary</p>
          <p>
            {counts.attention} in queue ({counts.missingDigest} missing-digest + {counts.unverified} unverified + {counts.failed} failed) · {counts.verified} verified
            {counts.verifiedRate !== null ? ` (${Math.round(counts.verifiedRate * 100)}% of ${counts.denominator})` : ''}
            {counts.waived > 0 ? ` · ${counts.waived} waived (excluded from verified rate)` : ''}.
            Receipts derive strictly from recorded exit codes, structured verdicts, and diffstat — never agent prose.
          </p>
        </div>
      </aside>

      <div className="unverified-queue__pane">
        {focusedEntry ? (
          <>
            <CompletionReceiptCard
              key={focusedEntry.key}
              receipt={focusedEntry.receipt}
              taskId={focusedEntry.agent.taskId}
              taskLabel={focusedEntry.title}
              openByDefault
              waived={focusedEntry.waived}
              waivedReason={focusedEntry.waivedReason}
              metaParts={[
                ...(focusedEntry.project ? [focusedEntry.project] : []),
                ...(focusedEntry.agent.gitBranch ? [focusedEntry.agent.gitBranch] : []),
              ]}
              onVerify={onVerify}
              onRetry={(taskId, receipt) => onRetry?.(taskId, receipt, focusedEntry.agent)}
              onFlagHallucination={onFlagHallucination}
              onWaive={(_taskId, _receipt, reason) => handleWaiveEntry(focusedEntry, reason)}
              onOpenAuditLog={onOpenAuditLog}
            />
            <div className="unverified-queue__shortcuts" aria-label="Queue keyboard shortcuts">
              <span className="unverified-queue__shortcut"><kbd className="receipt-kbd">j</kbd>/<kbd className="receipt-kbd">k</kbd> move</span>
              <span className="unverified-queue__shortcut"><kbd className="receipt-kbd">v</kbd> verify</span>
              <span className="unverified-queue__shortcut"><kbd className="receipt-kbd">r</kbd> retry</span>
              <span className="unverified-queue__shortcut"><kbd className="receipt-kbd">f</kbd> flag</span>
              {onClose && <span className="unverified-queue__shortcut"><kbd className="receipt-kbd">Esc</kbd> back</span>}
            </div>
          </>
        ) : (
          <div className="unverified-queue__empty" data-testid="unverified-queue-empty">
            <h2 className="unverified-queue__empty-title">
              {counts.verified > 0 ? 'All recorded receipts verified' : 'No finished receipts yet'}
            </h2>
            <p className="unverified-queue__empty-copy">
              {counts.verified > 0
                ? 'Every finished task currently has a verified deterministic receipt. Toggle "Show verified" in the rail to inspect signed receipts.'
                : 'Completed tasks appear here whenever their receipt is unverified, missing a digest, or failed verification.'}
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
