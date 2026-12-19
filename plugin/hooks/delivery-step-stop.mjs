#!/usr/bin/env node
// Stop hook — do not end the turn while this task still owns an actionable
// delivery step (umbrella #3691, issue #3694).
//
// Three shapes it catches, each seen in real delivery sessions:
//   1. red test   — the last test/gate run in the transcript failed, and the
//                   task's branch has an open PR.
//   2. no review  — the PR is open and has no `kookr-review-verdict` comment
//                   (the agent launches the independent review itself).
//   3. merge      — the PR has a `pass` verdict for the current head and the
//                   task holds merge authority (taskHasMergeAuthority): run the gate.
// Shapes 2 and 3 apply only to tasks with merge authority on non-advisory repos;
// a task that stops at an open PR is only nudged for a red test.
// Ownership evidence is an open PR from the checked-out branch, so a task that
// never opened a PR is never nudged.
//
// It blocks once (Claude Code sets `stop_hook_active` on the re-run, which we
// always allow) with a specific instruction. It stays silent when the agent is
// parked on its own background work (same predicate as `needs_input:stop`,
// src/core/background-parked.ts), outside a Kookr task, or on any error (fail open).
// Tasks without merge authority skip the review/merge nudges (those steps are the
// operator's) but still get the red-test nudge.
// Opt out: KOOKR_DELIVERY_STOP_SKIP=1.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const TEST_CMD_RE =
  /(\bvitest\b|\bplaywright\s+test\b|\b(pnpm|npm|yarn|bun)\s+(run\s+)?(test|test:changed|verify|check|gate|typecheck|lint)\b|scripts\/verify\.sh|\bpre-push\b)/;

// Commands that only read/search (they may mention a runner by name but are not a test run).
const READ_ONLY_RE = /^\s*(grep|rg|cat|echo|ls|head|tail|sed|less|git\s+(log|show|diff|grep))\b/;

/**
 * Mirrors `activeCollectionCount` (src/core/hook-parser.ts) + `isBackgroundParked`
 * (src/core/background-parked.ts): finished items and the passive "live updates
 * for artifact" monitor do not count as background work. A drift test pins the
 * behaviours.
 */
export function activeCount(value) {
  if (Array.isArray(value)) {
    return value.filter((item) => {
      if (!item || typeof item !== 'object') return true;
      if (item.type === 'monitor' && typeof item.description === 'string' && item.description.startsWith('live updates for artifact')) {
        return false;
      }
      return item.status !== 'completed' && item.status !== 'stopped';
    }).length;
  }
  return Number(value) || 0;
}

export function isParked(event) {
  return activeCount(event.background_tasks) > 0 || activeCount(event.session_crons) > 0;
}

/**
 * Mirrors `taskHasMergeAuthority` (src/core/merge-required.ts) over the task JSON
 * from GET /api/tasks/:id. A task without merge authority stops at an open PR,
 * so only the red-test nudge applies to it. A drift test compares both.
 */
export function hasMergeAuthority(task) {
  if (!task) return false;
  if (task.mergeRequired === true || task.terminalState === 'merged-pr') return true;
  if (task.metadata?.mergeRequired === true || task.metadata?.terminalState === 'merged-pr') return true;
  const param = task.playbookParameterValues?.mergeAfterImplementation;
  if (param === 'true' || param === '1') return true;
  const text = `${task.prompt ?? ''}\n${task.userPrompt ?? ''}`;
  if (/TERMINAL-STATE\s+CONTRACT\s*\(\s*mergeAfterImplementation\s*=\s*true\s*\)/i.test(text)) return true;
  return (
    /mergeAfterImplementation\s*[:=]\s*true\b/i.test(text) &&
    /merge authority|must continue through the merge|mergedAt/i.test(text)
  );
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (typeof c === 'string' ? c : (c?.text ?? ''))).join('\n');
  return '';
}

/**
 * Replay a Claude Code JSONL transcript and return the outcome of the LAST
 * test/gate Bash command: 'red', 'green', or null when none ran.
 */
export function lastTestOutcome(transcriptText) {
  const testIds = new Set();
  let outcome = null;
  for (const line of transcriptText.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === 'tool_use' && block.name === 'Bash') {
        const cmd = String(block.input?.command ?? '');
        if (TEST_CMD_RE.test(cmd) && !READ_ONLY_RE.test(cmd)) testIds.add(block.id);
      } else if (block?.type === 'tool_result' && testIds.has(block.tool_use_id)) {
        const failed = block.is_error === true || /^Exit code [1-9]/.test(textOf(block.content));
        outcome = failed ? 'red' : 'green';
      }
    }
  }
  return outcome;
}

/**
 * Mirrors `isTrustedReviewComment` (src/core/independent-review.ts) and the
 * `trusted` filter of the merge gate (scripts/kookr-merge.sh): only comments by
 * authors with write access (OWNER, MEMBER, COLLABORATOR) count. On a public
 * repository anyone can comment, so an outsider's verdict or timeout note must
 * not change which delivery step the agent is told to run next. A comment with
 * no association is ignored (fail closed). A drift test compares both.
 */
export const TRUSTED_AUTHOR_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
export function isTrustedComment(comment) {
  const association = String(comment?.authorAssociation ?? '').trim().toUpperCase();
  return TRUSTED_AUTHOR_ASSOCIATIONS.includes(association);
}

/**
 * Mirrors `normalizeReviewLane` and `resolveRequiredReviewLane`
 * (`src/core/independent-review.ts`); a drift test pins both.
 */
export function normalizeReviewLane(lane) {
  const value = String(lane ?? '').trim().toLowerCase();
  if (!value) return null;
  if (value === 'antigravity' || value === 'agy-cli') return 'agy';
  if (value === 'claude-code') return 'claude';
  return value;
}

export function resolveRequiredReviewLane({ task = null, env = process.env } = {}) {
  if (env && Object.prototype.hasOwnProperty.call(env, 'KOOKR_MERGE_REQUIRED_REVIEW_LANE') && env.KOOKR_MERGE_REQUIRED_REVIEW_LANE !== undefined) {
    const explicit = normalizeReviewLane(env.KOOKR_MERGE_REQUIRED_REVIEW_LANE);
    if (!explicit || explicit === 'none' || explicit === 'any' || explicit === '0' || explicit === 'false') {
      return null;
    }
    return explicit;
  }
  const hasTaskId = Boolean(env?.KOOKR_TASK_ID?.trim());
  const rawAgent = String(env?.KOOKR_AGENT_TYPE ?? task?.agentType ?? '').trim().toLowerCase();
  if (hasTaskId && (rawAgent === 'claude-code' || rawAgent === 'claude')) {
    return 'agy';
  }
  if (hasTaskId && (rawAgent === 'agy-cli' || rawAgent === 'agy' || rawAgent === 'antigravity')) {
    return 'claude';
  }
  return null;
}

/** Latest verdict comment: { verdict, headSha, lane, laneFallback } or null. Pass trusted bodies only. */
export function latestVerdict(commentBodies) {
  let found = null;
  for (const body of commentBodies) {
    if (!/kookr-independent-review/.test(body) && !/kookr-review-verdict:/.test(body)) continue;
    const v = /kookr-review-verdict:\s*(pass|block)/i.exec(body);
    if (!v) continue;
    const sha = /review-head-sha:\s*([0-9a-f]{7,40})/i.exec(body);
    let laneValue = null;
    let laneFallback = null;
    for (const rawLine of body.split(/\r?\n/)) {
      const m = /^\s*review-lane:\s*(\S+)/i.exec(rawLine);
      if (m) laneValue = m[1].toLowerCase();
      const fb = /^\s*review-lane-fallback:\s*(.+?)\s*$/i.exec(rawLine);
      if (fb && fb[1]) laneFallback = fb[1];
    }
    found = {
      verdict: v[1].toLowerCase(),
      headSha: sha ? sha[1].toLowerCase() : null,
      lane: laneValue,
      laneFallback,
    };
  }
  return found;
}

/**
 * Pure decision. Returns a block reason string, or null to allow the stop.
 * pr: { number, headSha, comments: { body, authorAssociation }[] } | null
 */
export function decide({ event, testOutcome, pr, mergeAuthority, advisoryReview, requiredLane = null }) {
  if (!event || event.stop_hook_active) return null;
  if (isParked(event)) return null;
  if (!pr) return null;
  if (testOutcome === 'red') {
    return (
      `PR #${pr.number} is open but your last test/gate run failed. Fix the failure (or record a concrete blocker on the PR) ` +
      `and re-run it; do not end the turn on a red test.`
    );
  }
  // Without merge authority the task stops at an open PR; the review and merge
  // steps are the operator's. Advisory repos document review as optional.
  if (!mergeAuthority || advisoryReview) return null;
  const bodies = (pr.comments ?? []).filter(isTrustedComment).map((c) => String(c.body ?? ''));
  if (bodies.some((b) => /review-skipped-timeout/.test(b))) return null;
  const reqLane = normalizeReviewLane(requiredLane);
  const v = latestVerdict(bodies);
  if (!v) {
    if (reqLane === 'agy') {
      return (
        `PR #${pr.number} is open with no independent review verdict. Claude Kookr tasks use Antigravity for review: ` +
        `run the Antigravity review lane (agy-review-lane.mjs in independent-merge-review) and post the exact-head verdict with review-lane: agy ` +
        `(or if Antigravity is unavailable/quota-exhausted after retry, fall back to a fresh-context Claude reviewer with review-lane-fallback: <reason>), then continue to the merge gate.`
      );
    }
    if (reqLane === 'claude') {
      return (
        `PR #${pr.number} is open with no independent review verdict. Antigravity Kookr tasks use Claude for review: ` +
        `run the Claude review lane (claude-review-lane.mjs in independent-merge-review) and post the exact-head verdict with review-lane: claude ` +
        `(or if Claude is unavailable/quota-exhausted after retry, fall back to a fresh-context Antigravity reviewer with review-lane-fallback: <reason>), then continue to the merge gate.`
      );
    }
    return (
      `PR #${pr.number} is open with no independent review verdict. Launching the independent review is your step: ` +
      `run the independent-merge-review skill and post the exact-head verdict, then continue to the merge gate.`
    );
  }
  if (v.verdict === 'block') {
    return `PR #${pr.number} has a BLOCK review verdict. Address the findings, push, and request a fresh review for the new head.`;
  }
  const fresh = v.headSha && pr.headSha && pr.headSha.toLowerCase().startsWith(v.headSha.slice(0, 7));
  if (!fresh) {
    return `PR #${pr.number} head moved since the last review verdict. Re-run the independent review for the current head.`;
  }
  const actualLane = normalizeReviewLane(v.lane);
  const hasFallback = Boolean(actualLane) && Boolean(v.laneFallback?.trim());
  if (reqLane && actualLane !== reqLane && !hasFallback) {
    if (reqLane === 'claude') {
      return (
        `PR #${pr.number} has a pass verdict from review-lane '${v.lane ?? 'none'}', but this task requires review-lane 'claude' ` +
        `(Antigravity Kookr tasks use Claude by default). Run claude-review-lane.mjs from the independent-merge-review skill and post a fresh verdict with review-lane: claude ` +
        `(or record review-lane-fallback: <reason> if Claude is unavailable/quota-exhausted).`
      );
    }
    if (reqLane === 'agy') {
      return (
        `PR #${pr.number} has a pass verdict from review-lane '${v.lane ?? 'none'}', but this task requires review-lane 'agy' ` +
        `(Claude Kookr tasks use Antigravity by default). Run agy-review-lane.mjs from the independent-merge-review skill and post a fresh verdict with review-lane: agy ` +
        `(or record review-lane-fallback: <reason> if Antigravity is unavailable/quota-exhausted).`
      );
    }
    return (
      `PR #${pr.number} has a pass verdict from review-lane '${v.lane ?? 'none'}', but this task requires review-lane '${reqLane}'. ` +
      `Run the '${reqLane}' review lane from the independent-merge-review skill and post a fresh verdict with review-lane: ${reqLane} ` +
      `(or record review-lane-fallback: <reason> if '${reqLane}' is unavailable/quota-exhausted).`
    );
  }
  return `PR #${pr.number} is open, reviewed (pass) and this task holds merge authority. Run the merge gate (kookr merge) now.`;
}

/**
 * Mirrors `parseIntegrationBranch` (src/core/integration-branch.ts); a drift
 * test pins the two. The integration branch (`.kookr/delivery-gate.json`,
 * #3788) is where pull requests merge, so like `main` it is never a task's
 * own delivery branch (#3797).
 */
export function parseIntegrationBranch(configJson) {
  let parsed;
  try {
    parsed = JSON.parse(configJson);
  } catch {
    return null;
  }
  const branch = parsed?.integrationBranch;
  if (typeof branch !== 'string' || branch === '') return null;
  if (branch.startsWith('-') || branch.includes('..') || !/^[A-Za-z0-9._/-]+$/.test(branch)) return null;
  if (branch === 'main') return null;
  return branch;
}

/** True for a branch whose open PRs are not this task's to deliver. */
export function isSharedBranch(branch, integrationBranch) {
  return !branch || branch === 'HEAD' || branch === 'main' || (integrationBranch != null && branch === integrationBranch);
}

/** Same lookup as `delivery_gate_config_json` (scripts/lib/delivery-gate.sh): origin/main wins. */
export function readIntegrationBranch(cwd) {
  try {
    sh('git', ['rev-parse', '--verify', '--quiet', 'origin/main'], cwd);
  } catch {
    try {
      const root = sh('git', ['rev-parse', '--show-toplevel'], cwd).trim();
      return parseIntegrationBranch(readFileSync(`${root}/.kookr/delivery-gate.json`, 'utf-8'));
    } catch {
      return null;
    }
  }
  try {
    return parseIntegrationBranch(sh('git', ['show', 'origin/main:.kookr/delivery-gate.json'], cwd));
  } catch {
    return null;
  }
}

function sh(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, encoding: 'utf-8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
}

async function fetchTask() {
  const id = process.env.KOOKR_TASK_ID;
  if (!id) return null;
  const base = process.env.KOOKR_API_BASE_URL || 'http://127.0.0.1:4800';
  try {
    const res = await fetch(`${base}/api/tasks/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const task = await res.json();
    return task?.task && !task.prompt ? task.task : task;
  } catch {
    return null;
  }
}

async function main() {
  if (process.env.KOOKR_DELIVERY_STOP_SKIP === '1') return 0;
  if (!process.env.KOOKR_TASK_ID) return 0;
  let event;
  try {
    event = JSON.parse(readFileSync(0, 'utf-8'));
  } catch {
    return 0;
  }
  if (event.stop_hook_active || isParked(event)) return 0;
  try {
    const cwd = event.cwd || process.cwd();
    const branch = sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd).trim();
    if (isSharedBranch(branch, null)) return 0; // skip the config read for main/HEAD
    if (isSharedBranch(branch, readIntegrationBranch(cwd))) return 0;
    const list = JSON.parse(sh('gh', ['pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,headRefOid'], cwd));
    if (!Array.isArray(list) || list.length === 0) return 0;
    const view = JSON.parse(sh('gh', ['pr', 'view', String(list[0].number), '--json', 'comments'], cwd));
    const pr = {
      number: list[0].number,
      headSha: list[0].headRefOid,
      comments: (view.comments ?? []).map((c) => ({ body: String(c.body ?? ''), authorAssociation: c.authorAssociation })),
    };
    let testOutcome = null;
    if (event.transcript_path) testOutcome = lastTestOutcome(readFileSync(event.transcript_path, 'utf-8'));
    const task = await fetchTask();
    const mergeAuthority = hasMergeAuthority(task);
    const requiredLane = resolveRequiredReviewLane({ task, env: process.env });
    let advisoryReview = false;
    try {
      const root = sh('git', ['rev-parse', '--show-toplevel'], cwd).trim();
      for (const f of ['CLAUDE.md', 'AGENTS.md']) {
        try {
          if (/independent review is advisory/i.test(readFileSync(`${root}/${f}`, 'utf-8'))) advisoryReview = true;
        } catch {
          /* file absent */
        }
      }
    } catch {
      /* not a git root: treat as non-advisory */
    }
    const reason = decide({ event, testOutcome, pr, mergeAuthority, advisoryReview, requiredLane });
    if (!reason) return 0;
    process.stderr.write(`${reason}\n(If this step is genuinely not yours to take, say so in one line and stop; this hook blocks once.)\n`);
    return 2;
  } catch {
    return 0; // fail open: a session must always be able to end
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(await main());
}
