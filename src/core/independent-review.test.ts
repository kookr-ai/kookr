import { describe, test, expect } from 'vitest';
import {
  INDEPENDENT_REVIEW_MARKER,
  REVIEW_SKIPPED_TIMEOUT_LABEL,
  CLAUDE_REQUIRED_REVIEW_LANE,
  AGY_REQUIRED_REVIEW_LANE,
  REVIEW_LANE_FALLBACK_LINE_PREFIX,
  parseVerdictComment,
  latestVerdict,
  evaluateMergeReviewGate,
  findUnmarkedPassComment,
  LOCAL_GATE_MARKER,
  computeReviewCoverage,
  isTrustedReviewComment,
  normalizeReviewLane,
  resolveRequiredReviewLane,
} from './independent-review.js';

function verdictComment(opts: {
  verdict: 'pass' | 'block';
  headSha?: string;
  lane?: string;
  laneFallback?: string;
  extra?: string;
}): string {
  const lines = [INDEPENDENT_REVIEW_MARKER, `kookr-review-verdict: ${opts.verdict}`];
  if (opts.lane) lines.push(`review-lane: ${opts.lane}`);
  if (opts.laneFallback !== undefined) lines.push(`${REVIEW_LANE_FALLBACK_LINE_PREFIX} ${opts.laneFallback}`);
  if (opts.headSha) lines.push(`review-head-sha: ${opts.headSha}`);
  if (opts.extra) lines.push('', opts.extra);
  return lines.join('\n');
}

describe('parseVerdictComment', () => {
  test('returns null for non-verdict comments', () => {
    expect(parseVerdictComment('just a normal comment')).toBeNull();
    // Marker present but no verdict line is not a valid verdict.
    expect(parseVerdictComment(`${INDEPENDENT_REVIEW_MARKER}\nno verdict here`)).toBeNull();
  });

  test('parses verdict, lane, and head sha', () => {
    const parsed = parseVerdictComment(
      verdictComment({ verdict: 'block', lane: 'codex', headSha: 'ABC123', extra: 'finding: off-by-one' }),
    );
    expect(parsed).toEqual({ verdict: 'block', lane: 'codex', headSha: 'abc123' });
  });

  test('is case-insensitive on the verdict value', () => {
    const parsed = parseVerdictComment(`${INDEPENDENT_REVIEW_MARKER}\nkookr-review-verdict: PASS`);
    expect(parsed?.verdict).toBe('pass');
  });
});

describe('trusted verdict authors (forged-verdict guard)', () => {
  const head = 'c'.repeat(40);
  const at = (minute: number) => `2026-12-01T10:${String(minute).padStart(2, '0')}:00Z`;

  test.each(['NONE', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'MANNEQUIN', undefined])(
    'a PASS from author association %s is ignored, so the gate sees no verdict',
    (association) => {
      const result = evaluateMergeReviewGate({
        comments: [{ authorAssociation: association, body: verdictComment({ verdict: 'pass', headSha: head }) }],
        labels: [],
        headSha: head,
      });
      expect(result.allowed).toBe(false);
      expect(result.code).toBe('no-verdict');
    },
  );

  test('a later forged PASS cannot override a trusted BLOCK on the same head', () => {
    const result = evaluateMergeReviewGate({
      comments: [
        { authorAssociation: 'MEMBER', createdAt: at(0), body: verdictComment({ verdict: 'block', headSha: head }) },
        { authorAssociation: 'NONE', createdAt: at(5), body: verdictComment({ verdict: 'pass', headSha: head }) },
      ],
      labels: [],
      headSha: head,
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('blocked-finding');
  });

  test('a forged BLOCK neither overrides a trusted PASS nor makes the head sticky', () => {
    const result = evaluateMergeReviewGate({
      comments: [
        { authorAssociation: 'CONTRIBUTOR', createdAt: at(0), body: verdictComment({ verdict: 'block', headSha: head }) },
        { authorAssociation: 'OWNER', createdAt: at(5), body: verdictComment({ verdict: 'pass', headSha: head }) },
        { authorAssociation: 'NONE', createdAt: at(9), body: verdictComment({ verdict: 'block', headSha: head }) },
      ],
      labels: [],
      headSha: head,
    });
    expect(result.allowed).toBe(true);
    expect(result.code).toBe('pass');
  });

  test('OWNER, MEMBER and COLLABORATOR are trusted, in any letter case', () => {
    for (const association of ['OWNER', 'member', 'Collaborator']) {
      expect(isTrustedReviewComment({ authorAssociation: association, body: '' })).toBe(true);
    }
    expect(isTrustedReviewComment({ body: '' })).toBe(false);
  });
});

describe('latestVerdict', () => {
  test('last verdict wins by createdAt', () => {
    const comments = [
      { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'block' }), createdAt: '2026-07-31T10:00:00Z' },
      { authorAssociation: 'OWNER', body: 'unrelated', createdAt: '2026-07-31T10:05:00Z' },
      { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass' }), createdAt: '2026-07-31T10:10:00Z' },
    ];
    expect(latestVerdict(comments)?.verdict).toBe('pass');
  });

  test('falls back to array order when timestamps are absent', () => {
    const comments = [
      { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass' }) },
      { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'block' }) },
    ];
    expect(latestVerdict(comments)?.verdict).toBe('block');
  });
});

describe('evaluateMergeReviewGate', () => {
  const head = 'deadbeef';

  test('disabled gate always allows', () => {
    const result = evaluateMergeReviewGate({ comments: [], labels: [], requireReview: false });
    expect(result).toMatchObject({ allowed: true, code: 'disabled' });
  });

  test('blocks when there is no verdict and no timeout label', () => {
    const result = evaluateMergeReviewGate({ comments: [], labels: [], headSha: head });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('no-verdict');
  });

  test('allows a pass verdict bound to the current head', () => {
    const result = evaluateMergeReviewGate({
      comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', headSha: head }) }],
      labels: [],
      headSha: head,
    });
    expect(result).toMatchObject({ allowed: true, code: 'pass' });
  });

  test('blocks a block verdict even when the timeout label is present', () => {
    const result = evaluateMergeReviewGate({
      comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'block', headSha: head }) }],
      labels: [REVIEW_SKIPPED_TIMEOUT_LABEL],
      headSha: head,
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('blocked-finding');
  });

  test('a seeded bug is unblocked only after a fresh pass on the fixed commit', () => {
    // Reviewer blocked the buggy commit...
    const blocked = evaluateMergeReviewGate({
      comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'block', headSha: 'oldsha' }) }],
      labels: [],
      headSha: 'newsha',
    });
    expect(blocked.allowed).toBe(false);

    // ...implementer fixes and the reviewer re-runs, posting a pass for newsha.
    const fixed = evaluateMergeReviewGate({
      comments: [
        { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'block', headSha: 'oldsha' }), createdAt: '2026-07-31T10:00:00Z' },
        { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', headSha: 'newsha' }), createdAt: '2026-07-31T10:20:00Z' },
      ],
      labels: [],
      headSha: 'newsha',
    });
    expect(fixed).toMatchObject({ allowed: true, code: 'pass' });
  });

  test('a re-poll PASS on a head that was already BLOCKed is sticky-blocked (#435/#2940)', () => {
    // Attempt N: reviewer BLOCKs head `deadbeef`. Attempt N+1: a re-run of the
    // reviewer on the *same* commit flips to PASS (non-deterministic re-poll).
    // The latest verdict is a current-head PASS, but the block is sticky.
    const result = evaluateMergeReviewGate({
      comments: [
        { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'block', headSha: head }), createdAt: '2026-11-01T10:00:00Z' },
        { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', headSha: head }), createdAt: '2026-11-01T10:30:00Z' },
      ],
      labels: [],
      headSha: head,
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('sticky-block');
  });

  test('sticky-block fires via array order when timestamps are absent', () => {
    // No createdAt, so latestVerdict falls back to array order: PASS is last and
    // wins, yet the earlier same-head BLOCK must still poison the head. This
    // exercises the sticky branch (latest == current-head PASS) without relying
    // on timestamps, complementing the createdAt-ordered case above.
    const result = evaluateMergeReviewGate({
      comments: [
        { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'block', headSha: head }) },
        { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', headSha: head }) },
      ],
      labels: [],
      headSha: head,
    });
    expect(result).toMatchObject({ allowed: false, code: 'sticky-block' });
  });

  test('a new commit after a same-head block clears it via fix-and-re-review', () => {
    // BLOCK on `deadbeef`, then the implementer pushes `cafef00d` and the
    // reviewer PASSes the new commit. No block is bound to the new head, so the
    // sticky guard does not fire — the fix path still merges.
    const result = evaluateMergeReviewGate({
      comments: [
        { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'block', headSha: head }), createdAt: '2026-11-01T10:00:00Z' },
        { authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', headSha: 'cafef00d' }), createdAt: '2026-11-01T11:00:00Z' },
      ],
      labels: [],
      headSha: 'cafef00d',
    });
    expect(result).toMatchObject({ allowed: true, code: 'pass' });
  });

  test('a stale pass (old commit) is refused without the timeout label', () => {
    const result = evaluateMergeReviewGate({
      comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', headSha: 'oldsha' }) }],
      labels: [],
      headSha: 'newsha',
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('stale-verdict');
  });

  test('timeout label never authorizes a merge when no verdict arrived', () => {
    const result = evaluateMergeReviewGate({
      comments: [],
      labels: [REVIEW_SKIPPED_TIMEOUT_LABEL],
      headSha: head,
    });
    expect(result).toMatchObject({ allowed: false, code: 'timeout-label' });
  });

  test('a stale pass is not rescued by the timeout label', () => {
    const result = evaluateMergeReviewGate({
      comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', headSha: 'oldsha' }) }],
      labels: [REVIEW_SKIPPED_TIMEOUT_LABEL],
      headSha: 'newsha',
    });
    expect(result).toMatchObject({ allowed: false, code: 'stale-verdict' });
  });

  test('a pass without a head-sha binding is refused', () => {
    const result = evaluateMergeReviewGate({
      comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass' }) }],
      labels: [],
      headSha: head,
    });
    expect(result).toMatchObject({ allowed: false, code: 'unbound-verdict' });
  });
});

describe('computeReviewCoverage', () => {
  test('classifies merged PRs and computes reviewed-before-merge %', () => {
    const summary = computeReviewCoverage([
      { number: 1, comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', lane: 'codex' }) }], labels: [] },
      { number: 2, comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', lane: 'claude' }) }], labels: [] },
      { number: 3, comments: [], labels: [REVIEW_SKIPPED_TIMEOUT_LABEL] },
      { number: 4, comments: [], labels: [] },
    ]);
    expect(summary.total).toBe(4);
    expect(summary.reviewed).toBe(2);
    expect(summary.timedOut).toBe(1);
    expect(summary.unreviewed).toBe(1);
    expect(summary.coveragePct).toBe(50);
  });

  test('coverage is null when there are no merged PRs', () => {
    expect(computeReviewCoverage([]).coveragePct).toBeNull();
  });

  test('a block verdict still counts as reviewed and % is rounded to one decimal', () => {
    const summary = computeReviewCoverage([
      { number: 1, comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'block' }) }], labels: [] },
      { number: 2, comments: [], labels: [] },
      { number: 3, comments: [], labels: [] },
    ]);
    // A block verdict means "a mind looked" — it counts as reviewed.
    expect(summary.reviewed).toBe(1);
    expect(summary.rows[0]).toMatchObject({ outcome: 'reviewed', verdict: 'block' });
    // 1/3 → 33.3 (rounded to one decimal).
    expect(summary.coveragePct).toBe(33.3);
  });
});

describe('evaluateMergeReviewGate: diff-bound verdicts (patch id, #3788)', () => {
  const head = 'a'.repeat(40);
  const moved = 'b'.repeat(40);
  const pid = '1'.repeat(40);
  const otherPid = '2'.repeat(40);
  const comment = (verdict: 'pass' | 'block', headSha: string, patchId?: string) => ({
    authorAssociation: 'OWNER',
    body: verdictComment({ verdict, headSha, extra: patchId ? `review-patch-id: ${patchId}` : undefined }),
  });

  test('parses the review-patch-id line (lowercased) and omits it when absent', () => {
    expect(parseVerdictComment(comment('pass', head, pid.toUpperCase()).body)?.patchId).toBe(pid);
    expect(parseVerdictComment(comment('pass', head).body)).not.toHaveProperty('patchId');
  });

  test('a pass with a matching patch id survives a moved head', () => {
    const result = evaluateMergeReviewGate({
      comments: [comment('pass', head, pid)],
      labels: [],
      headSha: moved,
      patchId: pid,
    });
    expect(result).toMatchObject({ allowed: true, code: 'pass', boundBy: 'patch-id' });
  });

  test('a head-SHA match still reports head-sha binding, whatever the patch id', () => {
    const result = evaluateMergeReviewGate({
      comments: [comment('pass', head, pid)],
      labels: [],
      headSha: head,
      patchId: otherPid,
    });
    expect(result).toMatchObject({ allowed: true, code: 'pass', boundBy: 'head-sha' });
  });

  test('stale SHA and a different patch id is stale', () => {
    const result = evaluateMergeReviewGate({
      comments: [comment('pass', head, pid)],
      labels: [],
      headSha: moved,
      patchId: otherPid,
    });
    expect(result).toMatchObject({ allowed: false, code: 'stale-verdict' });
  });

  test('an uncomputable current patch id never matches', () => {
    for (const patchId of [undefined, null, '']) {
      const result = evaluateMergeReviewGate({
        comments: [comment('pass', head, pid)],
        labels: [],
        headSha: moved,
        patchId,
      });
      expect(result).toMatchObject({ allowed: false, code: 'stale-verdict' });
    }
  });

  test('a stale pass without a patch-id line is blocked exactly as before', () => {
    const result = evaluateMergeReviewGate({
      comments: [comment('pass', head)],
      labels: [],
      headSha: moved,
      patchId: pid,
    });
    expect(result).toMatchObject({ allowed: false, code: 'stale-verdict' });
  });

  test('a latest block with a matching patch id blocks', () => {
    const result = evaluateMergeReviewGate({
      comments: [comment('block', head, pid)],
      labels: [],
      headSha: moved,
      patchId: pid,
    });
    expect(result).toMatchObject({ allowed: false, code: 'blocked-finding' });
  });

  test('an earlier block on the same diff makes a later pass on it sticky', () => {
    const result = evaluateMergeReviewGate({
      comments: [
        { ...comment('block', head, pid), createdAt: '2026-11-01T10:00:00Z' },
        { ...comment('pass', moved, pid), createdAt: '2026-11-01T11:00:00Z' },
      ],
      labels: [],
      headSha: moved,
      patchId: pid,
    });
    expect(result).toMatchObject({ allowed: false, code: 'sticky-block' });
  });

  test('a pass on a changed diff clears an earlier block on the old diff', () => {
    const result = evaluateMergeReviewGate({
      comments: [
        { ...comment('block', head, pid), createdAt: '2026-11-01T10:00:00Z' },
        { ...comment('pass', moved, otherPid), createdAt: '2026-11-01T11:00:00Z' },
      ],
      labels: [],
      headSha: moved,
      patchId: otherPid,
    });
    expect(result).toMatchObject({ allowed: true, code: 'pass' });
  });
  test('a no-patch-id block on the head the latest pass reviewed stays sticky after a clean rebase', () => {
    const result = evaluateMergeReviewGate({
      comments: [
        { ...comment('block', head), createdAt: '2026-11-01T10:00:00Z' },
        { ...comment('pass', head, pid), createdAt: '2026-11-01T11:00:00Z' },
      ],
      labels: [],
      headSha: moved,
      patchId: pid,
    });
    expect(result).toMatchObject({ allowed: false, code: 'sticky-block' });
  });

  test('control: a no-patch-id block on an older head and diff does not stop a later pass via patch id', () => {
    const fixed = 'c'.repeat(40);
    const rebased = 'd'.repeat(40);
    const result = evaluateMergeReviewGate({
      comments: [
        { ...comment('block', head), createdAt: '2026-11-01T10:00:00Z' },
        { ...comment('pass', fixed, otherPid), createdAt: '2026-11-01T11:00:00Z' },
      ],
      labels: [],
      headSha: rebased,
      patchId: otherPid,
    });
    expect(result).toMatchObject({ allowed: true, code: 'pass', boundBy: 'patch-id' });
  });
});

describe('required review-lane enforcement (cross-harness Claude <-> Antigravity + quota fallback)', () => {
  const head = 'e'.repeat(40);

  test('normalizeReviewLane canonicalizes agy and claude aliases and handles empty inputs', () => {
    expect(normalizeReviewLane('agy')).toBe('agy');
    expect(normalizeReviewLane('AGY-CLI')).toBe('agy');
    expect(normalizeReviewLane(' Antigravity ')).toBe('agy');
    expect(normalizeReviewLane('claude')).toBe('claude');
    expect(normalizeReviewLane('CLAUDE-CODE')).toBe('claude');
    expect(normalizeReviewLane('codex')).toBe('codex');
    expect(normalizeReviewLane('')).toBeNull();
    expect(normalizeReviewLane(null)).toBeNull();
  });

  test('resolveRequiredReviewLane pairs Claude <-> Antigravity for Kookr tasks only', () => {
    expect(resolveRequiredReviewLane({ KOOKR_TASK_ID: 't1', KOOKR_AGENT_TYPE: 'claude-code' })).toBe(CLAUDE_REQUIRED_REVIEW_LANE);
    expect(resolveRequiredReviewLane({ KOOKR_TASK_ID: 't1', KOOKR_AGENT_TYPE: 'claude' })).toBe(CLAUDE_REQUIRED_REVIEW_LANE);
    expect(resolveRequiredReviewLane({ KOOKR_TASK_ID: 't1' }, 'claude-code')).toBe(CLAUDE_REQUIRED_REVIEW_LANE);
    expect(resolveRequiredReviewLane({ KOOKR_TASK_ID: 't1', KOOKR_AGENT_TYPE: 'agy-cli' })).toBe(AGY_REQUIRED_REVIEW_LANE);
    expect(resolveRequiredReviewLane({ KOOKR_TASK_ID: 't1', KOOKR_AGENT_TYPE: 'agy' })).toBe(AGY_REQUIRED_REVIEW_LANE);
    expect(resolveRequiredReviewLane({ KOOKR_TASK_ID: 't1', KOOKR_AGENT_TYPE: 'antigravity' })).toBe(AGY_REQUIRED_REVIEW_LANE);
    expect(resolveRequiredReviewLane({ KOOKR_TASK_ID: 't1' }, 'agy-cli')).toBe(AGY_REQUIRED_REVIEW_LANE);
    // Other Kookr agents and non-Kookr sessions are not pinned.
    expect(resolveRequiredReviewLane({ KOOKR_TASK_ID: 't1', KOOKR_AGENT_TYPE: 'codex-cli' })).toBeNull();
    expect(resolveRequiredReviewLane({ KOOKR_AGENT_TYPE: 'claude-code' })).toBeNull();
    expect(resolveRequiredReviewLane({ KOOKR_AGENT_TYPE: 'agy-cli' })).toBeNull();
    expect(resolveRequiredReviewLane({})).toBeNull();
  });

  test('KOOKR_MERGE_REQUIRED_REVIEW_LANE overrides or disables the default policy', () => {
    expect(resolveRequiredReviewLane({ KOOKR_TASK_ID: 't1', KOOKR_AGENT_TYPE: 'claude-code', KOOKR_MERGE_REQUIRED_REVIEW_LANE: 'none' })).toBeNull();
    expect(resolveRequiredReviewLane({ KOOKR_TASK_ID: 't1', KOOKR_AGENT_TYPE: 'agy-cli', KOOKR_MERGE_REQUIRED_REVIEW_LANE: 'none' })).toBeNull();
    expect(resolveRequiredReviewLane({ KOOKR_TASK_ID: 't1', KOOKR_AGENT_TYPE: 'claude-code', KOOKR_MERGE_REQUIRED_REVIEW_LANE: '' })).toBeNull();
    expect(resolveRequiredReviewLane({ KOOKR_MERGE_REQUIRED_REVIEW_LANE: 'antigravity' })).toBe('agy');
    expect(resolveRequiredReviewLane({ KOOKR_MERGE_REQUIRED_REVIEW_LANE: 'claude-code' })).toBe('claude');
    expect(resolveRequiredReviewLane({ KOOKR_MERGE_REQUIRED_REVIEW_LANE: 'codex' })).toBe('codex');
  });

  test.each(['claude', 'codex', undefined])('refuses PASS from lane %s when agy is required without fallback reason', (lane) => {
    const result = evaluateMergeReviewGate({
      comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', headSha: head, lane }) }],
      labels: [],
      headSha: head,
      requiredLane: 'agy',
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('wrong-lane');
  });

  test.each(['agy', 'codex', undefined])('refuses PASS from lane %s when claude is required without fallback reason', (lane) => {
    const result = evaluateMergeReviewGate({
      comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', headSha: head, lane }) }],
      labels: [],
      headSha: head,
      requiredLane: 'claude',
    });
    expect(result.allowed).toBe(false);
    expect(result.code).toBe('wrong-lane');
  });

  test.each(['agy', 'antigravity', 'agy-cli'])('allows PASS from lane %s when agy is required', (lane) => {
    const result = evaluateMergeReviewGate({
      comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', headSha: head, lane }) }],
      labels: [],
      headSha: head,
      requiredLane: 'agy',
    });
    expect(result).toMatchObject({ allowed: true, code: 'pass', boundBy: 'head-sha' });
  });

  test.each(['claude', 'claude-code'])('allows PASS from lane %s when claude is required', (lane) => {
    const result = evaluateMergeReviewGate({
      comments: [{ authorAssociation: 'OWNER', body: verdictComment({ verdict: 'pass', headSha: head, lane }) }],
      labels: [],
      headSha: head,
      requiredLane: 'claude',
    });
    expect(result).toMatchObject({ allowed: true, code: 'pass', boundBy: 'head-sha' });
  });

  test('allows same-harness fallback PASS when review-lane and non-empty review-lane-fallback are both present', () => {
    const claudeFallback = evaluateMergeReviewGate({
      comments: [{
        authorAssociation: 'OWNER',
        body: verdictComment({ verdict: 'pass', headSha: head, lane: 'claude', laneFallback: 'agy quota exhausted (exit 3)' }),
      }],
      labels: [],
      headSha: head,
      requiredLane: 'agy',
    });
    expect(claudeFallback).toMatchObject({ allowed: true, code: 'pass', boundBy: 'head-sha' });
    expect(claudeFallback.reason).toContain('agy quota exhausted (exit 3)');

    const agyFallback = evaluateMergeReviewGate({
      comments: [{
        authorAssociation: 'OWNER',
        body: verdictComment({ verdict: 'pass', headSha: head, lane: 'agy', laneFallback: 'claude rate limited (exit 3)' }),
      }],
      labels: [],
      headSha: head,
      requiredLane: 'claude',
    });
    expect(agyFallback).toMatchObject({ allowed: true, code: 'pass', boundBy: 'head-sha' });
    expect(agyFallback.reason).toContain('claude rate limited (exit 3)');
  });

  test('refuses PASS with empty review-lane-fallback or missing review-lane even when fallback is present', () => {
    const emptyFallback = evaluateMergeReviewGate({
      comments: [{
        authorAssociation: 'OWNER',
        body: verdictComment({ verdict: 'pass', headSha: head, lane: 'claude', laneFallback: '   ' }),
      }],
      labels: [],
      headSha: head,
      requiredLane: 'agy',
    });
    expect(emptyFallback).toMatchObject({ allowed: false, code: 'wrong-lane' });

    const missingLane = evaluateMergeReviewGate({
      comments: [{
        authorAssociation: 'OWNER',
        body: verdictComment({ verdict: 'pass', headSha: head, laneFallback: 'agy quota exhausted' }),
      }],
      labels: [],
      headSha: head,
      requiredLane: 'agy',
    });
    expect(missingLane).toMatchObject({ allowed: false, code: 'wrong-lane' });
  });

  test('a later agy PASS after an earlier claude PASS on the same head is allowed', () => {
    const result = evaluateMergeReviewGate({
      comments: [
        { authorAssociation: 'OWNER', createdAt: '2026-12-01T10:00:00Z', body: verdictComment({ verdict: 'pass', headSha: head, lane: 'claude' }) },
        { authorAssociation: 'OWNER', createdAt: '2026-12-01T10:05:00Z', body: verdictComment({ verdict: 'pass', headSha: head, lane: 'agy' }) },
      ],
      labels: [],
      headSha: head,
      requiredLane: 'agy',
    });
    expect(result).toMatchObject({ allowed: true, code: 'pass' });
  });

  test('sticky-block still takes precedence over wrong-lane and fallback', () => {
    const result = evaluateMergeReviewGate({
      comments: [
        { authorAssociation: 'OWNER', createdAt: '2026-12-01T10:00:00Z', body: verdictComment({ verdict: 'block', headSha: head, lane: 'agy' }) },
        { authorAssociation: 'OWNER', createdAt: '2026-12-01T10:05:00Z', body: verdictComment({ verdict: 'pass', headSha: head, lane: 'claude', laneFallback: 'agy quota exhausted' }) },
      ],
      labels: [],
      headSha: head,
      requiredLane: 'agy',
    });
    expect(result).toMatchObject({ allowed: false, code: 'sticky-block' });
  });
});

describe('findUnmarkedPassComment and no-verdict hint', () => {
  const head = '5069e7e0a1b2c3d4e5f678901234567890abcdef';
  const url = 'https://github.com/owner/repo/pull/99#issuecomment-42';

  test('detects a trusted unmarked PASS-looking comment on the exact head (full or >=7-char hex prefix) without allowing merge', () => {
    for (const body of [
      `## Independent Review (agy): PASS\nReviewed \`${head.slice(0, 9)}\`.`,
      `**Verdict:** PASS\nHead: ${head}`,
      `Verdict \u2014 PASS\nHead: ${head}`,
      `Verdict \u2013 pass\nHead: ${head}`,
      `PASS\n\nCommit ${head.slice(0, 7)} looks good.`,
      `<!-- machine-readable verdict -->\nkookr-review-verdict: pass\nreview-head-sha: ${head}`,
    ]) {
      const result = evaluateMergeReviewGate({
        comments: [{ authorAssociation: 'OWNER', url, createdAt: '2026-12-13T18:00:00Z', body }],
        labels: [],
        headSha: head,
      });
      expect(result.allowed).toBe(false);
      expect(result.code).toBe('no-verdict');
      expect(result.verdict).toBeNull();
      expect(result.unmarkedPassHint).toBe(`${url} (2026-12-13T18:00:00Z)`);
      expect(result.reason).toContain(url);
    }
  });

  test('returns null for stale SHA, prefix collision, untrusted author, minimized, block-looking, local-gate, or prose comments', () => {
    expect(
      findUnmarkedPassComment(
        [{ authorAssociation: 'OWNER', url, body: '## Review: PASS\nReviewed 1111111222.' }],
        head,
      ),
    ).toBeNull();
    expect(
      findUnmarkedPassComment(
        [{ authorAssociation: 'OWNER', url, body: `## Review: PASS\nReviewed ${head.slice(0, 7)}999.` }],
        head,
      ),
    ).toBeNull();
    expect(
      findUnmarkedPassComment(
        [{ authorAssociation: 'NONE', url, body: `## Review: PASS\nReviewed ${head}.` }],
        head,
      ),
    ).toBeNull();
    expect(
      findUnmarkedPassComment(
        [{ authorAssociation: 'OWNER', url, isMinimized: true, body: `## Review: PASS\nReviewed ${head}.` }],
        head,
      ),
    ).toBeNull();
    expect(
      findUnmarkedPassComment(
        [{ authorAssociation: 'OWNER', url, body: `## Review: BLOCK\nHead ${head}. All tests pass, but missing guard.` }],
        head,
      ),
    ).toBeNull();
    expect(
      findUnmarkedPassComment(
        [
          { authorAssociation: 'OWNER', url, createdAt: '2026-12-13T18:00:00Z', body: `Verdict: PASS\nHead ${head}` },
          { authorAssociation: 'OWNER', url: `${url}-2`, createdAt: '2026-12-13T18:05:00Z', body: `Verdict: BLOCK\nHead ${head}` },
        ],
        head,
      ),
    ).toBeNull();
    expect(
      findUnmarkedPassComment(
        [
          { authorAssociation: 'OWNER', url, createdAt: '2026-12-13T18:00:00Z', body: `Verdict: PASS\nHead ${head}` },
          { authorAssociation: 'OWNER', url: `${url}-2`, createdAt: '2026-12-13T18:05:00Z', body: `Verdict \u2014 BLOCK\nHead ${head}` },
        ],
        head,
      ),
    ).toBeNull();
    expect(
      findUnmarkedPassComment(
        [{ authorAssociation: 'OWNER', url, body: `Verdict 2 pass\nHead ${head}` }],
        head,
      ),
    ).toBeNull();
    expect(
      findUnmarkedPassComment(
        [{ authorAssociation: 'OWNER', url, body: `${LOCAL_GATE_MARKER}\nResult: PASS\nlocal-gate-head-sha: ${head}` }],
        head,
      ),
    ).toBeNull();
    expect(
      findUnmarkedPassComment(
        [{ authorAssociation: 'OWNER', url, body: `Pushed ${head.slice(0, 9)}. All targeted tests pass.` }],
        head,
      ),
    ).toBeNull();
  });
});
