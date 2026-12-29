#!/usr/bin/env bash
# kookr-merge — wait for a PR's checks then squash-merge, deleting the branch by default.
#
# Drop-in substitute for `gh pr merge <PR> --auto --squash --delete-branch` on
# repos where GitHub auto-merge is unavailable (private repos on the Free plan
# without branch protection — see issue #29).
#
# Before merging, an independent-review gate (issue #1717) refuses to merge
# unless the PR carries a fresh-context reviewer verdict of `pass` explicitly
# bound to the exact current head. The `review-skipped-timeout` label is
# telemetry only and never authorizes a merge. This makes zero-review
# autonomous merges unreachable. The gate literals below are kept in
# sync with src/core/independent-review.ts by a contract test. Set
# KOOKR_MERGE_REQUIRE_REVIEW=0 to disable the gate (manual merges, OSS repos).
#
# Paired delivery (a change reviewed in two repositories) can still need both
# source branches after the first merge, for audit, replay, or the second
# repository's merge. Pass --preserve-branch to skip source-branch deletion.
# Preservation does not skip review, exact-head pinning, required checks,
# mergeability, or the post-merge confirmation (CLI: state=MERGED or a
# non-null mergedAt; REST: .merged == true). The caller remains responsible
# for deleting the preserved branch later.
#
# Advisory CI checks — a check positively verified as advisory (a GitHub
# Actions job with `continue-on-error: true` whose workflow run attempt
# concluded `success`, or a check not listed when branch protection / rulesets
# configure `required_status_checks`) is reported and does not block the merge.
# Every gating failure (`executed-red`) still blocks, even when `local-verified`
# is present.
#
# When GitHub Actions never executed the checks — an external billing/quota/
# spending-limit block that "completes" every job as failure in seconds without
# running the code, not a code failure — the merge may still proceed, but ONLY
# when the operator recorded the local verification gate on the PR: the
# `local-verified` label AND a comment carrying the local-gate marker with a
# `local-gate-head-sha:` line equal to the current head. That head binding makes
# the waiver specific to the reviewed code, exactly like the independent-review
# gate above; a check that RAN and failed is never waived (issue #3396). The
# never-executed vs executed-red distinction is made by the same reusable
# classifier the delivery playbooks call (scripts/check-verification.mjs).
#
# The source branch is deleted through the REST API after GitHub confirms the
# merge, never with `gh pr merge --delete-branch` (issue #3641). That flag also
# switches the local checkout to the base branch and deletes the local branch;
# from a linked worktree whose base branch is checked out elsewhere that local
# step fails AFTER the remote merge, so the wrapper used to exit 1 on a merged
# PR. Nothing after the confirmed merge can change the exit code: a failed
# branch delete or closing-issue lookup is a warning, not a failure.
#
# After the merge, any issue the PR declares as closing (closingIssuesReferences)
# that is still open is reported, so a missed auto-close is seen, not assumed.
# When the PR merged directly into its base branch (not an integration branch)
# and the current checkout belongs to the same repository, the wrapper also
# fetches `origin/<base>` and fast-forwards the local `<base>` checkout (or
# local branch ref when no worktree has `<base>` checked out) if it is clean
# and not marked `.kookr-protected`. Dirty, diverged, or protected checkouts
# are left untouched with a warning, and sync failures never change the exit
# code.
#
# Integration branch (issue #3788): when the current checkout's repository
# configures one (.kookr/delivery-gate.json, read by scripts/lib/delivery-gate.sh)
# a PR aimed at the default branch is retargeted to it before anything else, and
# a PR merged there reports its closing issues as staying open until the
# integration train promotes the change. Inert without the config.
#
# The plugin version (plugin/.claude-plugin/plugin.json) is not bumped here
# (issue #3793). The integration train commits one bump on the integration
# branch before it verifies and promotes plugin changes. A bump on the pull
# request at merge time would move the reviewed head and add plugin.json to the
# reviewed files, and a second pull request bumping the same line would
# conflict. See docs/reference/integration-train.md.
#
# A verdict may also carry `review-patch-id:` (scripts/review-patch-id.sh), the
# id of the exact file versions the PR changes. The gate then accepts a pass whose
# head SHA moved as long as the PR's current id still equals it. A rebase keeps the
# id only when the new base did not touch the files the PR changes; otherwise the
# reviewer must re-review. Exception: docs/reference/environment-variables.md,
# api.md and cli.md are bound by the PR's own changed lines, so a base that only
# added other rows there keeps the id (see the header of scripts/review-patch-id.sh).
#
# Every run that reaches GitHub ends with a `kookr-merge: summary:` block
# (issue #3913): on success, what merged where, why, and what the integration
# train does next; on a refusal, the gate, its evidence and the next command.
#
# Also reachable from any repository as `kookr merge <PR> [--repo OWNER/NAME]`.
#
# Usage: kookr-merge <pr-number> [--repo OWNER/NAME] [--preserve-branch | --delete-branch]
set -euo pipefail

# Absolute directory of this script, so the reusable check classifier resolves
# whether kookr-merge is invoked by path, via `pnpm merge`, or from another CWD.
KOOKR_MERGE_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/repo-slug.sh
source "$KOOKR_MERGE_DIR/lib/repo-slug.sh"

# --- independent-review gate literals (keep in sync with src/core/independent-review.ts) ---
KOOKR_REVIEW_MARKER='<!-- kookr-independent-review -->'
KOOKR_REVIEW_TIMEOUT_LABEL='review-skipped-timeout'
KOOKR_REVIEW_HEAD_SHA_PREFIX='review-head-sha:'
KOOKR_REVIEW_PATCH_ID_PREFIX='review-patch-id:'
KOOKR_REVIEW_LANE_PREFIX='review-lane:'
KOOKR_REVIEW_LANE_FALLBACK_PREFIX='review-lane-fallback:'
KOOKR_IMPLEMENTER_AGENT_PREFIX='kookr-implementer-agent:'

# Integration-branch configuration reader (issue #3788); absent => behave as before.
if [[ -f "$KOOKR_MERGE_DIR/lib/delivery-gate.sh" ]]; then
  # shellcheck source=lib/delivery-gate.sh
  source "$KOOKR_MERGE_DIR/lib/delivery-gate.sh"
fi

# Host-wide heavy-job lease helper (issue #4617); absent => behave as before.
# Held only around local git/patch-id work, never during the long network poll
# in watch_checks or the remote merge API call.
if [[ -f "$KOOKR_MERGE_DIR/heavy-job-lease.sh" ]]; then
  # shellcheck source=heavy-job-lease.sh
  source "$KOOKR_MERGE_DIR/heavy-job-lease.sh"
fi

# --- local-gate literals (never-executed CI waiver, issue #3396) ---
# A never-executed (billing/quota) block is waived only by the local-verified
# label plus a comment with this marker AND a `local-gate-head-sha:` line equal
# to the current head. Keep the marker and head-sha line format in sync with the
# operator-facing contract in plugin/playbooks/parallel-issue-batch.md and
# plugin/playbooks/implement-github-issue.md. Override the classifier for tests.
KOOKR_LOCAL_GATE_MARKER='<!-- kookr-local-gate -->'
KOOKR_LOCAL_VERIFIED_LABEL='local-verified'
KOOKR_MERGE_CLASSIFIER="${KOOKR_MERGE_CLASSIFIER:-$KOOKR_MERGE_DIR/check-verification.mjs}"

PR=""
REPO_ARG=()
REPO_SLUG=""
BRANCH_MODE=""

print_usage() {
  cat <<'EOF'
Usage: kookr-merge <pr-number> [--repo OWNER/NAME] [--preserve-branch | --delete-branch]

Watches the PR's checks via `gh pr checks --watch` and squash-merges once they
pass. By default the source branch is deleted through the GitHub API after the
merge is confirmed (never with `gh pr merge --delete-branch`, whose local
cleanup fails in a linked worktree). When merging directly into the base branch
from a matching local checkout, `origin/<base>` is fetched and the local base
checkout (or branch ref) is fast-forwarded if clean and unprotected. Afterwards,
any issue the PR declares as closing that is still open is reported. When the
repository configures an integration branch, a PR aimed at the default branch is
retargeted to it first.
Aborts before merging if the PR is closed, a draft, has changes requested,
conflicts with its base branch, or any check fails.

Use --preserve-branch for paired delivery: a change reviewed in two
repositories, where both source branches are still needed for audit, replay,
or the coordinated merge in the second repository. Preservation skips only
wrapper-owned branch deletion. The caller must delete the preserved branch
once that later work is done.

A drop-in substitute for:
  gh pr merge <pr-number> --auto --squash --delete-branch

Options:
  --repo OWNER/NAME   Target repo (defaults to the current git remote).
  --preserve-branch   Keep the source branch after merge; caller cleans up later.
  --delete-branch     Delete the source branch after merge (the default).
  -h, --help          Show this help.

Exit codes:
  0  merged successfully (a failed branch delete or a still-open closing issue
     is reported on stderr but does not change the exit code)
  1  pre-flight failed (state/draft/review) or merge command failed
  2  bad usage
  3  one or more checks RAN and failed, the PR conflicts with its base branch
     (rebase on origin/<base>, push, run again), or never-executed checks
     lacked the recorded local gate (local-verified label + a
     local-gate-head-sha comment bound to the current head)
  4  blocked by the independent-review gate (no pass verdict / confirmed finding)
EOF
}

# checkout_matches_repo — true when the PR belongs to the repository of the
# current checkout. Without --repo, gh resolves the PR from this checkout, so it
# does. With --repo, compare it with origin's slug; unknown means no.
checkout_matches_repo() {
  [[ -n "$REPO_SLUG" ]] || return 0
  local want have
  want="$(repo_slug_of_url "$REPO_SLUG")"
  have="$(repo_slug_of_url "$(git config --get remote.origin.url 2>/dev/null || true)")"
  [[ -n "$want" && -n "$have" && "$want" == "$have" ]]
}

# --- summary block (issue #3913) ---
# Every run that reaches GitHub ends with a short block that says, in plain
# words, what happened, why, and what comes next: on success the merge commit
# and what the integration train does with it; on a refusal the gate that
# refused, the evidence it used, and the exact command to run next. Usage
# errors (exit 2) and --help print no block.
SUMMARY_PRINTED=0
MERGED_SHA=""
CLOSING_NUMS=""
RETARGETED_FROM=""
INTEGRATION_BRANCH=""
CHECKS_GATE=""
CHECKS_EVIDENCE=""
CHECKS_NEXT=""

# rerun_command — the exact command that runs this merge again.
rerun_command() {
  printf 'kookr merge %s%s' "$PR" "${REPO_SLUG:+ --repo $REPO_SLUG}"
}

# refuse <exit-code> <gate> <evidence> <next> — print the refusal block on
# stderr and exit with the given code.
refuse() {
  SUMMARY_PRINTED=1
  {
    echo "kookr-merge: summary: PR #$PR was NOT merged"
    echo "  refused by: $2"
    echo "  evidence:   $3"
    echo "  next:       $4"
  } >&2
  exit "$1"
}

# summary_merged — the success block, printed once the merge is confirmed.
summary_merged() {
  SUMMARY_PRINTED=1
  local as="as ${MERGED_SHA:0:12}"
  [[ -n "$MERGED_SHA" ]] || as="(GitHub did not report the merge commit)"
  echo "kookr-merge: summary: PR #$PR merged"
  if [[ -n "$MERGE_INTO_INTEGRATION" ]]; then
    local from="" issues="the linked issues close"
    [[ -z "$RETARGETED_FROM" ]] || from=" (retargeted from $RETARGETED_FROM)"
    [[ -z "$CLOSING_NUMS" ]] || issues="issue(s) $CLOSING_NUMS close"
    echo "  what:  squash-merged into $INTEGRATION_BRANCH $as$from."
    echo "  why:   this repository runs the full test suite once on $INTEGRATION_BRANCH, for all merged pull requests together, instead of on each pull request."
    echo "  next:  the integration train verifies $INTEGRATION_BRANCH and moves $MERGE_INTO_INTEGRATION to it, usually within about 15 minutes; $issues then. If the suite fails, the train reverts this commit, reopens the issue(s) and starts a fix task. Either way it comments on this pull request. Your task is done: do not wait for $MERGE_INTO_INTEGRATION."
  else
    echo "  what:  squash-merged $as."
    echo "  why:   the review verdict and the checks passed."
    echo "  next:  nothing; GitHub closes the linked issues (any that stayed open is listed above)."
  fi
}

# summary_on_exit — EXIT trap: a run that stopped on an unexpected error (a gh
# or jq call that failed under set -e) still ends with a refusal block. It is
# installed only after the arguments are parsed, so usage errors print none.
summary_on_exit() {
  local rc=$?
  if declare -F heavy_job_lease_release >/dev/null; then
    heavy_job_lease_release || true
  fi
  if (( rc != 0 )) && [[ "$SUMMARY_PRINTED" == "0" ]]; then
    {
      echo "kookr-merge: summary: PR #$PR was NOT merged"
      echo "  refused by: an unexpected error (exit $rc)"
      echo "  evidence:   the error printed above"
      echo "  next:       fix that cause, then run: $(rerun_command)"
    } >&2
  fi
}

# MERGE_INTO_INTEGRATION — set to the default branch name when this PR's base is
# the configured integration branch (after any retarget), else empty.
MERGE_INTO_INTEGRATION=""

# retarget_to_integration_branch — when the current checkout's repository
# configures an integration branch and the PR is aimed at the default branch,
# retarget it (gh pr edit --base) before the review gate and the mergeability
# wait. Stacked PRs (any other base) and the integration branch's own promotion
# PR (head == integration) are left alone. Never merge into the default branch
# when an integration branch is configured: a failed edit is fatal.
retarget_to_integration_branch() {
  declare -F delivery_gate_integration_branch >/dev/null || return 0
  local integration=""
  integration="$(delivery_gate_integration_branch 2>/dev/null || true)"
  [[ -n "$integration" ]] || return 0
  checkout_matches_repo || return 0

  local pr_json base head default
  INTEGRATION_BRANCH="$integration"
  local retry_next="check \`gh auth status\` and that PR #$PR exists, then run: $(rerun_command). Never merge it with gh pr merge: that would skip $integration."
  if ! pr_json="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json baseRefName,headRefName)"; then
    echo "kookr-merge: an integration branch ($integration) is configured but PR #$PR could not be read; refusing to merge" >&2
    refuse 1 "the retarget step (integration branch $integration)" "gh pr view $PR failed, so its base branch is unknown" "$retry_next"
  fi
  base="$(printf '%s' "$pr_json" | jq -r '.baseRefName // ""')"
  head="$(printf '%s' "$pr_json" | jq -r '.headRefName // ""')"
  if ! default="$(gh repo view ${REPO_SLUG:+"$REPO_SLUG"} --json defaultBranchRef --jq .defaultBranchRef.name)" || [[ -z "$default" ]]; then
    echo "kookr-merge: an integration branch ($integration) is configured but the default branch could not be read; refusing to merge" >&2
    refuse 1 "the retarget step (integration branch $integration)" "gh repo view could not read the default branch" "$retry_next"
  fi

  if [[ "$base" == "$integration" ]]; then
    MERGE_INTO_INTEGRATION="$default"
    return 0
  fi
  [[ "$base" == "$default" && "$head" != "$integration" ]] || return 0

  if ! gh pr edit "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --base "$integration"; then
    echo "kookr-merge: could not retarget PR #$PR from $default to $integration; refusing to merge into $default while an integration branch is configured" >&2
    refuse 1 "the retarget step (integration branch $integration)" "gh pr edit $PR --base $integration failed (error above); the pull request still targets $default" "$retry_next"
  fi
  echo "kookr-merge: retargeted PR #$PR from $default to $integration (integration branch configured in .kookr/delivery-gate.json)"
  MERGE_INTO_INTEGRATION="$default"
  RETARGETED_FROM="$default"
}

# normalize_review_lane — canonicalize review-lane aliases (`antigravity`, `agy-cli` -> `agy`; `claude-code` -> `claude`).
# Portable across bash 3.2 (macOS) and bash 5+ (Linux). Mirrors normalizeReviewLane in independent-review.ts.
normalize_review_lane() {
  local raw
  raw="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  case "$raw" in
    antigravity|agy-cli) printf 'agy' ;;
    claude-code) printf 'claude' ;;
    *) printf '%s' "$raw" ;;
  esac
}

# _extract_pr_implementer_agent_raw — read the last non-empty
# `kookr-implementer-agent:` line from the PR body JSON outside Markdown fenced
# code blocks (backtick/tilde, CommonMark length rules) and blockquotes (`>`).
_extract_pr_implementer_agent_raw() {
  local view_json="$1"
  printf '%s' "$view_json" | jq -r --arg prefix "$KOOKR_IMPLEMENTER_AGENT_PREFIX" '
    def strip: gsub("^\\s+|\\s+$"; "");
    (reduce ((.body // "") | split("\n"))[] as $raw (
      { fenceChar: "", fenceLen: 0, lines: [] };
      ($raw | rtrimstr("\r")) as $line
      | if .fenceChar != "" then
          if ($line | test("^ {0,3}" + .fenceChar + "{" + (.fenceLen | tostring) + ",}[ \t]*$")) then
            .fenceChar = "" | .fenceLen = 0
          else . end
        elif ($line | test("^ {0,3}(`{3,}[^`]*|~{3,}.*)$")) then
          ($line | capture("^ {0,3}(?<marker>`{3,}|~{3,})").marker) as $m
          | .fenceChar = $m[0:1] | .fenceLen = ($m | length)
        else
          ($line | strip) as $trimmed
          | if ($trimmed | startswith(">")) then .
            else .lines += [$trimmed]
            end
        end
    ) | .lines) as $lines
    | [ $lines[]
        | select(ascii_downcase | startswith($prefix))
        | .[($prefix | length):] | ascii_downcase | strip
        | select(length > 0)
      ] | last // ""
  '
}

# resolve_pr_implementer_agent <view_json> [author_association_override] — read
# the last non-empty unfenced, unquoted `kookr-implementer-agent:` line from the
# PR body JSON only when the PR author has write access (OWNER, MEMBER, or
# COLLABORATOR). Fails closed (empty string) when untrusted or absent (#4678).
resolve_pr_implementer_agent() {
  local view_json="$1"
  local assoc_override="${2:-}"
  local assoc
  assoc="$(printf '%s' "$view_json" | jq -r --arg override "$assoc_override" '
    (if $override != "" then $override else (.authorAssociation // .author_association // "") end) | ascii_upcase
  ')"
  case "$assoc" in
    OWNER|MEMBER|COLLABORATOR) ;;
    *) return 0 ;;
  esac
  _extract_pr_implementer_agent_raw "$view_json"
}

# resolve_required_review_lane [pr_implementer_agent] — decide whether this merge
# requires a specific cross-harness review-lane.
# Precedence:
#  1. Explicit KOOKR_MERGE_REQUIRED_REVIEW_LANE wins (`""`/`none`/`any`/`0`/`false` disables).
#  2. PR implementer agent type from `kookr-implementer-agent:` in the PR body (#4473),
#     so watchdog/parent-takeover merges running under Claude do not block non-Claude PRs
#     and non-Claude sessions cannot merge unreviewed Claude PRs.
#     - `claude-code`/`claude` -> `agy`
#     - `agy-cli`/`agy`/`antigravity` -> `claude`
#     - any other concrete agent (e.g. `codex-cli`, `grok-build`, `opencode`) -> empty (any lane)
#  3. Otherwise fall back to the merging session's KOOKR_TASK_ID + KOOKR_AGENT_TYPE:
#     - Claude Kookr tasks -> `agy`
#     - Antigravity Kookr tasks -> `claude`
#  4. Otherwise empty (any lane accepted).
resolve_required_review_lane() {
  local pr_agent="${1:-}"
  if [[ -n "${KOOKR_MERGE_REQUIRED_REVIEW_LANE+x}" ]]; then
    local explicit
    explicit="$(normalize_review_lane "$KOOKR_MERGE_REQUIRED_REVIEW_LANE")"
    case "$explicit" in
      ""|none|any|0|false) return 0 ;;
      *) printf '%s' "$explicit"; return 0 ;;
    esac
  fi
  if [[ -n "$pr_agent" ]]; then
    local norm_pr_agent
    norm_pr_agent="$(printf '%s' "$pr_agent" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    case "$norm_pr_agent" in
      claude-code|claude) printf 'agy'; return 0 ;;
      agy-cli|agy|antigravity) printf 'claude'; return 0 ;;
      *) return 0 ;;
    esac
  fi
  if [[ -n "${KOOKR_TASK_ID:-}" ]]; then
    local agent_type
    agent_type="$(printf '%s' "${KOOKR_AGENT_TYPE:-}" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    case "$agent_type" in
      claude-code|claude) printf 'agy'; return 0 ;;
      agy-cli|agy|antigravity) printf 'claude'; return 0 ;;
    esac
  fi
}

# require_review_verdict — enforce the independent merge-review gate (#1717).
# Allows the merge only when the latest reviewer verdict comment is `pass` for
# the current head SHA (and from the required lane when lane pinning applies,
# e.g. `agy` for Claude Kookr PRs). Only comments whose author has write access to the
# repository (authorAssociation OWNER, MEMBER or COLLABORATOR) count: anyone can
# comment on a public pull request, so any other verdict is ignored, pass or
# block alike. Timeout labels are telemetry only. Returns 0 to allow,
# 4 to block. Set KOOKR_MERGE_REQUIRE_REVIEW=0 to skip entirely for a human merge.
require_review_verdict() {
  local require="${KOOKR_MERGE_REQUIRE_REVIEW:-1}"
  if [[ "$require" == "0" || "$require" == "false" ]]; then
    echo "kookr-merge: independent-review gate disabled (KOOKR_MERGE_REQUIRE_REVIEW=$require)"
    return 0
  fi

  local view head_sha pr_implementer_agent="" decision current_pid="" required_lane=""
  # Prefer fields available across gh versions. `headRefOid` is missing on gh < ~2.14
  # (issue #1853); `commits` has been a valid `gh pr view --json` field much longer.
  # An empty head SHA is a hard block: exact-head binding is part of the safety
  # contract, not an optional enhancement.
  # Include `body` after `commits` so `kookr-implementer-agent:` is read in one call.
  if ! view="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json comments,labels,commits,body)"; then
    echo "kookr-merge: could not read PR comments/labels for the review gate" >&2
    refuse 4 "the independent-review gate" "gh pr view $PR could not read the comments, so no verdict could be checked" "check \`gh auth status\`, then run: $(rerun_command)"
  fi
  local raw_pr_implementer_agent="" pr_author_assoc=""
  raw_pr_implementer_agent="$(_extract_pr_implementer_agent_raw "$view")"
  if [[ -n "$raw_pr_implementer_agent" && -z "${KOOKR_MERGE_REQUIRED_REVIEW_LANE+x}" ]]; then
    pr_author_assoc="$(printf '%s' "$view" | jq -r '(.authorAssociation // .author_association // "") | ascii_upcase')"
    if [[ -z "$pr_author_assoc" ]]; then
      local pr_slug
      if [[ -n "$REPO_SLUG" ]]; then
        pr_slug="$(repo_slug_of_url "$REPO_SLUG")"
      else
        pr_slug="{owner}/{repo}"
      fi
      if [[ -n "$pr_slug" ]]; then
        pr_author_assoc="$(gh api "repos/${pr_slug}/pulls/${PR}" --jq '.author_association // ""' </dev/null 2>/dev/null || true)"
        pr_author_assoc="$(printf '%s' "$pr_author_assoc" | tr '[:lower:]' '[:upper:]' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
      fi
    fi
    pr_implementer_agent="$(resolve_pr_implementer_agent "$view" "$pr_author_assoc")"
    if [[ -z "$pr_implementer_agent" ]]; then
      echo "kookr-merge: ignored kookr-implementer-agent '$raw_pr_implementer_agent' from PR body because authorAssociation '${pr_author_assoc:-unknown}' is not OWNER, MEMBER, or COLLABORATOR" >&2
    fi
  fi
  required_lane="$(resolve_required_review_lane "$pr_implementer_agent")"
  if [[ -n "$pr_implementer_agent" && -z "${KOOKR_MERGE_REQUIRED_REVIEW_LANE+x}" ]]; then
    echo "kookr-merge: keying required review-lane (${required_lane:-any}) on PR implementer agent '$pr_implementer_agent'"
  fi
  head_sha="$(printf '%s' "$view" | jq -r '((.commits // []) | last | .oid // "") | ascii_downcase')"
  # Export the reviewed head so the final merge can pin to it (--match-head-commit),
  # closing the TOCTOU window where the head advances during the check-watch wait
  # and an unreviewed commit would otherwise merge. Older gh lacks that flag; the
  # merge step feature-probes and degrades gracefully (issue #1853). When a
  # patch-id match authorizes a moved head, the pin is this CURRENT head.
  REVIEW_HEAD_SHA="$head_sha"

  # shellcheck disable=SC2016  # jq program, not shell
  local program='
    def strip: gsub("^\\s+|\\s+$"; "");
    def norm_lane: ascii_downcase | strip | if . == "antigravity" or . == "agy-cli" then "agy" elif . == "claude-code" then "claude" else . end;
    def field($lines; $prefix):
      ( [ $lines[] | select(ascii_downcase | startswith($prefix))
          | ascii_downcase | ltrimstr($prefix) | strip | select(length > 0) ] | last // "" );
    def field_raw($lines; $prefix):
      ( [ $lines[] | select(ascii_downcase | startswith($prefix))
          | .[($prefix | length):] | strip | select(length > 0) ] | last // "" );
    def trusted: ((.authorAssociation // "") | ascii_upcase) as $a
      | (["OWNER","MEMBER","COLLABORATOR"] | index($a)) != null;
    def mentions_head($body; $head):
      if $head == "" then false
      else
        ($body | ascii_downcase | [ scan("[a-z0-9]+") ]) as $tokens
        | ($head | test("^[0-9a-f]{7,}$")) as $isHexHead
        | any($tokens[];
            . as $tok
            | ($tok == $head
               or ($isHexHead and ($tok | test("^[0-9a-f]{7,40}$")) and ($head | startswith($tok))))
          )
      end;
    def line_is_block:
      (ascii_downcase | test("^kookr-review-verdict:\\s*block\\b"))
      or test("^[#*>_\\s`-]*((independent|final|overall|merge|code|pr|agy(-cli)?)\\s+)*((review(er)?\\s+)?verdict|review(\\s+result)?|result)(\\s*\\([^)]*\\))?[\\s*_`]*[:\u2014\u2013-][\\s*_`]*\\b(block|fail|reject|changes[_\\s-]*requested)\\b"; "i")
      or test("^#{1,6}\\s+.*\\b(BLOCK|FAIL|CHANGES_REQUESTED)\\b")
      or test("^[*_`]*BLOCK[*_`]*(\\s*([:\u2014\u2013(-].*)?)?$");
    def line_is_pass:
      (ascii_downcase | test("^kookr-review-verdict:\\s*pass\\b"))
      or test("^[#*>_\\s`-]*((independent|final|overall|merge|code|pr|agy(-cli)?)\\s+)*((review(er)?\\s+)?verdict|review(\\s+result)?|result)(\\s*\\([^)]*\\))?[\\s*_`]*[:\u2014\u2013-][\\s*_`]*\\bpass\\b"; "i")
      or test("^#{1,6}\\s+.*\\bPASS\\b")
      or test("^[*_`]*PASS[*_`]*(\\s*([:\u2014\u2013(-].*)?)?$");
    def comment_ref:
      ( (.body // "") | split("\n") | map(strip | gsub("[\r\t]+"; " ")) | map(select(length > 0)) | first // "" ) as $firstLine
      | ( if ($firstLine | length) > 72 then ($firstLine[0:69] + "...") else $firstLine end ) as $snippet
      | ( .url // "" ) as $url
      | ( .id // "" ) as $id
      | ( .createdAt // "" ) as $ts
      | ( .author.login // "" ) as $login
      | if $url != "" then
          $url + (if $ts != "" then " (" + $ts + ")" else "" end)
        elif $id != "" then
          "comment " + $id + (if $ts != "" then " (" + $ts + ")" else "" end)
        elif $ts != "" then
          "comment at " + $ts + (if $login != "" then " by @" + $login else "" end) + (if $snippet != "" then ": \"" + $snippet + "\"" else "" end)
        else
          "comment" + (if $login != "" then " by @" + $login else "" end) + (if $snippet != "" then " \"" + $snippet + "\"" else "" end)
        end;
    def unmarked_pass_ref:
      [ (.comments // [])[]
        | select(trusted)
        | select((.isMinimized // false) | not)
        | (.body // "") as $body
        | select(($body | contains($localGateMarker)) | not)
        | select(mentions_head($body; $head))
        | ($body | split("\n") | map(strip)) as $lines
        | (any($lines[]; line_is_block)) as $isBlock
        | (any($lines[]; line_is_pass)) as $isPass
        | select($isBlock or $isPass)
        | { ts: (.createdAt // ""), isBlock: $isBlock, isPass: $isPass, ref: comment_ref } ] as $cands
      | if any($cands[]; .isBlock) then ""
        else (($cands | sort_by(.ts) | map(select(.isPass)) | last | .ref) // "")
        end;
    def verdicts:
      [ .comments[]
        | select(trusted)
        | select(.body | contains($marker))
        | .createdAt as $ts
        | (.body | split("\n") | map(strip)) as $lines
        | ( [ $lines[] | select(ascii_downcase | startswith("kookr-review-verdict:")) ] | last // "" ) as $vline
        | ( $vline | ascii_downcase | ltrimstr("kookr-review-verdict:") | strip ) as $verdict
        | select($verdict == "pass" or $verdict == "block")
        | { ts: ($ts // ""), verdict: $verdict,
            sha: field($lines; $shaPrefix), pid: field($lines; $pidPrefix),
            lane: field($lines; $lanePrefix),
            fallback: field_raw($lines; $fallbackPrefix) } ];
    ([ .labels[]?.name | ascii_downcase ] | index($tlabel)) as $hasLabel
    | verdicts as $vs
    | ( $vs | sort_by(.ts) | last ) as $v
    # A BLOCK is sticky for the exact head (or diff) it reviewed: once this current
    # head or patch id is blocked, a later PASS on it is a re-poll flip on
    # identical content and cannot clear it. A fix pushes a new commit with a new
    # diff, so its PASS is not caught here. Mirrors evaluateMergeReviewGate.
    # A BLOCK on the head the latest PASS reviewed is sticky too. That matters
    # when the PASS is accepted through its patch id after a clean rebase: a
    # BLOCK posted without a patch-id line (every verdict written before
    # reviewers emitted one) names only the old head, and the rebase must not
    # launder the re-poll flip that followed it.
    | ( [ $vs[] | select(.verdict == "block"
          and ((.sha != "" and .sha == $head)
               or (.pid != "" and $cpid != "" and .pid == $cpid)
               or (.sha != "" and $v != null and $v.sha != "" and .sha == $v.sha))) ]
        | length > 0 ) as $blockedThis
    | ( $v != null and $v.sha != "" and $head != "" and $v.sha == $head ) as $shaMatch
    | ( $v != null and $v.pid != "" and $cpid != "" and $v.pid == $cpid ) as $pidMatch
    | if $mode == "need-pid" then
        # Is the PR diff patch id worth computing? Only for a latest PASS that is
        # not already head-bound, or when any BLOCK carries a patch id.
        ( $v != null and $v.verdict == "pass" and $head != ""
          and ( ($shaMatch | not) and $v.pid != ""
                or ([ $vs[] | select(.verdict == "block" and .pid != "") ] | length > 0) ) )
        | tostring
      elif $mode == "latest-lane" then
        (if $v != null and $v.lane != "" then $v.lane else "none" end)
      elif $mode == "latest-fallback" then
        (if $v != null then $v.fallback else "" end)
      elif $mode == "unmarked-pass" then
        unmarked_pass_ref
      elif $v == null then
        (if $hasLabel then "block:timeout-label" else "block:no-verdict" end)
      elif $v.verdict == "block" then
        "block:blocked-finding"
      elif ($head == "" or ($v.sha == "" and $v.pid == "")) then
        "block:unbound-verdict"
      elif ($shaMatch | not) and ($pidMatch | not) then
        "block:stale-verdict"
      elif $blockedThis then
        "block:sticky-block"
      elif ($reqLane != "" and (($v.lane | norm_lane) != ($reqLane | norm_lane))
            and ((($v.lane | norm_lane) == "") or ($v.fallback == ""))) then
        "block:wrong-lane"
      elif $shaMatch then
        (if ($reqLane != "" and (($v.lane | norm_lane) != ($reqLane | norm_lane))) then "allow:pass-fallback" else "allow:pass" end)
      else
        (if ($reqLane != "" and (($v.lane | norm_lane) != ($reqLane | norm_lane))) then "allow:pass-patch-id-fallback" else "allow:pass-patch-id" end)
      end
  '
  run_gate_program() {
    printf '%s' "$view" | jq -r \
      --arg marker "$KOOKR_REVIEW_MARKER" \
      --arg localGateMarker "$KOOKR_LOCAL_GATE_MARKER" \
      --arg tlabel "$KOOKR_REVIEW_TIMEOUT_LABEL" \
      --arg shaPrefix "$KOOKR_REVIEW_HEAD_SHA_PREFIX" \
      --arg pidPrefix "$KOOKR_REVIEW_PATCH_ID_PREFIX" \
      --arg lanePrefix "$KOOKR_REVIEW_LANE_PREFIX" \
      --arg fallbackPrefix "$KOOKR_REVIEW_LANE_FALLBACK_PREFIX" \
      --arg head "$head_sha" \
      --arg cpid "$current_pid" \
      --arg reqLane "$required_lane" \
      --arg mode "$1" "$program"
  }

  # Compute the PR's current patch id lazily: only when the head SHA alone does
  # not decide. An uncomputable id falls back to the SHA rule and never matches.
  if [[ "$(run_gate_program need-pid)" == "true" ]]; then
    if [[ -n "$REPO_SLUG" ]] && ! checkout_matches_repo; then
      echo "kookr-merge: this checkout is not $REPO_SLUG; cannot compute the PR patch id, using the head-SHA rule alone" >&2
    elif [[ -x "$KOOKR_MERGE_DIR/review-patch-id.sh" ]]; then
      if declare -F heavy_job_lease_acquire >/dev/null; then
        heavy_job_lease_acquire "kookr-merge-patch-id:#$PR" || true
      fi
      if current_pid="$("$KOOKR_MERGE_DIR/review-patch-id.sh" --pr "$PR" --expect-head "$head_sha" ${REPO_ARG[@]+"${REPO_ARG[@]}"} | tr '[:upper:]' '[:lower:]')" \
          && [[ -n "$current_pid" ]]; then
        :
      else
        current_pid=""
        echo "kookr-merge: could not compute the PR patch id; using the head-SHA rule alone" >&2
      fi
      if declare -F heavy_job_lease_release >/dev/null; then
        heavy_job_lease_release || true
      fi
    else
      current_pid=""
      echo "kookr-merge: could not compute the PR patch id; using the head-SHA rule alone" >&2
    fi
  fi
  decision="$(run_gate_program decide)"
  local ignored
  ignored="$(printf '%s' "$view" | jq -r --arg marker "$KOOKR_REVIEW_MARKER" '
    [ .comments[]? | select((.body // "") | contains($marker))
      | select((((.authorAssociation // "") | ascii_upcase) as $a
                | (["OWNER","MEMBER","COLLABORATOR"] | index($a))) == null) ] | length')"
  if [[ "${ignored:-0}" != "0" ]]; then
    echo "kookr-merge: ignored $ignored verdict comment(s) from authors without write access to the repository (only OWNER, MEMBER or COLLABORATOR verdicts count)" >&2
  fi

  case "$decision" in
    allow:pass-patch-id)
      echo "kookr-merge: review verdict matches the PR diff (patch id); head moved without changing the diff"
      return 0
      ;;
    allow:pass-patch-id-fallback)
      echo "kookr-merge: review verdict matches the PR diff (patch id) via fallback lane '$(run_gate_program latest-lane)' ($(run_gate_program latest-fallback)); head moved without changing the diff"
      return 0
      ;;
    allow:pass-fallback)
      echo "kookr-merge: independent-review gate: pass via fallback lane '$(run_gate_program latest-lane)' ($(run_gate_program latest-fallback))"
      return 0
      ;;
    allow:*)
      echo "kookr-merge: independent-review gate: ${decision#allow:}"
      return 0
      ;;
    *)
      echo "kookr-merge: BLOCKED by the independent-review gate: ${decision#block:}" >&2
      echo "kookr-merge: the latest reviewer verdict must be 'pass' with review-head-sha equal to the current head ($head_sha), or with review-patch-id equal to the id of the exact file versions the PR currently changes (it survives a rebase only when the base did not touch those files; docs/reference/environment-variables.md, api.md and cli.md are bound by the PR's own changed lines instead, see the header of scripts/review-patch-id.sh)." >&2
      echo "kookr-merge: '$KOOKR_REVIEW_TIMEOUT_LABEL' is telemetry only and cannot bypass review." >&2
      echo "kookr-merge: run the independent-merge-review skill, or set KOOKR_MERGE_REQUIRE_REVIEW=0 for a manual merge." >&2
      local why next_cmd
      next_cmd="get a fresh verdict bound to head ${head_sha:-<unknown>} (independent-merge-review skill; fix the findings first after a block), then run: $(rerun_command)"
      case "${decision#block:}" in
        no-verdict)
          local unmarked_pass
          unmarked_pass="$(run_gate_program unmarked-pass)"
          if [[ -n "$unmarked_pass" ]]; then
            local lane_hint="${required_lane:-<agy|codex|claude>}"
            echo "kookr-merge: found an unmarked PASS-looking comment on head $head_sha ($unmarked_pass); an unmarked comment never counts as a verdict, but if it came from a fresh-context reviewer on this head you can convert it instead of re-running the full review." >&2
            why="no marked reviewer verdict comment on the pull request (found unmarked PASS-looking comment on head ${head_sha:0:12}: $unmarked_pass, missing '$KOOKR_REVIEW_MARKER' / 'kookr-review-verdict: pass' / 'review-head-sha: $head_sha')"
            next_cmd="if $unmarked_pass came from a fresh-context reviewer for head ${head_sha}, convert it without re-running the full review: post a new PR comment (independent-merge-review §3) carrying '$KOOKR_REVIEW_MARKER', 'kookr-review-verdict: pass', 'review-lane: ${lane_hint}', 'review-head-sha: ${head_sha}' (plus 'review-patch-id:' when scripts/review-patch-id.sh exists) and the reviewer's summary via 'gh pr comment $PR${REPO_SLUG:+ --repo $REPO_SLUG} --body-file <file>', then run: $(rerun_command)"
          else
            why="no reviewer verdict comment on the pull request"
          fi
          ;;
        timeout-label) why="only the '$KOOKR_REVIEW_TIMEOUT_LABEL' label, which is telemetry and not a verdict" ;;
        blocked-finding) why="the latest verdict is 'block'" ;;
        unbound-verdict) why="the latest 'pass' names no review-head-sha or review-patch-id" ;;
        stale-verdict) why="the latest 'pass' reviewed another head and another diff, not the current head ${head_sha:0:12}" ;;
        sticky-block) why="a 'block' on this same head or diff, which a later 'pass' on it cannot clear" ;;
        wrong-lane)
          local actual_lane
          actual_lane="$(run_gate_program latest-lane)"
          case "$required_lane" in
            agy)
              why="the latest 'pass' came from review-lane '$actual_lane', but this task requires cross-harness review-lane 'agy' (Claude Kookr tasks use Antigravity by default; fallback requires a non-empty 'review-lane-fallback:' reason)"
              next_cmd="run the Antigravity review lane (agy-review-lane.mjs in the independent-merge-review skill) for head ${head_sha:-<unknown>} and post a verdict with 'review-lane: agy' (or if Antigravity is unavailable/quota-exhausted after retry, fall back to a fresh-context Claude reviewer and include 'review-lane-fallback: <reason>'), then run: $(rerun_command)"
              ;;
            claude)
              why="the latest 'pass' came from review-lane '$actual_lane', but this task requires cross-harness review-lane 'claude' (Antigravity Kookr tasks use Claude by default; fallback requires a non-empty 'review-lane-fallback:' reason)"
              next_cmd="run the Claude review lane (claude-review-lane.mjs in the independent-merge-review skill) for head ${head_sha:-<unknown>} and post a verdict with 'review-lane: claude' (or if Claude is unavailable/quota-exhausted after retry, fall back to a fresh-context Antigravity reviewer and include 'review-lane-fallback: <reason>'), then run: $(rerun_command)"
              ;;
            *)
              why="the latest 'pass' came from review-lane '$actual_lane', but this task requires review-lane '$required_lane' (or a non-empty 'review-lane-fallback:' reason when '$required_lane' is unavailable)"
              next_cmd="run the '$required_lane' review lane (independent-merge-review skill) for head ${head_sha:-<unknown>} and post a verdict with 'review-lane: $required_lane' (or record 'review-lane-fallback: <reason>' if unavailable), then run: $(rerun_command)"
              ;;
          esac
          ;;
        *) why="${decision#block:}" ;;
      esac
      refuse 4 "the independent-review gate (${decision#block:})" "$why" "$next_cmd"
      ;;
  esac
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo)
      [[ $# -ge 2 ]] || { echo "kookr-merge: --repo requires a value" >&2; exit 2; }
      if [[ -z "$2" || "$2" == -* ]]; then
        echo "kookr-merge: --repo requires a value, got '$2'" >&2
        exit 2
      fi
      REPO_ARG=(--repo "$2")
      REPO_SLUG="$2"
      shift 2
      ;;
    --repo=*)
      [[ -n "${1#--repo=}" ]] || { echo "kookr-merge: --repo requires a value" >&2; exit 2; }
      REPO_ARG=(--repo "${1#--repo=}")
      REPO_SLUG="${1#--repo=}"
      shift
      ;;
    --preserve-branch|--delete-branch)
      if [[ -n "$BRANCH_MODE" && "$BRANCH_MODE" != "$1" ]]; then
        echo "kookr-merge: conflicting options: $BRANCH_MODE and $1" >&2
        exit 2
      fi
      BRANCH_MODE="$1"
      shift
      ;;
    -h|--help)
      print_usage
      exit 0
      ;;
    --)
      shift
      if [[ -z "$PR" && $# -gt 0 && "$1" != -* ]]; then
        PR="$1"
        shift
      fi
      if [[ $# -gt 0 ]]; then
        echo "kookr-merge: unexpected argument after --: $1" >&2
        exit 2
      fi
      break
      ;;
    -*)
      echo "kookr-merge: unknown option: $1" >&2
      exit 2
      ;;
    *)
      if [[ -z "$PR" ]]; then
        PR="$1"
      else
        echo "kookr-merge: unexpected argument: $1" >&2
        exit 2
      fi
      shift
      ;;
  esac
done

if [[ -z "$PR" ]]; then
  print_usage >&2
  exit 2
fi

if ! [[ "$PR" =~ ^[0-9]+$ ]]; then
  echo "kookr-merge: PR number must be numeric, got: $PR" >&2
  exit 2
fi

command -v gh >/dev/null || { echo "kookr-merge: gh (GitHub CLI) is required" >&2; exit 1; }
command -v jq >/dev/null || { echo "kookr-merge: jq is required" >&2; exit 1; }

# Decide whether a zero-check PR is genuinely merge-eligible.
#
# `total == 0` alone is NOT "nothing to wait on": right after a PR opens the
# statusCheckRollup can be empty while GitHub is still registering required
# checks and computing mergeability. Returning success there would merge
# prematurely on a branch-protected repo (the transient pre-registration
# window called out in issue #2148).
#
# mergeStateStatus is authoritative — it is the only field that reflects branch
# protection AND check registration. CLEAN means nothing is blocking; every
# other value (BLOCKED, BEHIND, UNSTABLE, UNKNOWN) means "keep waiting", except
# a conflict (DIRTY / CONFLICTING), which the poll loop fails fast (#3813).
#
# mergeable is only a Git-level conflict signal (MERGEABLE / CONFLICTING /
# UNKNOWN); it flips to MERGEABLE within seconds of PR creation regardless of
# checks or protection, so it must NOT override a non-CLEAN mergeStateStatus.
# It is consulted only as a fallback when mergeStateStatus is absent — i.e. on
# a gh old enough not to populate the field at all.
zero_check_merge_eligible() {
  local checks="$1" merge_state mergeable
  merge_state="$(printf '%s' "$checks" | jq -r '(.mergeStateStatus // "") | ascii_upcase')"
  if [[ -n "$merge_state" ]]; then
    [[ "$merge_state" == "CLEAN" ]]
    return
  fi
  mergeable="$(printf '%s' "$checks" | jq -r '(.mergeable // "") | ascii_upcase')"
  [[ "$mergeable" == "MERGEABLE" ]]
}

CLASSIFIER_JSON=""

# run_head_check_classifier — classify the head SHA's check runs with the same
# reusable classifier the delivery playbooks call (scripts/check-verification.mjs),
# so kookr-merge and the playbooks agree bit-for-bit on what "never executed"
# and "advisory" mean. `$1` is the head SHA to classify — passed with `--sha` so
# the whole merge path (classification, local-gate binding, and the final
# --match-head pin) uses ONE head definition (`commits | last`). Optional `$2`
# is the PR base branch (`--base`) for branch-protection required-check lookup.
# Stores the classifier's JSON in CLASSIFIER_JSON and echoes the human-readable
# summary to stderr for the run log. Returns its exit code: 0 executed-green /
# none-required, 10 never-executed, 20 executed-red, 30 pending, 1 error. Any
# inability to classify (no node, classifier missing, gh error) returns 1 so the
# caller treats the failure as a real one — fail closed.
run_head_check_classifier() {
  local head_sha="$1" base_ref="${2:-}"
  CLASSIFIER_JSON=""
  if ! command -v node >/dev/null 2>&1; then
    echo "kookr-merge: node is required to classify checks; treating the check failure as real" >&2
    return 1
  fi
  if [[ ! -f "$KOOKR_MERGE_CLASSIFIER" ]]; then
    echo "kookr-merge: check classifier not found at $KOOKR_MERGE_CLASSIFIER; treating the check failure as real" >&2
    return 1
  fi
  local rc=0 out=""
  local base_arg=()
  if [[ -n "$base_ref" ]]; then
    base_arg=(--base "$base_ref")
  fi
  out="$(node "$KOOKR_MERGE_CLASSIFIER" --sha "$head_sha" ${REPO_ARG[@]+"${REPO_ARG[@]}"} ${base_arg[@]+"${base_arg[@]}"} --json)" || rc=$?
  CLASSIFIER_JSON="$out"
  if [[ -n "$out" ]] && printf '%s' "$out" | jq -e '.classification' >/dev/null 2>&1; then
    printf '%s' "$out" | jq -r '
      "Classification: \((.classification // "") | ascii_upcase) — \(.summary // "")",
      (if (.counts.superseded // 0) > 0 then "  (\(.counts.superseded) earlier attempt(s) superseded by a re-run of the same check)" else empty end),
      ((.runs // [])[] | "  - \(.name): \(.verdict)\(if .reason then " (\(.reason))" else "" end)")
    ' >&2
  elif [[ -n "$out" ]]; then
    printf '%s\n' "$out" >&2
  fi
  return "$rc"
}

# local_gate_recorded_on_head — true iff the PR records the local verification
# gate for the given head SHA: the `local-verified` label AND a comment carrying
# the local-gate marker with a `local-gate-head-sha:` line equal to that SHA.
# `$1` is the `gh pr view` JSON (comments+labels), `$2` the head SHA — both
# resolved once by the caller so the classifier and the gate see the same head.
# The head binding makes the waiver specific to the reviewed code — a local-gate
# comment from an earlier push does not carry forward — mirroring the exact-head
# binding of the independent-review gate (issue #3396).
local_gate_recorded_on_head() {
  local view="$1" head_sha="$2" decision
  decision="$(printf '%s' "$view" | jq -r \
    --arg marker "$KOOKR_LOCAL_GATE_MARKER" \
    --arg wantlabel "$KOOKR_LOCAL_VERIFIED_LABEL" \
    --arg head "$head_sha" '
    def strip: gsub("^\\s+|\\s+$"; "");
    def trusted: ((.authorAssociation // "") | ascii_upcase) as $a
      | (["OWNER","MEMBER","COLLABORATOR"] | index($a)) != null;
    ([ .labels[]?.name | ascii_downcase ] | index(($wantlabel | ascii_downcase))) as $hasLabel
    | ([ .comments[]?
         | select(trusted)
         | select((.body // "") | contains($marker))
         | ((.body // "") | split("\n") | map(strip))[]
         | select(ascii_downcase | startswith("local-gate-head-sha:"))
         | ascii_downcase | ltrimstr("local-gate-head-sha:") | strip
       ] | index($head)) as $hasComment
    | if ($hasLabel != null) and ($hasComment != null) then "ok" else "missing" end
  ')"
  [[ "$decision" == "ok" ]]
}

# check_failure_disposition — the rollup looks failed; decide whether the merge
# may proceed, should keep waiting, or must be refused:
#   0 — ALLOW merge: either every failing check is positively verified as
#       advisory (`continue-on-error` or not in `required_status_checks`) and
#       all gating checks passed, OR checks never executed (billing/quota) and
#       the local verification gate is recorded on the current head (#3396).
#   2 — KEEP WAITING (only when `$1 == "allow-wait"`): other checks are still
#       pending and every failing check is either already advisory or in an
#       in-progress workflow run whose `continue-on-error` status is unsettled.
#   1 — REFUSE: a gating check ran and failed (`executed-red`), rollup lag /
#       `none-required`, classifier error, or `never-executed` without the
#       recorded local gate. Gating `executed-red` is NEVER waived, even when
#       the `local-verified` label is present.
check_failure_disposition() {
  local mode="${1:-settled}"
  local view head_sha base_ref="" rc=0 advisory_only="" advisory_list="" can_wait=""
  # Resolve the head + comments once. `commits | last | .oid` is the same head
  # definition require_review_verdict pins the merge to, so classification, the
  # local-gate binding, and the final pin never disagree.
  if ! view="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json comments,labels,commits)"; then
    echo "kookr-merge: could not read the PR for check classification; treating the check failure as real" >&2
    return 1
  fi
  head_sha="$(printf '%s' "$view" | jq -r '((.commits // []) | last | .oid // "") | ascii_downcase')"
  if [[ -z "$head_sha" ]]; then
    echo "kookr-merge: could not resolve the PR head SHA; treating the check failure as real" >&2
    return 1
  fi
  base_ref="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json baseRefName --jq .baseRefName 2>/dev/null || true)"

  run_head_check_classifier "$head_sha" "$base_ref" || rc=$?

  if [[ "$rc" == "0" ]]; then
    # Only allow exit 0 when the classifier positively verified advisory-only
    # failure(s) on this head and every gating check passed. `none-required`
    # (empty check-runs) or 0 advisory failures (rollup lag) still refuses.
    advisory_only="$(printf '%s' "$CLASSIFIER_JSON" | jq -r '
      if .classification == "executed-green"
         and (.counts.advisoryFailed // 0) > 0
         and (.counts.executedRed // 0) == 0
         and (.counts.pending // 0) == 0
         and (.counts.neverExecuted // 0) == 0
      then "yes" else "no" end
    ' 2>/dev/null || printf 'no')"
    if [[ "$advisory_only" == "yes" ]]; then
      advisory_list="$(printf '%s' "$CLASSIFIER_JSON" | jq -r '
        [(.runs // [])[] | select(.verdict == "advisory-failed") | "\(.name)\(if .reason then " (\(.reason))" else "" end)"] | join(", ")
      ' 2>/dev/null || printf 'advisory check(s)')"
      echo "kookr-merge: only advisory check(s) failed ($advisory_list); all gating checks passed — proceeding with merge"
      return 0
    fi
    return 1
  fi

  if [[ "$rc" == "10" ]]; then
    if local_gate_recorded_on_head "$view" "$head_sha"; then
      echo "kookr-merge: checks never executed (external GitHub Actions billing/quota block, not a code failure); the PR carries the '$KOOKR_LOCAL_VERIFIED_LABEL' label and a local-gate comment bound to the current head — proceeding on the local verification gate (issue #3396)"
      return 0
    fi
    checks_refusal "the never-executed check waiver" \
      "the checks never ran (GitHub Actions billing/quota block) and no local-gate record is bound to head ${head_sha:0:12}" \
      "add the '$KOOKR_LOCAL_VERIFIED_LABEL' label and a local-gate comment with 'local-gate-head-sha: $head_sha', then run: $(rerun_command)"
    echo "kookr-merge: checks never executed (billing/quota), but the local gate is not recorded on the current head." >&2
    echo "kookr-merge: to merge, record local verification on this PR — add the '$KOOKR_LOCAL_VERIFIED_LABEL' label AND comment the local-gate result with a 'local-gate-head-sha: <current head>' line — then retry." >&2
    return 1
  fi

  if [[ "$mode" == "allow-wait" ]] && [[ -n "$CLASSIFIER_JSON" ]]; then
    if [[ "$rc" == "30" ]]; then
      can_wait="$(printf '%s' "$CLASSIFIER_JSON" | jq -r '
        if (.counts.executedRed // 0) == 0 and (.counts.advisoryFailed // 0) > 0 and (.counts.pending // 0) > 0
        then "yes" else "no" end
      ' 2>/dev/null || printf 'no')"
      [[ "$can_wait" == "yes" ]] && return 2
    elif [[ "$rc" == "20" ]]; then
      can_wait="$(printf '%s' "$CLASSIFIER_JSON" | jq -r '
        ([(.runs // [])[] | select(.verdict == "executed-red")]) as $reds
        | if ($reds | length) > 0 and ($reds | all(.workflowPending == true))
          then "yes" else "no" end
      ' 2>/dev/null || printf 'no')"
      [[ "$can_wait" == "yes" ]] && return 2
    fi
  fi

  # 20 executed-red (gating), 30 pending (settled), or 1 error — never waive.
  return 1
}

# checks_refusal <gate> <evidence> <next> — record why the check wait failed,
# for the refusal block. The first record wins: a later generic one must not
# hide a specific one (the never-executed waiver runs before the red-check one).
checks_refusal() {
  [[ -z "$CHECKS_GATE" ]] || return 0
  CHECKS_GATE="$1"
  CHECKS_EVIDENCE="$2"
  CHECKS_NEXT="$3"
}

# pr_conflicts — true when GitHub reports that the PR conflicts with its base
# (mergeable=CONFLICTING, or merge state DIRTY). Unlike BLOCKED or UNKNOWN, a
# conflict never clears while we wait: someone has to rebase (issue #3813).
pr_conflicts() {
  printf '%s' "$1" | jq -e '((.mergeable // "") | ascii_upcase) == "CONFLICTING" or ((.mergeStateStatus // "") | ascii_upcase) == "DIRTY"' >/dev/null
}

# pr_mergeable — true when GitHub has computed mergeability and found no
# conflict (mergeable=MERGEABLE). UNKNOWN or a missing field is not enough.
pr_mergeable() {
  printf '%s' "$1" | jq -e '((.mergeable // "") | ascii_upcase) == "MERGEABLE" and ((.mergeStateStatus // "") | ascii_upcase) != "DIRTY"' >/dev/null
}

# report_conflict — the one message for a PR that conflicts with its base.
report_conflict() {
  local checks="$1" base=""
  base="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json baseRefName --jq .baseRefName 2>/dev/null)" || base=""
  [[ -n "$base" ]] || base="<base>"
  CONFLICT_REPORTED=1
  checks_refusal "the mergeability check (conflict with $base)" \
    "$(printf '%s' "$checks" | jq -r '"GitHub reports mergeStateStatus=\(.mergeStateStatus // "?") mergeable=\(.mergeable // "?") on two polls in a row"')" \
    "git fetch origin $base && git rebase origin/$base, push, post a new review verdict if the diff changed, then run: $(rerun_command)"
  echo "kookr-merge: PR #$PR conflicts with $base and cannot merge until it is rebased: rebase on origin/$base, push, and get a new review verdict if the diff changed; then run kookr merge again" >&2
  printf '%s\n' "$checks" | jq -r '"  mergeStateStatus=\(.mergeStateStatus // "?") mergeable=\(.mergeable // "?")"' >&2
}

# wait_note — print a wait reason when it changes, then at most one progress
# line a minute, instead of one line per poll. Uses WAIT_LAST_REASON and
# WAIT_LAST_PRINT, which the poll loop owns. An optional detail (such as a
# pending-check count) is shown on each printed line but is not part of the
# reason, so a changing count does not reprint.
wait_note() {
  local reason="$1" elapsed="$2" detail="${3:+ ($3)}" now
  now=$(date +%s)
  if [[ "$reason" != "$WAIT_LAST_REASON" ]]; then
    echo "kookr-merge: $reason$detail; polling every ${interval}s"
  elif (( now - WAIT_LAST_PRINT >= 60 )); then
    echo "kookr-merge: still waiting (${elapsed}s): $reason$detail"
  else
    return 0
  fi
  WAIT_LAST_REASON="$reason"
  WAIT_LAST_PRINT=$now
}

watch_checks() {
  # Shared pre-flight for BOTH the --watch fast path and the poll loop.
  # A PR with no reported checks has statusCheckRollup=null (repos without CI)
  # or []; there is nothing to wait on. Without special-casing that:
  #   - poll path: jq iteration over null errors; empty [] never satisfies a
  #     "total != 0 && pending == 0" success condition and spins to timeout
  #     (issues #1850, #2148)
  #   - `gh pr checks [--watch]` exits 1 with "no checks reported on the
  #     '<branch>' branch" — which used to surface as kookr-merge exit 3
  #     (issue #2102)
  # But a zero-check PR is treated as an immediate success ONLY when GitHub
  # confirms it with mergeStateStatus=CLEAN (or mergeable=MERGEABLE on older gh
  # that omits mergeStateStatus). Otherwise checks may still be registering, so
  # we fall through to the poll loop and wait for the merge state to settle
  # rather than merging prematurely (issue #2148).
  local checks total
  checks="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json statusCheckRollup,mergeStateStatus,mergeable)" || {
    checks_refusal "the check wait" "gh pr view $PR could not read the checks" "check \`gh auth status\`, then run: $(rerun_command)"
    return 3
  }
  total="$(printf '%s' "$checks" | jq '(.statusCheckRollup // []) | length')"
  if [[ "$total" == "0" ]] && zero_check_merge_eligible "$checks"; then
    echo "kookr-merge: no status checks reported and merge state is clean — nothing to wait on"
    return 0
  fi

  local timeout="${KOOKR_MERGE_CHECK_TIMEOUT_SECONDS:-3600}"
  local interval="${KOOKR_MERGE_CHECK_INTERVAL_SECONDS:-15}"

  # With real checks present, prefer gh's built-in --watch when available.
  # Zero-check-but-not-yet-clean PRs must NOT use --watch (it exits 1 on "no
  # checks", issue #2102) — they fall through to the poll loop below.
  # --watch waits for every check and never looks at mergeability, so it is
  # used only when GitHub already reports the PR as MERGEABLE. A conflict, or
  # an UNKNOWN state (common right after a retarget or a push), goes to the poll
  # loop, which stops as soon as a conflict is confirmed (issues #3813, #3817).
  if [[ "$total" != "0" ]] && pr_mergeable "$checks" && gh pr checks --help 2>/dev/null | grep -q -- '--watch'; then
    local watch_rc=0 after=""
    gh pr checks "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --watch || watch_rc=$?
    # The base can move while the checks run. Read the merge state again before
    # deciding: a conflict now goes to the poll loop, which confirms it on two
    # polls and prints the rebase step, instead of a merge that fails with exit 1.
    if after="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json statusCheckRollup,mergeStateStatus,mergeable)" \
        && pr_conflicts "$after"; then
      echo "kookr-merge: GitHub now reports a conflict with the base branch; confirming it before giving up"
    else
      (( watch_rc != 0 )) || return 0
      # A non-zero --watch means at least one check settled as "not passing". That
      # is a real red UNLESS only advisory check(s) failed while all gating checks
      # passed, OR the checks never executed (external billing/quota) and the
      # local gate is recorded on the current head (issue #3396).
      local disp=0
      check_failure_disposition "settled" || disp=$?
      if [[ "$disp" == "0" ]]; then
        return 0
      fi
      checks_refusal "the checks" "gh pr checks --watch reported a check that did not pass (listed above)" \
        "fix the failing check, push, post a new review verdict for the new head, then run: $(rerun_command)"
      return 3
    fi
  fi

  local start now elapsed failed pending conflicts=0
  local WAIT_LAST_REASON="" WAIT_LAST_PRINT=0
  start=$(date +%s)
  echo "kookr-merge: polling statusCheckRollup + mergeStateStatus"

  while true; do
    checks="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json statusCheckRollup,mergeStateStatus,mergeable)" || {
      checks_refusal "the check wait" "gh pr view $PR could not read the checks" "check \`gh auth status\`, then run: $(rerun_command)"
      return 3
    }
    # A conflict never clears by itself, so stop instead of polling to the
    # timeout. Require it on two consecutive polls, one interval apart: right
    # after a retarget or a push GitHub can still serve a stale value.
    if pr_conflicts "$checks"; then
      conflicts=$((conflicts + 1))
      if (( conflicts >= 2 )); then
        report_conflict "$checks"
        return 3
      fi
      # One reading is not proof. Decide nothing else on it: not a merge, not a
      # check failure, not the never-executed waiver (a merge tried now would
      # fail with exit 1 and hide the rebase step). The next poll either
      # confirms the conflict or clears it (issue #3817).
      elapsed=$(( $(date +%s) - start ))
      wait_note "GitHub reports a conflict with the base branch; checking again to confirm" "$elapsed"
      sleep "$interval"
      continue
    else
      conflicts=0
    fi
    # `// []` keeps the jq iterations from erroring if the rollup becomes null mid-poll.
    total="$(printf '%s' "$checks" | jq '(.statusCheckRollup // []) | length')"

    if [[ "$total" == "0" ]]; then
      # No checks reported. Succeed only once GitHub confirms the PR is clean;
      # a blank / non-CLEAN state means checks may still be registering (#2148),
      # so keep polling until the merge state settles or we time out.
      if zero_check_merge_eligible "$checks"; then
        echo "kookr-merge: no status checks reported and merge state is clean — nothing to wait on"
        return 0
      fi
      now=$(date +%s)
      elapsed=$((now - start))
      if (( elapsed >= timeout )); then
        echo "kookr-merge: timed out after ${elapsed}s waiting for merge state to clear (no checks reported)" >&2
        printf '%s\n' "$checks" | jq -r '"  mergeStateStatus=\(.mergeStateStatus // "?") mergeable=\(.mergeable // "?")"' >&2
        checks_refusal "the check wait (timeout)" \
          "$(printf '%s' "$checks" | jq -r '"no checks reported and mergeStateStatus=\(.mergeStateStatus // "?") after '"${elapsed}"'s"')" \
          "run gh pr view $PR${REPO_SLUG:+ --repo $REPO_SLUG} --json mergeStateStatus,mergeable to see what blocks it, then run: $(rerun_command)"
        return 3
      fi
      wait_note "no checks yet and merge state not clean" "$elapsed"
      sleep "$interval"
      continue
    fi

    failed="$(printf '%s' "$checks" | jq '[(.statusCheckRollup // [])[] | select(.status == "COMPLETED" and (.conclusion as $c | $c != "SUCCESS" and $c != "SKIPPED" and $c != "NEUTRAL"))] | length')"
    pending="$(printf '%s' "$checks" | jq '[(.statusCheckRollup // [])[] | select(.status != "COMPLETED")] | length')"

    if [[ "$failed" != "0" ]]; then
      local disp=0 disp_mode="settled"
      if [[ "$pending" != "0" ]]; then
        disp_mode="allow-wait"
      fi
      # A failing rollup is a real red UNLESS only advisory check(s) failed while
      # all gating checks passed, OR the checks never executed (external
      # billing/quota block) and the local gate is recorded on the current head.
      check_failure_disposition "$disp_mode" || disp=$?
      if [[ "$disp" == "0" ]]; then
        return 0
      fi
      if [[ "$disp" != "2" ]]; then
        printf '%s\n' "$checks" | jq -r '(.statusCheckRollup // [])[] | select(.status == "COMPLETED" and (.conclusion as $c | $c != "SUCCESS" and $c != "SKIPPED" and $c != "NEUTRAL")) | "  \(.name): \(.conclusion)"' >&2
        checks_refusal "the checks" \
          "failed: $(printf '%s' "$checks" | jq -r '[(.statusCheckRollup // [])[] | select(.status == "COMPLETED" and (.conclusion as $c | $c != "SUCCESS" and $c != "SKIPPED" and $c != "NEUTRAL")) | "\(.name) (\(.conclusion))"] | join(", ")')" \
          "fix the failing check, push, post a new review verdict for the new head, then run: $(rerun_command)"
        return 3
      fi
    fi

    if [[ "$pending" == "0" ]]; then
      printf '%s\n' "$checks" | jq -r '(.statusCheckRollup // [])[] | "  \(.name): \(.conclusion)"'
      return 0
    fi

    now=$(date +%s)
    elapsed=$((now - start))
    if (( elapsed >= timeout )); then
      echo "kookr-merge: timed out waiting for checks after ${elapsed}s" >&2
      checks_refusal "the check wait (timeout)" "${pending} of ${total} checks still pending after ${elapsed}s" \
        "wait for the checks (gh pr checks $PR${REPO_SLUG:+ --repo $REPO_SLUG}), then run: $(rerun_command)"
      printf '%s\n' "$checks" | jq -r '(.statusCheckRollup // [])[] | "  \(.name): \(.status) \(.conclusion // "")"' >&2
      return 3
    fi

    wait_note "checks pending" "$elapsed" "${pending}/${total}"
    sleep "$interval"
  done
}

# merge_pinned_via_api — squash-merge $PR pinned to a head SHA through the REST
# API, for a gh too old to have `gh pr merge --match-head-commit` (issue #1853).
# `sha` is the same head pin that flag sends: GitHub refuses the merge with 409
# if the PR head has moved on, so an unreviewed commit can never slip in.
# Branch deletion is not done here: every merge path shares delete_head_branch
# after the merge is confirmed.
# Returns 0 on a merged PR, 1 otherwise.
merge_pinned_via_api() {
  local head_sha="$1"
  local slug="" resp=""

  slug="$REPO_SLUG"
  if [[ -z "$slug" ]]; then
    # Only reached when --repo was absent, so REPO_ARG is empty here too and
    # `gh repo view` resolves the repo from the current git remote.
    slug="$(gh repo view --json nameWithOwner -q .nameWithOwner)" || {
      echo "kookr-merge: could not resolve the target repo for the REST merge" >&2
      return 1
    }
  fi

  # `gh --repo` accepts HOST/OWNER/REPO and full URLs, but an API path wants a
  # bare OWNER/REPO. Splicing the long form in unchanged yields a 404 reported as
  # a phantom head race, so reduce to the last two segments and refuse anything
  # that still is not OWNER/REPO rather than calling a malformed path.
  slug="${slug#http://}"
  slug="${slug#https://}"
  slug="${slug%/}"
  slug="${slug%.git}"
  if [[ "$slug" == */*/* ]]; then
    slug="${slug#"${slug%/*/*}/"}"
  fi
  if [[ ! "$slug" =~ ^[^/]+/[^/]+$ ]]; then
    echo "kookr-merge: cannot derive OWNER/REPO for the REST merge from '$REPO_SLUG'" >&2
    return 1
  fi

  # --raw-field, not --field: a SHA must stay a JSON string. --field infers types,
  # and an all-digit SHA would go out as a number the API rejects.
  if ! resp="$(gh api --method PUT "repos/$slug/pulls/$PR/merge" \
      --raw-field "sha=$head_sha" --raw-field "merge_method=squash")"; then
    echo "kookr-merge: REST merge refused — the head is no longer $head_sha, or the PR is not mergeable" >&2
    return 1
  fi
  # A 2xx is not proof of a merge: the response body carries `merged`, and the
  # endpoint can answer 200 with merged:false. Reporting a merge that did not
  # happen is the worst outcome here — the caller closes the PR out as landed —
  # so believe the field, not the exit status.
  if ! printf '%s' "$resp" | jq -e '.merged == true' >/dev/null 2>&1; then
    echo "kookr-merge: REST merge call succeeded but PR #$PR did not merge: $(printf '%s' "$resp" | jq -r '.message // "no message in response"')" >&2
    return 1
  fi
  MERGED_SHA="$(printf '%s' "$resp" | jq -r '.sha // ""' 2>/dev/null)" || MERGED_SHA=""
  echo "kookr-merge: merged PR #$PR (squash), pinned to $head_sha"
  return 0
}

# read_head_branch — record the PR's head branch and head repository in
# HEAD_REF / HEAD_SLUG, before merging (afterwards the branch may already be
# gone). A failed read leaves both empty, and delete_head_branch then skips the
# delete rather than aiming it at a guessed ref. On a cross-repo PR the head
# repository is the fork, which is where the branch lives.
HEAD_REF=""
HEAD_SLUG=""
read_head_branch() {
  local head_json=""
  head_json="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json headRefName,headRepository,headRepositoryOwner)" || head_json=""
  HEAD_REF="$(printf '%s' "$head_json" | jq -r '.headRefName // ""' 2>/dev/null)" || HEAD_REF=""
  HEAD_SLUG="$(printf '%s' "$head_json" | jq -r 'if .headRepositoryOwner.login and .headRepository.name then .headRepositoryOwner.login + "/" + .headRepository.name else "" end' 2>/dev/null)" || HEAD_SLUG=""
}

# delete_head_branch — delete the PR's source branch through the REST API, after
# the merge is confirmed. This replaces `gh pr merge --delete-branch`, whose local
# half (check out the base branch, delete the local branch) fails in a linked
# worktree when the base branch is checked out in another worktree, turning a
# successful merge into exit 1 (issue #3641). The API call touches only the
# remote ref, so it behaves the same from any checkout or from no checkout.
# Never fails the caller: the merge has already happened.
delete_head_branch() {
  if [[ "$BRANCH_MODE" == "--preserve-branch" ]]; then
    echo "kookr-merge: source-branch deletion skipped (--preserve-branch); caller is responsible for later cleanup"
    return 0
  fi
  if [[ -z "$HEAD_REF" || -z "$HEAD_SLUG" ]]; then
    # The pre-merge head read failed. Say so: silence here is indistinguishable
    # from a branch that was deleted.
    echo "kookr-merge: could not resolve the head branch; it was left in place (delete it manually if wanted)" >&2
    return 0
  fi
  # Never delete the configured integration branch (#3797): merging its own
  # promotion PR (integration -> main) through this wrapper would otherwise
  # remove it, and the train and every later retarget would stop working.
  local integration=""
  if declare -F delivery_gate_integration_branch >/dev/null; then
    integration="$(delivery_gate_integration_branch 2>/dev/null || true)"
  fi
  if [[ -n "$integration" && "$HEAD_REF" == "$integration" ]] && checkout_matches_repo; then
    echo "kookr-merge: head branch $HEAD_REF is the integration branch (.kookr/delivery-gate.json); it was left in place"
    return 0
  fi
  # Percent-encode each path segment of the ref (keeping its `/` separators):
  # git allows `#`, `?` and `%` in branch names, and unencoded they would cut or
  # reinterpret the URL, so `release#42` would DELETE the `release` branch.
  # (`gh pr merge --delete-branch` escaped the ref the same way.) If encoding
  # fails, leave the branch rather than send a raw, possibly wrong, path.
  local ref_path="" out=""
  if ! ref_path="$(jq -rn --arg r "$HEAD_REF" '$r | split("/") | map(@uri) | join("/")' 2>/dev/null)" \
      || [[ -z "$ref_path" ]]; then
    echo "kookr-merge: could not encode head branch $HEAD_REF for the API; it was left in place (delete it manually if wanted)" >&2
    return 0
  fi
  if out="$(gh api --method DELETE "repos/$HEAD_SLUG/git/refs/heads/$ref_path" 2>&1)"; then
    echo "kookr-merge: deleted head branch $HEAD_REF"
  elif [[ "$(printf '%s' "$out" | tr '[:upper:]' '[:lower:]')" == *"reference does not exist"* ]]; then
    # The repository's "automatically delete head branches" setting got there first.
    echo "kookr-merge: head branch $HEAD_REF was already deleted"
  else
    echo "kookr-merge: head branch $HEAD_REF was not deleted (delete it manually: gh api --method DELETE 'repos/$HEAD_SLUG/git/refs/heads/$ref_path'): ${out%%$'\n'*}" >&2
  fi
  return 0
}

# sync_local_base_branch — after a confirmed merge directly into the base branch
# (not an integration branch), fetch `origin/<base>` and fast-forward the local
# `<base>` checkout (typically the main checkout) to the latest commit.
#
# Safety invariants:
# - Only runs when the current directory is inside a git checkout of the merged
#   repository (`checkout_matches_repo`) and `origin` is configured.
# - Skips when `MERGE_INTO_INTEGRATION` is set (the default branch has not moved
#   yet; the integration train promotes it later).
# - Never touches a worktree carrying `.kookr-protected` (e.g. `kookr-prod`).
# - Never modifies a worktree with uncommitted tracked changes (`--untracked-files=no`)
#   or diverged local commits (`--ff-only` only; fails closed if `git status` errors).
# - If no worktree has `<base>` checked out, fast-forwards `refs/heads/<base>` via
#   `git update-ref` only when the existing ref is strictly an ancestor.
# - Best-effort: never changes the exit code after a confirmed merge.
sync_local_base_branch() {
  [[ -z "$MERGE_INTO_INTEGRATION" ]] || return 0
  checkout_matches_repo || return 0
  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || return 0
  git remote get-url origin >/dev/null 2>&1 || return 0

  local base=""
  base="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json baseRefName --jq .baseRefName 2>/dev/null)" || base=""
  [[ -n "$base" ]] || return 0
  git check-ref-format "refs/heads/$base" >/dev/null 2>&1 || return 0

  local fetch_out=""
  if ! fetch_out="$(GIT_TERMINAL_PROMPT=0 git fetch --quiet origin "$base" 2>&1)"; then
    echo "kookr-merge: could not fetch origin/$base to update local $base: ${fetch_out%%$'\n'*}" >&2
    return 0
  fi

  local remote_sha=""
  remote_sha="$(git rev-parse --verify --quiet "refs/remotes/origin/$base" 2>/dev/null || true)"
  [[ -n "$remote_sha" ]] || return 0

  # Find whether any worktree currently has `refs/heads/$base` checked out.
  local wt_path="" cur_wt="" line=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
      "worktree "*)
        cur_wt="${line#worktree }"
        ;;
      "branch refs/heads/$base")
        wt_path="$cur_wt"
        break
        ;;
      "")
        cur_wt=""
        ;;
    esac
  done < <(git worktree list --porcelain 2>/dev/null || true)

  if [[ -n "$wt_path" && -d "$wt_path" ]]; then
    if [[ -e "$wt_path/.kookr-protected" ]]; then
      echo "kookr-merge: local $base checkout $wt_path is protected (.kookr-protected); left untouched" >&2
      return 0
    fi

    local local_sha=""
    local_sha="$(git -C "$wt_path" rev-parse --verify --quiet HEAD 2>/dev/null || true)"
    if [[ -n "$local_sha" && "$local_sha" == "$remote_sha" ]]; then
      return 0
    fi

    local dirty_status=""
    if ! dirty_status="$(git -C "$wt_path" status --porcelain --untracked-files=no 2>/dev/null)"; then
      echo "kookr-merge: could not inspect local $base checkout $wt_path; left untouched" >&2
      return 0
    fi
    if [[ -n "$dirty_status" ]]; then
      echo "kookr-merge: local $base checkout $wt_path has uncommitted changes; left untouched (fast-forward manually: git -C \"$wt_path\" pull --ff-only)" >&2
      return 0
    fi

    local ff_out=""
    if ff_out="$(git -C "$wt_path" merge --ff-only --quiet "refs/remotes/origin/$base" 2>&1)"; then
      echo "kookr-merge: updated $base in $wt_path to ${remote_sha:0:12}"
    else
      echo "kookr-merge: could not fast-forward $base in $wt_path (diverged or untracked collision); left untouched: ${ff_out%%$'\n'*}" >&2
    fi
    return 0
  fi

  # No worktree has $base checked out: fast-forward the local branch ref if it exists.
  local local_sha=""
  local_sha="$(git rev-parse --verify --quiet "refs/heads/$base" 2>/dev/null || true)"
  [[ -n "$local_sha" ]] || return 0
  if [[ "$local_sha" == "$remote_sha" ]]; then
    return 0
  fi
  if git merge-base --is-ancestor "$local_sha" "$remote_sha" 2>/dev/null; then
    if git update-ref "refs/heads/$base" "$remote_sha" "$local_sha" 2>/dev/null; then
      echo "kookr-merge: fast-forwarded local branch $base to ${remote_sha:0:12}"
    else
      echo "kookr-merge: could not update local branch $base; left untouched" >&2
    fi
  else
    echo "kookr-merge: local branch $base has diverged from origin/$base; left untouched" >&2
  fi
  return 0
}

# unclosed_issues — read "OWNER/NAME NUMBER" lines on stdin and print
# "OWNER/NAME NUMBER STATE" for each issue that is not closed: STATE is `open`,
# or `unknown` when the state could not be read. An unreadable issue is kept, so
# a lookup failure is never mistaken for a closed issue.
unclosed_issues() {
  local slug number state
  while read -r slug number; do
    [[ -n "$slug" && -n "$number" ]] || continue
    state="$(gh api "repos/$slug/issues/$number" --jq .state </dev/null 2>/dev/null)" || state="unknown"
    state="$(printf '%s' "$state" | tr '[:upper:]' '[:lower:]')"
    if [[ "$state" != "closed" ]]; then
      printf '%s %s %s\n' "$slug" "$number" "${state:-unknown}"
    fi
  done
}

# body_closing_numbers — read a PR body on stdin and print the same-repository
# issue numbers it closes by keyword (close/closes/closed, fix/fixes/fixed,
# resolve/resolves/resolved, optional colon, whitespace, `#N`), one per line.
# `owner/repo#N` and URLs never match: the keyword must be followed by `#`.
# Only the prose counts, as in `prBodyProse` in
# scripts/lib/integration-train-core.ts (both are tested on one table of
# bodies): fenced code blocks at any indentation, indented code blocks, quoted
# lines (`>`) with their continuation lines and inline code (which may wrap onto
# the next line) are removed, then HTML comments and `<pre>` blocks (an unclosed
# fence, comment or `<pre>` runs to the end), so a quoted
# commit list such as `fix: resolve #77 crash` closes nothing and a `<!--`
# written as code hides nothing. Numbers longer than 9 digits are ignored.
body_closing_numbers() {
  jq -r '
    (.body // "")
    | reduce (split("\n")[] | sub("\r\\z"; "")) as $line (
        {fence: null, out: [], prevBlank: true, code: false, quote: false, list: false};
        ([$line | capture("^\\s*(?<m>`{3,}|~{3,})")] | first | .m?) as $marker
        | ($line | test("^\\s*\\z")) as $blank
        | ($line | test("^( {4}|\t)")) as $indented
        | if .fence != null then
            if $marker != null and ($marker[0:1] == .fence[0:1]) and (($marker | length) >= (.fence | length))
               and ($line | test("^\\s*[`~]+\\s*\\z")) then .fence = null | .prevBlank = true else . end
          elif .code and ($blank or $indented) then .prevBlank = $blank
          else
            .code = false
            | if $marker != null then .fence = $marker | .quote = false
              elif $blank then .prevBlank = true | .quote = false | .out += [$line]
              elif $indented and .prevBlank and (.list | not) then .code = true | .prevBlank = false
              elif ($line | test("^\\s*>")) then .quote = true | .prevBlank = false
              else
                ($line | test("^\\s*(?:[-*+]|[0-9]{1,9}[.)])\\s")) as $item
                | .prevBlank = false
                | if .quote and ($item | not) and ($line | test("^\\s{0,3}#{1,6}(\\s|\\z)") | not) then .
                  else .quote = false
                    | (if $item then .list = true elif ($indented | not) then .list = false else . end)
                    | .out += [$line]
                  end
              end
          end)
    | .out | join("\n")
    | gsub("(`+)(?:(?!\n[ \t]*\n)[\\s\\S])*?\\1"; " ")
    | gsub("<!--[\\s\\S]*?(?:-->|\\z)"; " ")
    | gsub("(?i)<pre(?:\\s[^>]*)?>[\\s\\S]*?(?:</pre\\s*>|\\z)"; " ")
    | [scan("(?i)(?<![A-Za-z0-9_])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+#([0-9]{1,9})(?![0-9A-Za-z_])") | .[0]]
    | map(tonumber | select(. > 0)) | reduce .[] as $n ([]; if index([$n]) then . else . + [$n] end) | .[]' 2>/dev/null
}

# report_open_closing_issues — after the merge, report every issue the PR
# declares as closing (closingIssuesReferences: a `Closes #N` keyword or a
# manual link) that is still open. GitHub closes them asynchronously, and only
# when the PR merged into the default branch, so a still-open issue is checked
# once more after KOOKR_MERGE_CHECK_INTERVAL_SECONDS before it is reported.
# Report only: never changes the exit code.
report_open_closing_issues() {
  local refs="" list="" unclosed="" slug number state
  if ! refs="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json closingIssuesReferences,body 2>/dev/null)"; then
    echo "kookr-merge: could not read the issues PR #$PR declares as closing (gh too old?); check them by hand" >&2
    return 0
  fi
  list="$(printf '%s' "$refs" | jq -r '
    (.closingIssuesReferences // [])[]
    | select(.number != null and (.repository.owner.login // "") != "" and (.repository.name // "") != "")
    | "\(.repository.owner.login)/\(.repository.name) \(.number)"' 2>/dev/null)" || list=""
  if [[ -n "$MERGE_INTO_INTEGRATION" ]]; then
    # Merged into the integration branch: GitHub only auto-closes on the default
    # branch, so these stay open by design. No wait, no retry. GitHub returns an
    # empty closingIssuesReferences for a PR whose base is not the default
    # branch, so the numbers the body closes by keyword are added (de-duplicated).
    local nums="" body_nums=""
    body_nums="$(printf '%s' "$refs" | body_closing_numbers)" || body_nums=""
    nums="$({ printf '%s\n' "$list" | awk 'NF { print $2 }'; printf '%s\n' "$body_nums"; } \
      | awk 'NF && !seen[$1]++ { printf "%s%s", (n++ ? ", " : ""), "#" $1 }')"
    CLOSING_NUMS="$nums"
    [[ -n "$nums" ]] || return 0
    echo "kookr-merge: closing issue(s) $nums stay open until the integration train promotes this change to $MERGE_INTO_INTEGRATION"
    return 0
  fi
  [[ -n "$list" ]] || return 0

  unclosed="$(printf '%s\n' "$list" | unclosed_issues)"
  if [[ -n "$unclosed" ]]; then
    sleep "${KOOKR_MERGE_CHECK_INTERVAL_SECONDS:-15}"
    unclosed="$(printf '%s\n' "$unclosed" | cut -d' ' -f1,2 | unclosed_issues)"
  fi
  if [[ -z "$unclosed" ]]; then
    echo "kookr-merge: every issue PR #$PR declares as closing is closed"
    return 0
  fi
  while read -r slug number state; do
    [[ -n "$slug" ]] || continue
    if [[ "$state" == "open" ]]; then
      echo "kookr-merge: issue $slug#$number is declared as closed by PR #$PR but is still open — close it (gh issue close $number --repo $slug) or confirm it should stay open" >&2
    else
      echo "kookr-merge: could not read the state of closing issue $slug#$number; check it by hand" >&2
    fi
  done <<<"$unclosed"
  return 0
}

trap summary_on_exit EXIT

if ! state_json="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json state,isDraft,reviewDecision)"; then
  refuse 1 "the pre-flight read" "gh pr view $PR failed (error above)" "check the PR number, --repo and \`gh auth status\`, then run: $(rerun_command)"
fi
state=$(printf '%s' "$state_json" | jq -r '.state')
is_draft=$(printf '%s' "$state_json" | jq -r '.isDraft')
review_decision=$(printf '%s' "$state_json" | jq -r '.reviewDecision // ""')

case "$state" in
  OPEN) ;;
  *)
    echo "kookr-merge: PR #$PR state=$state — not mergeable" >&2
    if [[ "$state" == "MERGED" ]]; then
      refuse 1 "the pre-flight state check" "GitHub reports state=MERGED" "nothing: this pull request is already merged"
    fi
    refuse 1 "the pre-flight state check" "GitHub reports state=$state" "reopen it if that was a mistake (gh pr reopen $PR${REPO_SLUG:+ --repo $REPO_SLUG}), then run: $(rerun_command)"
    ;;
esac

if [[ "$is_draft" == "true" ]]; then
  echo "kookr-merge: PR #$PR is a draft — mark ready before merging" >&2
  refuse 1 "the pre-flight draft check" "GitHub reports isDraft=true" "gh pr ready $PR${REPO_SLUG:+ --repo $REPO_SLUG}, then run: $(rerun_command)"
fi

if [[ "$review_decision" == "CHANGES_REQUESTED" ]]; then
  echo "kookr-merge: PR #$PR has changes requested — address feedback before merging" >&2
  refuse 1 "the pre-flight review-decision check" "GitHub reports reviewDecision=CHANGES_REQUESTED" "address the requested changes, push, get the review re-approved and a new verdict, then run: $(rerun_command)"
fi

retarget_to_integration_branch

if ! require_review_verdict; then
  exit 4
fi

echo "kookr-merge: watching checks for PR #$PR"
CONFLICT_REPORTED=0
if ! watch_checks; then
  # A conflict already printed its own message (issue #3813).
  [[ "$CONFLICT_REPORTED" == "1" ]] || echo "kookr-merge: checks did not pass for PR #$PR" >&2
  refuse 3 "${CHECKS_GATE:-the checks}" "${CHECKS_EVIDENCE:-see the lines above}" \
    "${CHECKS_NEXT:-fix the cause shown above, then run: $(rerun_command)}"
fi

echo "kookr-merge: checks passed, squash-merging PR #$PR"
# Read the head branch now; after the merge it may already be gone.
if [[ "$BRANCH_MODE" != "--preserve-branch" ]]; then
  read_head_branch
fi

# Pin the merge to the reviewed head when the review gate ran (REVIEW_HEAD_SHA is
# set inside require_review_verdict). If the head advanced during the wait, the
# merge is refused rather than merging an unreviewed commit.
#
# Two ways to express the same server-side pin, in order of preference:
#   1. `gh pr merge --match-head-commit` (gh >= ~2.15).
#   2. The REST merge endpoint's `sha` parameter (any gh with `gh api`), which
#      is what that flag sends on the wire. GitHub answers 409 when the head has
#      advanced past `sha`, so the TOCTOU window is closed either way.
# Both leave the squash commit message to GitHub's server-side default, so the
# resulting history is identical whichever path runs. Neither passes
# --delete-branch: the branch is deleted through the API below (issue #3641).
cli_merge=1
merge_refused_next="run gh pr view $PR${REPO_SLUG:+ --repo $REPO_SLUG} --json state,mergeStateStatus,commits; if the head moved, get a new review verdict for it; then run: $(rerun_command)"
if [[ -z "${REVIEW_HEAD_SHA:-}" ]]; then
  gh pr merge "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --squash \
    || refuse 1 "the merge call" "gh pr merge $PR --squash failed (error above)" "$merge_refused_next"
elif gh pr merge --help 2>&1 | grep -q -- '--match-head-commit'; then
  gh pr merge "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --squash \
    --match-head-commit "$REVIEW_HEAD_SHA" \
    || refuse 1 "the merge call" "gh pr merge $PR --squash --match-head-commit ${REVIEW_HEAD_SHA:0:12} failed (error above); the head may have moved since the review" "$merge_refused_next"
else
  echo "kookr-merge: installed gh lacks --match-head-commit; pinning the head via the REST API instead"
  merge_pinned_via_api "$REVIEW_HEAD_SHA" \
    || refuse 1 "the merge call (REST, pinned to ${REVIEW_HEAD_SHA:0:12})" "GitHub refused the merge (error above); the head may have moved since the review" "$merge_refused_next"
  cli_merge=0
fi

if [[ "$cli_merge" -eq 1 ]]; then
  # `gh pr merge` can exit 0 after queueing rather than completing. Confirm the
  # PR actually merged before treating it as landed. The REST merge body uses
  # `.merged`, but that is not a `gh pr view --json` field — older (and current)
  # gh list `state`, `mergedAt`, `mergedBy`, `mergeCommit` and reject `merged`
  # (issue #3403). Asking for `merged` made a successful squash-merge look like
  # a failure. `state=MERGED` or a non-null `mergedAt` is the same postcondition
  # on fields gh already supports.
  if ! merged_json="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json state,mergedAt)"; then
    echo "kookr-merge: could not verify whether PR #$PR merged" >&2
    refuse 1 "the merge confirmation" "gh pr view $PR could not read state/mergedAt after the merge call" "run gh pr view $PR${REPO_SLUG:+ --repo $REPO_SLUG} --json state,mergedAt: if it says MERGED, the merge landed; if not, run: $(rerun_command)"
  fi
  if ! printf '%s' "$merged_json" | jq -e \
      '((.state // "") | ascii_upcase) == "MERGED" or ((.mergedAt // null) != null)' \
      >/dev/null 2>&1; then
    echo "kookr-merge: PR #$PR did not merge according to GitHub" >&2
    refuse 1 "the merge confirmation" "GitHub reports $(printf '%s' "$merged_json" | jq -r '"state=\(.state // "?") mergedAt=\(.mergedAt // "null")"' 2>/dev/null || echo 'the pull request as not merged')" "$merge_refused_next"
  fi
  # The merge commit, for the summary only. A separate, best-effort read: the
  # confirmation above asks only for fields every gh has (issue #3403), so a gh
  # that rejects this one can never turn a landed merge into a refusal.
  MERGED_SHA="$(gh pr view "$PR" ${REPO_ARG[@]+"${REPO_ARG[@]}"} --json mergeCommit --jq '.mergeCommit.oid // ""' 2>/dev/null)" || MERGED_SHA=""
fi

# The merge is confirmed. Nothing below may change the exit code.
delete_head_branch || true
sync_local_base_branch || true
report_open_closing_issues || true
summary_merged || true
exit 0
