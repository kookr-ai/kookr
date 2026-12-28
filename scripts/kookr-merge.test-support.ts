// Shared by the scripts/kookr-merge*.test.ts files: the stubbed `gh`, the
// runner and the fixtures. Every test runs the real script, and tests in one
// file run one after the other, so they are split over several files: as a
// single file they kept one worker busy for over 8 minutes of a full run.
// Importing this file registers the afterEach/afterAll that clean up the
// scratch checkouts it creates.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach } from 'vitest';
import { gitExecEnv } from '../src/core/git-helpers.js';

export const SCRIPT = join(process.cwd(), 'scripts/kookr-merge.sh');

/**
 * Write a fake `gh` onto PATH. It dispatches on the `--json` field list and
 * serves check responses from a numbered sequence so a test can model a merge
 * state that changes across polls. A merge marker file records whether the
 * script reached `gh pr merge`.
 */
export function makeStubDir(opts: {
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

export function runMerge(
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
  const leaseDir = mkdtempSync(join(tmpdir(), 'kookr-merge-lease-'));
  scratchDirs.push(leaseDir);
  const result = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    cwd: runCwd,
    env: {
      ...baseEnv,
      KOOKR_HEAVY_JOB_LEASE_DIR: leaseDir,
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

export const CLEAN = '{"statusCheckRollup":[],"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE"}';
export const BLOCKED = '{"statusCheckRollup":[],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}';

export const CONFLICTING =
  '{"statusCheckRollup":[],"mergeStateStatus":"DIRTY","mergeable":"CONFLICTING"}';
export const UNKNOWN = '{"statusCheckRollup":[],"mergeStateStatus":"UNKNOWN","mergeable":"UNKNOWN"}';
export const PENDING_CONFLICTING =
  '{"statusCheckRollup":[{"name":"ci","status":"IN_PROGRESS","conclusion":""}],"mergeStateStatus":"DIRTY","mergeable":"CONFLICTING"}';

export const REVIEWED_SHA = '156a44e29b7fa89495134fee4b35e6c60603d169';
export const REVIEW_VIEW = {
  commits: [{ oid: 'older-commit' }, { oid: REVIEWED_SHA }],
  labels: [],
  comments: [{
    authorAssociation: 'OWNER',
    body: `<!-- kookr-independent-review -->\nkookr-review-verdict: pass\nreview-head-sha: ${REVIEWED_SHA}`,
  }],
};
export const BRANCH_MODES = [
  { name: 'default deletion', args: [] as string[], preserve: false },
  { name: 'explicit deletion', args: ['--delete-branch'], preserve: false },
  { name: 'preservation', args: ['--preserve-branch'], preserve: true },
];

// --- never-executed check waiver (#3396) fixtures ---
export const NE_HEAD = '1f1b1b9817a03767d52e32d95456e6d1f36e1ecc';
// A rollup that LOOKS failed: a never-executed billing block still reports each
// job's conclusion as FAILURE, so watch_checks must consult the classifier
// rather than exit 3 on the rollup alone.
export const FAILED_ROLLUP =
  '{"statusCheckRollup":[{"name":"unittest","status":"COMPLETED","conclusion":"FAILURE"}],"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE"}';
// A billing/quota block: the job "failed" in ~5s carrying the spending-limit
// annotation — the classifier returns never-executed (exit 10).
export const BILLING_CHECK_RUNS =
  '{"check_runs":[{"id":111,"name":"unittest","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:00:05Z","output":{"annotations_count":1}}]}';
export const BILLING_ANNOTATIONS =
  '[{"message":"The job was not started because recent account payments have failed or your spending limit needs to be increased."}]';
// A real unittest failure: the job ran for minutes and failed on the code, with
// a non-billing annotation — the classifier returns executed-red (exit 20).
export const REAL_FAILURE_CHECK_RUNS =
  '{"check_runs":[{"id":222,"name":"unittest","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:03:00Z","output":{"annotations_count":1}}]}';
export const REAL_FAILURE_ANNOTATIONS =
  '[{"message":"2 tests failed: AssertionError in scripts/foo.test.ts"}]';

// A never-executed run via the `started_at: null` signal (GitHub refused to
// dispatch) — no annotation fetch needed, so a full page of them is cheap.
export function noStartRun(id: number): string {
  return `{"id":${id},"name":"check-${id}","status":"completed","conclusion":"failure","started_at":null,"completed_at":"2026-09-30T00:00:03Z","output":{"annotations_count":0}}`;
}
// A full first page (100 runs) forces the classifier to fetch page 2. total_count
// of 101 means the set is complete only once page 2's single run is included.
export const FULL_PAGE1_NEVER_EXECUTED = `{"total_count":101,"check_runs":[${Array.from(
  { length: 100 },
  (_, i) => noStartRun(i + 1),
).join(',')}]}`;
export const PAGE2_REAL_RED =
  '{"total_count":101,"check_runs":[{"id":999,"name":"integration","status":"completed","conclusion":"failure","started_at":"2026-09-30T00:00:00Z","completed_at":"2026-09-30T00:03:00Z","output":{"annotations_count":0}}]}';

export function localGateComment(sha: string) {
  return { authorAssociation: 'OWNER', body: `<!-- kookr-local-gate -->\npnpm verify: pass (3537 tests)\nlocal-gate-head-sha: ${sha}` };
}
export function independentPassComment(sha: string) {
  return { authorAssociation: 'OWNER', body: `<!-- kookr-independent-review -->\nkookr-review-verdict: pass\nreview-head-sha: ${sha}` };
}
export function localGateReview(overrides: {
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

// --- API head-branch deletion, closing-issue report, `kookr merge` (#3641) ---

export const KOOKR_BIN = join(process.cwd(), 'bin/kookr.js');

export function closingRefs(...refs: Array<[string, string, number]>): string {
  return JSON.stringify({
    closingIssuesReferences: refs.map(([owner, name, number]) => ({
      number,
      url: `https://github.com/${owner}/${name}/issues/${number}`,
      repository: { name, owner: { login: owner } },
    })),
  });
}

// --- Integration branch, diff-bound verdicts, closing issues (#3788) ---------

export const scratchDirs: string[] = [];
afterEach(() => {
  for (const d of scratchDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** One config-less checkout shared by every runMerge call that names none. */
let sharedCheckoutRoot: string | undefined;
let sharedCheckout: string | undefined;
export function defaultCheckout(): string {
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

export function git(cwd: string, ...args: string[]): string {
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

export function commitFile(repo: string, name: string, body: string): string {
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
export function makeCheckout(config?: object): string {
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

export const INTEGRATION = { integrationBranch: 'staging', prePushGate: 'fast' };
