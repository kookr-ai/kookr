/**
 * Independent merge-review gate (issue #1717).
 *
 * Before an autonomous self-merge, a fresh-context reviewer subagent reviews the
 * diff blind to the implementer's reasoning and posts a PR comment carrying a
 * machine-readable verdict. The merge wrapper (`scripts/kookr-merge.sh`) refuses
 * to merge unless the latest verdict is `pass` explicitly bound to the current
 * head SHA. Timeout labels remain useful telemetry, but never authorize a merge.
 *
 * This module is the single source of truth for the marker/label/verdict-line
 * literals. `scripts/kookr-merge.sh` and the `independent-merge-review` skill
 * embed the same strings verbatim; a contract test asserts they stay in sync
 * (substring detection means any drift would silently break the gate).
 */

/** HTML comment that tags a PR comment as an independent-review verdict. */
export const INDEPENDENT_REVIEW_MARKER = '<!-- kookr-independent-review -->';

/** Machine-readable verdict line prefix inside a verdict comment. */
export const REVIEW_VERDICT_LINE_PREFIX = 'kookr-review-verdict:';

/** Optional line binding a verdict to the commit it reviewed (staleness guard). */
export const REVIEW_HEAD_SHA_LINE_PREFIX = 'review-head-sha:';

/**
 * Optional line binding a verdict to an id of the exact file versions the PR
 * changes (`scripts/review-patch-id.sh`, a hash of the tree-level change list).
 * A rebase moves the head SHA but keeps the id only when the new base did not
 * touch the files the PR changes, so a passed review survives that rebase only.
 */
export const REVIEW_PATCH_ID_LINE_PREFIX = 'review-patch-id:';

/** Optional line naming which reviewer lane produced the verdict. */
export const REVIEW_LANE_LINE_PREFIX = 'review-lane:';

/**
 * Label applied when the reviewer did not return a verdict inside the latency
 * budget. It is telemetry only; it never authorizes an autonomous merge.
 */
export const REVIEW_SKIPPED_TIMEOUT_LABEL = 'review-skipped-timeout';

/** Env var that toggles the merge-time review gate in `kookr-merge.sh`. */
export const REQUIRE_REVIEW_ENV = 'KOOKR_MERGE_REQUIRE_REVIEW';

/**
 * Env var that pins the required `review-lane:` for `kookr-merge.sh`, `deliver.ts`,
 * and the stop hook. Set to `none`/`any`/`0`/`false` to disable lane pinning.
 * When unset, Claude Kookr tasks (`KOOKR_TASK_ID` + `KOOKR_AGENT_TYPE=claude-code`)
 * default to requiring `agy` (Antigravity).
 */
export const REQUIRE_REVIEW_LANE_ENV = 'KOOKR_MERGE_REQUIRED_REVIEW_LANE';

/** Env var injected by Kookr adapters naming the concrete agent harness. */
export const AGENT_TYPE_ENV = 'KOOKR_AGENT_TYPE';

/** Canonical review lane required for Claude Kookr tasks. */
export const CLAUDE_REQUIRED_REVIEW_LANE = 'agy';

export type ReviewVerdict = 'pass' | 'block';
export type ReviewLane = 'agy' | 'codex' | 'claude' | string;

/**
 * Normalize a review-lane identifier so aliases (`antigravity`, `agy-cli`) match
 * the canonical `agy` lane. Returns null for empty/absent values.
 */
export function normalizeReviewLane(lane: string | null | undefined): string | null {
  const value = (lane ?? '').trim().toLowerCase();
  if (!value) return null;
  if (value === 'antigravity' || value === 'agy-cli') return CLAUDE_REQUIRED_REVIEW_LANE;
  return value;
}

/**
 * Resolve the required `review-lane:` for the current execution context.
 *
 * Precedence:
 *  1. Explicit `KOOKR_MERGE_REQUIRED_REVIEW_LANE`: `""`/`none`/`any`/`0`/`false`
 *     disables lane pinning; any other value pins that normalized lane.
 *  2. Claude Kookr task (`KOOKR_TASK_ID` set and `agentType` / `KOOKR_AGENT_TYPE`
 *     is `claude-code` or `claude`): requires `agy` (Antigravity).
 *  3. Otherwise: `null` (any lane accepted).
 */
export function resolveRequiredReviewLane(
  env: Record<string, string | undefined> = process.env,
  taskAgentType?: string | null,
): string | null {
  if (Object.prototype.hasOwnProperty.call(env, REQUIRE_REVIEW_LANE_ENV) && env[REQUIRE_REVIEW_LANE_ENV] !== undefined) {
    const explicit = normalizeReviewLane(env[REQUIRE_REVIEW_LANE_ENV]);
    if (!explicit || explicit === 'none' || explicit === 'any' || explicit === '0' || explicit === 'false') {
      return null;
    }
    return explicit;
  }
  const hasTaskId = Boolean(env.KOOKR_TASK_ID?.trim());
  const rawAgent = (env[AGENT_TYPE_ENV] ?? taskAgentType ?? '').trim().toLowerCase();
  if (hasTaskId && (rawAgent === 'claude-code' || rawAgent === 'claude')) {
    return CLAUDE_REQUIRED_REVIEW_LANE;
  }
  return null;
}

export interface ParsedVerdict {
  verdict: ReviewVerdict;
  headSha: string | null;
  /** Stable patch id of the reviewed diff, when the verdict carries one. */
  patchId?: string | null;
  lane: ReviewLane | null;
}

export interface ReviewComment {
  body: string;
  /** ISO timestamp; used to order verdicts when present. */
  createdAt?: string;
  /**
   * GitHub's `authorAssociation` for the comment author (`gh pr view --json
   * comments` returns it). Only {@link TRUSTED_REVIEW_AUTHOR_ASSOCIATIONS} count.
   */
  authorAssociation?: string;
}

/**
 * Comment authors whose verdicts the gate believes: people with write access to
 * the repository. On a public repository anyone can post a comment carrying the
 * verdict marker, so a verdict from any other author (a contributor, a
 * first-timer, someone with no association) is ignored, whether it says `pass`
 * or `block`. A comment with no association is ignored too (fail closed).
 */
export const TRUSTED_REVIEW_AUTHOR_ASSOCIATIONS: readonly string[] = ['OWNER', 'MEMBER', 'COLLABORATOR'];

/** True when the comment was written by someone whose verdict the gate believes. */
export function isTrustedReviewComment(comment: ReviewComment): boolean {
  const association = (comment.authorAssociation ?? '').trim().toUpperCase();
  return TRUSTED_REVIEW_AUTHOR_ASSOCIATIONS.includes(association);
}

/**
 * Parse a single PR comment body into a verdict, or null when the comment is not
 * an independent-review verdict comment.
 */
export function parseVerdictComment(body: string): ParsedVerdict | null {
  if (!body || !body.includes(INDEPENDENT_REVIEW_MARKER)) return null;

  let verdict: ReviewVerdict | null = null;
  let headSha: string | null = null;
  let patchId: string | null = null;
  let lane: ReviewLane | null = null;

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.toLowerCase().startsWith(REVIEW_VERDICT_LINE_PREFIX)) {
      const value = line.slice(REVIEW_VERDICT_LINE_PREFIX.length).trim().toLowerCase();
      if (value === 'pass' || value === 'block') verdict = value;
    } else if (line.toLowerCase().startsWith(REVIEW_HEAD_SHA_LINE_PREFIX)) {
      const value = line.slice(REVIEW_HEAD_SHA_LINE_PREFIX.length).trim();
      if (value) headSha = value.toLowerCase();
    } else if (line.toLowerCase().startsWith(REVIEW_PATCH_ID_LINE_PREFIX)) {
      const value = line.slice(REVIEW_PATCH_ID_LINE_PREFIX.length).trim();
      if (value) patchId = value.toLowerCase();
    } else if (line.toLowerCase().startsWith(REVIEW_LANE_LINE_PREFIX)) {
      const value = line.slice(REVIEW_LANE_LINE_PREFIX.length).trim();
      if (value) lane = value.toLowerCase();
    }
  }

  if (!verdict) return null;
  return patchId ? { verdict, headSha, patchId, lane } : { verdict, headSha, lane };
}

/**
 * Return the effective (latest) verdict from a list of PR comments. Comments are
 * ordered by `createdAt` when available, otherwise by array position; the last
 * verdict wins so a fix-and-re-review loop is naturally honored.
 */
export function latestVerdict(comments: ReviewComment[]): ParsedVerdict | null {
  const verdicts: Array<{ order: number; createdAt: string | null; parsed: ParsedVerdict }> = [];
  comments.forEach((comment, index) => {
    if (!isTrustedReviewComment(comment)) return;
    const parsed = parseVerdictComment(comment.body);
    if (parsed) {
      verdicts.push({ order: index, createdAt: comment.createdAt ?? null, parsed });
    }
  });
  if (verdicts.length === 0) return null;
  verdicts.sort((a, b) => {
    if (a.createdAt && b.createdAt && a.createdAt !== b.createdAt) {
      return a.createdAt < b.createdAt ? -1 : 1;
    }
    return a.order - b.order;
  });
  return verdicts[verdicts.length - 1].parsed;
}

export type MergeReviewGateCode =
  | 'disabled'
  | 'pass'
  | 'timeout-label'
  | 'blocked-finding'
  | 'stale-verdict'
  | 'unbound-verdict'
  | 'sticky-block'
  | 'wrong-lane'
  | 'no-verdict';

export interface MergeReviewGateInput {
  comments: ReviewComment[];
  labels: string[];
  /** Current PR head SHA; used to reject a `pass` verdict bound to an older commit. */
  headSha?: string | null;
  /**
   * Stable patch id of the PR's current diff, or null/absent when it could not
   * be computed (then only the head-SHA rule applies; an unknown id never
   * matches). Callers should compute it lazily, only when the head SHA does not
   * match the verdict and the verdict carries a patch id.
   */
  patchId?: string | null;
  /** Defaults to true. When false the gate is a no-op (`disabled`). */
  requireReview?: boolean;
  /**
   * Optional required `review-lane:` (e.g. `'agy'` for Claude Kookr tasks).
   * When set, a `pass` verdict whose lane is missing or does not match
   * (after {@link normalizeReviewLane}) is refused with code `'wrong-lane'`.
   */
  requiredLane?: ReviewLane | null;
}

export interface MergeReviewGateResult {
  allowed: boolean;
  code: MergeReviewGateCode;
  reason: string;
  verdict: ParsedVerdict | null;
  /** On an allowed `pass`: which binding authorized it. */
  boundBy?: 'head-sha' | 'patch-id';
}

/**
 * Decide whether an autonomous merge may proceed given the PR's review verdict
 * comments and labels.
 *
 * NOTE: the live production gate is the jq reimplementation inside
 * `scripts/kookr-merge.sh` (`require_review_verdict`) — bash cannot import this
 * module. This function is the executable *specification* of that decision
 * table: it is what the unit tests pin, and the two must agree branch-for-branch
 * (`pass` / `block` / `sticky-block` / `wrong-lane` / `stale-verdict` /
 * `unbound-verdict` / `timeout-label` / `no-verdict` / `disabled`). When you
 * change one, change the other and update both suites.
 *
 * A verdict is bound to the current state by EITHER `review-head-sha` equal to
 * the current head OR (`review-patch-id` present AND equal to the current patch
 * id). The patch-id path lets a clean rebase keep a passed review. A BLOCK is
 * also sticky for a diff: an earlier BLOCK whose patch id equals the current
 * one blocks a later PASS exactly like a same-head BLOCK does.
 *
 * Precedence:
 *  1. Gate disabled → allow.
 *  2. Latest verdict is `block` → refuse (an explicit block is never overridden
 *     by the timeout label).
 *  3. Latest verdict is `pass` bound to the current head SHA (or diff patch id),
 *     no earlier verdict `block`ed that same head or diff, AND the verdict's
 *     `review-lane` matches `requiredLane` when one is required (after
 *     `normalizeReviewLane`) → allow.
 *  4. Latest verdict is `pass` bound to the current head SHA (or diff patch id),
 *     but an earlier verdict `block`ed that exact head or diff → refuse
 *     (`sticky-block`): a BLOCK is sticky for the commit it reviewed, so a
 *     re-review `pass` on *identical* content (a non-deterministic re-poll flip)
 *     cannot clear it. Only a new commit (a different head) with its own `pass`
 *     clears the block — which is the fix-and-re-review path and is still
 *     allowed.
 *  5. Latest verdict is `pass` bound to the current head SHA (or diff patch id)
 *     with no sticky block, but `requiredLane` is set and the verdict's
 *     `review-lane` is missing or does not match `requiredLane` (after
 *     `normalizeReviewLane`) → refuse (`wrong-lane`).
 *  6. A missing head binding, stale verdict, timeout label, or no verdict → refuse.
 */
export function evaluateMergeReviewGate(input: MergeReviewGateInput): MergeReviewGateResult {
  const requireReview = input.requireReview ?? true;
  if (!requireReview) {
    return { allowed: true, code: 'disabled', reason: 'review gate disabled', verdict: null };
  }

  const hasTimeoutLabel = input.labels.some(
    (label) => label.trim().toLowerCase() === REVIEW_SKIPPED_TIMEOUT_LABEL,
  );
  const verdict = latestVerdict(input.comments);

  if (verdict && verdict.verdict === 'block') {
    return {
      allowed: false,
      code: 'blocked-finding',
      reason:
        'latest independent-review verdict is BLOCK — fix or rebut each confirmed finding, then re-run the reviewer',
      verdict,
    };
  }

  const headSha = input.headSha ? input.headSha.toLowerCase() : null;
  if (verdict && verdict.verdict === 'pass') {
    if (!headSha) {
      return {
        allowed: false,
        code: 'unbound-verdict',
        reason: 'independent-review PASS is missing an exact current-head binding',
        verdict,
      };
    }
    const patchId = input.patchId ? input.patchId.toLowerCase() : null;
    const shaMatch = verdict.headSha !== null && verdict.headSha === headSha;
    const patchMatch = Boolean(patchId) && Boolean(verdict.patchId) && verdict.patchId === patchId;
    if (!verdict.headSha && !verdict.patchId) {
      return {
        allowed: false,
        code: 'unbound-verdict',
        reason: 'independent-review PASS is missing an exact current-head binding',
        verdict,
      };
    }
    if (shaMatch || patchMatch) {
      // Sticky-block guard: a BLOCK is bound to the exact commit (or diff) it
      // reviewed. If this current head or diff was ever BLOCKed, a later PASS on
      // it is a re-poll flip on identical content, not a fix — it must not clear
      // the block. A genuine fix changes the head and the diff, so its own PASS
      // meets no block bound to it.
      const headWasBlocked = input.comments.some((comment) => {
        if (!isTrustedReviewComment(comment)) return false;
        const parsed = parseVerdictComment(comment.body);
        if (parsed?.verdict !== 'block') return false;
        // The third case covers a PASS accepted through its patch id after a
        // clean rebase: a BLOCK without a patch-id line names only the old head
        // (the one that PASS reviewed), and the rebase must not launder the
        // re-poll flip that followed it.
        return (
          parsed.headSha === headSha ||
          (Boolean(patchId) && parsed.patchId === patchId) ||
          (Boolean(verdict.headSha) && parsed.headSha === verdict.headSha)
        );
      });
      if (headWasBlocked) {
        return {
          allowed: false,
          code: 'sticky-block',
          reason: `independent-review BLOCK for the current head (${headSha}) or diff is sticky — a re-review PASS on the same content cannot clear it; push a fix (a new commit) and re-run the reviewer`,
          verdict,
        };
      }
      const requiredLane = normalizeReviewLane(input.requiredLane);
      const actualLane = normalizeReviewLane(verdict.lane);
      if (requiredLane && actualLane !== requiredLane) {
        return {
          allowed: false,
          code: 'wrong-lane',
          reason: `independent-review PASS came from lane '${verdict.lane ?? 'none'}', but this task requires review-lane '${requiredLane}' — re-run the required reviewer lane and post a fresh verdict`,
          verdict,
        };
      }
      return {
        allowed: true,
        code: 'pass',
        reason: shaMatch
          ? 'independent-review verdict is PASS for the current head'
          : 'independent-review verdict is PASS for the current diff (patch id); the head moved without changing the diff',
        verdict,
        boundBy: shaMatch ? 'head-sha' : 'patch-id',
      };
    }
    return {
      allowed: false,
      code: 'stale-verdict',
      reason: `independent-review PASS is stale — it reviewed ${verdict.headSha ?? 'another diff'}, not the current head or diff; re-run the reviewer`,
      verdict,
    };
  }

  if (hasTimeoutLabel) {
    return {
      allowed: false,
      code: 'timeout-label',
      reason: `no fresh exact-head verdict; ${REVIEW_SKIPPED_TIMEOUT_LABEL} is telemetry only — re-run the reviewer`,
      verdict,
    };
  }

  return {
    allowed: false,
    code: 'no-verdict',
    reason: 'no independent-review verdict comment — run the independent-merge-review reviewer first',
    verdict: null,
  };
}

export type ReviewCoverageOutcome = 'reviewed' | 'timed-out' | 'unreviewed';

export interface MergedPrRecord {
  number: number;
  comments: ReviewComment[];
  labels: string[];
}

export interface ReviewCoverageRow {
  number: number;
  outcome: ReviewCoverageOutcome;
  verdict: ReviewVerdict | null;
  lane: ReviewLane | null;
}

export interface ReviewCoverageSummary {
  total: number;
  reviewed: number;
  timedOut: number;
  unreviewed: number;
  /** reviewed-before-merge %: PRs with a verdict comment / total. Null when total=0. */
  coveragePct: number | null;
  rows: ReviewCoverageRow[];
}

/**
 * Compute reviewed-before-merge coverage over a set of merged PRs (issue #1717
 * daily-report metric). A PR counts as `reviewed` when it carries any
 * independent-review verdict comment; `timed-out` when it only carries the
 * timeout label; `unreviewed` otherwise (should be unreachable once the gate is
 * enforced — surfaced so a regression is visible rather than silent).
 */
export function computeReviewCoverage(prs: MergedPrRecord[]): ReviewCoverageSummary {
  const rows: ReviewCoverageRow[] = prs.map((pr) => {
    const verdict = latestVerdict(pr.comments);
    if (verdict) {
      return { number: pr.number, outcome: 'reviewed', verdict: verdict.verdict, lane: verdict.lane };
    }
    const hasTimeoutLabel = pr.labels.some(
      (label) => label.trim().toLowerCase() === REVIEW_SKIPPED_TIMEOUT_LABEL,
    );
    return {
      number: pr.number,
      outcome: hasTimeoutLabel ? 'timed-out' : 'unreviewed',
      verdict: null,
      lane: null,
    };
  });

  const reviewed = rows.filter((r) => r.outcome === 'reviewed').length;
  const timedOut = rows.filter((r) => r.outcome === 'timed-out').length;
  const unreviewed = rows.filter((r) => r.outcome === 'unreviewed').length;
  const total = rows.length;

  return {
    total,
    reviewed,
    timedOut,
    unreviewed,
    coveragePct: total === 0 ? null : Math.round((reviewed / total) * 1000) / 10,
    rows,
  };
}
