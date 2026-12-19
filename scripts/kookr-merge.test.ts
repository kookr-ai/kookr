/**
 * Shell-contract coverage for scripts/kookr-merge.sh.
 *
 * Zero-check merge eligibility (#2148): on repos with no configured status
 * checks (every PR targeting `main` here), the poll fallback used to spin
 * until KOOKR_MERGE_CHECK_TIMEOUT and exit 3. The fix returns success
 * immediately for a zero-check PR — but ONLY once GitHub confirms
 * mergeStateStatus=CLEAN (or mergeable=MERGEABLE on a gh old enough to omit
 * mergeStateStatus), so a branch-protected repo whose required checks have
 * not yet registered is not merged prematurely.
 *
 * Branch preservation (#3222): paired delivery can still need the source
 * branch after merge. `--preserve-branch` must skip wrapper-owned deletion
 * on both the CLI merge path and the pinned REST fallback, including forks,
 * without skipping review, exact-head pinning, checks, or the post-merge
 * confirmation (CLI: state=MERGED / non-null mergedAt; REST: .merged == true).
 *
 * Never-executed check waiver (#3396): a GitHub Actions billing/quota block
 * "completes" every job as failure in seconds without running the code. That is
 * a non-code blocker, not a failing check. watch_checks reuses the
 * check-verification classifier to tell an EXTERNAL never-executed block from a
 * check that RAN and failed, and waives the former ONLY when the PR records the
 * local gate on the current head (the `local-verified` label AND a local-gate
 * comment with a `local-gate-head-sha:` line equal to the head). executed-red is
 * never waived, and the exact-head independent-review PASS is still required.
 *
 * Acceptance (#2148):
 * - zero checks + CLEAN         → merges immediately, exit 0, no hang
 * - zero checks + BLOCKED→CLEAN → polls, then merges once state settles
 * - zero checks stays BLOCKED   → times out exit 3, never merges
 * - no mergeStateStatus field   → falls back to mergeable (MERGEABLE merges,
 *                                  CONFLICTING never merges; #3813 makes it fail fast)
 * - real checks all green       → merges (existing behavior preserved)
 * - real check failed           → exit 3, never merges (existing behavior)
 *
 * Conflict fail-fast (#3813): a PR GitHub reports as conflicting with its base
 * (mergeable=CONFLICTING / DIRTY) on two consecutive polls exits 3 at once with
 * a rebase instruction instead of polling for up to an hour; UNKNOWN and a
 * single stale CONFLICTING are still polled through. Follow-ups (#3817): the
 * `gh pr checks --watch` fast path is used only once GitHub reports the PR as
 * MERGEABLE, and a conflict read after --watch goes to the poll loop; a single
 * conflict reading defers every other decision (merge, red check, the
 * never-executed waiver) to the next poll.
 *
 * Acceptance (#3222):
 * - CLI and REST paths both pin the exact reviewed commit
 * - preservation omits `--delete-branch` and the source-ref DELETE
 * - REST fallback covers same-repo and fork source branches
 * - default mode still requests deletion
 * - unknown and conflicting options fail before any GitHub request
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { gitExecEnv } from '../src/core/git-helpers.js';
import { CLOSING_KEYWORD_CASES } from './closing-keyword-cases.js';

const SCRIPT = join(process.cwd(), 'scripts/kookr-merge.sh');

/**
 * Write a fake `gh` onto PATH. It dispatches on the `--json` field list and
 * serves check responses from a numbered sequence so a test can model a merge
 * state that changes across polls. A merge marker file records whether the
 * script reached `gh pr merge`.
 */
function makeStubDir(opts: {
  stateJson?: string;
  // Ordered check-view responses; poll N serves checks[min(N, len)-1].
  checksResponses: string[];
  reviewJson?: object;
  modernGh?: boolean;
  headOwner?: string;
  // headRefName served by the stub (default `paired/change`).
  headRef?: string;
  mergeResponse?: string;
  // CLI post-merge `gh pr view --json state,mergedAt` body (issue #3403).
  // Separate from mergeResponse: the REST merge endpoint uses `.merged`, the
  // CLI schema does not.
  verificationJson?: string;
  mergeExit?: number;
  verificationExit?: number;
  // Never-executed classifier (#3396) inputs. When set, the stub serves the
  // `gh api` surface scripts/check-verification.mjs reads: the head SHA, the
  // head-SHA check runs, each failing run's annotations, and the commit status.
  headSha?: string;
  checkRunsJson?: string;
  // Page 2 of the check-runs endpoint, served for `page=2` when the classifier
  // paginates past a full first page. Models a real red hiding beyond page 1.
  checkRunsPage2Json?: string;
  // Page 1 as served on the classifier's SECOND (verify) pass. When set, the
  // second page-1 read returns this instead of checkRunsJson — models the
  // check-run set drifting mid-pagination.
  checkRunsVerifyJson?: string;
  // Page 2 as served on the classifier's SECOND (verify) pass — models a later
  // page's run flipping conclusion (e.g. success -> failure) mid-scan.
  checkRunsPage2VerifyJson?: string;
  annotationsJson?: string;
  // The combined commit-status response (/commits/<sha>/status). Defaults to no
  // statuses.
  statusJson?: string;
  // When advertising `--watch` (GH_HAS_WATCH=1), the exit code the stubbed
  // `gh pr checks --watch` returns (non-zero models a failing/never-run check).
  watchExit?: number;
  // Models `gh pr merge --delete-branch` run from a linked worktree while the
  // base branch is checked out in another worktree (#3641): the remote merge
  // lands, then the local branch cleanup fails and gh exits 1.
  linkedWorktree?: boolean;
  // `gh api --method DELETE .../git/refs/heads/<ref>` outcome (#3641).
  deleteExit?: number;
  deleteStderr?: string;
  // `gh pr view --json closingIssuesReferences` body, and its exit code (a
  // non-zero exit models a gh too old to know the field).
  closingIssuesJson?: string;
  closingIssuesExit?: number;
  // PR body served in the same `gh pr view --json ...,body` response (merged
  // into closingIssuesJson).
  prBody?: string;
  // Issue states served by `gh api repos/<owner>/<name>/issues/<n> --jq .state`,
  // keyed "owner/name#n". Read k serves states[min(k, len)-1], so ['open',
  // 'closed'] models GitHub closing the issue a moment after the merge. A key
  // with an empty list makes the lookup fail.
  issueStates?: Record<string, string[]>;
  // Integration-branch surface (#3788): the PR's current base and the repo's
  // default branch, and the exit code of `gh pr edit` (the retarget).
  baseRef?: string;
  defaultBranch?: string;
  editExit?: number;
  // Advisory CI checks surface: workflow runs (and per-attempt endpoints),
  // Actions job attempts, classic branch protection required_status_checks,
  // and repository branch rulesets. `workflowRunSequence` lets a test change a
  // workflow run's payload across classifier passes (e.g. in_progress -> success).
  workflowRuns?: Record<string, string>;
  workflowRunSequence?: Record<string, string[]>;
  actionsJobs?: Record<string, string>;
  requiredStatusChecksJson?: string;
  requiredStatusChecksExit?: number;
  branchRulesJson?: string;
  branchRulesExit?: number;
  // Read failures for the summary-block refusal rows (#3935). Each makes one
  // read exit 1; all default to 0. `checksReadExit` fails every
  // statusCheckRollup read, `mergeCommitExit` only the best-effort merge-commit
  // read after a confirmed merge.
  baseHeadReadExit?: number;
  defaultBranchReadExit?: number;
  reviewReadExit?: number;
  checksReadExit?: number;
  mergeCommitExit?: number;
}): string {
  const dir = mkdtempSync(join(tmpdir(), 'kookr-merge-stub-'));
  writeFileSync(
    join(dir, 'state.json'),
    opts.stateJson ?? '{"state":"OPEN","isDraft":false,"reviewDecision":""}',
  );
  opts.checksResponses.forEach((body, i) => {
    writeFileSync(join(dir, `checks.${i + 1}.json`), body);
  });
  writeFileSync(join(dir, 'checks.count'), String(opts.checksResponses.length));
  writeFileSync(join(dir, 'review.json'), JSON.stringify(opts.reviewJson ?? {}));
  writeFileSync(join(dir, 'merge.json'), opts.mergeResponse ?? '{"merged":true}');
  writeFileSync(
    join(dir, 'verification.json'),
    opts.verificationJson ?? '{"state":"MERGED","mergedAt":"2026-10-01T00:00:00Z"}',
  );
  // Defaults keep the classifier surface valid even for tests that never reach
  // it: an empty check-runs set classifies as none-required (exit 0), which the
  // caller treats as "no waiver", the safe direction.
  writeFileSync(join(dir, 'head.sha'), opts.headSha ?? 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
  writeFileSync(join(dir, 'check-runs.json'), opts.checkRunsJson ?? '{"check_runs":[]}');
  writeFileSync(join(dir, 'check-runs.p2.json'), opts.checkRunsPage2Json ?? '{"check_runs":[]}');
  if (opts.checkRunsVerifyJson !== undefined) {
    writeFileSync(join(dir, 'check-runs.verify.json'), opts.checkRunsVerifyJson);
  }
  if (opts.checkRunsPage2VerifyJson !== undefined) {
    writeFileSync(join(dir, 'check-runs.p2.verify.json'), opts.checkRunsPage2VerifyJson);
  }
  writeFileSync(join(dir, 'annotations.json'), opts.annotationsJson ?? '[]');
  writeFileSync(join(dir, 'status.json'), opts.statusJson ?? '{"state":"pending","total_count":0,"statuses":[]}');
  for (const [id, body] of Object.entries(opts.workflowRuns ?? {})) {
    writeFileSync(join(dir, `wfrun.${id.replace(/\//g, '_')}.json`), body);
  }
  for (const [id, bodies] of Object.entries(opts.workflowRunSequence ?? {})) {
    bodies.forEach((body, idx) => {
      writeFileSync(join(dir, `wfrun.${id.replace(/\//g, '_')}.seq.${idx + 1}.json`), body);
    });
    writeFileSync(join(dir, `wfrun.${id.replace(/\//g, '_')}.seq.count`), String(bodies.length));
  }
  for (const [id, body] of Object.entries(opts.actionsJobs ?? {})) {
    writeFileSync(join(dir, `job.${id}.json`), body);
  }
  if (opts.requiredStatusChecksJson !== undefined) {
    writeFileSync(join(dir, 'required-checks.json'), opts.requiredStatusChecksJson);
  }
  writeFileSync(join(dir, 'branch-rules.json'), opts.branchRulesJson ?? '[]');
  writeFileSync(
    join(dir, 'closing.json'),
    JSON.stringify({
      ...(JSON.parse(opts.closingIssuesJson ?? '{"closingIssuesReferences":[]}') as object),
      body: opts.prBody ?? '',
    }),
  );
  writeFileSync(join(dir, 'base.txt'), opts.baseRef ?? 'main');
  writeFileSync(join(dir, 'default.txt'), opts.defaultBranch ?? 'main');
  writeFileSync(join(dir, 'delete.stderr'), opts.deleteStderr ?? '');
  for (const [key, states] of Object.entries(opts.issueStates ?? {})) {
    // "owner/name#7" -> issue.owner_name_7.states, one state per line.
    writeFileSync(join(dir, `issue.${key.replace(/[/#]/g, '_')}.states`), states.join('\n'));
  }

  const gh = join(dir, 'gh');
  // The stub is intentionally POSIX-plain so it runs under /usr/bin/env bash.
  writeFileSync(
    gh,
    `#!/usr/bin/env bash
set -eu
DIR=${JSON.stringify(dir)}
args="$*"
printf '%s\\n' "$args" >> "$DIR/calls.log"
# The directory each gh call ran from: without --repo, gh resolves the PR from
# the git remote of its cwd, so \`kookr merge\` must keep the caller's cwd.
printf '%s\\n' "$PWD" >> "$DIR/cwd.log"
case "$args" in
  *"--json state,mergedAt"*|*"--json mergedAt,state"*|*"--json mergedAt"*)
    [ ${opts.verificationExit ?? 0} -eq 0 ] || exit ${opts.verificationExit ?? 0}
    cat "$DIR/verification.json"; exit 0 ;;
  *"--json mergeCommit"*)
    # The summary's best-effort merge-commit read (#3913).
    [ ${opts.mergeCommitExit ?? 0} -eq 0 ] || { echo 'Unknown JSON field: "mergeCommit"' >&2; exit ${opts.mergeCommitExit ?? 0}; }
    jq -r '.mergeCommit.oid // ""' "$DIR/verification.json"; exit 0 ;;
  *"--json merged "*|*"--json merged,"*|*"--json merged")
    # Real gh (including current 2.x) has no \`merged\` field on \`pr view\`.
    # Match a field boundary so \`mergedAt\` is not treated as \`merged\`.
    echo 'Unknown JSON field: "merged"' >&2
    echo 'Available fields: mergedAt, mergeCommit, state, mergedBy' >&2
    exit 1 ;;
  *"--json comments,labels,commits"*)
    [ ${opts.reviewReadExit ?? 0} -eq 0 ] || { echo 'HTTP 502: Bad Gateway' >&2; exit ${opts.reviewReadExit ?? 0}; }
    cat "$DIR/review.json"; exit 0 ;;
  *"--json headRefName,headRepository,headRepositoryOwner"*)
    echo '{"headRefName":"${opts.headRef ?? 'paired/change'}","headRepository":{"name":"repo"},"headRepositoryOwner":{"login":"${opts.headOwner ?? 'owner'}"}}'; exit 0 ;;
  "pr edit "*)
    [ ${opts.editExit ?? 0} -eq 0 ] || { echo 'GraphQL: edit refused' >&2; exit ${opts.editExit ?? 0}; }
    printf '%s' "\${args##*--base }" > "$DIR/base.txt"
    printf 'edited\\n' > "$DIR/edited.marker"
    exit 0 ;;
  *"--json baseRefName,headRefName"*)
    [ ${opts.baseHeadReadExit ?? 0} -eq 0 ] || { echo 'HTTP 502: Bad Gateway' >&2; exit ${opts.baseHeadReadExit ?? 0}; }
    printf '{"baseRefName":"%s","headRefName":"%s"}\\n' "$(cat "$DIR/base.txt")" '${opts.headRef ?? 'paired/change'}'; exit 0 ;;
  *"--json baseRefName"*)
    cat "$DIR/base.txt"; echo; exit 0 ;;
  "repo view "*"defaultBranchRef"*)
    [ ${opts.defaultBranchReadExit ?? 0} -eq 0 ] || { echo 'HTTP 502: Bad Gateway' >&2; exit ${opts.defaultBranchReadExit ?? 0}; }
    cat "$DIR/default.txt"; echo; exit 0 ;;
  "repo view "*)
    echo 'owner/repo'; exit 0 ;;
  "api --method PUT "*)
    [ ${opts.mergeExit ?? 0} -eq 0 ] || exit ${opts.mergeExit ?? 0}
    printf 'merged\\n' > "$DIR/merged.marker"
    cat "$DIR/merge.json"; exit 0 ;;
  "api --method DELETE "*)
    if [ ${opts.deleteExit ?? 0} -ne 0 ]; then cat "$DIR/delete.stderr" >&2; exit ${opts.deleteExit ?? 0}; fi
    exit 0 ;;
  *"--json closingIssuesReferences"*)
    [ ${opts.closingIssuesExit ?? 0} -eq 0 ] || { echo 'Unknown JSON field: "closingIssuesReferences"' >&2; exit ${opts.closingIssuesExit ?? 0}; }
    cat "$DIR/closing.json"; exit 0 ;;
  "api repos/"*"/issues/"*)
    # "api repos/<owner>/<name>/issues/<n> --jq .state" -> issue.<owner>_<name>_<n>.states
    path="\${2#repos/}"
    key=$(printf '%s' "$path" | sed 's#/issues/#_#; s#/#_#g')
    f="$DIR/issue.$key.states"
    [ -s "$f" ] || { echo "HTTP 404: Not Found" >&2; exit 1; }
    c=0; [ -f "$f.count" ] && c=$(cat "$f.count"); c=$((c + 1)); printf '%s' "$c" > "$f.count"
    total=$(wc -l < "$f"); total=$((total + 1))
    [ "$c" -le "$total" ] || c="$total"
    sed -n "\${c}p" "$f"; exit 0 ;;
  "api repos/"*"/pulls/"*"head.sha"*)
    cat "$DIR/head.sha"; exit 0 ;;
  "api repos/"*"/check-runs/"*"/annotations"*)
    cat "$DIR/annotations.json"; exit 0 ;;
  "api repos/"*"/commits/"*"/check-runs"*"page=2"*)
    m=0; [ -f "$DIR/cr2.count" ] && m=$(cat "$DIR/cr2.count"); m=$((m + 1)); printf '%s' "$m" > "$DIR/cr2.count"
    if [ "$m" -ge 2 ] && [ -f "$DIR/check-runs.p2.verify.json" ]; then
      cat "$DIR/check-runs.p2.verify.json"
    else
      cat "$DIR/check-runs.p2.json"
    fi
    exit 0 ;;
  "api repos/"*"/commits/"*"/check-runs"*)
    # Page 1. Count reads so the classifier's second (verify) pass can be served
    # a drifted set when check-runs.verify.json is present.
    n=0; [ -f "$DIR/cr1.count" ] && n=$(cat "$DIR/cr1.count"); n=$((n + 1)); printf '%s' "$n" > "$DIR/cr1.count"
    if [ "$n" -ge 2 ] && [ -f "$DIR/check-runs.verify.json" ]; then
      cat "$DIR/check-runs.verify.json"
    else
      cat "$DIR/check-runs.json"
    fi
    exit 0 ;;
  "api repos/"*"/commits/"*"/status"*)
    cat "$DIR/status.json"; exit 0 ;;
  "api repos/"*"/actions/runs/"*)
    sub="\${2#*/actions/runs/}"
    key=$(printf '%s' "$sub" | sed 's#/#_#g')
    if [ -f "$DIR/wfrun.$key.seq.count" ]; then
      c=0; [ -f "$DIR/wfrun.$key.seq.idx" ] && c=$(cat "$DIR/wfrun.$key.seq.idx"); c=$((c + 1)); printf '%s' "$c" > "$DIR/wfrun.$key.seq.idx"
      max=$(cat "$DIR/wfrun.$key.seq.count")
      [ "$c" -le "$max" ] || c="$max"
      cat "$DIR/wfrun.$key.seq.$c.json"; exit 0
    fi
    if [ -f "$DIR/wfrun.$key.json" ]; then
      cat "$DIR/wfrun.$key.json"; exit 0
    fi
    echo "HTTP 404: Not Found" >&2; exit 1 ;;
  "api repos/"*"/actions/jobs/"*)
    jid="\${2#*/actions/jobs/}"
    if [ -f "$DIR/job.$jid.json" ]; then
      cat "$DIR/job.$jid.json"; exit 0
    fi
    echo "HTTP 404: Not Found" >&2; exit 1 ;;
  "api repos/"*"/protection/required_status_checks"*)
    if [ ${opts.requiredStatusChecksExit ?? (opts.requiredStatusChecksJson !== undefined ? 0 : 1)} -ne 0 ]; then
      echo "gh: Branch not protected (HTTP 404)" >&2; exit ${opts.requiredStatusChecksExit ?? 1}
    fi
    cat "$DIR/required-checks.json"; exit 0 ;;
  "api repos/"*"/rules/branches/"*)
    if [ ${opts.branchRulesExit ?? 0} -ne 0 ]; then
      echo "HTTP 500: Internal Server Error" >&2; exit ${opts.branchRulesExit ?? 1}
    fi
    cat "$DIR/branch-rules.json"; exit 0 ;;
  *"pr checks "*"--watch"*)
    exit ${opts.watchExit ?? 0} ;;
  *"--json state,isDraft,reviewDecision"*)
    cat "$DIR/state.json"; exit 0 ;;
  *"--json statusCheckRollup,mergeStateStatus,mergeable"*)
    [ ${opts.checksReadExit ?? 0} -eq 0 ] || { echo 'HTTP 502: Bad Gateway' >&2; exit ${opts.checksReadExit ?? 0}; }
    n=0
    [ -f "$DIR/poll.count" ] && n=$(cat "$DIR/poll.count")
    n=$((n + 1)); printf '%s' "$n" > "$DIR/poll.count"
    max=$(cat "$DIR/checks.count")
    if [ "$n" -gt "$max" ]; then n="$max"; fi
    cat "$DIR/checks.$n.json"; exit 0 ;;
  *"pr checks --help"*)
    # No --watch flag (mirrors gh 2.4.0) unless GH_HAS_WATCH=1.
    if [ "\${GH_HAS_WATCH:-0}" = "1" ]; then echo "  --watch  Watch checks"; fi
    exit 0 ;;
  *"pr merge --help"*)
    echo '${opts.modernGh ? '  --match-head-commit SHA' : '  --squash  Squash and merge'}'; exit 0 ;;
  *"pr merge"*)
    [ ${opts.mergeExit ?? 0} -eq 0 ] || exit ${opts.mergeExit ?? 0}
    printf 'merged\\n' > "$DIR/merged.marker"
    case "$args" in
      *"--delete-branch"*)
        if [ "${opts.linkedWorktree ? 1 : 0}" = "1" ]; then
          echo "failed to run git: fatal: 'main' is already used by worktree at '/elsewhere'" >&2
          exit 1
        fi ;;
    esac
    exit 0 ;;
  *)
    echo "gh-stub: unhandled: $args" >&2; exit 99 ;;
esac
`,
  );
  chmodSync(gh, 0o755);
  return dir;
}

function runMerge(
  stubDir: string,
  env: Record<string, string> = {},
  args: string[] = ['123'],
  cwd?: string,
): {
  status: number | null;
  stdout: string;
  stderr: string;
  merged: boolean;
  pollCount: number;
  calls: string[];
} {
  // A call that names no checkout runs in a scratch checkout with no
  // delivery-gate config, never in this repository: the real checkout's
  // origin/main may configure an integration branch (#3797).
  const runCwd = cwd ?? defaultCheckout();
  const baseEnv: Record<string, string | undefined> = {
    ...gitExecEnv(),
    PATH: `${stubDir}:${process.env.PATH ?? ''}`,
    // Isolate watch_checks from the independent-review gate.
    KOOKR_MERGE_REQUIRE_REVIEW: '0',
    // Keep the poll loop snappy for the time-bounded tests.
    KOOKR_MERGE_CHECK_INTERVAL_SECONDS: '1',
    KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '30',
  };
  delete baseEnv.KOOKR_TASK_ID;
  delete baseEnv.KOOKR_AGENT_TYPE;
  delete baseEnv.KOOKR_MERGE_REQUIRED_REVIEW_LANE;
  const result = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    cwd: runCwd,
    env: {
      ...baseEnv,
      ...env,
    },
  });
  const pollFile = join(stubDir, 'poll.count');
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    merged: existsSync(join(stubDir, 'merged.marker')),
    // How many statusCheckRollup reads the script made (pre-flight + polls).
    pollCount: existsSync(pollFile) ? Number(readFileSync(pollFile, 'utf8').trim()) : 0,
    calls: existsSync(join(stubDir, 'calls.log'))
      ? readFileSync(join(stubDir, 'calls.log'), 'utf8').trim().split('\n')
      : [],
  };
}

const CLEAN = '{"statusCheckRollup":[],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}';
const BLOCKED = '{"statusCheckRollup":[],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}';

describe('kookr-merge.sh zero-check eligibility (#2148)', () => {
  it('merges immediately when there are no checks and merge state is CLEAN', () => {
    const dir = makeStubDir({ checksResponses: [CLEAN] });
    try {
      const { status, stdout, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(stdout).toContain('no status checks reported and merge state is clean');
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not merge on the first look while BLOCKED, then merges once CLEAN', () => {
    // Read 1 (pre-flight) + read 2 (first poll) → BLOCKED (checks still
    // registering), read 3 → CLEAN. The pre-flight consumes the first
    // response, so two BLOCKED reads are needed before one poll iteration
    // observes the not-clean state and logs the wait.
    const dir = makeStubDir({ checksResponses: [BLOCKED, BLOCKED, CLEAN] });
    try {
      const { status, stdout, stderr, merged, pollCount } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      // Wording-independent proof it did NOT merge on the first (BLOCKED) look:
      // reaching CLEAN required a 3rd read (pre-flight + one waiting poll + the
      // clean poll). A premature merge would have stopped at 1.
      expect(pollCount).toBeGreaterThanOrEqual(3);
      // And the human-facing wait message is emitted.
      expect(stdout + stderr).toContain('no checks yet and merge state not clean');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('times out (exit 3) and never merges when merge state stays BLOCKED', () => {
    const dir = makeStubDir({ checksResponses: [BLOCKED] });
    try {
      const { status, stderr, merged } = runMerge(dir, {
        KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '1',
      });
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('timed out');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to mergeable=MERGEABLE when mergeStateStatus is absent (old gh)', () => {
    const dir = makeStubDir({
      checksResponses: ['{"statusCheckRollup":null,"mergeable":"MERGEABLE"}'],
    });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not merge when mergeStateStatus is absent and mergeable is CONFLICTING', () => {
    const dir = makeStubDir({
      checksResponses: ['{"statusCheckRollup":null,"mergeable":"CONFLICTING"}'],
    });
    try {
      const { status, merged } = runMerge(dir, {
        KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '1',
      });
      expect(status).toBe(3);
      expect(merged).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits through the pre-registration window, then merges once a real check registers and passes', () => {
    // The distinct branch the fix guards: the pre-flight sees zero checks +
    // BLOCKED (checks not registered yet), the loop keeps polling, and once a
    // real check appears and succeeds the poll path (fresh `total`) merges.
    const dir = makeStubDir({
      checksResponses: [
        BLOCKED,
        BLOCKED,
        '{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}',
      ],
    });
    try {
      const { status, stdout, merged, pollCount } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(pollCount).toBeGreaterThanOrEqual(3);
      // It printed the check result, not the zero-check success line.
      expect(stdout).toContain('ci: SUCCESS');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes case: lowercase mergeStateStatus "clean" is still eligible', () => {
    // Guards the ascii_upcase normalization in zero_check_merge_eligible.
    const dir = makeStubDir({
      checksResponses: ['{"statusCheckRollup":[],"mergeStateStatus":"clean","mergeable":"mergeable"}'],
    });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still merges when real checks are all green (behavior preserved)', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}',
      ],
    });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits 3 and never merges when a real check failed (behavior preserved)', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}',
      ],
    });
    try {
      const { status, stderr, merged } = runMerge(dir);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('ci: FAILURE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const CONFLICTING =
  '{"statusCheckRollup":[],"mergeStateStatus":"DIRTY","mergeable":"CONFLICTING"}';
const UNKNOWN = '{"statusCheckRollup":[],"mergeStateStatus":"UNKNOWN","mergeable":"UNKNOWN"}';
const PENDING_CONFLICTING =
  '{"statusCheckRollup":[{"name":"ci","status":"IN_PROGRESS","conclusion":""}],"mergeStateStatus":"DIRTY","mergeable":"CONFLICTING"}';

describe('a pull request that conflicts with its base fails fast (#3813)', () => {
  // A 5 s interval and a 60 s timeout: failing "in under two poll intervals"
  // is only distinguishable from polling to the timeout with a long interval.
  const slow = {
    KOOKR_MERGE_CHECK_INTERVAL_SECONDS: '5',
    KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '60',
  };

  it('exits 3 within two poll intervals when CONFLICTING is reported twice, naming the base and the rebase step', () => {
    const dir = makeStubDir({ checksResponses: [CONFLICTING], baseRef: 'staging' });
    try {
      const started = Date.now();
      const { status, stderr, merged, pollCount } = runMerge(dir, slow);
      const elapsedMs = Date.now() - started;
      expect(status).toBe(3);
      expect(merged).toBe(false);
      // Load-independent proof: pre-flight + two conflicting polls, then stop.
      expect(pollCount).toBe(3);
      expect(elapsedMs).toBeLessThan(10_000);
      expect(stderr).toContain('conflicts with staging');
      expect(stderr).toContain('rebase on origin/staging');
      expect(stderr).not.toContain('timed out');
      // One clear message: no generic "checks did not pass" line after it.
      expect(stderr).not.toContain('checks did not pass');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies the same rule while real checks are still pending', () => {
    const dir = makeStubDir({ checksResponses: [PENDING_CONFLICTING], baseRef: 'staging' });
    try {
      const started = Date.now();
      const { status, stderr, merged, pollCount } = runMerge(dir, slow);
      expect(pollCount).toBe(3);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('conflicts with staging');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports the conflict, not a failed merge, when every check is already green', () => {
    const greenConflicting =
      '{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}],"mergeStateStatus":"DIRTY","mergeable":"CONFLICTING"}';
    const dir = makeStubDir({ checksResponses: [greenConflicting], baseRef: 'staging' });
    try {
      const { status, stderr, merged, calls } = runMerge(dir);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(calls.some((c) => c.startsWith('pr merge') && !c.includes('--help'))).toBe(false);
      expect(stderr).toContain('conflicts with staging');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges green checks after a single stale conflict reading', () => {
    const green = (state: string, mergeable: string) =>
      `{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}],"mergeStateStatus":"${state}","mergeable":"${mergeable}"}`;
    const dir = makeStubDir({
      checksResponses: [green('UNKNOWN', 'UNKNOWN'), green('DIRTY', 'CONFLICTING'), green('CLEAN', 'MERGEABLE')],
    });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not hand a conflicting PR with checks to gh pr checks --watch', () => {
    // --watch would wait for the checks and never see the conflict; the stub's
    // --watch exits 0, so reaching it would merge.
    const dir = makeStubDir({ checksResponses: [PENDING_CONFLICTING], baseRef: 'staging' });
    try {
      const { status, stderr, merged, calls } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(calls.some((c) => c.includes('--watch') && !c.includes('--help'))).toBe(false);
      expect(stderr).toContain('conflicts with staging');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still merges when the state is UNKNOWN and then CLEAN', () => {
    const dir = makeStubDir({ checksResponses: [UNKNOWN, UNKNOWN, CLEAN] });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still merges when CONFLICTING is reported once and then CLEAN', () => {
    // Read 1 is the pre-flight; the poll loop sees the conflict once (read 2),
    // then CLEAN (read 3): a stale value right after a retarget.
    const dir = makeStubDir({ checksResponses: [UNKNOWN, CONFLICTING, CLEAN] });
    try {
      const { status, merged, pollCount } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(pollCount).toBe(3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('needs the conflict on two consecutive polls, not two polls in total', () => {
    const dir = makeStubDir({
      checksResponses: [UNKNOWN, CONFLICTING, UNKNOWN, CONFLICTING, CLEAN],
    });
    try {
      const { status, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints a progress line at most once a minute while waiting', () => {
    // A fake `date +%s` that advances 20 s per call, so a few polls span
    // minutes. The wrapper reads the clock twice per poll (about 40 s), so a
    // progress line every poll would mean it ignores the one-minute limit.
    const dir = makeStubDir({
      checksResponses: [BLOCKED, BLOCKED, BLOCKED, BLOCKED, BLOCKED, BLOCKED, CLEAN],
    });
    writeFileSync(
      join(dir, 'date'),
      `#!/usr/bin/env bash
if [ "$*" = "+%s" ]; then
  n=0; [ -f "${dir}/date.count" ] && n=$(cat "${dir}/date.count")
  n=$((n + 1)); printf '%s' "$n" > "${dir}/date.count"
  echo $((1700000000 + n * 20)); exit 0
fi
exec /usr/bin/env -u PATH date "$@"
`,
    );
    chmodSync(join(dir, 'date'), 0o755);
    try {
      const { status, stdout } = runMerge(dir, { KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '100000' });
      expect(status).toBe(0);
      const progress = stdout.split('\n').filter((l) => l.includes('still waiting'));
      // Five waiting polls span about 200 s of fake time: at least one progress
      // line, but fewer than one per poll.
      expect(progress.length).toBeGreaterThanOrEqual(1);
      expect(progress.length).toBeLessThan(4);
      expect(progress[0]).toMatch(/still waiting \(\d+s\): no checks yet and merge state not clean/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints the wait reason once instead of once per poll', () => {
    const dir = makeStubDir({ checksResponses: [BLOCKED, BLOCKED, BLOCKED, BLOCKED, CLEAN] });
    try {
      const { status, stdout } = runMerge(dir);
      expect(status).toBe(0);
      expect(stdout.split('no checks yet and merge state not clean').length - 1).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const REVIEWED_SHA = '156a44e29b7fa89495134fee4b35e6c60603d169';
const REVIEW_VIEW = {
  commits: [{ oid: 'older-commit' }, { oid: REVIEWED_SHA }],
  labels: [],
  comments: [{
    authorAssociation: 'OWNER',
    body: `<!-- kookr-independent-review -->\nkookr-review-verdict: pass\nreview-head-sha: ${REVIEWED_SHA}`,
  }],
};
const BRANCH_MODES = [
  { name: 'default deletion', args: [] as string[], preserve: false },
  { name: 'explicit deletion', args: ['--delete-branch'], preserve: false },
  { name: 'preservation', args: ['--preserve-branch'], preserve: true },
];

describe.each([true, false])('guarded branch policy (modern gh: %s)', (modernGh) => {
  describe.each(BRANCH_MODES)('$name', ({ args, preserve }) => {
    it.each(['owner', 'forker'])('merges the reviewed head with source owner %s', (headOwner) => {
      const dir = makeStubDir({
        checksResponses: [CLEAN],
        reviewJson: REVIEW_VIEW,
        modernGh,
        headOwner,
      });
      try {
        const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, [
          '123', '--repo', 'owner/repo', ...args,
        ]);
        expect(result.status, result.stderr).toBe(0);
        const mergeCalls = result.calls.filter((call) => call.startsWith('pr merge 123'));
        const putCalls = result.calls.filter((call) => call.startsWith('api --method PUT'));
        const deleteCalls = result.calls.filter((call) => call.startsWith('api --method DELETE'));
        if (modernGh) {
          // No --delete-branch on the CLI merge: the branch goes through the API (#3641).
          expect(mergeCalls).toEqual([
            `pr merge 123 --repo owner/repo --squash --match-head-commit ${REVIEWED_SHA}`,
          ]);
          expect(putCalls).toEqual([]);
          expect(result.calls.some((call) => call.includes('--json state,mergedAt'))).toBe(true);
          expect(result.calls.some((call) => /--json merged(?:\s|$)/.test(call))).toBe(false);
        } else {
          expect(mergeCalls).toEqual([]);
          expect(putCalls).toEqual([
            `api --method PUT repos/owner/repo/pulls/123/merge --raw-field sha=${REVIEWED_SHA} --raw-field merge_method=squash`,
          ]);
        }
        // Both paths delete the source ref in the HEAD repo (the fork on a
        // cross-repo PR), and only after the merge call.
        expect(deleteCalls).toEqual(preserve ? [] : [
          `api --method DELETE repos/${headOwner}/repo/git/refs/heads/paired/change`,
        ]);
        if (!preserve) {
          const mergeIndex = result.calls.findIndex(
            (call) => call.startsWith('pr merge 123') || call.startsWith('api --method PUT'),
          );
          const deleteIndex = result.calls.findIndex((call) => call.startsWith('api --method DELETE'));
          expect(deleteIndex).toBeGreaterThan(mergeIndex);
        }
        expect(result.calls.join('\n')).not.toContain('--delete-branch');
        if (preserve) {
          expect(result.stdout).toMatch(/source-branch deletion skipped/i);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each(['{"merged":false}', '{}', 'not-json', '{"state":"OPEN","mergedAt":null}'])(
      'rejects an unconfirmed merge: %s',
      (unconfirmed) => {
        const dir = makeStubDir({
          checksResponses: [CLEAN],
          reviewJson: REVIEW_VIEW,
          modernGh,
          mergeResponse: unconfirmed,
          verificationJson: unconfirmed,
        });
        try {
          const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', ...args]);
          expect(result.status).toBe(1);
          expect(result.stderr).toMatch(/did not merge|could not verify/i);
          expect(result.calls.join('\n')).not.toContain('--method DELETE');
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );

    it('refuses a merge rejected by GitHub, including a moved head', () => {
      const dir = makeStubDir({
        checksResponses: [CLEAN],
        reviewJson: REVIEW_VIEW,
        modernGh,
        mergeExit: 1,
      });
      try {
        const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', ...args]);
        expect(result.status).toBe(1);
        expect(result.merged).toBe(false);
        expect(result.calls.join('\n')).not.toContain('--method DELETE');
        expect(result.calls.join('\n')).toContain(REVIEWED_SHA);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it.each([
      {
        name: 'missing independent review',
        reviewJson: { ...REVIEW_VIEW, comments: [] },
        checks: CLEAN,
        status: 4,
      },
      {
        name: 'stale independent review',
        reviewJson: { ...REVIEW_VIEW, commits: [{ oid: 'later-push' }] },
        checks: CLEAN,
        status: 4,
      },
      { name: 'blocked mergeability', reviewJson: REVIEW_VIEW, checks: BLOCKED, status: 3 },
      {
        name: 'failed checks',
        reviewJson: REVIEW_VIEW,
        checks: '{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED"}',
        status: 3,
      },
    ])('keeps the gate for $name', ({ reviewJson, checks, status }) => {
      const dir = makeStubDir({ checksResponses: [checks], reviewJson, modernGh });
      try {
        const result = runMerge(dir, {
          KOOKR_MERGE_REQUIRE_REVIEW: '1',
          KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '0',
        }, ['123', ...args]);
        expect(result.status).toBe(status);
        expect(result.merged).toBe(false);
        expect(
          result.calls.some((call) => call.startsWith('pr merge 123') || call.startsWith('api --method')),
        ).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});

// --- never-executed check waiver (#3396) fixtures ---
const NE_HEAD = '1f1b1b9817a03767d52e32d95456e6d1f36e1ecc';
// A rollup that LOOKS failed: a never-executed billing block still reports each
// job's conclusion as FAILURE, so watch_checks must consult the classifier
// rather than exit 3 on the rollup alone.
const FAILED_ROLLUP =
  '{"statusCheckRollup":[{"name":"unittest","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}';
// A billing/quota block: the job "failed" in ~5s carrying the spending-limit
// annotation — the classifier returns never-executed (exit 10).
const BILLING_CHECK_RUNS =
  '{"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":1}}]}';
const BILLING_ANNOTATIONS =
  '[{"message":"The job was not started because recent account payments have failed or your spending limit needs to be increased."}]';
// A real unittest failure: the job ran for minutes and failed on the code, with
// a non-billing annotation — the classifier returns executed-red (exit 20).
const REAL_FAILURE_CHECK_RUNS =
  '{"check_runs":[{"id":222,"name":"unittest","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:03:00Z","output":{"annotations_count":1}}]}';
const REAL_FAILURE_ANNOTATIONS =
  '[{"message":"2 tests failed: AssertionError in scripts/foo.test.ts"}]';

// A never-executed run via the `started_at: null` signal (GitHub refused to
// dispatch) — no annotation fetch needed, so a full page of them is cheap.
function noStartRun(id: number): string {
  return `{"id":${id},"name":"check-${id}","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:03Z","output":{"annotations_count":0}}`;
}
// A full first page (100 runs) forces the classifier to fetch page 2. total_count
// of 101 means the set is complete only once page 2's single run is included.
const FULL_PAGE1_NEVER_EXECUTED = `{"total_count":101,"check_runs":[${Array.from(
  { length: 100 },
  (_, i) => noStartRun(i + 1),
).join(',')}]}`;
const PAGE2_REAL_RED =
  '{"total_count":101,"check_runs":[{"id":999,"name":"integration","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:03:00Z","output":{"annotations_count":0}}]}';

function localGateComment(sha: string) {
  return { authorAssociation: 'OWNER', body: `<!-- kookr-local-gate -->\npnpm verify: pass (3537 tests)\nlocal-gate-head-sha: ${sha}` };
}
function independentPassComment(sha: string) {
  return { authorAssociation: 'OWNER', body: `<!-- kookr-independent-review -->\nkookr-review-verdict: pass\nreview-head-sha: ${sha}` };
}
function localGateReview(overrides: {
  labels?: unknown[];
  comments?: unknown[];
  commits?: unknown[];
} = {}) {
  return {
    commits: overrides.commits ?? [{ oid: NE_HEAD }],
    labels: overrides.labels ?? [{ name: 'local-verified' }],
    comments: overrides.comments ?? [localGateComment(NE_HEAD)],
  };
}

describe('never-executed check waiver (#3396)', () => {
  it('merges a never-executed billing failure when local-verified + a head-bound local-gate comment are present', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stdout, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('proceeding on the local verification gate');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still exits 3 on an executed-red failure even when the local gate is present', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: REAL_FAILURE_CHECK_RUNS,
      annotationsJson: REAL_FAILURE_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      // The classifier's verdict is surfaced for the run log.
      expect(stderr).toMatch(/EXECUTED-RED|never merge/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a never-executed failure when no local gate is recorded', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview({ labels: [], comments: [] }),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('local gate is not recorded on the current head');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a never-executed failure when the local-gate comment is bound to a stale head', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      // Label present, but the local-gate comment binds an earlier push.
      reviewJson: localGateReview({
        comments: [localGateComment('0000000000000000000000000000000000000000')],
      }),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      // Refused specifically by the head-binding check on a confirmed
      // never-executed classification — not an accidental classifier error path.
      expect(stderr).toContain('local gate is not recorded on the current head');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a never-executed failure when the head-bound local-gate comment comes from a non-collaborator', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      // Label present and the comment names the current head, but anyone can comment.
      reviewJson: localGateReview({
        comments: [{ ...localGateComment(NE_HEAD), authorAssociation: 'NONE' }],
      }),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('local gate is not recorded on the current head');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a never-executed failure when the local-verified label is missing', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      // Head-bound comment present, but the label is absent.
      reviewJson: localGateReview({ labels: [] }),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('local gate is not recorded on the current head');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honours the started_at=null never-executed signal (no billing annotation)', () => {
    // The classifier's other authoritative never-executed signal: GitHub refused
    // to dispatch the job, so started_at is an explicit null — no annotation.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson:
        '{"check_runs":[{"id":333,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:03Z","output":{"annotations_count":0}}]}',
      annotationsJson: '[]',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stdout, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('proceeding on the local verification gate');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats an unavailable classifier as a real failure (fails safe to exit 3)', () => {
    // Even with a never-executed-looking rollup and a valid local gate, an
    // inability to classify must never waive — the documented safe direction.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(
        dir,
        { KOOKR_MERGE_CLASSIFIER: join(dir, 'does-not-exist.mjs') },
        ['123', '--repo', 'owner/repo'],
      );
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('check classifier not found');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not waive when a real red hides beyond page 1 of the check runs', () => {
    // Safety: the waiver may only fire once the classifier has seen EVERY run. A
    // full first page (100 never-executed runs) forces pagination; a real
    // executed-red sits on page 2. The classifier must fetch it, see the red,
    // and refuse — never merge on the truncated first page.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: FULL_PAGE1_NEVER_EXECUTED,
      checkRunsPage2Json: PAGE2_REAL_RED,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toMatch(/EXECUTED-RED|never merge/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when the check-run fetch is incomplete (total_count unmet)', () => {
    // Fail closed: page 1 is a short page (so the last page) yet advertises
    // total_count=2, so the classifier saw only 1 of 2 runs. A partial view must
    // NOT be waived — an unseen run could be a real red.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson:
        '{"total_count":2,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":0}}]}',
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('incomplete check-runs fetch');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when the check-run set drifts during pagination (TOCTOU)', () => {
    // Fail closed: the count is met, but re-reading page 1 reveals a run id the
    // scan never collected — the set changed under us and a new run could be a
    // real red. A stable count over a changed set must not be trusted.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      // First pass: one never-executed run, count consistent.
      checkRunsJson:
        '{"total_count":1,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":0}}]}',
      // Verify pass sees a different run id (a run arrived after the scan).
      checkRunsVerifyJson:
        '{"total_count":1,"check_runs":[{"id":222,"name":"integration","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:03:00Z","output":{"annotations_count":0}}]}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('verdict changed during pagination');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when the verify pass itself is incomplete (later run appears)', () => {
    // Fail closed even when the FIRST pass looked whole: the verify pass now
    // advertises total_count=2 with only one run in hand, so it too must be held
    // to the completeness bar — a run appeared and we did not see it.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson:
        '{"total_count":1,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":0}}]}',
      checkRunsVerifyJson:
        '{"total_count":2,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":0}}]}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('incomplete check-runs fetch');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when a later-page run flips conclusion mid-scan (success -> failure)', () => {
    // Fail closed on the exact TOCTOU where a page-2 run is updated between the
    // two passes: page 1 and the count are unchanged, but the run's conclusion
    // flips. Comparing full set fingerprints (not just page 1 / the count) must
    // catch it — otherwise the first pass's stale `success` would be classified.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: FULL_PAGE1_NEVER_EXECUTED,
      checkRunsPage2Json:
        '{"total_count":101,"check_runs":[{"id":999,"name":"integration","status":"completed","conclusion":"success","output":{"annotations_count":0}}]}',
      checkRunsPage2VerifyJson:
        '{"total_count":101,"check_runs":[{"id":999,"name":"integration","status":"completed","conclusion":"failure","output":{"annotations_count":0}}]}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('verdict changed during pagination');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses when a run\'s started_at flips mid-scan (never-executed -> executed-red)', () => {
    // The verdict-comparison must catch a classification-relevant change even
    // when id, status, and conclusion are identical: the same failing run with
    // started_at null (never-executed) vs a timestamp (executed-red). Comparing
    // hand-picked fields would miss started_at; comparing the verdict does not.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson:
        '{"total_count":1,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":0}}]}',
      checkRunsVerifyJson:
        '{"total_count":1,"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:03:00Z","output":{"annotations_count":0}}]}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('verdict changed during pagination');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not waive when the combined commit status is a failure', () => {
    // A red legacy commit status is a real executed failure with no billing
    // concept. Even with a billing-blocked check run and the local gate present,
    // a failed combined status must classify executed-red and refuse — the
    // classifier reads the aggregate `state`, so a failed context on any page
    // (not just the first 100) is caught.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      statusJson: '{"state":"failure","total_count":101,"statuses":[{"state":"success","context":"legacy-ci"}]}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toMatch(/EXECUTED-RED|never merge/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not waive a check that ran and failed then was re-run into a billing block', () => {
    // filter=all: a rerun keeps the SHA, so the failed original attempt and the
    // never-executed rerun coexist (distinct ids). The executed-red attempt must
    // win — "ran and failed on this head" is never waived by a later billing rerun.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson:
        '{"total_count":2,"check_runs":[' +
        // Original attempt: ran for minutes and failed on the code.
        '{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:03:00Z","output":{"annotations_count":0}},' +
        // Rerun: billing-blocked (never executed).
        '{"id":112,"name":"unittest","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:04Z","output":{"annotations_count":0}}' +
        ']}',
      reviewJson: localGateReview(),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toMatch(/EXECUTED-RED|never merge/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes the --watch fast path through the same waiver', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      watchExit: 1,
      reviewJson: localGateReview(),
    });
    try {
      const { status, merged } = runMerge(dir, { GH_HAS_WATCH: '1' }, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(0);
      expect(merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still requires the exact-head independent PASS even with a never-executed waiver', () => {
    // Local gate present and the checks never executed — but no independent
    // review verdict. The review gate (which runs first) must still block.
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, merged } = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, [
        '123', '--repo', 'owner/repo',
      ]);
      expect(status).toBe(4);
      expect(merged).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges the issue scenario: independent PASS + local gate + billing block, pinned to the reviewed head', () => {
    const dir = makeStubDir({
      checksResponses: [FAILED_ROLLUP],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      modernGh: true,
      reviewJson: localGateReview({
        commits: [{ oid: 'older-commit' }, { oid: NE_HEAD }],
        comments: [independentPassComment(NE_HEAD), localGateComment(NE_HEAD)],
      }),
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', '--repo', 'owner/repo']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      // Exact-head safety preserved: the merge pins the reviewed head.
      expect(result.calls.some((c) => c.includes(`--match-head-commit ${NE_HEAD}`))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a conflict seen after the first read still fails fast (#3817)', () => {
  const rollup = (checks: string, state: string, mergeable: string) =>
    `{"statusCheckRollup":[${checks}],"mergeStateStatus":"${state}","mergeable":"${mergeable}"}`;
  const GREEN = '{"name":"ci","status":"COMPLETED","conclusion":"SUCCESS"}';
  const RUNNING = '{"name":"ci","status":"IN_PROGRESS","conclusion":""}';
  const RED = '{"name":"unittest","status":"COMPLETED","conclusion":"FAILURE"}';
  const mergeCalls = (calls: string[]) => calls.filter((c) => c.startsWith('pr merge') && !c.includes('--help'));
  const watchCalls = (calls: string[]) => calls.filter((c) => c.includes('--watch') && !c.includes('--help'));

  it('merges when --watch passes and the merge state read after it is clean', () => {
    const dir = makeStubDir({
      checksResponses: [rollup(RUNNING, 'BLOCKED', 'MERGEABLE'), rollup(GREEN, 'CLEAN', 'MERGEABLE')],
      watchExit: 0,
    });
    try {
      const { status, merged, calls, pollCount } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(watchCalls(calls)).toHaveLength(1);
      // Pre-flight, then the one read after --watch: no poll loop.
      expect(pollCount).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses with exit 3 when --watch fails, the state after it has no conflict, and no waiver applies', () => {
    const dir = makeStubDir({
      checksResponses: [rollup(RED, 'BLOCKED', 'MERGEABLE')],
      watchExit: 1,
    });
    try {
      const { status, stderr, merged, calls } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(watchCalls(calls)).toHaveLength(1);
      expect(mergeCalls(calls)).toHaveLength(0);
      expect(stderr).toContain('gh pr checks --watch reported a check that did not pass');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('polls instead of using --watch when GitHub has not computed mergeability yet', () => {
    // --watch ignores mergeability, and the stub's --watch exits 0: reaching it
    // would merge a PR that turns out to conflict.
    const dir = makeStubDir({
      checksResponses: [rollup(RUNNING, 'UNKNOWN', 'UNKNOWN'), rollup(RUNNING, 'DIRTY', 'CONFLICTING')],
      baseRef: 'staging',
    });
    try {
      const { status, stderr, merged, calls } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(watchCalls(calls)).toHaveLength(0);
      expect(mergeCalls(calls)).toHaveLength(0);
      expect(stderr).toContain('conflicts with staging');
      expect(stderr).toContain('rebase on origin/staging');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a conflict that appears while --watch waits, instead of a failed merge', () => {
    // Read 1: pre-flight, mergeable. --watch passes. Then the base moves: every
    // later read is DIRTY.
    const dir = makeStubDir({
      checksResponses: [rollup(RUNNING, 'BLOCKED', 'MERGEABLE'), rollup(GREEN, 'DIRTY', 'CONFLICTING')],
      baseRef: 'staging',
    });
    try {
      const { status, stdout, stderr, merged, calls } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(watchCalls(calls)).toHaveLength(1);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(mergeCalls(calls)).toHaveLength(0);
      expect(stdout).toContain('GitHub now reports a conflict with the base branch');
      expect(stderr).toContain('conflicts with staging');
      expect(stderr).toContain('rebase on origin/staging');
      expect(stderr).not.toContain('checks did not pass');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still merges after --watch when the conflict reading was stale', () => {
    const dir = makeStubDir({
      checksResponses: [
        rollup(RUNNING, 'BLOCKED', 'MERGEABLE'),
        rollup(GREEN, 'DIRTY', 'CONFLICTING'),
        rollup(GREEN, 'DIRTY', 'CONFLICTING'),
        rollup(GREEN, 'CLEAN', 'MERGEABLE'),
      ],
    });
    try {
      const { status, merged, calls } = runMerge(dir, { GH_HAS_WATCH: '1' });
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(watchCalls(calls)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not apply the never-executed waiver on a single conflict reading', () => {
    // Every check "failed" by a billing block and the local gate is recorded, so
    // the waiver would allow the merge, which then fails with exit 1. The
    // conflict is confirmed first instead.
    const dir = makeStubDir({
      checksResponses: [rollup(RED, 'DIRTY', 'CONFLICTING')],
      baseRef: 'staging',
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stdout, stderr, merged, calls } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(mergeCalls(calls)).toHaveLength(0);
      expect(stdout).not.toContain('proceeding on the local verification gate');
      expect(stderr).toContain('conflicts with staging');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies the waiver once a single conflict reading clears', () => {
    const dir = makeStubDir({
      checksResponses: [
        rollup(RED, 'UNKNOWN', 'UNKNOWN'),
        rollup(RED, 'DIRTY', 'CONFLICTING'),
        rollup(RED, 'BLOCKED', 'MERGEABLE'),
      ],
      headSha: NE_HEAD,
      checkRunsJson: BILLING_CHECK_RUNS,
      annotationsJson: BILLING_ANNOTATIONS,
      reviewJson: localGateReview(),
    });
    try {
      const { status, stdout, merged, pollCount } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(pollCount).toBe(3);
      expect(stdout).toContain('proceeding on the local verification gate');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says it is confirming a conflict, not that checks are pending, when every check is green', () => {
    const dir = makeStubDir({
      checksResponses: [
        rollup(GREEN, 'UNKNOWN', 'UNKNOWN'),
        rollup(GREEN, 'DIRTY', 'CONFLICTING'),
        rollup(GREEN, 'CLEAN', 'MERGEABLE'),
      ],
    });
    try {
      const { status, stdout, merged } = runMerge(dir);
      expect(status).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('GitHub reports a conflict with the base branch; checking again to confirm');
      expect(stdout).not.toContain('checks pending');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('branch option validation before any GitHub request', () => {
  it.each([
    { args: ['123', '--unknown-option'], errors: ['--unknown-option'] },
    { args: ['123', '--preserve-branch', '--delete-branch'], errors: ['--preserve-branch', '--delete-branch'] },
    { args: ['123', '--delete-branch', '--preserve-branch'], errors: ['--preserve-branch', '--delete-branch'] },
    { args: ['123', '--', '--unknown-option'], errors: ['--unknown-option'] },
    { args: ['123', '--preserve-branch', '--', '--delete-branch'], errors: ['--delete-branch'] },
    { args: ['123', '--repo', '--preserve-branch'], errors: ['--repo', '--preserve-branch'] },
    { args: ['123', '--repo='], errors: ['--repo'] },
  ])('rejects $args locally', ({ args, errors }) => {
    const dir = makeStubDir({ checksResponses: [CLEAN] });
    try {
      const result = runMerge(dir, {}, args);
      expect(result.status).toBe(2);
      for (const error of errors) expect(result.stderr).toContain(error);
      expect(result.calls).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CLI merge confirmation uses gh-supported fields (#3403)', () => {
  it('succeeds when state is MERGED even if mergedAt is null', () => {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      verificationJson: '{"state":"MERGED","mergedAt":null}',
    });
    try {
      const result = runMerge(dir, {}, ['123']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(result.calls.some((call) => call.includes('--json state,mergedAt'))).toBe(true);
      expect(result.calls.some((call) => /--json merged(?:\s|$)/.test(call))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('succeeds when mergedAt is set even if state is not MERGED', () => {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      verificationJson: '{"state":"CLOSED","mergedAt":"2026-10-01T12:00:00Z"}',
    });
    try {
      const result = runMerge(dir, {}, ['123']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not treat a successful squash-merge as failure just because gh rejects --json merged', () => {
    // The original bug: gh pr view --json merged exits 1 with "Unknown JSON
    // field", so the wrapper printed "could not verify" after gh pr merge had
    // already succeeded. The stub still rejects --json merged like real gh.
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      verificationJson: '{"state":"MERGED","mergedAt":"2026-10-01T12:00:00Z"}',
    });
    try {
      const result = runMerge(dir, {}, ['123']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain('could not verify');
      expect(result.calls.filter((call) => call.startsWith('pr merge 123'))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('CLI merge confirmation', () => {
  it('reports a failed confirmation request without retrying the merge', () => {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      reviewJson: REVIEW_VIEW,
      modernGh: true,
      verificationExit: 1,
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', '--preserve-branch']);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('could not verify');
      expect(result.calls.filter((call) => call.startsWith('pr merge 123'))).toHaveLength(1);
      expect(result.calls.join('\n')).not.toContain('--method DELETE');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(BRANCH_MODES)('respects $name for an explicitly review-disabled manual merge', ({ args, preserve }) => {
    const dir = makeStubDir({ checksResponses: [CLEAN] });
    try {
      const result = runMerge(dir, {}, ['123', ...args]);
      expect(result.status).toBe(0);
      expect(result.calls.filter((call) => call.startsWith('pr merge 123'))).toEqual([
        'pr merge 123 --squash',
      ]);
      expect(result.calls.filter((call) => call.startsWith('api --method DELETE'))).toEqual(
        preserve ? [] : ['api --method DELETE repos/owner/repo/git/refs/heads/paired/change'],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- API head-branch deletion, closing-issue report, `kookr merge` (#3641) ---

const KOOKR_BIN = join(process.cwd(), 'bin/kookr.js');

describe.each([true, false])('API head-branch deletion (#3641, modern gh: %s)', (modernGh) => {
  it('exits 0 after a merge from a linked worktree, and deletes the remote branch through the API', () => {
    // linkedWorktree: the stub fails any `gh pr merge --delete-branch` after the
    // remote merge, as gh does when the base branch is checked out in another
    // worktree. The wrapper must never pass that flag.
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      reviewJson: REVIEW_VIEW,
      modernGh,
      linkedWorktree: true,
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', '--repo', 'owner/repo']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(result.calls.join('\n')).not.toContain('--delete-branch');
      expect(result.calls.filter((call) => call.startsWith('api --method DELETE'))).toEqual([
        'api --method DELETE repos/owner/repo/git/refs/heads/paired/change',
      ]);
      expect(result.stdout).toContain('deleted head branch paired/change');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports an already-deleted branch as gone and still exits 0', () => {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      reviewJson: REVIEW_VIEW,
      modernGh,
      deleteExit: 1,
      deleteStderr: 'gh: Reference does not exist (HTTP 422)',
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('head branch paired/change was already deleted');
      expect(result.stderr).not.toContain('was not deleted');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('warns, with the command to finish the job, when the delete fails, but keeps exit 0 for the landed merge', () => {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      reviewJson: REVIEW_VIEW,
      modernGh,
      deleteExit: 1,
      deleteStderr: 'gh: Resource not accessible by integration (HTTP 403)',
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123']);
      expect(result.status).toBe(0);
      expect(result.merged).toBe(true);
      expect(result.stderr).toContain('head branch paired/change was not deleted');
      expect(result.stderr).toContain("gh api --method DELETE 'repos/owner/repo/git/refs/heads/paired/change'");
      expect(result.stderr).toContain('HTTP 403');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('percent-encodes the branch name so a `#` or `?` cannot cut the path and delete another branch', () => {
    // Unencoded, `gh api` would treat `#42` as a URL fragment and DELETE
    // refs/heads/release/hot — a different branch.
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      reviewJson: REVIEW_VIEW,
      modernGh,
      headRef: 'release/hot#42?x%y',
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', '--repo', 'owner/repo']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls.filter((call) => call.startsWith('api --method DELETE'))).toEqual([
        'api --method DELETE repos/owner/repo/git/refs/heads/release/hot%2342%3Fx%25y',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function closingRefs(...refs: Array<[string, string, number]>): string {
  return JSON.stringify({
    closingIssuesReferences: refs.map(([owner, name, number]) => ({
      number,
      url: `https://github.com/${owner}/${name}/issues/${number}`,
      repository: { name, owner: { login: owner } },
    })),
  });
}

describe.each([true, false])('closing-issue report after the merge (#3641, modern gh: %s)', (modernGh) => {
  function run(opts: Partial<Parameters<typeof makeStubDir>[0]>) {
    const dir = makeStubDir({ checksResponses: [CLEAN], reviewJson: REVIEW_VIEW, modernGh, ...opts });
    try {
      return runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123', '--repo', 'owner/repo']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('reports a declared closing issue that is still open after the re-check, and keeps exit 0', () => {
    const result = run({
      closingIssuesJson: closingRefs(['owner', 'repo', 7], ['owner', 'repo', 8]),
      issueStates: { 'owner/repo#7': ['open', 'open'], 'owner/repo#8': ['closed'] },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.merged).toBe(true);
    expect(result.stderr).toContain(
      'issue owner/repo#7 is declared as closed by PR #123 but is still open — close it (gh issue close 7 --repo owner/repo)',
    );
    expect(result.stderr).not.toContain('owner/repo#8');
    // Read once, then re-checked once after the grace interval; #8 was closed
    // on the first read and is not re-read.
    const issueReads = result.calls.filter((call) => call.startsWith('api repos/owner/repo/issues/'));
    expect(issueReads).toEqual([
      'api repos/owner/repo/issues/7 --jq .state',
      'api repos/owner/repo/issues/8 --jq .state',
      'api repos/owner/repo/issues/7 --jq .state',
    ]);
  });

  it('does not report an issue GitHub closes during the grace interval', () => {
    const result = run({
      closingIssuesJson: closingRefs(['owner', 'repo', 7]),
      issueStates: { 'owner/repo#7': ['open', 'closed'] },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain('still open');
    expect(result.stdout).toContain('every issue PR #123 declares as closing is closed');
  });

  it('looks a cross-repository closing issue up in its own repository', () => {
    const result = run({
      closingIssuesJson: closingRefs(['other-org', 'lib', 9]),
      issueStates: { 'other-org/lib#9': ['OPEN'] },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toContain('api repos/other-org/lib/issues/9 --jq .state');
    expect(result.stderr).toContain('issue other-org/lib#9 is declared as closed by PR #123 but is still open');
  });

  it('says nothing about issues when the PR declares none', () => {
    const result = run({});
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls.some((call) => call.includes('--json closingIssuesReferences'))).toBe(true);
    expect(result.calls.some((call) => call.includes('/issues/'))).toBe(false);
    expect(result.stdout + result.stderr).not.toMatch(/closing is closed|still open/);
  });

  it('warns but keeps exit 0 when gh cannot read the closing references', () => {
    const result = run({ closingIssuesExit: 1 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('could not read the issues PR #123 declares as closing');
  });

  it('warns about an unreadable issue instead of calling it closed', () => {
    const result = run({
      closingIssuesJson: closingRefs(['owner', 'repo', 7]),
      issueStates: { 'owner/repo#7': [] },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain('could not read the state of closing issue owner/repo#7');
    expect(result.stdout).not.toContain('closing is closed');
  });

  it('skips the report when the merge did not land', () => {
    const result = run({ closingIssuesJson: closingRefs(['owner', 'repo', 7]), mergeExit: 1 });
    expect(result.status).toBe(1);
    expect(result.calls.some((call) => call.includes('closingIssuesReferences'))).toBe(false);
  });
});

describe('kookr merge dispatches the wrapper from any cwd (#3641)', () => {
  function runKookr(stubDir: string, cwd: string, args: string[]) {
    const result = spawnSync(process.execPath, [KOOKR_BIN, 'merge', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: `${stubDir}:${process.env.PATH ?? ''}`,
        KOOKR_MERGE_REQUIRE_REVIEW: '1',
        KOOKR_MERGE_CHECK_INTERVAL_SECONDS: '1',
        KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '30',
      },
    });
    const callsFile = join(stubDir, 'calls.log');
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
      calls: existsSync(callsFile) ? readFileSync(callsFile, 'utf8').trim().split('\n') : [],
    };
  }

  it('merges through the gated wrapper with a cwd outside the kookr repo', () => {
    const stub = makeStubDir({ checksResponses: [CLEAN], reviewJson: REVIEW_VIEW, modernGh: true });
    const elsewhere = mkdtempSync(join(tmpdir(), 'kookr-merge-elsewhere-'));
    try {
      const result = runKookr(stub, elsewhere, ['123', '--repo', 'owner/repo']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('independent-review gate: pass');
      expect(result.calls).toContain(`pr merge 123 --repo owner/repo --squash --match-head-commit ${REVIEWED_SHA}`);
      expect(result.calls).toContain('api --method DELETE repos/owner/repo/git/refs/heads/paired/change');
    } finally {
      rmSync(stub, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('passes the wrapper exit code through (review gate block -> 4)', () => {
    const stub = makeStubDir({ checksResponses: [CLEAN], reviewJson: { ...REVIEW_VIEW, comments: [] } });
    const elsewhere = mkdtempSync(join(tmpdir(), 'kookr-merge-elsewhere-'));
    try {
      const result = runKookr(stub, elsewhere, ['123', '--repo', 'owner/repo']);
      expect(result.status).toBe(4);
      expect(result.calls.some((call) => call.startsWith('pr merge 123'))).toBe(false);
    } finally {
      rmSync(stub, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it('without --repo, runs gh from the caller\'s cwd so the PR resolves from that repository', () => {
    const stub = makeStubDir({ checksResponses: [CLEAN], reviewJson: REVIEW_VIEW, modernGh: true });
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'kookr-merge-elsewhere-')));
    try {
      const result = runKookr(stub, elsewhere, ['123']);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain(`pr merge 123 --squash --match-head-commit ${REVIEWED_SHA}`);
      const cwds = new Set(readFileSync(join(stub, 'cwd.log'), 'utf8').trim().split('\n'));
      expect([...cwds]).toEqual([elsewhere]);
    } finally {
      rmSync(stub, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('stops the wrapper when only the kookr process is sent %s, so it cannot merge later', async (signal) => {
    // BLOCKED with zero checks keeps the wrapper polling until its timeout.
    // The signal goes to the node process alone (not its process group): the
    // wrapper must die with it rather than live on and merge. Each signal is
    // forwarded as SIGTERM, because bash defers a lone SIGINT while it waits
    // on a foreground command and would then carry on.
    const stub = makeStubDir({ checksResponses: [BLOCKED], reviewJson: REVIEW_VIEW, modernGh: true });
    const elsewhere = mkdtempSync(join(tmpdir(), 'kookr-merge-elsewhere-'));
    const callsFile = join(stub, 'calls.log');
    const countPolls = () =>
      existsSync(callsFile)
        ? readFileSync(callsFile, 'utf8').split('\n').filter((call) => call.includes('pr view 123')).length
        : 0;
    const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
    try {
      const child = spawn(process.execPath, [KOOKR_BIN, 'merge', '123', '--repo', 'owner/repo'], {
        cwd: elsewhere,
        stdio: 'ignore',
        env: {
          ...process.env,
          PATH: `${stub}:${process.env.PATH ?? ''}`,
          KOOKR_MERGE_REQUIRE_REVIEW: '1',
          KOOKR_MERGE_CHECK_INTERVAL_SECONDS: '1',
          KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '60',
        },
      });
      const exited = new Promise<number | null>((done) => child.on('exit', (code) => done(code)));
      const deadline = Date.now() + 20_000;
      while (countPolls() < 3 && Date.now() < deadline) await sleep(100);
      expect(countPolls()).toBeGreaterThanOrEqual(3);
      child.kill(signal);
      // The wrapper died of the forwarded SIGTERM: 128 + 15.
      expect(await exited).toBe(143);
      const pollsAtExit = countPolls();
      await sleep(2500);
      expect(countPolls()).toBe(pollsAtExit);
      expect(existsSync(join(stub, 'merged.marker'))).toBe(false);
    } finally {
      rmSync(stub, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  }, 40_000);

  it('passes usage errors and --help through', () => {
    const stub = makeStubDir({ checksResponses: [CLEAN] });
    const elsewhere = mkdtempSync(join(tmpdir(), 'kookr-merge-elsewhere-'));
    try {
      expect(runKookr(stub, elsewhere, ['not-a-number']).status).toBe(2);
      const help = runKookr(stub, elsewhere, ['--help']);
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('Usage: kookr-merge <pr-number>');
      expect(help.calls).toEqual([]);
    } finally {
      rmSync(stub, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});

// --- Integration branch, diff-bound verdicts, closing issues (#3788) ---------

const scratchDirs: string[] = [];
afterEach(() => {
  for (const d of scratchDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** One config-less checkout shared by every runMerge call that names none. */
let sharedCheckoutRoot: string | undefined;
let sharedCheckout: string | undefined;
function defaultCheckout(): string {
  if (!sharedCheckout) {
    const before = scratchDirs.length;
    sharedCheckout = makeCheckout();
    // Keep it out of the per-test cleanup; afterAll removes it.
    sharedCheckoutRoot = scratchDirs.splice(before)[0];
  }
  return sharedCheckout;
}
afterAll(() => {
  if (sharedCheckoutRoot) rmSync(sharedCheckoutRoot, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...gitExecEnv(),
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commitFile(repo: string, name: string, body: string): string {
  writeFileSync(join(repo, name), body);
  git(repo, 'add', name);
  git(repo, 'commit', '-q', '-m', `add ${name}`);
  return git(repo, 'rev-parse', 'HEAD');
}

/**
 * A checkout whose `origin` is a local bare repo but whose recorded URL is
 * https://github.com/owner/repo.git (insteadOf redirects the transport), so the
 * script sees a real slug. `config` is committed on origin/main, which is where
 * delivery-gate.sh reads it; undefined leaves the file absent (the default).
 */
function makeCheckout(config?: object): string {
  const root = mkdtempSync(join(tmpdir(), 'kookr-merge-repo-'));
  scratchDirs.push(root);
  const bare = join(root, 'origin.git');
  const repo = join(root, 'work');
  git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  git(root, 'init', '-q', '-b', 'main', repo);
  commitFile(repo, 'base.txt', 'one\ntwo\nthree\n');
  if (config) {
    mkdirSync(join(repo, '.kookr'));
    commitFile(repo, '.kookr/delivery-gate.json', JSON.stringify(config));
  }
  git(repo, 'remote', 'add', 'origin', 'https://github.com/owner/repo.git');
  git(repo, 'config', `url.${bare}.insteadOf`, 'https://github.com/owner/repo.git');
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'fetch', '-q', 'origin');
  return repo;
}

const INTEGRATION = { integrationBranch: 'staging', prePushGate: 'fast' };

describe('integration branch retarget (#3788)', () => {
  function run(opts: Partial<Parameters<typeof makeStubDir>[0]>, config: object | undefined, args = ['123']) {
    const repo = makeCheckout(config);
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/x', ...opts });
    try {
      const result = runMerge(dir, {}, args, repo);
      return { ...result, edited: existsSync(join(dir, 'edited.marker')), base: readFileSync(join(dir, 'base.txt'), 'utf8') };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it('without a config file never calls gh pr edit and merges as before', () => {
    const result = run({}, undefined);
    expect(result.status, result.stderr).toBe(0);
    expect(result.merged).toBe(true);
    expect(result.calls.some((c) => c.startsWith('pr edit'))).toBe(false);
    expect(result.calls.some((c) => c.includes('defaultBranchRef'))).toBe(false);
    expect(result.stdout).not.toContain('retargeted');
  });

  it('retargets a PR aimed at the default branch, then merges', () => {
    const result = run({}, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(true);
    expect(result.base).toBe('staging');
    expect(result.stdout).toContain(
      'kookr-merge: retargeted PR #123 from main to staging (integration branch configured in .kookr/delivery-gate.json)',
    );
    const editIdx = result.calls.findIndex((c) => c === 'pr edit 123 --base staging');
    const waitIdx = result.calls.findIndex((c) => c.includes('--json statusCheckRollup'));
    expect(editIdx).toBeGreaterThanOrEqual(0);
    expect(editIdx).toBeLessThan(waitIdx);
    expect(result.merged).toBe(true);
  });

  it('does not edit a PR that already targets the integration branch', () => {
    const result = run({ baseRef: 'staging' }, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(false);
    expect(result.merged).toBe(true);
  });

  it('leaves a stacked PR (any other base) alone', () => {
    const result = run({ baseRef: 'feat/parent' }, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(false);
  });

  it('leaves the integration branch\'s own promotion PR alone', () => {
    const result = run({ headRef: 'staging' }, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(false);
  });

  it('skips retargeting when --repo names a different repository', () => {
    const result = run({}, INTEGRATION, ['123', '--repo', 'other/thing']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(false);
    expect(result.calls.some((c) => c.includes('defaultBranchRef'))).toBe(false);
  });

  it('retargets when --repo names the checkout\'s own repository', () => {
    const result = run({}, INTEGRATION, ['123', '--repo', 'owner/repo']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.edited).toBe(true);
  });

  it('fails closed, without merging, when gh pr edit fails', () => {
    const result = run({ editExit: 1 }, INTEGRATION);
    expect(result.status).toBe(1);
    expect(result.merged).toBe(false);
    expect(result.stderr).toContain('could not retarget PR #123 from main to staging');
  });

  // #3797: merging the promotion PR (staging -> main) through the wrapper must
  // not delete staging, or the train reports not-configured from then on.
  it('never deletes the configured integration branch after a merge', () => {
    const result = run({ headRef: 'staging' }, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.merged).toBe(true);
    expect(result.calls.join('\n')).not.toContain('--method DELETE');
    expect(result.stdout).toContain(
      'kookr-merge: head branch staging is the integration branch (.kookr/delivery-gate.json); it was left in place',
    );
  });

  it('still deletes an ordinary head branch when an integration branch is configured', () => {
    const result = run({}, INTEGRATION);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls.some((c) => c.startsWith('api --method DELETE') && c.endsWith('/git/refs/heads/feat/x'))).toBe(true);
  });

  it('deletes a staging head branch of a different repository named by --repo', () => {
    const result = run({ headRef: 'staging' }, INTEGRATION, ['123', '--repo', 'other/thing']);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls.some((c) => c.startsWith('api --method DELETE') && c.endsWith('/git/refs/heads/staging'))).toBe(true);
  });

  it('without a config, a head branch named staging is deleted as before', () => {
    const result = run({ headRef: 'staging' }, undefined);
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls.some((c) => c.startsWith('api --method DELETE') && c.endsWith('/git/refs/heads/staging'))).toBe(true);
  });
});

describe('closing issues after a merge into the integration branch (#3788)', () => {
  it('reports them as staying open, without waiting or looking them up', () => {
    const repo = makeCheckout(INTEGRATION);
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      headRef: 'feat/x',
      closingIssuesJson: closingRefs(['owner', 'repo', 7], ['owner', 'repo', 8]),
      issueStates: { 'owner/repo#7': ['open', 'open'], 'owner/repo#8': ['open'] },
    });
    try {
      const result = runMerge(dir, {}, ['123'], repo);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(result.stdout).toContain(
        'kookr-merge: closing issue(s) #7, #8 stay open until the integration train promotes this change to main',
      );
      expect(result.stderr).not.toContain('still open');
      expect(result.calls.some((c) => c.startsWith('api repos/owner/repo/issues/'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the still-open warning for a merge into the default branch', () => {
    const repo = makeCheckout();
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      closingIssuesJson: closingRefs(['owner', 'repo', 7]),
      issueStates: { 'owner/repo#7': ['open', 'open'] },
    });
    try {
      const result = runMerge(dir, {}, ['123'], repo);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toContain('owner/repo#7 is declared as closed by PR #123 but is still open');
      expect(result.stdout).not.toContain('stay open until the integration train');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  describe('with the PR body (GitHub returns no references for a non-default base)', () => {
    function runBody(opts: Partial<Parameters<typeof makeStubDir>[0]>) {
      const repo = makeCheckout(INTEGRATION);
      const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/x', ...opts });
      try {
        return runMerge(dir, {}, ['123'], repo);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    const LINE = (nums: string) =>
      `kookr-merge: closing issue(s) ${nums} stay open until the integration train promotes this change to main`;

    it('lists an issue named only by a closing keyword in the body', () => {
      const result = runBody({ prBody: 'Summary\n\nFixes: #42 and resolved #43' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(LINE('#42, #43'));
    });

    it('de-duplicates issues named by both the references and the body', () => {
      const result = runBody({
        closingIssuesJson: closingRefs(['owner', 'repo', 7]),
        prBody: 'closes #7, Closes #9',
      });
      expect(result.stdout).toContain(LINE('#7, #9'));
    });

    it('ignores cross-repository references and URLs in the body', () => {
      const result = runBody({
        prBody: 'Fixes other/repo#5, closes https://github.com/o/r/issues/6, see #8, fixes #10',
      });
      expect(result.stdout).toContain(LINE('#10'));
      expect(result.stdout).not.toContain('#5');
      expect(result.stdout).not.toContain('#6');
      expect(result.stdout).not.toContain('#8');
    });

    // The same table as closingIssueNumbersFromText (integration-train.test.ts),
    // so the two parsers cannot drift apart.
    it.each(CLOSING_KEYWORD_CASES)('body closing keywords: $name', ({ body, closes }) => {
      const result = runBody({ prBody: body });
      expect(result.status, result.stderr).toBe(0);
      if (closes.length === 0) expect(result.stdout).not.toContain('stay open until the integration train');
      else expect(result.stdout).toContain(LINE(closes.map((n) => `#${n}`).join(', ')));
    });

    it('prints no line without a keyword and without references', () => {
      const result = runBody({ prBody: 'Related to #3, part of the train.' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).not.toContain('stay open until the integration train');
    });
  });
});

describe('diff-bound review verdicts (#3788)', () => {
  const helper = join(process.cwd(), 'scripts/review-patch-id.sh');
  function patchId(repo: string, base: string, head: string): string {
    const r = spawnSync('bash', [helper, base, head], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...gitExecEnv(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout.trim();
  }

  /**
   * main moves under a feature branch that is then rebased: new head SHA, same
   * diff. The pull ref on origin carries the REBASED head; `oldSha`/`oldPid` are
   * what a review of the pre-rebase head recorded.
   */
  function rebasedPr(variant: 'clean' | 'changed') {
    const repo = makeCheckout();
    git(repo, 'checkout', '-q', '-b', 'feature');
    const oldSha = commitFile(repo, 'feature.txt', 'hello\n');
    const oldPid = patchId(repo, 'main', 'feature');
    git(repo, 'checkout', '-q', 'main');
    commitFile(repo, 'other.txt', 'moved base\n');
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'checkout', '-q', 'feature');
    git(repo, 'rebase', '-q', 'main');
    if (variant === 'changed') commitFile(repo, 'extra.txt', 'extra\n');
    const newSha = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'push', '-q', 'origin', 'feature:refs/pull/123/head');
    return { repo, oldSha, oldPid, newSha };
  }

  const comment = (verdict: 'pass' | 'block', sha: string, pid?: string, createdAt = '2026-11-01T10:00:00Z') => ({
    createdAt,
    authorAssociation: 'OWNER',
    body: [
      '<!-- kookr-independent-review -->',
      `kookr-review-verdict: ${verdict}`,
      'review-lane: claude',
      `review-head-sha: ${sha}`,
      ...(pid ? [`review-patch-id: ${pid}`] : []),
    ].join('\n'),
  });

  function gate(
    pr: ReturnType<typeof rebasedPr>,
    comments: object[],
    modernGh = true,
  ) {
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh,
      reviewJson: { commits: [{ oid: pr.newSha }], labels: [], comments },
    });
    try {
      return runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123'], pr.repo);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each([true, false])('merges a pass with a matching patch id on a stale SHA, pinned to the current head (modern gh: %s)', (modernGh) => {
    const pr = rebasedPr('clean');
    expect(pr.newSha).not.toBe(pr.oldSha);
    const result = gate(pr, [comment('pass', pr.oldSha, pr.oldPid)], modernGh);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      'kookr-merge: review verdict matches the PR diff (patch id); head moved without changing the diff',
    );
    expect(result.merged).toBe(true);
    if (modernGh) {
      expect(result.calls).toContain(`pr merge 123 --squash --match-head-commit ${pr.newSha}`);
    } else {
      expect(result.calls.some((c) => c.startsWith('api --method PUT') && c.includes(`sha=${pr.newSha}`))).toBe(true);
    }
  });

  it('merges a patch-id pass via fallback lane when review-lane-fallback is present on a cross-harness task', () => {
    const pr = rebasedPr('clean');
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      reviewJson: {
        commits: [{ oid: pr.newSha }],
        labels: [],
        comments: [{
          createdAt: '2026-11-01T10:00:00Z',
          authorAssociation: 'OWNER',
          body: [
            '<!-- kookr-independent-review -->',
            'kookr-review-verdict: pass',
            'review-lane: claude',
            'review-lane-fallback: agy quota exhausted (exit 3)',
            `review-head-sha: ${pr.oldSha}`,
            `review-patch-id: ${pr.oldPid}`,
          ].join('\n'),
        }],
      },
    });
    try {
      const result = runMerge(
        dir,
        { KOOKR_MERGE_REQUIRE_REVIEW: '1', KOOKR_TASK_ID: 'task-claude-1', KOOKR_AGENT_TYPE: 'claude-code' },
        ['123'],
        pr.repo,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("via fallback lane 'claude' (agy quota exhausted (exit 3))");
      expect(result.merged).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('blocks a stale SHA whose patch id differs from the current diff', () => {
    const pr = rebasedPr('changed');
    const result = gate(pr, [comment('pass', pr.oldSha, pr.oldPid)]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('stale-verdict');
    expect(result.merged).toBe(false);
  });

  it('blocks a stale pass that carries no patch-id line, exactly as before', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [comment('pass', pr.oldSha)]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('stale-verdict');
    expect(result.merged).toBe(false);
  });

  it('does not even compute the patch id when the head SHA matches', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [comment('pass', pr.newSha, pr.oldPid)]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('patch id');
    // review-patch-id.sh reads baseRefName before the merge; post-merge local
    // base sync reads it only after the merge lands.
    const mergeIdx = result.calls.findIndex((c) => c.startsWith('pr merge 123'));
    expect(mergeIdx).toBeGreaterThan(-1);
    expect(result.calls.slice(0, mergeIdx).some((c) => c.includes('--json baseRefName'))).toBe(false);
  });

  it('blocks when the latest verdict is a block whose patch id matches the current diff', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [comment('block', pr.oldSha, pr.oldPid)]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('blocked-finding');
    expect(result.merged).toBe(false);
  });

  it('keeps an earlier block on the same diff sticky against a later pass on it', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [
      comment('block', pr.oldSha, pr.oldPid, '2026-11-01T10:00:00Z'),
      comment('pass', pr.newSha, pr.oldPid, '2026-11-01T11:00:00Z'),
    ]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('sticky-block');
    expect(result.merged).toBe(false);
  });

  it('keeps a no-patch-id block on the reviewed head sticky after a clean rebase', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [
      comment('block', pr.oldSha, undefined, '2026-11-01T10:00:00Z'),
      comment('pass', pr.oldSha, pr.oldPid, '2026-11-01T11:00:00Z'),
    ]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('sticky-block');
    expect(result.merged).toBe(false);
  });

  it('allows a pass via patch id when the earlier no-patch-id block was on a different head and diff', () => {
    const pr = rebasedPr('clean');
    const result = gate(pr, [
      comment('block', 'c'.repeat(40), undefined, '2026-11-01T10:00:00Z'),
      comment('pass', pr.oldSha, pr.oldPid, '2026-11-01T11:00:00Z'),
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('head moved without changing the diff');
    expect(result.merged).toBe(true);
  });

  it('refuses a patch id computed from a pull ref that is no longer the pinned head', () => {
    const pr = rebasedPr('clean');
    // The PR head moves on origin after the gate read it from gh.
    commitFile(pr.repo, 'late.txt', 'late\n');
    git(pr.repo, 'push', '-q', 'origin', 'feature:refs/pull/123/head');
    const result = gate(pr, [comment('pass', pr.oldSha, pr.oldPid)]);
    expect(result.status).toBe(4);
    expect(result.stderr).toContain('could not compute the PR patch id');
    expect(result.merged).toBe(false);
  });

  it('falls back to the SHA rule, saying so, when the patch id cannot be computed', () => {
    const pr = rebasedPr('clean');
    // Same verdict, but from a checkout with no origin to fetch the PR from.
    const bare = mkdtempSync(join(tmpdir(), 'kookr-merge-nogit-'));
    scratchDirs.push(bare);
    const dir = makeStubDir({
      checksResponses: [CLEAN],
      modernGh: true,
      reviewJson: { commits: [{ oid: pr.newSha }], labels: [], comments: [comment('pass', pr.oldSha, pr.oldPid)] },
    });
    try {
      const result = runMerge(dir, { KOOKR_MERGE_REQUIRE_REVIEW: '1' }, ['123'], bare);
      expect(result.status).toBe(4);
      expect(result.stderr).toContain('could not compute the PR patch id; using the head-SHA rule alone');
      expect(result.merged).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('summary block: what happened, why, what comes next (#3913)', () => {
  const MERGE_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const MERGED_WITH_SHA = JSON.stringify({ state: 'MERGED', mergedAt: '2026-10-01T00:00:00Z', mergeCommit: { oid: MERGE_SHA } });
  const NO_VERDICT = { commits: [{ oid: REVIEWED_SHA }], labels: [], comments: [] };
  const STALE_VERDICT = {
    commits: [{ oid: REVIEWED_SHA }],
    labels: [],
    comments: [{ authorAssociation: 'OWNER', body: '<!-- kookr-independent-review -->\nkookr-review-verdict: pass\nreview-head-sha: 0000000000000000000000000000000000000000' }],
  };
  const REFUSED = 'kookr-merge: summary: PR #123 was NOT merged';

  function run(
    opts: Partial<Parameters<typeof makeStubDir>[0]>,
    { config, env = {}, args = ['123', '--repo', 'owner/repo'] }: { config?: object; env?: Record<string, string>; args?: string[] } = {},
  ) {
    const repo = makeCheckout(config);
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/x', ...opts });
    try {
      return runMerge(dir, env, args, repo);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The lines of the summary block (header plus its indented lines) in `text`. */
  function block(text: string, header: string): string[] {
    const lines = text.split('\n');
    const at = lines.indexOf(header);
    if (at < 0) return [];
    const out = [header];
    for (const line of lines.slice(at + 1)) {
      if (!line.startsWith('  ')) break;
      out.push(line);
    }
    return out;
  }

  it('after a merge into the integration branch, names the commit, the reason, and what the train does next', () => {
    const result = run(
      { verificationJson: MERGED_WITH_SHA, prBody: 'Closes #7' },
      { config: INTEGRATION },
    );
    expect(result.status, result.stderr).toBe(0);
    const lines = block(result.stdout, 'kookr-merge: summary: PR #123 merged');
    expect(lines).toHaveLength(4);
    expect(lines[1]).toBe(`  what:  squash-merged into staging as ${MERGE_SHA.slice(0, 12)} (retargeted from main).`);
    expect(lines[2]).toContain('runs the full test suite once on staging');
    expect(lines[3]).toContain('the integration train verifies staging and moves main to it');
    expect(lines[3]).toContain('issue(s) #7 close then');
    expect(lines[3]).toContain('reverts this commit, reopens the issue(s) and starts a fix task');
    expect(lines[3]).toContain('it comments on this pull request');
    expect(lines[3]).toContain('Your task is done: do not wait for main.');
    // The block is the last thing printed, and there is one.
    expect(result.stdout.trimEnd().endsWith(lines[3])).toBe(true);
    expect(result.stdout.split('kookr-merge: summary:').length).toBe(2);
    expect(result.stderr).not.toContain('kookr-merge: summary:');
  });

  it('does not claim a retarget for a pull request that already targeted the integration branch', () => {
    const result = run({ verificationJson: MERGED_WITH_SHA, baseRef: 'staging' }, { config: INTEGRATION });
    expect(result.status, result.stderr).toBe(0);
    const lines = block(result.stdout, 'kookr-merge: summary: PR #123 merged');
    expect(lines[1]).toBe(`  what:  squash-merged into staging as ${MERGE_SHA.slice(0, 12)}.`);
    expect(lines[3]).toContain('the linked issues close then');
  });

  it('without an integration branch, says the merge is final and mentions no train', () => {
    const result = run({ verificationJson: MERGED_WITH_SHA });
    expect(result.status, result.stderr).toBe(0);
    const lines = block(result.stdout, 'kookr-merge: summary: PR #123 merged');
    expect(lines).toEqual([
      'kookr-merge: summary: PR #123 merged',
      `  what:  squash-merged as ${MERGE_SHA.slice(0, 12)}.`,
      '  why:   the review verdict and the checks passed.',
      '  next:  nothing; GitHub closes the linked issues (any that stayed open is listed above).',
    ]);
    expect(result.stdout).not.toContain('integration train');
  });

  it('reads the merge commit from the REST response on an old gh, and says so when GitHub reports none', () => {
    const rest = run(
      { modernGh: false, mergeResponse: JSON.stringify({ merged: true, sha: MERGE_SHA }), reviewJson: REVIEW_VIEW },
      { env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' } },
    );
    expect(rest.status, rest.stderr).toBe(0);
    expect(rest.stdout).toContain(`  what:  squash-merged as ${MERGE_SHA.slice(0, 12)}.`);

    const none = run({});
    expect(none.status, none.stderr).toBe(0);
    expect(none.stdout).toContain('  what:  squash-merged (GitHub did not report the merge commit).');
  });

  it('still exits 0 and says GitHub did not report the merge commit when that read fails', () => {
    const result = run({ verificationJson: MERGED_WITH_SHA, mergeCommitExit: 1 });
    expect(result.status, result.stderr).toBe(0);
    expect(result.merged).toBe(true);
    expect(result.calls.some((c) => c.includes('--json mergeCommit'))).toBe(true);
    expect(result.stdout).toContain('  what:  squash-merged (GitHub did not report the merge commit).');
    expect(result.stdout).not.toContain(MERGE_SHA.slice(0, 12));
    expect(result.stderr).not.toContain('kookr-merge: summary:');
  });

  const REFUSALS: Array<{
    name: string;
    opts: Partial<Parameters<typeof makeStubDir>[0]>;
    config?: object;
    env?: Record<string, string>;
    code: number;
    gate: string;
    evidence: string;
    next: string;
    /** The stub's merge call ran (GitHub then reported the PR as not merged). */
    mergeCalled?: boolean;
  }> = [
    {
      name: 'a closed pull request', opts: { stateJson: '{"state":"CLOSED","isDraft":false,"reviewDecision":""}' },
      code: 1, gate: 'the pre-flight state check', evidence: 'state=CLOSED', next: 'gh pr reopen 123 --repo owner/repo',
    },
    {
      name: 'an already merged pull request', opts: { stateJson: '{"state":"MERGED","isDraft":false,"reviewDecision":""}' },
      code: 1, gate: 'the pre-flight state check', evidence: 'state=MERGED', next: 'nothing: this pull request is already merged',
    },
    {
      name: 'a draft', opts: { stateJson: '{"state":"OPEN","isDraft":true,"reviewDecision":""}' },
      code: 1, gate: 'the pre-flight draft check', evidence: 'isDraft=true', next: 'gh pr ready 123 --repo owner/repo',
    },
    {
      name: 'changes requested', opts: { stateJson: '{"state":"OPEN","isDraft":false,"reviewDecision":"CHANGES_REQUESTED"}' },
      code: 1, gate: 'the pre-flight review-decision check', evidence: 'reviewDecision=CHANGES_REQUESTED', next: 'address the requested changes',
    },
    {
      name: 'a failed retarget', opts: { editExit: 1 }, config: INTEGRATION,
      code: 1, gate: 'the retarget step (integration branch staging)', evidence: 'gh pr edit 123 --base staging failed',
      next: 'Never merge it with gh pr merge',
    },
    {
      name: 'no review verdict', opts: { reviewJson: NO_VERDICT }, env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (no-verdict)', evidence: 'no reviewer verdict comment',
      next: `get a fresh verdict bound to head ${REVIEWED_SHA}`,
    },
    {
      name: 'a stale review verdict', opts: { reviewJson: STALE_VERDICT }, env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (stale-verdict)', evidence: `not the current head ${REVIEWED_SHA.slice(0, 12)}`,
      next: `get a fresh verdict bound to head ${REVIEWED_SHA}`,
    },
    {
      name: 'a conflict', opts: { checksResponses: [CONFLICTING], baseRef: 'staging' },
      code: 3, gate: 'the mergeability check (conflict with staging)', evidence: 'mergeStateStatus=DIRTY mergeable=CONFLICTING',
      next: 'git fetch origin staging && git rebase origin/staging',
    },
    {
      name: 'a red check',
      opts: { checksResponses: ['{"statusCheckRollup":[{"name":"ci","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}'] },
      code: 3, gate: 'the checks', evidence: 'failed: ci (FAILURE)', next: 'fix the failing check, push',
    },
    {
      name: 'checks that stay pending',
      opts: { checksResponses: ['{"statusCheckRollup":[{"name":"ci","status":"IN_PROGRESS","conclusion":""}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}'] },
      env: { KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '1' },
      code: 3, gate: 'the check wait (timeout)', evidence: '1 of 1 checks still pending', next: 'gh pr checks 123 --repo owner/repo',
    },
    {
      name: 'never-executed checks without a local-gate record',
      opts: {
        checksResponses: [FAILED_ROLLUP], headSha: NE_HEAD, checkRunsJson: BILLING_CHECK_RUNS,
        annotationsJson: BILLING_ANNOTATIONS, reviewJson: localGateReview({ labels: [], comments: [] }),
      },
      code: 3, gate: 'the never-executed check waiver', evidence: 'the checks never ran',
      next: `local-gate-head-sha: ${NE_HEAD}`,
    },
    {
      name: 'a blocking review verdict',
      opts: { reviewJson: { ...NO_VERDICT, comments: [{ authorAssociation: 'OWNER', body: `<!-- kookr-independent-review -->\nkookr-review-verdict: block\nreview-head-sha: ${REVIEWED_SHA}` }] } },
      env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (blocked-finding)', evidence: "the latest verdict is 'block'",
      next: 'fix the findings first after a block',
    },
    {
      name: 'a pass verdict bound to no head',
      opts: { reviewJson: { ...NO_VERDICT, comments: [{ authorAssociation: 'OWNER', body: '<!-- kookr-independent-review -->\nkookr-review-verdict: pass' }] } },
      env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (unbound-verdict)', evidence: 'names no review-head-sha',
      next: `get a fresh verdict bound to head ${REVIEWED_SHA}`,
    },
    {
      name: 'only the timeout label', opts: { reviewJson: { ...NO_VERDICT, labels: [{ name: 'review-skipped-timeout' }] } },
      env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (timeout-label)', evidence: 'telemetry and not a verdict',
      next: `get a fresh verdict bound to head ${REVIEWED_SHA}`,
    },
    {
      name: 'a refused REST merge on an old gh',
      opts: { modernGh: false, reviewJson: REVIEW_VIEW, mergeResponse: '{"merged":false,"message":"Head branch was modified"}' },
      env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 1, gate: `the merge call (REST, pinned to ${REVIEWED_SHA.slice(0, 12)})`, evidence: 'the head may have moved since the review',
      next: 'if the head moved, get a new review verdict', mergeCalled: true,
    },
    {
      name: 'a failed merge call', opts: { mergeExit: 1 },
      code: 1, gate: 'the merge call', evidence: 'gh pr merge 123 --squash failed', next: 'if the head moved, get a new review verdict',
    },
    {
      name: 'an unreadable pull request during the retarget', opts: { baseHeadReadExit: 1 }, config: INTEGRATION,
      code: 1, gate: 'the retarget step (integration branch staging)', evidence: 'gh pr view 123 failed, so its base branch is unknown',
      next: 'Never merge it with gh pr merge',
    },
    {
      name: 'an unreadable default branch during the retarget', opts: { defaultBranchReadExit: 1 }, config: INTEGRATION,
      code: 1, gate: 'the retarget step (integration branch staging)', evidence: 'gh repo view could not read the default branch',
      next: 'Never merge it with gh pr merge',
    },
    {
      name: 'unreadable review comments', opts: { reviewReadExit: 1 }, env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate', evidence: 'gh pr view 123 could not read the comments',
      next: 'check `gh auth status`',
    },
    {
      name: 'a block on this head followed by a pass on it',
      opts: {
        reviewJson: {
          ...NO_VERDICT,
          comments: [
            { authorAssociation: 'OWNER', createdAt: '2026-11-01T10:00:00Z', body: `<!-- kookr-independent-review -->\nkookr-review-verdict: block\nreview-head-sha: ${REVIEWED_SHA}` },
            { authorAssociation: 'OWNER', createdAt: '2026-11-01T11:00:00Z', body: `<!-- kookr-independent-review -->\nkookr-review-verdict: pass\nreview-head-sha: ${REVIEWED_SHA}` },
          ],
        },
      },
      env: { KOOKR_MERGE_REQUIRE_REVIEW: '1' },
      code: 4, gate: 'the independent-review gate (sticky-block)', evidence: "a 'block' on this same head or diff",
      next: `get a fresh verdict bound to head ${REVIEWED_SHA}`,
    },
    {
      name: 'unreadable checks', opts: { checksReadExit: 1 },
      code: 3, gate: 'the check wait', evidence: 'gh pr view 123 could not read the checks', next: 'check `gh auth status`',
    },
    {
      name: 'no checks and a merge state that never clears', opts: { checksResponses: [BLOCKED] },
      env: { KOOKR_MERGE_CHECK_TIMEOUT_SECONDS: '1' },
      code: 3, gate: 'the check wait (timeout)', evidence: 'no checks reported and mergeStateStatus=BLOCKED',
      next: 'gh pr view 123 --repo owner/repo --json mergeStateStatus,mergeable',
    },
    {
      name: 'an unreadable merge confirmation', opts: { verificationExit: 1 },
      code: 1, gate: 'the merge confirmation', evidence: 'could not read state/mergedAt after the merge call',
      next: 'gh pr view 123 --repo owner/repo --json state,mergedAt', mergeCalled: true,
    },
    {
      name: 'a merge GitHub does not confirm', opts: { verificationJson: '{"state":"OPEN","mergedAt":null}' },
      code: 1, gate: 'the merge confirmation', evidence: 'state=OPEN mergedAt=null', next: 'if the head moved, get a new review verdict',
      mergeCalled: true,
    },
  ];

  it.each(REFUSALS)('on $name, names the gate, its evidence and the exact next command', ({ opts, config, env, code, gate, evidence, next, mergeCalled }) => {
    const result = run(opts, { config, env });
    expect(result.status, result.stderr).toBe(code);
    expect(result.merged).toBe(mergeCalled === true);
    const lines = block(result.stderr, REFUSED);
    expect(lines, result.stderr).toHaveLength(4);
    expect(lines[1]).toBe(`  refused by: ${gate}`);
    expect(lines[2]).toContain(evidence);
    expect(lines[3]).toContain(next);
    if (!next.startsWith('nothing')) expect(lines[3]).toContain('kookr merge 123 --repo owner/repo');
    expect(result.stderr.split('kookr-merge: summary:').length).toBe(2);
    expect(result.stdout).not.toContain('kookr-merge: summary:');
  });

  it('still ends with a refusal block when a step fails unexpectedly', () => {
    const result = run({ stateJson: 'not json' });
    expect(result.status).not.toBe(0);
    const lines = block(result.stderr, REFUSED);
    expect(lines[1]).toMatch(/^ {2}refused by: an unexpected error \(exit \d+\)$/);
    expect(lines[3]).toContain('kookr merge 123 --repo owner/repo');
  });

  it('prints no block for a usage error or --help', () => {
    const repo = makeCheckout();
    for (const args of [['--bogus'], ['--help'], []]) {
      const r = spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', cwd: repo, env: gitExecEnv() });
      expect(`${r.stdout}${r.stderr}`).not.toContain('kookr-merge: summary:');
    }
  });
});

describe('post-merge local base branch sync', () => {
  /**
   * Build a main checkout + linked feature worktree backed by a local bare
   * origin, then push a new commit onto origin/main from a separate clone
   * (modeling the squash-merge GitHub just landed) while `mainRepo` stays at
   * the older commit.
   */
  function makeWorktreePair(config?: object): {
    mainRepo: string;
    featureWt: string;
    oldSha: string;
    newSha: string;
    bare: string;
  } {
    const mainRepo = makeCheckout(config);
    const root = join(mainRepo, '..');
    const bare = join(root, 'origin.git');
    const oldSha = git(mainRepo, 'rev-parse', 'HEAD');

    const featureWt = join(root, 'wt-feature');
    git(mainRepo, 'worktree', 'add', '-q', '-b', 'feat/work', featureWt, 'main');

    // Advance origin/main without touching mainRepo or featureWt.
    const pusher = join(root, 'pusher');
    git(root, 'clone', '-q', bare, pusher);
    const newSha = commitFile(pusher, 'landed.txt', 'merged from PR\n');
    git(pusher, 'push', '-q', 'origin', 'main');

    return { mainRepo, featureWt, oldSha, newSha, bare };
  }

  it('fast-forwards a clean main checkout when merging from a linked worktree', () => {
    const { mainRepo, featureWt, newSha } = makeWorktreePair();
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(newSha);
      expect(readFileSync(join(mainRepo, 'landed.txt'), 'utf8')).toBe('merged from PR\n');
      expect(result.stdout).toContain(`updated main in ${realpathSync(mainRepo)} to ${newSha.slice(0, 12)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a dirty main checkout untouched with a warning and still exits 0', () => {
    const { mainRepo, featureWt, oldSha } = makeWorktreePair();
    writeFileSync(join(mainRepo, 'base.txt'), 'dirty local edit\n');
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(readFileSync(join(mainRepo, 'base.txt'), 'utf8')).toBe('dirty local edit\n');
      expect(result.stderr).toContain('has uncommitted changes; left untouched');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never touches a worktree marked with .kookr-protected', () => {
    const { mainRepo, featureWt, oldSha } = makeWorktreePair();
    writeFileSync(join(mainRepo, '.kookr-protected'), 'prod\n');
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(result.stderr).toContain('is protected (.kookr-protected); left untouched');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a diverged main checkout untouched with a warning and still exits 0', () => {
    const { mainRepo, featureWt } = makeWorktreePair();
    const localSha = commitFile(mainRepo, 'local-only.txt', 'unpushed\n');
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(localSha);
      expect(result.stderr).toContain('could not fast-forward main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('leaves a colliding untracked file in main untouched with a warning and exits 0', () => {
    const { mainRepo, featureWt, oldSha } = makeWorktreePair();
    writeFileSync(join(mainRepo, 'landed.txt'), 'local untracked scratch\n');
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(readFileSync(join(mainRepo, 'landed.txt'), 'utf8')).toBe('local untracked scratch\n');
      expect(result.stderr).toContain('could not fast-forward main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fast-forwards refs/heads/main when no worktree has main checked out', () => {
    const { mainRepo, featureWt, newSha } = makeWorktreePair();
    git(mainRepo, 'checkout', '-q', '-b', 'other-branch');
    const otherSha = git(mainRepo, 'rev-parse', 'HEAD');
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'refs/heads/main')).toBe(newSha);
      // The checkout parked on other-branch stays undisturbed.
      expect(git(mainRepo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('other-branch');
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(otherSha);
      expect(result.stdout).toContain(`fast-forwarded local branch main to ${newSha.slice(0, 12)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not touch local main when merging a different repository via --repo', () => {
    const { mainRepo, featureWt, oldSha } = makeWorktreePair();
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'someone/else'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not touch local main when the PR merged into an integration branch', () => {
    const { mainRepo, featureWt, oldSha } = makeWorktreePair(INTEGRATION);
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps exit 0 with a warning when fetching origin fails', () => {
    const { mainRepo, featureWt, oldSha, bare } = makeWorktreePair();
    rmSync(bare, { recursive: true, force: true });
    const dir = makeStubDir({ checksResponses: [CLEAN], modernGh: true, headRef: 'feat/work', baseRef: 'main' });
    try {
      const result = runMerge(dir, {}, ['123', '--repo', 'owner/repo'], featureWt);
      expect(result.status, result.stderr).toBe(0);
      expect(result.merged).toBe(true);
      expect(git(mainRepo, 'rev-parse', 'HEAD')).toBe(oldSha);
      expect(result.stderr).toContain('could not fetch origin/main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('advisory CI checks (continue-on-error and non-required)', () => {
  const ADV_HEAD = '2a2b2c2d2e2f202122232425262728292a2b2c2d';
  const advReview = {
    commits: [{ oid: ADV_HEAD }],
    labels: [],
    comments: [],
  };
  const actionsApp = { id: 15368, slug: 'github-actions' };
  const makeCheckRun = (id: number, name: string, runId: number, conclusion: string) => ({
    id,
    name,
    app: actionsApp,
    check_suite: { id: 800 + runId },
    details_url: `https://github.com/owner/repo/actions/runs/${runId}/job/${id}`,
    status: 'completed',
    conclusion,
    started_at: '2026-12-13T10:00:00Z',
    completed_at: '2026-12-13T10:02:00Z',
    output: { annotations_count: 0 },
  });
  const ADVISORY_ROLLUP =
    '{"statusCheckRollup":[{"name":"unittest","status":"COMPLETED","conclusion":"SUCCESS"},{"name":"determinism","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}';

  it('merges via --watch without local-verified when only a continue-on-error job failed, and reports it', () => {
    const dir = makeStubDir({
      checksResponses: [ADVISORY_ROLLUP],
      watchExit: 1,
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 2,
        check_runs: [
          makeCheckRun(101, 'unittest', 10, 'success'),
          makeCheckRun(102, 'determinism', 10, 'failure'),
        ],
      }),
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'success', run_attempt: 1 }),
      },
    });
    try {
      const { status, stdout, stderr, merged } = runMerge(dir, { GH_HAS_WATCH: '1' }, ['123', '--repo', 'owner/repo']);
      expect(status, stderr).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('only advisory check(s) failed (determinism (continue-on-error))');
      expect(stderr).toContain('determinism: advisory-failed (continue-on-error)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges via the poll loop when only a continue-on-error job failed, and reports it', () => {
    const dir = makeStubDir({
      checksResponses: [ADVISORY_ROLLUP],
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 2,
        check_runs: [
          makeCheckRun(101, 'unittest', 10, 'success'),
          makeCheckRun(102, 'determinism', 10, 'failure'),
        ],
      }),
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'success', run_attempt: 1 }),
      },
    });
    try {
      const { status, stdout, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status, stderr).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('only advisory check(s) failed (determinism (continue-on-error))');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('waits on the poll loop when a failing job belongs to an in-progress workflow run, then merges once the workflow concludes success', () => {
    const POLL1_ROLLUP =
      '{"statusCheckRollup":[{"name":"unittest","status":"IN_PROGRESS","conclusion":""},{"name":"determinism","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"UNKNOWN"}';
    // Classifier reads check-runs twice per poll (first + verify pass), so
    // poll 1 consumes sequence entries 1 & 2 (in_progress) and poll 2 consumes
    // entries 3 & 4 (completed/success).
    const dir = makeStubDir({
      checksResponses: [POLL1_ROLLUP, POLL1_ROLLUP, ADVISORY_ROLLUP],
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 2,
        check_runs: [
          makeCheckRun(101, 'unittest', 10, 'success'),
          makeCheckRun(102, 'determinism', 10, 'failure'),
        ],
      }),
      workflowRunSequence: {
        '10': [
          JSON.stringify({ id: 10, check_suite_id: 810, status: 'in_progress', conclusion: null, run_attempt: 1 }),
          JSON.stringify({ id: 10, check_suite_id: 810, status: 'in_progress', conclusion: null, run_attempt: 1 }),
          JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'success', run_attempt: 1 }),
          JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'success', run_attempt: 1 }),
        ],
      },
    });
    try {
      const { status, stdout, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status, stderr).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('only advisory check(s) failed (determinism (continue-on-error))');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merges when a non-required check failed and branch protection configures required_status_checks', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"unittest","status":"COMPLETED","conclusion":"SUCCESS"},{"name":"experimental-probe","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}',
      ],
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 2,
        check_runs: [
          makeCheckRun(101, 'unittest', 10, 'success'),
          makeCheckRun(102, 'experimental-probe', 11, 'failure'),
        ],
      }),
      workflowRuns: {
        '11': JSON.stringify({ id: 11, check_suite_id: 811, status: 'completed', conclusion: 'failure', run_attempt: 1 }),
      },
      requiredStatusChecksJson: JSON.stringify({ checks: [{ context: 'unittest' }] }),
    });
    try {
      const { status, stdout, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status, stderr).toBe(0);
      expect(merged).toBe(true);
      expect(stdout).toContain('only advisory check(s) failed (experimental-probe (not-required))');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still refuses with exit 3 when a gating check ran and failed (workflow run concluded failure)', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"unittest","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}',
      ],
      headSha: ADV_HEAD,
      reviewJson: localGateReview({ commits: [{ oid: ADV_HEAD }], comments: [localGateComment(ADV_HEAD)] }),
      checkRunsJson: JSON.stringify({
        total_count: 1,
        check_runs: [makeCheckRun(101, 'unittest', 10, 'failure')],
      }),
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'failure', run_attempt: 1 }),
      },
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('EXECUTED-RED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still refuses when a required check fails even if continue-on-error let its workflow succeed', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"macos","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}',
      ],
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 1,
        check_runs: [makeCheckRun(102, 'macos', 10, 'failure')],
      }),
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'success', run_attempt: 1 }),
      },
      requiredStatusChecksJson: JSON.stringify({ checks: [{ context: 'macos' }] }),
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('EXECUTED-RED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still refuses when both a gating check and an advisory check fail', () => {
    const dir = makeStubDir({
      checksResponses: [
        '{"statusCheckRollup":[{"name":"unittest","status":"COMPLETED","conclusion":"FAILURE"},{"name":"determinism","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}',
      ],
      headSha: ADV_HEAD,
      reviewJson: advReview,
      checkRunsJson: JSON.stringify({
        total_count: 2,
        check_runs: [
          makeCheckRun(101, 'unittest', 10, 'failure'),
          makeCheckRun(102, 'determinism', 11, 'failure'),
        ],
      }),
      workflowRuns: {
        '10': JSON.stringify({ id: 10, check_suite_id: 810, status: 'completed', conclusion: 'failure', run_attempt: 1 }),
        '11': JSON.stringify({ id: 11, check_suite_id: 811, status: 'completed', conclusion: 'success', run_attempt: 1 }),
      },
    });
    try {
      const { status, stderr, merged } = runMerge(dir, {}, ['123', '--repo', 'owner/repo']);
      expect(status).toBe(3);
      expect(merged).toBe(false);
      expect(stderr).toContain('EXECUTED-RED');
      expect(stderr).toContain('determinism: advisory-failed (continue-on-error)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
