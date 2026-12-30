/**
 * Deterministic Completion Receipt contract (I-07).
 *
 * Background: agents frequently claim "all tests pass" or "parity preserved"
 * in prose even when verification commands never ran or exited non-zero.
 * Receipts classify completion strictly from objective execution evidence
 * (recorded verification commands/exit codes, git diffstat, PR/check status,
 * and structured criteria verdicts) — never from raw agent prose claims.
 */

export type ReceiptStatus = 'verified' | 'unverified' | 'failed' | 'missing-digest';

export type ReceiptCommandOutcome = 'pass' | 'fail' | 'missing';

export interface ReceiptCommandRow {
  command: string;
  summary: string;
  exitCode: number | null;
  outcome: ReceiptCommandOutcome;
}

export interface ReceiptDiffstat {
  additions: number | null;
  deletions: number | null;
  filesChanged: number | null;
  prNumber?: number;
  prState?: 'open' | 'merged' | 'closed' | 'draft' | null;
  prUrl?: string;
  ciLabel?: string | null;
  reviewerLabel?: string | null;
}

export type ReceiptFeedbackAction = 'verify' | 'retry' | 'flag-hallucination';

export interface DeterministicCompletionReceipt {
  status: ReceiptStatus;
  /** True whenever merge/complete must stay fail-closed until operator action. */
  gateBlocked: boolean;
  /** Plain-language summary of why the receipt is in this state. */
  gateReason: string;
  /** Row 1: claimed goal (task prompt or name; labelled as claimed, never proof). */
  claimedGoal: string;
  /** Row 2: objective executed commands and exit codes. */
  executedCommands: ReceiptCommandRow[];
  /** Row 3: diffstat, PR state, CI status, and reviewer metadata. */
  diffstat: ReceiptDiffstat;
  /** Row 4: objective gaps/unverified items that prevent auto-pass. */
  unverifiedClaims: string[];
  /** Actual task spend (null when unknown / unpriced provider). */
  actualCostUsd: number | null;
  /** Configured hard spend cap in USD (null when no cap was set). */
  capCostUsd: number | null;
  /** Source marker proving how status was derived. */
  evidenceSource: 'transcript-exits+diffstat' | 'digest-missing';
}

export interface DeriveReceiptCommandInput {
  command: string;
  exitCode?: number | null;
  summary?: string;
}

export interface DeriveReceiptInput {
  claimedGoal: string;
  hasDigest: boolean;
  commands?: readonly DeriveReceiptCommandInput[];
  /** Structured criteria summary (pass/fail/unknown counts), if evaluated. */
  criteriaSummary?: { pass: number; fail: number; unknown: number } | null;
  /** Test summary line when only a structured string exists (never prose claims). */
  testSummary?: string | null;
  /** Count of changed files reported by digest or git diffstat. */
  filesChanged?: number | null;
  additions?: number | null;
  deletions?: number | null;
  prNumber?: number;
  prState?: 'open' | 'merged' | 'closed' | 'draft' | null;
  prUrl?: string;
  ciLabel?: string | null;
  reviewerLabel?: string | null;
  /** Objective gaps (e.g. deferred GPU benchmark, missing check, unknown exit). */
  unverifiedGaps?: readonly string[];
  /** Whether the operator explicitly signed off after verifying evidence. */
  operatorVerified?: boolean;
  actualCostUsd?: number | null;
  capCostUsd?: number | null;
}

/**
 * Determine whether a receipt blocks 1-click Complete / Merge (fail-closed).
 */
export function isReceiptMergeGateBlocked(receipt: Pick<DeterministicCompletionReceipt, 'status' | 'gateBlocked'>): boolean {
  return receipt.gateBlocked || receipt.status !== 'verified';
}

const FAIL_SUMMARY_RE = /\b([1-9]\d*)\s+fail(?:ed|ing|ures?)?\b/i;

function normalizeCommandRow(cmd: DeriveReceiptCommandInput): ReceiptCommandRow {
  if (typeof cmd.exitCode === 'number' && Number.isFinite(cmd.exitCode)) {
    const passed = cmd.exitCode === 0;
    return {
      command: cmd.command,
      summary: cmd.summary ?? (passed ? 'passed' : `exited ${cmd.exitCode}`),
      exitCode: cmd.exitCode,
      outcome: passed ? 'pass' : 'fail',
    };
  }
  return {
    command: cmd.command,
    summary: cmd.summary ?? 'exit code not recorded',
    exitCode: null,
    outcome: 'missing',
  };
}

/**
 * Derive a deterministic completion receipt strictly from objective command exit
 * codes, structured criteria counts, and diffstat metadata — never agent prose.
 */
export function deriveDeterministicReceipt(input: DeriveReceiptInput): DeterministicCompletionReceipt {
  const executedCommands = (input.commands ?? []).map(normalizeCommandRow);
  const diffstat: ReceiptDiffstat = {
    additions: input.additions ?? null,
    deletions: input.deletions ?? null,
    filesChanged: input.filesChanged ?? null,
    ...(input.prNumber !== undefined ? { prNumber: input.prNumber } : {}),
    ...(input.prState !== undefined ? { prState: input.prState } : {}),
    ...(input.prUrl !== undefined ? { prUrl: input.prUrl } : {}),
    ...(input.ciLabel !== undefined ? { ciLabel: input.ciLabel } : {}),
    ...(input.reviewerLabel !== undefined ? { reviewerLabel: input.reviewerLabel } : {}),
  };

  const unverifiedClaims: string[] = [...(input.unverifiedGaps ?? [])];
  const actualCostUsd = typeof input.actualCostUsd === 'number' && Number.isFinite(input.actualCostUsd)
    ? input.actualCostUsd
    : null;
  const capCostUsd = typeof input.capCostUsd === 'number' && Number.isFinite(input.capCostUsd) && input.capCostUsd > 0
    ? input.capCostUsd
    : null;

  if (!input.hasDigest) {
    return {
      status: 'missing-digest',
      gateBlocked: true,
      gateReason: 'Completion digest missing — held fail-closed until verified or retried.',
      claimedGoal: input.claimedGoal.trim() || 'No goal recorded',
      executedCommands,
      diffstat,
      unverifiedClaims: unverifiedClaims.length > 0
        ? unverifiedClaims
        : ['No structured completion digest recorded for this task.'],
      actualCostUsd,
      capCostUsd,
      evidenceSource: 'digest-missing',
    };
  }

  const hasFailedCommand = executedCommands.some((row) => row.outcome === 'fail');
  const hasMissingCommandExit = executedCommands.some((row) => row.outcome === 'missing');
  const hasFailedCriteria = Boolean(input.criteriaSummary && input.criteriaSummary.fail > 0);
  const hasFailedTestSummary = Boolean(input.testSummary && FAIL_SUMMARY_RE.test(input.testSummary));

  if (hasFailedCommand || hasFailedCriteria || hasFailedTestSummary) {
    const reasons: string[] = [];
    if (hasFailedCommand) reasons.push('command exited non-zero');
    if (hasFailedCriteria) reasons.push(`${input.criteriaSummary!.fail} criterion failed`);
    if (hasFailedTestSummary) reasons.push('test summary reports failures');
    return {
      status: 'failed',
      gateBlocked: true,
      gateReason: `Verification failed (${reasons.join(', ')}) — held fail-closed.`,
      claimedGoal: input.claimedGoal.trim() || 'No goal recorded',
      executedCommands,
      diffstat,
      unverifiedClaims: unverifiedClaims.length > 0 ? unverifiedClaims : reasons,
      actualCostUsd,
      capCostUsd,
      evidenceSource: 'transcript-exits+diffstat',
    };
  }

  if (hasMissingCommandExit) {
    unverifiedClaims.push('One or more verification commands lack a recorded exit code.');
  }
  if (input.criteriaSummary && input.criteriaSummary.unknown > 0) {
    unverifiedClaims.push(`${input.criteriaSummary.unknown} criterion verdict${input.criteriaSummary.unknown === 1 ? '' : 's'} remain unknown.`);
  }

  const allCommandsPassed = executedCommands.length > 0 && executedCommands.every((row) => row.outcome === 'pass');
  const allCriteriaPassed = Boolean(
    input.criteriaSummary &&
    input.criteriaSummary.fail === 0 &&
    input.criteriaSummary.unknown === 0 &&
    input.criteriaSummary.pass > 0,
  );
  const objectivelyVerified =
    unverifiedClaims.length === 0 &&
    (allCommandsPassed || allCriteriaPassed || Boolean(input.operatorVerified));

  if (objectivelyVerified) {
    return {
      status: 'verified',
      gateBlocked: false,
      gateReason: input.operatorVerified
        ? 'Operator verified execution evidence.'
        : 'All recorded verification checks passed.',
      claimedGoal: input.claimedGoal.trim() || 'No goal recorded',
      executedCommands,
      diffstat,
      unverifiedClaims: [],
      actualCostUsd,
      capCostUsd,
      evidenceSource: 'transcript-exits+diffstat',
    };
  }

  if (unverifiedClaims.length === 0) {
    unverifiedClaims.push('No executed command exit codes or passing criteria verdicts recorded.');
  }

  return {
    status: 'unverified',
    gateBlocked: true,
    gateReason: 'Evidence incomplete — 1-click Complete is held fail-closed until verified or signed off.',
    claimedGoal: input.claimedGoal.trim() || 'No goal recorded',
    executedCommands,
    diffstat,
    unverifiedClaims,
    actualCostUsd,
    capCostUsd,
    evidenceSource: 'transcript-exits+diffstat',
  };
}
