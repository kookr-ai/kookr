import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GitHubPRState } from '../../../shared/protocol.js';
import { splitOwnPullRequests } from '../../../shared/task-own-pull-requests.js';
import type { TruthTier } from '../../design-system/truth-contract.js';
import { deliveryTone, findingPrChipLabel, selectFindingPrChip } from '../FindingsPanel/finding-pr-chip.js';
import { isEditableKeyboardTarget } from '../FindingsPanel/finished-buckets.js';
import { Badge, Button, Icon } from '../ui/index.js';

/**
 * Blocking-first Fleet PR Queue (`g r`, I-05).
 *
 * Ranks pull requests deterministically by operational urgency:
 *   0: Test Fail (also reverted / needsHuman)
 *   1: Conflict (or changes requested)
 *   2: Flake
 *   3: Billing / Non-Blocking
 *   4: Merged-Historical (or closed)
 *
 * Collapses duplicate entries sharing a canonical `owner/repo#number` or
 * normalized PR URL and surfaces explicit reconciliation notes. Action buttons
 * only advertise operations whose server callback is wired (or safe clipboard /
 * external link actions) — never pretending an unwired mutation succeeded.
 */

export type FleetPrQueueBucket =
  | 'test_fail'
  | 'conflict'
  | 'flake'
  | 'billing'
  | 'merged';

export interface FleetPrQueueEntry {
  pr: GitHubPRState;
  taskId?: string;
  agentId?: string;
  taskBranch?: string | null;
  taskCreatedAt?: string | Date | null;
  additions?: number | null;
  deletions?: number | null;
  excerpt?: string;
  /** Known duplicate/alias references collapsed into this PR (e.g. `['#1575', '#1585']`). */
  aliases?: readonly string[];
  flaky?: boolean;
  billingNonBlocking?: boolean;
}

export interface RankedFleetPrItem {
  key: string;
  pr: GitHubPRState;
  bucket: FleetPrQueueBucket;
  rank: number;
  subPriority: number;
  isOwn: boolean;
  taskId?: string;
  agentId?: string;
  additions?: number | null;
  deletions?: number | null;
  excerpt: string;
  reconciledNotes: string[];
  failingChecksCount: number;
}

export interface FleetPrQueueProps {
  entries: readonly FleetPrQueueEntry[];
  /** Optional slot for Slice A's `CompletionReceiptCard`, given the canonical queue PR row. */
  renderReceipt?: (taskId: string, item: RankedFleetPrItem) => React.ReactNode;
  onOpenPr?: (item: RankedFleetPrItem) => void;
  onInspectTask?: (taskId: string, item: RankedFleetPrItem) => void;
  onReplyTask?: (agentId: string | undefined, taskId: string | undefined, item: RankedFleetPrItem) => void;
  onMergePr?: (item: RankedFleetPrItem) => void;
  onClosePr?: (item: RankedFleetPrItem) => void;
  onRetryChecks?: (item: RankedFleetPrItem) => void;
  onWatchPr?: (item: RankedFleetPrItem) => void;
  onClose?: () => void;
  /** Bind keyboard verbs (`j/k/o/m/c/r/w/Escape`) globally on `window` (default: true). */
  enableGlobalShortcuts?: boolean;
  className?: string;
}

export const DEFAULT_VISIBLE_PR_CAP = 50;

const BUCKET_ORDER: Record<FleetPrQueueBucket, number> = {
  test_fail: 0,
  conflict: 1,
  flake: 2,
  billing: 3,
  merged: 4,
};

const FLAKY_CHECK_RE = /\b(?:flaky|flake)\b/i;
const BILLING_CHECK_RE = /\b(?:billing|budget|spending\s+limit|actions\s+disabled|no\s+minutes)\b/i;

function normalizePrUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname
      .replace(/\/pulls\//i, '/pull/')
      .replace(/\/+$/, '')
      .toLowerCase();
    return `${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return rawUrl.trim().replace(/\/+$/, '').toLowerCase();
  }
}

/**
 * Derive a stable canonical identifier from `owner/repo#number`, falling back
 * to the normalized PR URL when owner/repo/number are incomplete.
 */
export function canonicalPrKey(pr: GitHubPRState): string {
  const owner = pr.ref.owner.trim().toLowerCase();
  const repo = pr.ref.repo.trim().toLowerCase();
  if (owner && repo && Number.isFinite(pr.ref.number) && pr.ref.number > 0) {
    return `${owner}/${repo}#${pr.ref.number}`;
  }
  return normalizePrUrl(pr.ref.url);
}

function shortRef(pr: GitHubPRState): string {
  return pr.ref.number > 0 ? `#${pr.ref.number}` : canonicalPrKey(pr);
}

function isFailingCheck(conclusion: GitHubPRState['checks'][number]['conclusion']): boolean {
  return conclusion === 'failure' || conclusion === 'timed_out';
}

export function classifyPrBucket(entry: FleetPrQueueEntry): {
  bucket: FleetPrQueueBucket;
  subPriority: number;
  failingChecksCount: number;
} {
  const { pr } = entry;
  const failing = pr.checks.filter((check) => isFailingCheck(check.conclusion));
  const delivery = pr.delivery;

  if (delivery?.stage === 'reverted') {
    return {
      bucket: 'test_fail',
      subPriority: delivery.revert?.needsHuman ? 0 : 1,
      failingChecksCount: Math.max(failing.length, delivery.revert?.failingTests.length ?? 0),
    };
  }

  if (pr.status === 'merged' || pr.status === 'closed') {
    return { bucket: 'merged', subPriority: pr.status === 'merged' ? 0 : 1, failingChecksCount: 0 };
  }

  const allBillingChecks = failing.length > 0 && failing.every((check) => BILLING_CHECK_RE.test(check.name));
  const hasOnlyFlakyChecks = failing.length > 0 && failing.every((check) => FLAKY_CHECK_RE.test(check.name));

  if (failing.length > 0 && !entry.billingNonBlocking && !allBillingChecks) {
    if (entry.flaky || hasOnlyFlakyChecks) {
      return { bucket: 'flake', subPriority: 0, failingChecksCount: failing.length };
    }
    return { bucket: 'test_fail', subPriority: 2, failingChecksCount: failing.length };
  }

  if (pr.mergeable === 'CONFLICTING') {
    return { bucket: 'conflict', subPriority: 0, failingChecksCount: 0 };
  }

  if (pr.reviewDecision === 'changes_requested') {
    return { bucket: 'conflict', subPriority: 1, failingChecksCount: 0 };
  }

  if (entry.flaky) {
    return { bucket: 'flake', subPriority: 1, failingChecksCount: 0 };
  }

  return {
    bucket: 'billing',
    subPriority: entry.billingNonBlocking || allBillingChecks ? 0 : 1,
    failingChecksCount: 0,
  };
}

function isOwnEntry(entry: FleetPrQueueEntry): boolean {
  if (!entry.taskBranch && !entry.taskCreatedAt) return true;
  const candidate = {
    ref: entry.pr.ref,
    branch: entry.pr.branch,
    ...(entry.pr.createdAt ? { createdAt: entry.pr.createdAt } : {}),
  };
  const { own } = splitOwnPullRequests([candidate], {
    branch: entry.taskBranch,
    createdAt: entry.taskCreatedAt,
  });
  return own.length > 0;
}

function defaultExcerpt(entry: FleetPrQueueEntry, bucket: FleetPrQueueBucket, notes: readonly string[]): string {
  if (entry.excerpt && entry.excerpt.trim().length > 0) return entry.excerpt.trim();
  const { pr } = entry;
  if (pr.delivery?.stage === 'reverted' && pr.delivery.revert?.failingTests[0]) {
    return `FAIL: ${pr.delivery.revert.failingTests[0]}`;
  }
  const failing = pr.checks.filter((check) => isFailingCheck(check.conclusion));
  if (failing.length > 0) {
    return `Check failed: ${failing.map((check) => check.name).join(', ')}`;
  }
  if (pr.unresolvedThreads[0]?.body) {
    return pr.unresolvedThreads[0].body.trim();
  }
  if (notes.length > 0) {
    return notes.join(' · ');
  }
  if (bucket === 'conflict') {
    return pr.mergeable === 'CONFLICTING'
      ? `Merge conflict targeting ${pr.baseBranch}`
      : `Changes requested on ${pr.branch}`;
  }
  return `${pr.branch} → ${pr.baseBranch}`;
}

function mergeGroupEntries(group: readonly FleetPrQueueEntry[]): {
  primary: FleetPrQueueEntry;
  reconciledNotes: string[];
  isOwn: boolean;
} {
  const scored = group.map((entry) => {
    const { bucket, subPriority } = classifyPrBucket(entry);
    const own = isOwnEntry(entry);
    return {
      entry,
      own,
      rank: BUCKET_ORDER[bucket],
      subPriority,
      richness:
        (entry.excerpt ? 4 : 0)
        + (typeof entry.additions === 'number' ? 2 : 0)
        + (entry.pr.delivery ? 2 : 0)
        + (entry.taskId ? 1 : 0)
        + entry.pr.checks.length,
    };
  });

  scored.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.subPriority !== b.subPriority) return a.subPriority - b.subPriority;
    if (a.own !== b.own) return Number(b.own) - Number(a.own);
    return b.richness - a.richness;
  });

  const best = scored[0]!;
  const aliasSet = new Set<string>();
  const primaryRef = shortRef(best.entry.pr);

  for (const candidate of scored) {
    const ref = shortRef(candidate.entry.pr);
    if (ref !== primaryRef) aliasSet.add(ref);
    if (candidate.entry.aliases) {
      for (const alias of candidate.entry.aliases) {
        const cleaned = alias.trim();
        if (cleaned && cleaned !== primaryRef) aliasSet.add(cleaned);
      }
    }
  }

  const collapsedDuplicateCount = group.length - 1;
  const reconciledNotes: string[] = [];
  if (aliasSet.size > 0) {
    reconciledNotes.push(`reconciled ${[...aliasSet].join(', ')}`);
  } else if (collapsedDuplicateCount > 0) {
    reconciledNotes.push(`reconciled ${primaryRef} (${group.length} entries merged)`);
  }

  const merged: FleetPrQueueEntry = {
    ...best.entry,
    taskId: best.entry.taskId ?? scored.find((s) => s.entry.taskId)?.entry.taskId,
    agentId: best.entry.agentId ?? scored.find((s) => s.entry.agentId)?.entry.agentId,
    additions: best.entry.additions ?? scored.find((s) => typeof s.entry.additions === 'number')?.entry.additions,
    deletions: best.entry.deletions ?? scored.find((s) => typeof s.entry.deletions === 'number')?.entry.deletions,
    excerpt: best.entry.excerpt ?? scored.find((s) => s.entry.excerpt)?.entry.excerpt,
    flaky: scored.some((s) => s.entry.flaky),
    billingNonBlocking: scored.some((s) => s.entry.billingNonBlocking),
  };

  return {
    primary: merged,
    reconciledNotes,
    isOwn: scored.some((s) => s.own),
  };
}

/**
 * Deduplicate PR entries sharing a canonical `owner/repo#number` or normalized
 * URL, then return them sorted blocking-first.
 */
export function reconcileAndRankPrQueue(entries: readonly FleetPrQueueEntry[]): RankedFleetPrItem[] {
  const byKey = new Map<string, FleetPrQueueEntry[]>();
  const urlToKey = new Map<string, string>();

  for (const entry of entries) {
    const refKey = canonicalPrKey(entry.pr);
    const urlKey = entry.pr.ref.url ? normalizePrUrl(entry.pr.ref.url) : '';
    const existingKey = byKey.has(refKey)
      ? refKey
      : (urlKey && urlToKey.has(urlKey) ? urlToKey.get(urlKey)! : refKey);

    const group = byKey.get(existingKey);
    if (group) group.push(entry);
    else byKey.set(existingKey, [entry]);

    if (urlKey && !urlToKey.has(urlKey)) urlToKey.set(urlKey, existingKey);
  }

  const items: RankedFleetPrItem[] = [];
  for (const [key, group] of byKey) {
    const { primary, reconciledNotes, isOwn } = mergeGroupEntries(group);
    const { bucket, subPriority, failingChecksCount } = classifyPrBucket(primary);
    items.push({
      key,
      pr: primary.pr,
      bucket,
      rank: BUCKET_ORDER[bucket],
      subPriority,
      isOwn,
      taskId: primary.taskId,
      agentId: primary.agentId,
      additions: primary.additions,
      deletions: primary.deletions,
      excerpt: defaultExcerpt(primary, bucket, reconciledNotes),
      reconciledNotes,
      failingChecksCount,
    });
  }

  items.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.subPriority !== b.subPriority) return a.subPriority - b.subPriority;
    if (a.isOwn !== b.isOwn) return Number(b.isOwn) - Number(a.isOwn);
    const repoCmp = `${a.pr.ref.owner}/${a.pr.ref.repo}`.localeCompare(`${b.pr.ref.owner}/${b.pr.ref.repo}`);
    if (repoCmp !== 0) return repoCmp;
    return a.pr.ref.number - b.pr.ref.number;
  });

  return items;
}

function badgeMetaForItem(item: RankedFleetPrItem): { tone: TruthTier; label: string } {
  const { pr, bucket, failingChecksCount } = item;

  if (pr.delivery) {
    const chip = selectFindingPrChip([pr]);
    const deliveryVisual = deliveryTone(pr.delivery);
    if (deliveryVisual === 'reverted') {
      return {
        tone: 'critical',
        label: pr.delivery.revert?.needsHuman ? 'Reverted · needs you' : 'Test Fail · reverted',
      };
    }
    if (deliveryVisual === 'main' && bucket === 'merged') {
      return { tone: 'ok', label: 'Merged-Historical · on main' };
    }
    if (deliveryVisual === 'skipped' && bucket === 'merged') {
      return { tone: 'degraded', label: 'Merged · skipped train' };
    }
    if (deliveryVisual === 'staging' && bucket === 'merged') {
      return { tone: 'info', label: `Merged · in ${pr.delivery.integrationBranch}` };
    }
    if (chip && bucket === 'billing') {
      return { tone: 'degraded', label: `Billing / Non-Blocking · ${findingPrChipLabel(chip)}` };
    }
  }

  switch (bucket) {
    case 'test_fail':
      return {
        tone: 'critical',
        label: failingChecksCount > 0 ? `Test Fail · ${failingChecksCount} real` : 'Test Fail',
      };
    case 'conflict':
      return {
        tone: 'degraded',
        label: pr.mergeable === 'CONFLICTING' ? 'Conflict' : 'Changes Requested',
      };
    case 'flake':
      return { tone: 'degraded', label: 'Flake' };
    case 'billing':
      return { tone: 'degraded', label: 'Billing / Non-Blocking' };
    case 'merged':
      // Never red for merged/closed historical entries.
      return { tone: 'info', label: pr.status === 'closed' ? 'Closed-Historical' : 'Merged-Historical' };
  }
}

function formatDiffstat(additions: number | null | undefined, deletions: number | null | undefined): string | null {
  const hasAdd = typeof additions === 'number' && Number.isFinite(additions);
  const hasDel = typeof deletions === 'number' && Number.isFinite(deletions);
  if (!hasAdd && !hasDel) return null;
  return `+${additions ?? 0} / -${deletions ?? 0}`;
}

export function FleetPrQueue({
  entries,
  renderReceipt,
  onOpenPr,
  onInspectTask,
  onReplyTask,
  onMergePr,
  onClosePr,
  onRetryChecks,
  onWatchPr,
  onClose,
  enableGlobalShortcuts = true,
  className,
}: FleetPrQueueProps) {
  const items = useMemo(() => reconcileAndRankPrQueue(entries), [entries]);
  const [visibleCap, setVisibleCap] = useState(DEFAULT_VISIBLE_PR_CAP);
  const [focusedIndexState, setFocusedIndexState] = useState(0);
  const [copyStatus, setCopyStatus] = useState<Readonly<Record<string, 'copied' | 'failed'>>>({});
  const cardRefs = useRef(new Map<string, HTMLElement>());

  const visibleItems = useMemo(() => items.slice(0, visibleCap), [items, visibleCap]);
  const hasMoreItems = items.length > visibleItems.length;
  const focusedIndex = visibleItems.length === 0 ? 0 : Math.min(focusedIndexState, visibleItems.length - 1);

  const copyPrUrl = useCallback(async (item: RankedFleetPrItem): Promise<void> => {
    const url = item.pr.ref.url;
    if (!url || typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setCopyStatus((prev) => ({ ...prev, [item.key]: 'failed' }));
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      setCopyStatus((prev) => ({ ...prev, [item.key]: 'copied' }));
    } catch {
      setCopyStatus((prev) => ({ ...prev, [item.key]: 'failed' }));
    }
  }, []);

  const openPrItem = useCallback((item: RankedFleetPrItem): void => {
    if (onOpenPr) {
      onOpenPr(item);
      return;
    }
    if (item.pr.ref.url && typeof window !== 'undefined') {
      window.open(item.pr.ref.url, '_blank', 'noopener,noreferrer');
    }
  }, [onOpenPr]);

  const handleShortcut = useCallback((event: KeyboardEvent | React.KeyboardEvent): void => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditableKeyboardTarget(event.target)) return;

    const current = visibleItems[focusedIndex];
    const key = event.key;

    if (key === 'Escape') {
      if (onClose) {
        event.preventDefault();
        onClose();
      }
      return;
    }

    if (visibleItems.length === 0 || !current) return;

    switch (key) {
      case 'j':
      case 'ArrowDown': {
        event.preventDefault();
        const nextIdx = Math.min(focusedIndex + 1, visibleItems.length - 1);
        setFocusedIndexState(nextIdx);
        cardRefs.current.get(visibleItems[nextIdx]!.key)?.focus();
        break;
      }
      case 'k':
      case 'ArrowUp': {
        event.preventDefault();
        const prevIdx = Math.max(focusedIndex - 1, 0);
        setFocusedIndexState(prevIdx);
        cardRefs.current.get(visibleItems[prevIdx]!.key)?.focus();
        break;
      }
      case 'o': {
        event.preventDefault();
        openPrItem(current);
        break;
      }
      case 'm': {
        if (onMergePr && current.pr.status === 'open') {
          event.preventDefault();
          onMergePr(current);
        }
        break;
      }
      case 'c': {
        event.preventDefault();
        if (onClosePr && (current.pr.status === 'open' || current.pr.status === 'draft')) {
          onClosePr(current);
        } else {
          void copyPrUrl(current);
        }
        break;
      }
      case 'r': {
        if (onRetryChecks && (current.bucket === 'test_fail' || current.bucket === 'flake')) {
          event.preventDefault();
          onRetryChecks(current);
        } else if (onReplyTask && (current.agentId || current.taskId)) {
          event.preventDefault();
          onReplyTask(current.agentId, current.taskId, current);
        }
        break;
      }
      case 'w': {
        if (onWatchPr) {
          event.preventDefault();
          onWatchPr(current);
        }
        break;
      }
      default:
        break;
    }
  }, [visibleItems, focusedIndex, onClose, openPrItem, onMergePr, onClosePr, copyPrUrl, onRetryChecks, onReplyTask, onWatchPr]);

  useEffect(() => {
    if (!enableGlobalShortcuts) return;
    const listener = (event: KeyboardEvent): void => handleShortcut(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [enableGlobalShortcuts, handleShortcut]);

  return (
    <section
      className={['pr-queue', className].filter(Boolean).join(' ')}
      aria-label="Fleet PR Queue"
      data-testid="fleet-pr-queue"
      onKeyDown={enableGlobalShortcuts ? undefined : (event) => handleShortcut(event)}
    >
      <header className="pr-queue__header">
        <span className="pr-queue__order">
          Sorted: Test Fail → Conflict → Flake → Billing → Merged
        </span>
        <span className="pr-queue__legend tnum" aria-hidden="true">
          j/k · o/m/c/r/w
        </span>
      </header>

      {items.length === 0 ? (
        <div className="pr-queue__empty" data-testid="fleet-pr-queue-empty">
          No pull requests tracked in this view.
        </div>
      ) : (
        <>
          <div className="pr-queue__list" role="list">
            {visibleItems.map((item, idx) => {
            const isFocused = idx === focusedIndex;
            const badge = badgeMetaForItem(item);
            const diffstat = formatDiffstat(item.additions, item.deletions);
            const copyState = copyStatus[item.key];
            const repoLabel = item.pr.ref.repo
              ? `${item.pr.ref.repo} #${item.pr.ref.number}`
              : `#${item.pr.ref.number}`;
            const receiptNode = item.taskId && renderReceipt ? renderReceipt(item.taskId, item) : null;

            return (
              <article
                key={item.key}
                ref={(el) => {
                  if (el) cardRefs.current.set(item.key, el);
                  else cardRefs.current.delete(item.key);
                }}
                role="listitem"
                tabIndex={isFocused ? 0 : -1}
                data-testid={`pr-queue-card-${item.key}`}
                data-pr-bucket={item.bucket}
                className={[
                  'pr-queue__card',
                  `pr-queue__card--${item.bucket}`,
                  isFocused ? 'pr-queue__card--focused' : '',
                ].filter(Boolean).join(' ')}
                onFocus={() => setFocusedIndexState(idx)}
                onClick={() => setFocusedIndexState(idx)}
              >
                <div className="pr-queue__card-top">
                  <Badge tone={badge.tone} data-testid={`pr-queue-badge-${item.key}`}>
                    {badge.label}
                  </Badge>
                  {diffstat && (
                    <span className="pr-queue__diffstat tnum" data-testid={`pr-queue-diffstat-${item.key}`}>
                      {diffstat}
                    </span>
                  )}
                </div>

                <h3 className="pr-queue__title">
                  <span className="pr-queue__ref tnum">{repoLabel}</span>
                  {' — '}
                  {item.pr.title}
                </h3>

                <p className="pr-queue__excerpt" title={item.excerpt}>
                  {item.excerpt}
                </p>

                {item.reconciledNotes.length > 0 && (
                  <p className="pr-queue__reconciled" data-testid={`pr-queue-reconciled-${item.key}`}>
                    <Icon name="git-branch" size={16} />
                    <span>{item.reconciledNotes.join(' · ')}</span>
                  </p>
                )}

                {receiptNode && (
                  <div className="pr-queue__receipt">{receiptNode}</div>
                )}

                <div className="pr-queue__actions">
                  {(onOpenPr || item.pr.ref.url) && (
                    <Button variant="secondary" size="sm" onClick={() => openPrItem(item)}>
                      Open PR
                    </Button>
                  )}
                  {onInspectTask && item.taskId && (
                    <Button variant="secondary" size="sm" onClick={() => onInspectTask(item.taskId!, item)}>
                      Inspect
                    </Button>
                  )}
                  {onReplyTask && (item.agentId || item.taskId) && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => onReplyTask(item.agentId, item.taskId, item)}
                    >
                      Reply
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      void copyPrUrl(item);
                    }}
                  >
                    {copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Copy failed' : 'Copy URL'}
                  </Button>
                  {onRetryChecks && (item.bucket === 'test_fail' || item.bucket === 'flake') && (
                    <Button variant="secondary" size="sm" onClick={() => onRetryChecks(item)}>
                      Retry
                    </Button>
                  )}
                  {onMergePr && item.pr.status === 'open' && (
                    <Button variant="primary" size="sm" onClick={() => onMergePr(item)}>
                      Merge
                    </Button>
                  )}
                  {onClosePr && (item.pr.status === 'open' || item.pr.status === 'draft') && (
                    <Button variant="ghost" size="sm" onClick={() => onClosePr(item)}>
                      Close
                    </Button>
                  )}
                  {onWatchPr && (
                    <Button variant="ghost" size="sm" onClick={() => onWatchPr(item)}>
                      Watch
                    </Button>
                  )}
                </div>
              </article>
            );
          })}
          </div>
          {items.length > DEFAULT_VISIBLE_PR_CAP && (
            <footer className="pr-queue__footer" data-testid="fleet-pr-queue-pagination">
              <span className="pr-queue__summary tnum">
                Showing {visibleItems.length} of {items.length} PRs
              </span>
              {hasMoreItems && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setVisibleCap((prev) => prev + DEFAULT_VISIBLE_PR_CAP)}
                >
                  Show next 50
                </Button>
              )}
            </footer>
          )}
        </>
      )}
    </section>
  );
}
