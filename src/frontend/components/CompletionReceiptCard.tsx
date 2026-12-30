import React, { useEffect, useId, useState } from 'react';
import type { AgentState, GitHubPRState } from '../../shared/protocol.js';
import {
  deriveDeterministicReceipt,
  humanizeEvidenceSource,
  isReceiptMergeGateBlocked,
  WAIVED_UNVERIFIED_EVENT,
  type DeriveReceiptCommandInput,
  type DeterministicCompletionReceipt,
  type ReceiptCommandOutcome,
  type ReceiptFeedbackAction,
  type ReceiptStatus,
} from '../../shared/contracts/completion-receipt.js';
import type { GuardedEvent } from '../../shared/contracts/guarded-event.js';
import { useGuardedEventsStore } from '../store/guarded-events-store.js';
import { Badge, Button, Icon, type BadgeProps } from './ui/index.js';
import type { TaskGithubState } from './FindingsPanel/finished-buckets.js';

export interface BuildReceiptFromAgentOptions {
  /** Hydrated or transcript-derived commands (plain strings have no exit code and stay fail-closed). */
  verificationCommands?: readonly (string | DeriveReceiptCommandInput)[];
  additions?: number | null;
  deletions?: number | null;
  capCostUsd?: number | null;
  operatorVerified?: boolean;
  unverifiedGaps?: readonly string[];
  ciLabel?: string | null;
  reviewerLabel?: string | null;
  /** Target PR from a queue row so we match canonical `owner/repo#number` instead of `prs[0]`. */
  targetPr?: GitHubPRState;
}

export interface ReceiptLineageMismatch {
  receiptRef: string;
  expectedRef: string;
  message: string;
}

function normalizePrUrlKey(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const pathname = parsed.pathname
      .replace(/\/pulls\//i, '/pull/')
      .replace(/\/+$/, '')
      .toLowerCase();
    return `${parsed.host.toLowerCase()}${pathname}`;
  } catch {
    return rawUrl.trim().replace(/\/+$/, '').toLowerCase() || null;
  }
}

function canonicalKeyFromPr(pr: Pick<GitHubPRState, 'ref'>): string {
  const owner = pr.ref.owner.trim().toLowerCase();
  const repo = pr.ref.repo.trim().toLowerCase();
  if (owner && repo && Number.isFinite(pr.ref.number) && pr.ref.number > 0) {
    return `${owner}/${repo}#${pr.ref.number}`;
  }
  return normalizePrUrlKey(pr.ref.url) ?? `#${pr.ref.number}`;
}

function canonicalKeyFromPrUrl(url: string | undefined): string | null {
  if (!url) return null;
  const match = /github\.com\/([^/\s]+)\/([^/\s]+)\/pulls?\/(\d+)/i.exec(url);
  if (!match) return null;
  return `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${Number(match[3])}`;
}

function selectPrForReceipt(
  githubState: TaskGithubState | undefined,
  targetPr: GitHubPRState | undefined,
): GitHubPRState | undefined {
  const prs = githubState?.prs;
  if (!prs || prs.length === 0) return undefined;
  if (!targetPr) return prs[0];

  const targetKey = canonicalKeyFromPr(targetPr);
  const targetUrl = normalizePrUrlKey(targetPr.ref.url);
  const exactMatch = prs.find((candidate) => {
    if (canonicalKeyFromPr(candidate) === targetKey) return true;
    const candidateUrl = normalizePrUrlKey(candidate.ref.url);
    return Boolean(targetUrl && candidateUrl && candidateUrl === targetUrl);
  });
  return exactMatch ?? prs[0];
}

/**
 * Detect when a receipt's PR identity does not match the queue row's canonical
 * `owner/repo#number` (e.g. showing `#1478`'s receipt under PR `#1585`).
 */
export function detectReceiptLineageMismatch(
  receipt: DeterministicCompletionReceipt,
  expectedPr: GitHubPRState | undefined,
): ReceiptLineageMismatch | null {
  if (!expectedPr) return null;
  const { prOwner, prRepo, prNumber, prUrl } = receipt.diffstat;
  if (prNumber === undefined && !prUrl) return null;

  const expectedKey = canonicalKeyFromPr(expectedPr);
  const hasFullReceiptRef = Boolean(prOwner?.trim() && prRepo?.trim() && prNumber !== undefined);
  const receiptKey = hasFullReceiptRef
    ? `${prOwner!.trim().toLowerCase()}/${prRepo!.trim().toLowerCase()}#${prNumber}`
    : canonicalKeyFromPrUrl(prUrl);

  if (receiptKey && expectedKey.includes('#')) {
    if (receiptKey === expectedKey) return null;
    return {
      receiptRef: receiptKey,
      expectedRef: expectedKey,
      message: `Receipt references ${receiptKey}, but this row is ${expectedKey}.`,
    };
  }

  if (prNumber !== undefined && prNumber !== expectedPr.ref.number) {
    return {
      receiptRef: `#${prNumber}`,
      expectedRef: `#${expectedPr.ref.number}`,
      message: `Receipt references PR #${prNumber}, but this row is PR #${expectedPr.ref.number}.`,
    };
  }

  return null;
}

function parsePrNumberFromUrl(url: string | undefined): number | undefined {
  if (!url) return undefined;
  const match = /\/pulls?\/(\d+)/.exec(url);
  if (!match) return undefined;
  const num = Number(match[1]);
  return Number.isFinite(num) ? num : undefined;
}

function deriveActualCostUsd(agent: AgentState): number | null {
  const digestUsage = agent.completionDigest?.tokenUsage;
  if (digestUsage) {
    if (digestUsage.quality !== 'available') return null;
    return typeof digestUsage.costUsd === 'number' && Number.isFinite(digestUsage.costUsd)
      ? digestUsage.costUsd
      : null;
  }

  const liveUsage = agent.tokenUsage;
  if (!liveUsage) return null;
  if (typeof liveUsage.costUsd !== 'number' || !Number.isFinite(liveUsage.costUsd)) {
    return null;
  }
  // Never fabricate "$0.00" when usage was unpriced or no spend was recorded.
  if (liveUsage.costUsd === 0) {
    return null;
  }
  return liveUsage.costUsd;
}

function deriveCiLabel(pr: GitHubPRState | undefined): string | null {
  if (!pr || pr.checks.length === 0) return null;
  const failed = pr.checks.filter(
    (c) => c.conclusion === 'failure' || c.conclusion === 'timed_out' || c.conclusion === 'cancelled',
  ).length;
  const pending = pr.checks.filter((c) => c.status !== 'completed').length;
  const passed = pr.checks.filter((c) => c.conclusion === 'success').length;
  if (failed > 0) return `CI: ${failed} failed`;
  if (pending > 0) return `CI: ${pending} pending`;
  if (passed > 0) return `CI: ${passed} passed`;
  return `CI: ${pr.checks.length} recorded`;
}

function deriveReviewerLabel(pr: GitHubPRState | undefined): string | null {
  if (!pr) return null;
  if (pr.reviewDecision === 'approved') return 'Reviewer: approved';
  if (pr.reviewDecision === 'changes_requested') return 'Reviewer: changes requested';
  if (pr.reviewDecision === 'review_required') return 'Reviewer: required';
  if (pr.reviewers.length > 0) {
    return `Reviewers: ${pr.reviewers.map((r) => r.login).slice(0, 2).join(', ')}`;
  }
  return null;
}

function normalizeInputCommands(
  commands: readonly (string | DeriveReceiptCommandInput)[] | undefined,
): DeriveReceiptCommandInput[] {
  if (!commands) return [];
  const rows: DeriveReceiptCommandInput[] = [];
  for (const entry of commands) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      rows.push({
        command: trimmed,
        exitCode: null,
        summary: 'exit code not recorded',
      });
    } else if (entry && typeof entry.command === 'string' && entry.command.trim().length > 0) {
      rows.push({
        command: entry.command.trim(),
        exitCode: entry.exitCode ?? null,
        summary: entry.summary,
      });
    }
  }
  return rows;
}

/**
 * Derive a {@link DeterministicCompletionReceipt} strictly from objective
 * structured fields on `agent` and `githubState`. Never parses raw prose
 * (`bullets`, `description` beyond row-1 goal label, or assistant messages) as
 * proof that checks passed.
 */
export function buildReceiptFromAgent(
  agent: AgentState,
  githubState?: TaskGithubState,
  options?: BuildReceiptFromAgentOptions,
): DeterministicCompletionReceipt {
  const digest = agent.completionDigest;
  const pr = selectPrForReceipt(githubState, options?.targetPr);
  const digestUrls = digest?.prUrls ?? [];
  const targetUrlKey = options?.targetPr ? normalizePrUrlKey(options.targetPr.ref.url) : null;
  const targetCanonical = options?.targetPr ? canonicalKeyFromPr(options.targetPr) : null;
  const matchedDigestUrl = options?.targetPr
    ? digestUrls.find((url) => (
      (targetUrlKey && normalizePrUrlKey(url) === targetUrlKey)
      || (targetCanonical && canonicalKeyFromPrUrl(url) === targetCanonical)
    ))
    : undefined;
  const fallbackPrUrl = matchedDigestUrl ?? digestUrls[0];
  const prNumber = pr?.ref.number ?? parsePrNumberFromUrl(fallbackPrUrl);
  const prOwner = pr?.ref.owner;
  const prRepo = pr?.ref.repo;
  const prUrl = pr?.ref.url ?? fallbackPrUrl;
  const prState = pr?.status ?? null;

  const commands = normalizeInputCommands(
    options?.verificationCommands ?? digest?.verificationCommands,
  );
  const unverifiedGaps: string[] = [...(options?.unverifiedGaps ?? [])];
  if (digest?.criteriaVerdict && digest.criteriaVerdict.source !== 'llm') {
    unverifiedGaps.push(`Criteria evaluation incomplete (${digest.criteriaVerdict.source}).`);
  }

  const claimedGoal =
    agent.taskName?.trim()
    || agent.description?.split('\n')[0]?.trim()
    || agent.agentId;

  return deriveDeterministicReceipt({
    claimedGoal,
    hasDigest: Boolean(digest),
    commands,
    criteriaSummary: digest?.criteriaVerdict?.summary ?? null,
    testSummary: digest?.testSummary ?? null,
    filesChanged: digest ? digest.filesChanged.length : null,
    additions: options?.additions ?? null,
    deletions: options?.deletions ?? null,
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(prOwner !== undefined ? { prOwner } : {}),
    ...(prRepo !== undefined ? { prRepo } : {}),
    ...(prUrl !== undefined ? { prUrl } : {}),
    ...(prState !== null ? { prState } : {}),
    ciLabel: options?.ciLabel !== undefined ? options.ciLabel : deriveCiLabel(pr),
    reviewerLabel: options?.reviewerLabel !== undefined ? options.reviewerLabel : deriveReviewerLabel(pr),
    unverifiedGaps,
    operatorVerified: Boolean(options?.operatorVerified),
    actualCostUsd: deriveActualCostUsd(agent),
    capCostUsd: options?.capCostUsd ?? null,
  });
}

function formatUsd(amount: number): string {
  if (amount > 0 && amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatReceiptCost(
  actualCostUsd: number | null,
  capCostUsd: number | null,
): { actualLabel: string; capLabel: string; overCap: boolean } {
  if (actualCostUsd === null) {
    return {
      actualLabel: 'unpriced',
      capLabel: capCostUsd !== null ? `/ ${formatUsd(capCostUsd)} cap` : '',
      overCap: false,
    };
  }
  if (capCostUsd !== null) {
    return {
      actualLabel: formatUsd(actualCostUsd),
      capLabel: `/ ${formatUsd(capCostUsd)} cap`,
      overCap: actualCostUsd > capCostUsd,
    };
  }
  return {
    actualLabel: formatUsd(actualCostUsd),
    capLabel: '· no cap',
    overCap: false,
  };
}

export function receiptStatusBadgeMeta(
  status: ReceiptStatus,
  prState?: DeterministicCompletionReceipt['diffstat']['prState'],
): {
  label: string;
  badgeProps: Pick<BadgeProps, 'tone' | 'status' | 'icon'>;
} {
  switch (status) {
    case 'verified':
      return {
        label: 'Verified',
        badgeProps: { status: 'verified', icon: 'check' },
      };
    case 'failed':
      if (prState === 'merged') {
        return {
          label: 'Failed · Post-Merge',
          badgeProps: { tone: 'degraded', icon: 'warning' },
        };
      }
      return {
        label: 'Failed · Gate Active',
        badgeProps: { tone: 'critical', icon: 'error' },
      };
    case 'missing-digest':
      return {
        label: 'Missing digest · Gate Active',
        badgeProps: { status: 'unverified', icon: 'warning' },
      };
    case 'unverified':
      return {
        label: 'Unverified · Gate Active',
        badgeProps: { status: 'unverified', icon: 'warning' },
      };
  }
}

function isSafeHttpUrl(url: string | undefined): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url.trim());
}

function exitPillLabel(outcome: ReceiptCommandOutcome, exitCode: number | null): string {
  if (outcome === 'missing' || exitCode === null) return 'missing';
  return `exit ${exitCode}`;
}

function formatDiffstatSummary(receipt: DeterministicCompletionReceipt): {
  hasLineDiff: boolean;
  additions: number | null;
  deletions: number | null;
  filesLabel: string;
} {
  const { additions, deletions, filesChanged } = receipt.diffstat;
  const hasLineDiff = additions !== null && deletions !== null;
  const fileWord = filesChanged === 1 ? 'file' : 'files';
  if (hasLineDiff && filesChanged !== null) {
    return { hasLineDiff: true, additions, deletions, filesLabel: `across ${filesChanged} ${fileWord}` };
  }
  if (hasLineDiff) {
    return { hasLineDiff: true, additions, deletions, filesLabel: '' };
  }
  if (filesChanged !== null) {
    return {
      hasLineDiff: false,
      additions: null,
      deletions: null,
      filesLabel: `${filesChanged} ${fileWord} changed (line diffstat unavailable)`,
    };
  }
  return {
    hasLineDiff: false,
    additions: null,
    deletions: null,
    filesLabel: 'Diffstat unavailable',
  };
}

/**
 * Record an idempotent policy {@link GuardedEvent} for `verify` or
 * `flag-hallucination` feedback on a completion receipt.
 */
export function recordReceiptFeedbackEvent(
  action: Extract<ReceiptFeedbackAction, 'verify' | 'flag-hallucination'>,
  receipt: DeterministicCompletionReceipt,
  taskId?: string,
  taskLabel?: string,
): { event: GuardedEvent; duplicate: boolean } {
  const keyBase = taskId ?? receipt.claimedGoal;
  const label = taskLabel?.trim() || receipt.claimedGoal;
  const summary = action === 'verify'
    ? `Verified completion receipt for ${label}`
    : `Flagged hallucinated completion claim for ${label}`;

  return useGuardedEventsStore.getState().recordEvent({
    idempotencyKey: `receipt:${action}:${keyBase}:${receipt.status}`,
    source: 'policy',
    actor: 'operator',
    state: 'committed',
    summary,
    details: {
      action,
      taskId: taskId ?? null,
      status: receipt.status,
    },
  });
}

/**
 * Record an idempotent policy {@link GuardedEvent} for waiving an unverified
 * receipt with a mandatory operator reason (`waived_unverified`).
 */
export function recordReceiptWaiveEvent(
  receipt: DeterministicCompletionReceipt,
  reason: string,
  taskId?: string,
  taskLabel?: string,
): { event: GuardedEvent; duplicate: boolean } {
  const trimmedReason = reason.trim();
  const keyBase = taskId ?? receipt.claimedGoal;
  const label = taskLabel?.trim() || receipt.claimedGoal;
  return useGuardedEventsStore.getState().recordEvent({
    idempotencyKey: `receipt:${WAIVED_UNVERIFIED_EVENT}:${keyBase}:${receipt.status}`,
    source: 'policy',
    actor: 'operator',
    state: 'committed',
    summary: `Waived unverified receipt for ${label}: ${trimmedReason}`,
    details: {
      action: WAIVED_UNVERIFIED_EVENT,
      eventType: WAIVED_UNVERIFIED_EVENT,
      taskId: taskId ?? null,
      status: receipt.status,
      reason: trimmedReason,
    },
  });
}

export interface CompletionReceiptCardProps {
  receipt: DeterministicCompletionReceipt;
  taskId?: string;
  taskLabel?: string;
  /** Expand the 4-row receipt on mount (false inside TaskCompletionDigest, true in UnverifiedQueueView). */
  openByDefault?: boolean;
  /** Compact density for embedded slots (FleetPrQueue, Insights, TaskCompletionDigest). */
  compact?: boolean;
  /** Optional metadata entries rendered beneath the headline. */
  metaParts?: readonly string[];
  /** Optional queue-row PR used to flag mismatched PR↔receipt lineage. */
  expectedPr?: GitHubPRState;
  /** True when the operator has waived this unverified receipt with a reason. */
  waived?: boolean;
  /** Logged reason supplied when waiving this receipt. */
  waivedReason?: string | null;
  className?: string;
  onVerify?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt) => void;
  onRetry?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt) => void;
  onFlagHallucination?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt) => void;
  onWaive?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt, reason: string) => void;
  onOpenAuditLog?: (auditRef?: string) => void;
  extraAction?: React.ReactNode;
}

/**
 * Compact `<details>` 4-row Deterministic Completion Receipt (I-07).
 * Surfaces objective execution evidence (goal, executed commands + exit codes,
 * diffstat + PR state, and unverified claims) with fail-closed gating and
 * idempotent Audit Log feedback actions.
 */
export function CompletionReceiptCard({
  receipt,
  taskId,
  taskLabel,
  openByDefault = false,
  compact = false,
  metaParts = [],
  expectedPr,
  waived = false,
  waivedReason = null,
  className,
  onVerify,
  onRetry,
  onFlagHallucination,
  onWaive,
  onOpenAuditLog,
  extraAction,
}: CompletionReceiptCardProps): React.ReactElement {
  const verifyReasonId = useId();
  const [open, setOpen] = useState(openByDefault);
  const [lastRecordedEvent, setLastRecordedEvent] = useState<GuardedEvent | null>(null);
  const [waiveFormOpen, setWaiveFormOpen] = useState(false);
  const [waiveDraftReason, setWaiveDraftReason] = useState('');

  useEffect(() => {
    setLastRecordedEvent(null);
    setWaiveFormOpen(false);
    setWaiveDraftReason('');
  }, [taskId, receipt.status]);

  const isMissingDigest = receipt.status === 'missing-digest';
  const verifyBlockedReason = isMissingDigest
    ? 'Verify disabled: no completion digest recorded. Use Waive (with reason) or Clean-Context Retry.'
    : null;
  const lineageMismatch = detectReceiptLineageMismatch(receipt, expectedPr);

  const gateBlocked = isReceiptMergeGateBlocked(receipt);
  const statusMeta = receiptStatusBadgeMeta(receipt.status, receipt.diffstat.prState);
  const mergedFailedDowngrade = receipt.diffstat.prState === 'merged' && receipt.status === 'failed';
  const cost = formatReceiptCost(receipt.actualCostUsd, receipt.capCostUsd);
  const diff = formatDiffstatSummary(receipt);
  const ciTone = receipt.diffstat.ciLabel
    ? /fail|blocked|billing|error/i.test(receipt.diffstat.ciLabel)
      ? 'warn'
      : /pass|clean/i.test(receipt.diffstat.ciLabel)
        ? 'ok'
        : 'neutral'
    : 'neutral';
  const prTone = receipt.diffstat.prState === 'merged'
    ? 'merged'
    : receipt.diffstat.prState === 'open'
      ? 'open'
      : 'neutral';

  const sourceLine = [
    `source: ${humanizeEvidenceSource(receipt.evidenceSource)}`,
    ...(taskId ? [`task ${taskId.slice(0, 8)}`] : []),
    ...metaParts,
  ].join(' · ');

  const classes = [
    'receipt-card',
    mergedFailedDowngrade ? 'receipt-card--unverified' : `receipt-card--${receipt.status}`,
    compact ? 'receipt-card--compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  function handleVerifyClick(event: React.MouseEvent<HTMLButtonElement>): void {
    if (isMissingDigest) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const { event: recorded } = recordReceiptFeedbackEvent('verify', receipt, taskId, taskLabel);
    setLastRecordedEvent(recorded);
    onVerify?.(taskId, receipt);
  }

  function handleVerifyKeyDown(event: React.KeyboardEvent<HTMLButtonElement>): void {
    if (!isMissingDigest) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  function handleRetryClick(): void {
    onRetry?.(taskId, receipt);
  }

  function handleFlagClick(): void {
    const { event } = recordReceiptFeedbackEvent('flag-hallucination', receipt, taskId, taskLabel);
    setLastRecordedEvent(event);
    onFlagHallucination?.(taskId, receipt);
  }

  function handleWaiveSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const trimmed = waiveDraftReason.trim();
    if (!trimmed) return;
    const { event: recorded } = recordReceiptWaiveEvent(receipt, trimmed, taskId, taskLabel);
    setLastRecordedEvent(recorded);
    setWaiveFormOpen(false);
    setWaiveDraftReason('');
    onWaive?.(taskId, receipt, trimmed);
  }

  return (
    <details
      className={classes}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      data-testid="completion-receipt-card"
      data-receipt-status={receipt.status}
      data-gate-blocked={gateBlocked ? 'true' : 'false'}
    >
      <summary className="receipt-card__summary" data-testid="completion-receipt-summary">
        <div className="receipt-card__summary-main">
          <div className="receipt-card__headline">
            <span className="receipt-card__chevron" aria-hidden="true">
              <Icon name="chevron-right" size={16} />
            </span>
            <h3 className="receipt-card__title">
              Deterministic Completion Receipt
              {receipt.diffstat.prNumber !== undefined ? ` · PR #${receipt.diffstat.prNumber}` : ''}
            </h3>
            <Badge
              {...statusMeta.badgeProps}
              data-testid="completion-receipt-status"
            >
              {statusMeta.label}
            </Badge>
            {waived && (
              <Badge tone="degraded" icon="warning" data-testid="completion-receipt-waived">
                Waived · Unverified
              </Badge>
            )}
            {lineageMismatch && (
              <Badge tone="degraded" icon="warning" data-testid="receipt-lineage-mismatch">
                Receipt lineage mismatch
              </Badge>
            )}
          </div>
          <div className="receipt-card__meta">{sourceLine}</div>
          {lineageMismatch && (
            <span className="receipt-lineage-warning" role="alert" data-testid="receipt-lineage-mismatch-message">
              {`Receipt lineage mismatch: ${lineageMismatch.message}`}
            </span>
          )}
        </div>

        <div className="receipt-card__cost" data-testid="completion-receipt-cost">
          <span className="receipt-card__cost-label">Actual vs Cap</span>
          <span className="receipt-card__cost-row">
            <span
              className={[
                'receipt-card__cost-actual',
                receipt.actualCostUsd === null ? 'receipt-card__cost-actual--unpriced' : '',
                cost.overCap ? 'receipt-card__cost-actual--over' : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              {cost.actualLabel}
            </span>
            {cost.capLabel && <span className="receipt-card__cost-cap">{cost.capLabel}</span>}
          </span>
        </div>
      </summary>

      <div className="receipt-card__body">
        <dl className="receipt-card__rows">
          {/* Row 1 · Claimed Goal */}
          <div className="receipt-card__row" data-testid="receipt-row-goal">
            <dt className="receipt-card__row-label">
              1 · Claimed Goal
              <span className="receipt-card__row-sublabel">claimed · not proof</span>
            </dt>
            <dd className="receipt-card__row-content">
              <p className="receipt-card__goal">{receipt.claimedGoal}</p>
            </dd>
          </div>

          {/* Row 2 · Executed Commands */}
          <div className="receipt-card__row" data-testid="receipt-row-commands">
            <dt className="receipt-card__row-label">2 · Executed Commands</dt>
            <dd className="receipt-card__row-content">
              {receipt.executedCommands.length === 0 ? (
                <p className="receipt-card__empty-note">
                  No executed command exit codes recorded.
                </p>
              ) : (
                <ul className="receipt-commands">
                  {receipt.executedCommands.map((cmd, index) => (
                    <li key={`${cmd.command}-${index}`} className="receipt-command">
                      <code className="receipt-command__cmd">{cmd.command}</code>
                      <span className="receipt-command__status">
                        <span className="receipt-command__summary">{cmd.summary}</span>
                        <span
                          className={`receipt-exit-pill receipt-exit-pill--${cmd.outcome}`}
                          data-testid="receipt-exit-pill"
                        >
                          {exitPillLabel(cmd.outcome, cmd.exitCode)}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </div>

          {/* Row 3 · Diffstat & PR State */}
          <div className="receipt-card__row" data-testid="receipt-row-diffstat">
            <dt className="receipt-card__row-label">3 · Diffstat &amp; PR State</dt>
            <dd className="receipt-card__row-content">
              <div className="receipt-diffstat">
                <span className="receipt-diffstat__numbers">
                  {diff.hasLineDiff && (
                    <>
                      <span className="receipt-diffstat__add">+{diff.additions}</span>
                      <span>/</span>
                      <span className="receipt-diffstat__del">-{diff.deletions}</span>
                    </>
                  )}
                  {diff.filesLabel && (
                    <span className="receipt-diffstat__files">{diff.filesLabel}</span>
                  )}
                </span>

                {receipt.diffstat.prNumber !== undefined && (
                  isSafeHttpUrl(receipt.diffstat.prUrl) ? (
                    <a
                      className={`receipt-pr-pill receipt-pr-pill--${prTone}`}
                      href={receipt.diffstat.prUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      <Icon name="git-branch" size={16} />
                      <span>
                        PR #{receipt.diffstat.prNumber}
                        {receipt.diffstat.prState ? ` · ${receipt.diffstat.prState.toUpperCase()}` : ''}
                      </span>
                    </a>
                  ) : (
                    <span className={`receipt-pr-pill receipt-pr-pill--${prTone}`}>
                      <Icon name="git-branch" size={16} />
                      <span>
                        PR #{receipt.diffstat.prNumber}
                        {receipt.diffstat.prState ? ` · ${receipt.diffstat.prState.toUpperCase()}` : ''}
                      </span>
                    </span>
                  )
                )}

                {receipt.diffstat.ciLabel && (
                  <span className={`receipt-pr-pill receipt-pr-pill--${ciTone}`}>
                    {receipt.diffstat.ciLabel}
                  </span>
                )}

                {receipt.diffstat.reviewerLabel && (
                  <span className="receipt-pr-pill">
                    {receipt.diffstat.reviewerLabel}
                  </span>
                )}
              </div>
            </dd>
          </div>

          {/* Row 4 · Unverified Claims */}
          <div className="receipt-card__row" data-testid="receipt-row-unverified">
            <dt
              className={[
                'receipt-card__row-label',
                receipt.status === 'failed'
                  ? 'receipt-card__row-label--error'
                  : receipt.unverifiedClaims.length > 0
                    ? 'receipt-card__row-label--warn'
                    : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              4 · Unverified Claims
            </dt>
            <dd className="receipt-card__row-content">
              {receipt.unverifiedClaims.length === 0 ? (
                <div className="receipt-claim">
                  <span className="receipt-claim__icon receipt-claim__icon--ok">
                    <Icon name="check" size={16} />
                  </span>
                  <span>No unverified claims remaining. {receipt.gateReason}</span>
                </div>
              ) : (
                <ul className="receipt-claims">
                  {receipt.unverifiedClaims.map((claim, index) => (
                    <li key={index} className="receipt-claim">
                      <span
                        className={`receipt-claim__icon${receipt.status === 'failed' ? ' receipt-claim__icon--fail' : ''}`}
                      >
                        <Icon name={receipt.status === 'failed' ? 'error' : 'warning'} size={16} />
                      </span>
                      <span>{claim}</span>
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </div>
        </dl>

        <div className="receipt-card__actions">
          <div className="receipt-card__buttons">
            <Button
              variant="primary"
              size="sm"
              iconLeft="check"
              data-testid="receipt-action-verify"
              aria-disabled={isMissingDigest ? 'true' : undefined}
              aria-describedby={verifyBlockedReason ? verifyReasonId : undefined}
              title={verifyBlockedReason ?? undefined}
              onClick={handleVerifyClick}
              onKeyDown={handleVerifyKeyDown}
            >
              <span>Verify &amp; Sign Off</span>
              <kbd className="receipt-kbd">v</kbd>
            </Button>
            {receipt.status !== 'verified' && !waived && (
              <Button
                variant="secondary"
                size="sm"
                data-testid="receipt-action-waive"
                aria-expanded={waiveFormOpen}
                onClick={() => setWaiveFormOpen((prev) => !prev)}
              >
                Waive
              </Button>
            )}
            {extraAction}
            <Button
              variant="secondary"
              size="sm"
              data-testid="receipt-action-retry"
              onClick={handleRetryClick}
            >
              <span>Clean-Context Retry</span>
              <kbd className="receipt-kbd">r</kbd>
            </Button>
            <Button
              variant="destructive"
              size="sm"
              iconLeft="warning"
              data-testid="receipt-action-flag"
              onClick={handleFlagClick}
            >
              <span>Flag Hallucination</span>
              <kbd className="receipt-kbd">f</kbd>
            </Button>
          </div>

          {verifyBlockedReason && (
            <p
              id={verifyReasonId}
              className="receipt-verify-blocked-reason"
              data-testid="receipt-verify-blocked-reason"
            >
              {verifyBlockedReason}
            </p>
          )}

          {waived && (
            <p className="receipt-waived-note" data-testid="receipt-waived-note">
              {`Waived without verification (excluded from Verified rate)${waivedReason ? `: ${waivedReason}` : '.'}`}
            </p>
          )}

          {waiveFormOpen && (
            <form
              className="receipt-waive-form"
              data-testid="receipt-waive-form"
              onSubmit={handleWaiveSubmit}
            >
              <label className="receipt-waive-form__label">
                <span>Waive reason (required, logged to Audit Log)</span>
                <input
                  type="text"
                  className="receipt-waive-form__input"
                  data-testid="receipt-waive-reason-input"
                  value={waiveDraftReason}
                  onChange={(event) => setWaiveDraftReason(event.target.value)}
                  placeholder="Why is this safe to waive without verification?"
                  aria-label="Reason for waiving unverified receipt"
                />
              </label>
              <div className="receipt-waive-form__buttons">
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  data-testid="receipt-waive-confirm"
                  disabled={waiveDraftReason.trim().length === 0}
                >
                  Confirm Waive
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="receipt-waive-cancel"
                  onClick={() => {
                    setWaiveFormOpen(false);
                    setWaiveDraftReason('');
                  }}
                >
                  Cancel
                </Button>
              </div>
            </form>
          )}

          <div className="receipt-audit-meta">
            {lastRecordedEvent && (
              <span className="receipt-audit-recorded" data-testid="receipt-audit-recorded">
                Recorded {lastRecordedEvent.auditRef}
              </span>
            )}
            {onOpenAuditLog ? (
              <button
                type="button"
                className="receipt-audit-link"
                data-testid="receipt-open-audit-log"
                onClick={() => onOpenAuditLog(lastRecordedEvent?.auditRef)}
              >
                Writes -&gt; Insights &amp; System &gt; Audit Log
              </button>
            ) : (
              <span>Writes -&gt; Insights &amp; System &gt; Audit Log</span>
            )}
          </div>
        </div>
      </div>
    </details>
  );
}

export interface CompletionReceiptSlotProps {
  agent: AgentState;
  githubState?: TaskGithubState;
  /** Optional queue-row PR used for canonical `owner/repo#number` matching & mismatch warnings. */
  expectedPr?: GitHubPRState;
  receipt?: DeterministicCompletionReceipt;
  options?: BuildReceiptFromAgentOptions;
  openByDefault?: boolean;
  waived?: boolean;
  waivedReason?: string | null;
  className?: string;
  onVerify?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt) => void;
  onRetry?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt) => void;
  onFlagHallucination?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt) => void;
  onWaive?: (taskId: string | undefined, receipt: DeterministicCompletionReceipt, reason: string) => void;
  onOpenAuditLog?: (auditRef?: string) => void;
}

/**
 * Compact embeddable receipt wrapper for Slice B (`FleetPrQueue`) and Wave 3 (`Insights`).
 */
export function CompletionReceiptSlot({
  agent,
  githubState,
  expectedPr,
  receipt,
  options,
  openByDefault = false,
  waived = false,
  waivedReason = null,
  className,
  onVerify,
  onRetry,
  onFlagHallucination,
  onWaive,
  onOpenAuditLog,
}: CompletionReceiptSlotProps): React.ReactElement {
  const resolvedReceipt = receipt ?? buildReceiptFromAgent(
    agent,
    githubState,
    expectedPr ? { ...options, targetPr: expectedPr } : options,
  );
  return (
    <CompletionReceiptCard
      receipt={resolvedReceipt}
      taskId={agent.taskId}
      taskLabel={agent.taskName ?? agent.agentId}
      openByDefault={openByDefault}
      compact
      expectedPr={expectedPr}
      waived={waived}
      waivedReason={waivedReason}
      className={className}
      onVerify={onVerify}
      onRetry={onRetry}
      onFlagHallucination={onFlagHallucination}
      onWaive={onWaive}
      onOpenAuditLog={onOpenAuditLog}
    />
  );
}
