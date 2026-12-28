---
name: independent-merge-review
group: agent-automation
description: Before an autonomous self-merge, spawn a fresh-context reviewer using a different harness when possible (Antigravity `agy` for Claude Kookr tasks; Claude `claude` for Antigravity Kookr tasks; Codex primary with Claude fallback for other tasks), with same-harness fallback when quotas/availability are exhausted, then post the machine-readable exact-head PR verdict comment yourself. Hard merge gate on kookr-ai/kookr; advisory evidence on repos that document review as advisory.
keywords: independent review, merge gate, self-merge, reviewer verdict, antigravity reviewer, agy lane, codex reviewer, claude fallback, review-skipped-timeout, before merge, autonomous merge, advisory review
related: pre-pr-review, pr-review-triage, git-commit-discipline
---

# Independent Merge Review

> **Requires:** the reviewer specialists at `plugin/reviewer-specialists/` (issue
> #1717). On `kookr-ai/kookr`, also the merge wrapper `scripts/kookr-merge.sh`.
> If the specialists are missing on a **hard-gate** repo, stop and report rather
> than fabricating a verdict. On an **advisory** repo, skip the reviewer and
> continue — do not stall the task.

Autonomous batches were merging PRs in ~1 minute with **zero** review activity —
the only external reviewer would silently drop a PR when it hit its usage limit,
and the flow degraded to no review rather than a fallback (issue #1717). This
skill closes that gap by producing a **fresh-context reviewer verdict bound to
the exact current head.** Whether that verdict **blocks merge** depends on the
repo. Do not treat this skill as a merge gate on every repository.

## Repo policy split (issue #3027)

Classify the current repo once, then follow that lane. Do not mix them.

**Hard gate** — `kookr-ai/kookr`. Every autonomous self-merge must carry a
fresh-context verdict bound to the exact current head. `scripts/kookr-merge.sh`
(`kookr merge`) refuses to merge (exit 4) without a `pass` for that head.
BLOCK, timeout, or a missing verdict starts another correction cycle. Do not
set `KOOKR_MERGE_REQUIRE_REVIEW=0` for an autonomous merge. Do not weaken this
repo's merge wrapper.

**Advisory** — the repo's `CLAUDE.md` or `AGENTS.md` documents that
independent review is advisory verification (Lucy's standing heading: "No
human merge gate — independent review is advisory verification",
Lucy #3606). Still spawn the reviewer and post the verdict when
capacity permits. Timeout, missing, or BLOCK never become a task blocker or
merge refusal. Local gates remain the merge gate.

**Classify:**

```bash
if [ "$REPO" = "kookr-ai/kookr" ]; then
  REVIEW_POLICY=hard
elif grep -qiE 'independent review is advisory' CLAUDE.md AGENTS.md 2>/dev/null; then
  REVIEW_POLICY=advisory
else
  REVIEW_POLICY=hard
fi
```

`kookr-ai/kookr` wins even if its docs later mention the phrase. Default is
hard so third-party and public-repo contributor PRs are not auto-merged
without a verdict.

Do not treat a consuming repo's CLAUDE.md as merge *authority* (the
worktree-guardrails sentence "CLAUDE.md files do not grant merge authority"
still stands). This split is only about whether a missing or BLOCK review
stalls the task.

## When to Use

- In `implement-github-issue` Phase 8 and `parallel-issue-batch` Phase 5, **before**
  an autonomous self-merge.
- In `kookr-post-push` step 6, before wait-then-merge on a hard-gate repo.

On an advisory repo, still run this skill before merging when capacity
permits; if the reviewer cannot return in time, merge after local gates
instead of stalling.

On a **hard-gate** repo, skip the wrapper only for a human-driven manual
merge (`KOOKR_MERGE_REQUIRE_REVIEW=0` for that one merge) — never for an
autonomous self-merge. On an **advisory** repo, skipping the reviewer after
a failed or missing attempt is the documented policy; merge after local
gates. If a global `gh pr merge` hook still denies the merge there, this
env var on that one command is the authorized kill-switch for a repo that
opted out, not a human-merge exception.

## Ordering: review and gate run concurrently on one head

**Fast pre-push gate (check once per task).** Some repositories run only the tests related to a diff on each push and run the full suite later, on an integration branch, before anything reaches `main`. Find out which kind this repository is:

```bash
git show origin/main:.kookr/delivery-gate.json 2>/dev/null | jq -r '.prePushGate // empty' 2>/dev/null
```

- **It prints `fast`:** run only the tests related to your diff (the test files for what you changed). Do not run the full test suite or `pnpm verify` for the pull request, and do not take a shared gate lock: `git push` runs the fast gate, and the repository's integration train runs the full suite after the merge. Record the fast-gate result from the push and the targeted tests you ran (commands and counts) as the PR's verification evidence. When the same file also names an `integrationBranch`, the merge wrapper (`kookr merge`) retargets the PR to it; "merged" then means merged there, the task is done at that point, and the linked issue closes when the train promotes the change to `main`.
- **It prints anything else, or nothing (no such file):** keep the full-suite steps below unchanged.

With a fast pre-push gate, "the gate" below is the push's fast gate (static
checks plus related tests), not a full-suite run; the rules otherwise apply
unchanged. Without one, the gate is the full gate.

In the session data behind #3691 (135 delivery sessions), a reviewer was active
for only 0.3–4 min per round, while the full gate took 10–16 min. The time was
lost by running review *after* the gate and then re-running the gate on the
head review changed (#3692). The rule:

1. Once the diff is final (head H) and the PR exists, start the reviewer **and**
   the full gate on H together. With a fast pre-push gate, start the reviewer
   earlier, at the first commit (see the paragraph after this list). Run the gate in the background (for kookr:
   `git push` with `run_in_background`, which runs the pre-push gate). Draft
   the PR body in the same window.
   **The CI watcher and the reviewer also run in parallel:** start watching the
   PR's checks (`gh pr checks --watch`, or `pnpm check-verification` polling)
   in the background at the same time as the reviewer. Never wait for CI to
   finish before starting the review, or for the review before watching CI.
2. On a hard-gate repo, merge needs both a green gate and a `pass` for H. On an
   advisory repo the verdict is evidence only (see the policy split above).
3. A green full gate that already ran on H before the PR was opened counts; do
   not run it a second time. The gate runs once per head, never once per fix.
4. Any change that is not a delta-eligible edit (next section) makes a new head
   H'. H' needs a new review and a new full gate; after a BLOCK, that review is
   the short fix check of §4a, not a second full review. While fixing, iterate with
   targeted tests (`pnpm test:changed` or the touched files).
5. Wait only on a notification, PID, or exit-marker file (see §5), never a
   `pgrep -f` loop.

Before the PR exists there is no `$PR` to post a verdict on. With a fast
pre-push gate, this reviewer is the only review (`pre-pr-review` §8, "One review
pass"): start it at the first commit, before the PR exists, and post its
verdict once the PR is open. Without a fast pre-push gate, the `pre-pr-review`
specialist panel covers the stage before the PR.

## Delta re-review after a PASS

**Amending after a PASS usually invalidates it.** A PASS binds to the exact
`review-head-sha`. `git commit --amend`, a rebase, a squash, or any new commit
produces a different sha, so the old PASS no longer applies — even when the
content looks unchanged — and `kookr merge` refuses it. One exception: when the
PASS carries `review-patch-id:` and a rebase left every file the PR changes
untouched, the patch id still matches and `kookr merge` accepts the PASS with no
new review. The three shared reference pages `docs/reference/environment-variables.md`,
`docs/reference/api.md` and `docs/reference/cli.md` are an exception: the id binds
them by the PR's own changed lines, not by the whole file, so a rebase onto a base
that added different rows to one of them also keeps the id (see the header of
`scripts/review-patch-id.sh`). Do not request one: a later head with the same `review-patch-id` as
the latest PASS is already reviewed. After any other change,
run a new review for the new head (a full review, or the delta review below
when it qualifies). Never re-post or edit an old PASS with the new sha.

A PASS binds to one head. After a PASS, if the only change since the reviewed
head is a **comment-only or typo-only edit** (no executable code, test, config,
skill/playbook/`CLAUDE.md` text, hook or script file, or documented contract such
as an API reference), the next verdict may come from a **delta review**:

- The implementer gives the reviewer the last-PASS sha. The reviewer checks it
  against the latest `pass` comment, reads only `git diff <that-sha>..HEAD`, and
  returns BLOCK if the diff is outside this category.
- The reviewer is still fresh-context at the §2 strength and returns its verdict
  text; you post the normal marked verdict comment (§3), including `review-lane`
  and the new `review-head-sha`. The merge wrapper still needs that exact-head
  `pass`.
- The full gate is **not** re-run for such an edit; the earlier green run stands.

Without a `review-patch-id:` line on the PASS, a rebase gets the same treatment only when the sole change is the PR's own
`plugin.json` version line re-bumped after a conflict, and none of the commits
pulled in from `main` touch files the PR touches. Anything else, including docs
that define agent behavior or a contract, needs a full review and gate.

## The verdict comment contract

After the reviewer returns its text, **you** (the author task) post **one** PR
comment whose body carries these machine-readable lines (§3; the merge gate and
the `review:coverage` metric parse them; the literals live in
`src/core/independent-review.ts`):

```
<!-- kookr-independent-review -->
kookr-review-verdict: pass        # or: block
review-lane: agy                  # or: claude | codex (cross-harness primary: agy for Claude tasks, claude for Antigravity tasks)
review-lane-fallback: <reason>    # ONLY when primary cross-harness lane exited 3 / quota exhausted
review-head-sha: <full HEAD sha the reviewer actually reviewed>
review-patch-id: <id>             # only when the repo has scripts/review-patch-id.sh

## Independent reviewer verdict: PASS
<one-paragraph summary; for BLOCK, a numbered list of confirmed findings>
```

**`review-patch-id:` (optional).** When the repository has
`scripts/review-patch-id.sh`, also record the id of the exact file versions the
PR changes: `git fetch origin <base>` then
`bash scripts/review-patch-id.sh origin/<base>`, where `<base>` is the PR's base
branch. It lets the `pass` survive a rebase that does not touch the files the
PR changes, so a moved head does not force a second review. Omit the line when
the script is absent.

On a **hard-gate** repo, the merge wrapper depends on:

- **`kookr-review-verdict: block`** ⇒ merge is refused (exit 4). An explicit
  block is never overridden by the timeout label.
- **`kookr-review-verdict: pass`** with a `review-head-sha` matching the PR's
  current head ⇒ merge allowed. A missing or older binding is refused — re-run
  the reviewer after any new commit.
- A **`block` is sticky for the exact head it reviewed**: a later `pass` bound to
  that same `review-head-sha` (a re-poll of identical content) does **not** clear
  it — the merge is refused (`sticky-block`). Only a **new commit** with its own
  fresh `pass` clears a block.
- The **latest** verdict comment wins **across heads**, so the fix-and-re-review
  loop is honored: block → fix (new commit) → post a fresh `pass` for the new head.
- Only verdict comments written by someone with **write access** to the
  repository count: GitHub's author association must be `OWNER`, `MEMBER` or
  `COLLABORATOR`. On a public repository anyone can post a comment carrying the
  marker, so a `pass` or `block` from anyone else is ignored. Post the verdict
  from the operator's own `gh` account, never from an account without write
  access.

On an **advisory** repo those lines are evidence. Post them when the reviewer
returns; do not refuse merge or stall the task if they are missing, stale, or
`block`.

## Protocol

### 1. Stage the diff and pick the lane (with fallback)

Capture the diff the reviewer will judge and the exact head it reviews:

```bash
HEAD_SHA="$(git rev-parse HEAD)"
BASE="${BASE_REF:-origin/main}"
git diff "$BASE"...HEAD > /tmp/kookr-review-$PR.diff
```

#### Cross-harness pairing for Claude and Antigravity Kookr tasks (with quota fallback)

When you are running inside a Kookr task (`KOOKR_TASK_ID` is set), use a
**different harness** for independent review whenever possible:

- **Claude Kookr tasks (`KOOKR_AGENT_TYPE=claude-code` or `claude`):**
  - **Primary lane: Antigravity (`agy`).** Run `agy-review-lane.mjs` (below) and
    record `review-lane: agy`.
  - **Fallback (only when Antigravity is unavailable or quota-exhausted):** if
    `agy-review-lane.mjs` exits `3` (quota/rate-limit error, binary missing, auth
    error, or timeout after one retry), fall back to a fresh-context Claude
    reviewer (`Agent` tool at the §2 strength floor), record `review-lane: claude`,
    and include `review-lane-fallback: agy unavailable (<reason>)` in the verdict
    comment.
- **Antigravity Kookr tasks (`KOOKR_AGENT_TYPE=agy-cli`, `agy`, or `antigravity`):**
  - **Primary lane: Claude Code (`claude`).** Run `claude-review-lane.mjs`
    (below) and record `review-lane: claude`.
  - **Fallback (only when Claude is unavailable or quota-exhausted):** if
    `claude-review-lane.mjs` exits `3` (quota/rate-limit error, binary missing,
    auth error, or timeout after one retry), fall back to a fresh-context
    Antigravity reviewer (`agy-review-lane.mjs` or a fresh-context
    `invoke_subagent` blind to implementer reasoning at the §2 strength floor),
    record `review-lane: agy`, and include
    `review-lane-fallback: claude unavailable (<reason>)` in the verdict comment.

`scripts/kookr-merge.sh` (`kookr merge`), `scripts/deliver.ts` (`pnpm deliver`),
and `plugin/hooks/delivery-step-stop.mjs` enforce this deterministically:
a `pass` verdict from another lane **without** a non-empty
`review-lane-fallback:` line (or with an omitted `review-lane:`) is refused with
exit 4 (`wrong-lane`). Never skip the primary cross-harness lane when it is
available; only fall back to the same harness when the primary lane fails with
exit `3` (quota exhausted / unavailable). Even a docs-only or test-only
lint-level pass follows the same cross-harness pairing.

**Antigravity lane script (primary for Claude tasks; fallback for Antigravity tasks).**
Do not call `agy -p` by hand. Write the reviewer prompt (§2) to a file and run
it as below. The prompt must name the diff file by path rather than inline it:
the script refuses a prompt over 100 KB (exit 2).

```bash
LANE_SCRIPT="${CLAUDE_PLUGIN_ROOT:-plugin}/skills/independent-merge-review/scripts/agy-review-lane.mjs"
node "$LANE_SCRIPT" --prompt-file /tmp/kookr-review-$PR.prompt.md --repo-dir "$PWD" \
  > /tmp/kookr-review-$PR.agy.md
case $? in
  0) LANE=agy ;;     # reviewer's final message is in the .agy.md file
  3) echo "Antigravity lane unusable (see stderr); retry once, then fall back to fresh-context Claude with review-lane-fallback:" >&2 ;;
  *) echo "Antigravity lane script usage error" >&2 ;;
esac
```

The script closes stdin (`</dev/null`), runs `agy` in read-only plan+sandbox mode
(`--mode plan --sandbox --dangerously-skip-permissions`, without
`--disable-slash-commands`, which disables `--mode plan`), puts `-p <prompt>`
last, strips the implementer's Kookr task-identity env vars (`KOOKR_TASK_ID`,
`KOOKR_PARENT_TASK_ID`, `KOOKR_AGENT_ID`, `KOOKR_AGENT_TYPE`) so the reviewer
starts clean, checks availability with a low-effort preflight
(`KOOKR_AGY_REVIEW_PREFLIGHT_TIMEOUT`, default 60 s), and runs the review at
`--effort high` (`KOOKR_AGY_REVIEW_TIMEOUT`, default 540 s, fitting the 10-minute
budget in §5). Optional overrides: `KOOKR_AGY_BIN` (default `agy`) and
`KOOKR_AGY_REVIEW_MODEL` (unset = `agy`'s configured default).

**Claude lane script (primary for Antigravity tasks).** Do not call `claude -p`
by hand. Write the reviewer prompt (§2) to a file and run it as below. The
prompt must name the diff file by path rather than inline it: the script refuses
a prompt over 100 KB (exit 2).

```bash
LANE_SCRIPT="${CLAUDE_PLUGIN_ROOT:-plugin}/skills/independent-merge-review/scripts/claude-review-lane.mjs"
node "$LANE_SCRIPT" --prompt-file /tmp/kookr-review-$PR.prompt.md --repo-dir "$PWD" \
  > /tmp/kookr-review-$PR.claude.md
case $? in
  0) LANE=claude ;;  # reviewer's final message is in the .claude.md file
  3) echo "Claude lane unusable (see stderr); retry once, then fall back to fresh-context Antigravity with review-lane-fallback:" >&2 ;;
  *) echo "Claude lane script usage error" >&2 ;;
esac
```

The script pipes the prompt on stdin (so EOF closes cleanly and dash-leading
prompts never collide with flags), runs `claude` with `--safe-mode --restricted`
(skipping hooks, plugins, MCP servers, and user/project/local settings files
while preserving auth), strictly read-only file tools
(`--permission-mode dontAsk --tools Read,Grep,Glob --allowedTools Read,Grep,Glob`
with no `Bash`/`Edit`/`Write` and `--add-dir` for the staged diff directory),
`--no-session-persistence --disable-slash-commands`, strips the implementer's
Kookr task-identity and nested-Claude env vars (`KOOKR_TASK_ID`,
`KOOKR_PARENT_TASK_ID`, `KOOKR_AGENT_ID`, `KOOKR_AGENT_TYPE`, `CLAUDECODE`,
`CLAUDE_CODE_ENTRYPOINT`), checks availability with a low-effort preflight
(`KOOKR_CLAUDE_REVIEW_PREFLIGHT_TIMEOUT`, default 60 s), and runs the review at
`--effort high` (`KOOKR_CLAUDE_REVIEW_TIMEOUT`, default 540 s). Optional
overrides: `KOOKR_CLAUDE_BIN` (default `claude`) and `KOOKR_CLAUDE_REVIEW_MODEL`
(unset = `claude`'s configured default).

#### Other tasks (Codex, Grok Build, OpenCode, manual sessions): Codex primary, Claude fallback

For other tasks (Codex, Grok Build, OpenCode, or manual
non-Kookr sessions), choose the reviewer lane as below. **Codex is the primary
lane; Claude is the fallback.** On a hard-gate repo, zero-review merges must
stay unreachable when Codex is rate-limited.

**Why this lane order (do not mistake it for a cross-vendor guarantee).** The
value this review adds is **fresh context + exact-head binding + the hard gate**
— an independent pass that the implementer's narrative cannot steer, bound to
the sha that actually merges. It is **not** a claim that a *different vendor*
catches more bugs: re-slicing 591 verdicts by implementer vendor found no
cross-vendor effect (same-vs-cross 5.6% vs 3.1%, p=0.20), and the clearest
real catch was fully same-vendor. Codex is primary only for **availability**
(so the Claude fallback keeps zero-review merges unreachable), not because
same-vendor review is weaker. A same-vendor fallback is therefore acceptable —
**provided it runs at the strength floor in §2**, which is the real protection.

- **Codex lane (primary):** run the lane script (below); from inside Codex,
  `spawn_agent` or a `codex-cli` child task also work. If Codex is **unavailable or
  rate-limited** — the script exits 3, the spawn errors, the agent reports a
  usage/quota limit, or it returns no verdict within the budget below — **fall
  back to the Claude lane** at once; do not retry Codex. On a hard-gate repo, do
  not degrade to no review. On an advisory repo, if both lanes fail, continue to
  merge after local gates.
- **Claude lane (fallback):** spawn a Claude reviewer subagent via the `Agent`
  tool.

Record which lane produced the verdict in `review-lane:`. On fallback, record
the reason the script printed.

**Codex lane script.** Do not call `codex exec` by hand. Write the reviewer
prompt (§2) to a file and run it as below. The prompt must name the diff file by
path rather than inline it: the script refuses a prompt over 100 KB (exit 2).

```bash
LANE_SCRIPT="${CLAUDE_PLUGIN_ROOT:-plugin}/skills/independent-merge-review/scripts/codex-review-lane.mjs"
node "$LANE_SCRIPT" --prompt-file /tmp/kookr-review-$PR.prompt.md --repo-dir "$PWD" \
  > /tmp/kookr-review-$PR.codex.md
case $? in
  0) LANE=codex ;;   # reviewer's final message is in the .codex.md file
  3) LANE=claude ;;  # Codex unusable here (reason on stderr): use the Claude lane now
  *) echo "lane script usage error"; LANE=claude ;;
esac
```

The script closes stdin (`codex exec` otherwise waits on "Reading additional
input from stdin..." until killed), passes the model from
`KOOKR_CODEX_REVIEW_MODEL` (unset = Codex's configured default), and makes a
short preflight call first (`KOOKR_CODEX_REVIEW_PREFLIGHT_TIMEOUT`, default 25 s).
The review call always runs at high reasoning effort, whatever the host's Codex
config says, to hold the §2 strength floor.
A model the API rejects (`model_not_found`), a quota error, a hung preflight, a
failed or timed-out review (`KOOKR_CODEX_REVIEW_TIMEOUT`, default 570 s so the preflight plus the review fit the 10-minute budget in §5), or a
missing `codex` binary all exit **3**. Choosing the host's default Codex model is
an operator setting, not part of this skill.

**Sandbox needs bubblewrap on Linux.** The script runs Codex with
`--sandbox read-only` (`KOOKR_CODEX_REVIEW_SANDBOX` overrides). On Linux, Codex
runs its tools through bubblewrap (`bwrap`), and without it the run aborts with
no verdict (agents have reported this even with `danger-full-access`). So when `bwrap` is not on `PATH`
the script exits 3 before calling Codex: take the Claude lane, record
"Codex lane unavailable: bubblewrap not installed", and tell the operator that
installing the `bubblewrap` package enables the Codex lane. Do not work around it
by dropping the sandbox.

### 2. Spawn the reviewer FRESH-CONTEXT (blind to the implementer)

The reviewer MUST run in a **fresh context with no shared session** with the
implementer — it sees the diff, the issue, and the repo, but **not** the
implementer's reasoning, plan, or self-report. That independence is the whole
point: a reviewer told "the author says this is fine" is not an independent
check.

**Strength floor (do not spawn a weak reviewer).** This is the gated,
defect-catching pass — spawn it at **full reviewing strength**: the lane's
strong default reasoning model at high effort (the Codex reviewer at its
standard high-reasoning setting; the Claude fallback on the session's strong
default model — e.g. an Opus-class model — **never** a cheap/nit-tier model
such as the one the `pre-pr-review` `lint-like` lane now runs on). The reviewer
is never downgraded to save tokens: a cheap pass here would silently weaken the
one hard merge gate, and under a Codex outage the same-vendor Claude fallback is
only safe *because* it holds this floor. If you cannot spawn at the floor, treat
it as a reviewer failure (fall back / timeout path), not as a cheaper review.
The one exception is the lint-level pass for a docs-only or test-only diff in a
fast-gate repository (`pre-pr-review` §8, "One review pass"), which may run on
the cheap `lint-like` model.

Reuse the reviewer-specialist prompts (`plugin/reviewer-specialists/`), at
minimum `correctness-specialist.md`, prefixed with the fan-out marker header
(see `pre-pr-review` §8). With a fast pre-push gate, this reviewer replaces the
panel, so include every body `select-specialists.sh` selects (`correctness`,
`test` when listed, and the `lint-like` bodies) and ask for one labelled
verdict per concern. Give the reviewer only:

- `{repoDir}` — the worktree path
- the staged diff (`/tmp/kookr-review-$PR.diff`) and changed-file list
- the issue number/body (acceptance criteria) — the *requirements*, not the
  implementer's narrative

**Never give the reviewer the pre-PR review pack** (the `--review-out` file
from `kookr context-pack`, e.g. `/tmp/issue-<N>.review.md`) or any other
context pack. That pack is written for the implementer's own specialists and
carries the implementer's summaries and framing; a reviewer that reads it is no
longer blind to the implementer. Build the reviewer prompt only from the three
inputs above.

**Mutation checks and temp directories (put this rule in the reviewer prompt).**
For a mutation check, run `kookr mutation-check` from the checkout under review
instead of building a scratch copy by hand: it makes one line change in a
throwaway git worktree, runs the test before and after, prints `killed` or
`survived`, and removes the worktree. Example: `kookr mutation-check --file src/limits.ts --line 17 --from 'n < MAX' --to 'n <= MAX' --vitest src/limits.test.ts`
(`--help` lists the options; use `-- <test command>` for a runner other than
vitest). Create any other scratch directory with `mktemp -d "<scratchpad>/<name>.XXXXXX"` (the session scratchpad directory, or `/tmp` when there is none), note the path it prints, and remove it by that literal path, for example `rm -rf /tmp/claude-1000/<session>/scratchpad/mut.ab12cd`. Never run `rm -r` on a path built from a variable or a command substitution (`rm -rf "$(cat f)"`, `rm -rf "$DIR"`): Claude Code asks a human before running it even in bypass mode, so an unattended task stalls until someone answers (issue #3867).

Instruct the reviewer to return a verdict:

- **BLOCK** if it finds any **confirmed** correctness or safety defect (a bug it
  can point at with a concrete failure scenario, not a style nit or a
  speculation), or a small `defect` (classes below) in round 1, or in round 2
  on a line the fix diff changes.
- **PASS** otherwise. Nits never block — note them, verdict stays PASS.

**Finding classes (put this list in every reviewer brief, issue #3903).** The
reviewer, not the implementer, puts each finding in one class:

- **critical:** a correctness defect (wrong behaviour with a concrete failure
  scenario), possible data loss, or a security weakness. Always blocks.
- **`defect`, small:** wrong or missing behaviour, a real test gap on new code,
  or a doc that is now false, whose fix stays within the files the PR already
  touches (plus their tests), needs no design choice, and takes a few minutes.
  Examples: a missing test for a new branch, a doc line that is now false, a
  wrong message. It blocks in round 1, and in round 2 on a line the fix diff
  changes, so it is fixed inside the PR before merge.
- **`defect`, larger:** a `defect` that is not small: its fix touches other
  files, needs a design choice, or is a separate piece of work. It does not
  block; it goes into the PR's one follow-up issue (§4a rule 4).
- **`nit`:** style, wording, duplication, optional test polish, a convention
  break or dead code that changes no behaviour. It never blocks, is never fixed
  on request and is never filed: it stays in the verdict comment only. The
  implementer may fix a nit that sits in lines they are already changing.
- **Not a finding: "ship it switched off".** A finished feature ships on by
  default. On a change that is easy to undo, never block on, and never file a
  follow-up asking for, an off-by-default flag, a shadow or log-only mode, a
  staged rollout, a soak period or an evaluation gate. A kill switch is fine.
  Asking for a gate is a valid finding only when turning the change on is hard
  to undo or reaches outside the host: it deletes or migrates data, spends
  money beyond normal model usage, sends something to a third party, or needs
  a credential or service the host may not have.

In round 1, critical findings and small defects block (§4a has the later
rounds); small defects, larger defects and nits are all **non-critical**. When the reviewer
replaces the panel (fast pre-push gate), the findings the panel used to block on
fall into these classes: a changed runtime path with no test and documentation
the diff made false are `defect`s (small when the fix stays in the PR's files);
a convention break or dead code is a `nit`. Each finding in the verdict carries
its class.

Also tell the reviewer how many `kookr-review-verdict: block` comments the PR
already carries, and pass it those comments. They are reviewer output, not your
reasoning, so the reviewer stays blind. The round number decides which brief
the reviewer gets (§4a):

- **Round 1 (no BLOCK on the PR yet): the full review.** Put this in the
  brief: "Time budget: about 8 minutes. Review the whole PR diff. Run any
  matching trigger-gated check in `correctness-specialist.md` (sibling-caller
  parity table, boundary-case matrix, compact plain-text interleaving trace,
  and scope-claim check against concrete claims in the PR title/commit message
  when present) and emit a compact `Triggered checks` section (or
  `skipped — no trigger matched`). Run mutation checks (change a line, see
  whether a test fails) only on runtime lines this PR changes. Tag each finding
  critical, small `defect`, larger `defect` or `nit` (the finding classes in
  this brief). BLOCK on critical findings and small defects, listing every
  small defect so all of them are fixed in one commit. List larger defects and
  nits under `Follow-ups`; they do not block."
- **Round 2 and later (the PR carries a BLOCK): the fix check.** It is short,
  not a second full review. Give the reviewer, on top of the inputs above, the
  latest BLOCK comment and the **fix diff**: the change from the head that
  BLOCK reviewed (its `review-head-sha`, `PREV` below) to the new head.

  ```bash
  PREV=<review-head-sha of the latest block comment>
  git cat-file -e "$PREV^{commit}" 2>/dev/null || git fetch --quiet origin "$PREV"
  if git merge-base --is-ancestor "$PREV" HEAD; then
    git diff "$PREV" HEAD > /tmp/kookr-review-$PR.fix.diff
  else  # the branch was rebased since: compare the two versions of the PR
    git range-diff "$(git merge-base "$BASE" "$PREV")..$PREV" \
      "$(git merge-base "$BASE" HEAD)..HEAD" > /tmp/kookr-review-$PR.fix.diff
  fi
  ```

  If the fix diff comes out empty or a command fails, the round has no fix to
  check: run the round-1 full review instead. In `range-diff` output, the
  changed lines are the ones the inner diff adds or removes.

  Put this in the brief: "Time budget: about 4 minutes. For each blocking
  finding of the latest BLOCK, confirm it is fixed or say why it is not.
  Then review only the lines the fix diff changes. Run no mutation checks
  outside those lines. Tag each new finding critical, small `defect`, larger
  `defect` or `nit` (the finding classes in this brief). A new non-critical
  finding on a line the fix diff does not change goes under `Follow-ups` and
  does not block. In round 2, a new small defect on a line the fix diff
  changes blocks. From round 3 on (the PR carries two or more BLOCKs), only
  critical findings block: a new small defect is a follow-up, and an unfixed
  non-critical finding of the latest BLOCK no longer blocks. A new nit never
  blocks. A new critical finding
  blocks wherever it is."

  Paste the finding-class list above into both briefs; the reviewer sees
  nothing else of this skill.

  The full PR diff stays available as context, so the reviewer can follow a
  changed line into code it calls. This fix check is not the "delta review
  after a PASS" above: that one accepts only comment or typo edits, while this
  one accepts any fix.

The strength floor applies to both briefs. The budgets are targets inside the
10-minute limit of §5, not new timeouts.

### 3. Post the verdict comment

The reviewer returns plain text (do not ask it to run `gh pr comment` itself).
Translate the reviewer's result into the contract above and post it yourself. If
a fresh-context reviewer already posted an unmarked free-form PASS comment on
this exact head, convert its summary into this marked block instead of
re-running the full review:

```bash
# Patch id of the reviewed diff, only where the repo ships the script.
PATCH_ID_LINE=""
if [ -f scripts/review-patch-id.sh ]; then
  BASE=$(gh pr view "$PR" --repo "$REPO" --json baseRefName --jq .baseRefName)
  git fetch --quiet origin "$BASE" \
    && PATCH_ID=$(bash scripts/review-patch-id.sh "origin/$BASE" "$HEAD_SHA") \
    && PATCH_ID_LINE="review-patch-id: $PATCH_ID"
fi
cat > /tmp/kookr-verdict-$PR.md <<EOF
<!-- kookr-independent-review -->
kookr-review-verdict: ${VERDICT}      # pass | block
review-lane: ${LANE}                  # agy | claude | codex (cross-harness primary: agy for Claude tasks, claude for Antigravity tasks)
${FALLBACK_LINE}
review-head-sha: ${HEAD_SHA}
${PATCH_ID_LINE}

## Independent reviewer verdict: $(printf '%s' "$VERDICT" | tr '[:lower:]' '[:upper:]')
${SUMMARY_AND_FINDINGS}
EOF
gh pr comment "$PR" --repo "$REPO" --body-file /tmp/kookr-verdict-$PR.md
```

### 4. Resolve a BLOCK before merging (hard-gate only)

On a **hard-gate** repo, BLOCK refuses the merge. For **each** confirmed
finding, do exactly one:

- **Fix it** — implement the fix, commit, push. The head SHA changes, so you MUST
  re-run this skill and post a fresh verdict for the new head. That review uses
  the round-2 brief of §2 (the fix diff), not a second full review.
- **Rebut it** — if the finding is wrong, post a PR comment explaining why, then
  re-run the reviewer so it can confirm and return a fresh `pass` (which you
  then post via §3). A rebuttal is
  not a merge authorization on its own; only a `pass` verdict is.

**Whole-class fixes.** If a second BLOCK round names the same defect class as
the first (for example "unquoted path" or "missing null check"), do not fix one
instance and re-review. Spawn a new fresh-context reviewer, give it only the
class name from the BLOCK comment, and ask it to list **every** instance in the
lines the PR changes, plus other call sites of the same function or the same
pattern in files the PR touches. It returns a list, not a verdict. Fix them all,
then request the next review; that review is the counted §6 iteration. From
review 3 on this applies only to a critical class, because the §4a round cap
turns the other classes into follow-ups. In review 2, instances of a
non-critical class on lines the fix did not change are follow-ups too.
In the #3691 sample, one PR took 12 BLOCK rounds and another 8, each round
finding one more instance of the same class (analyst-reported).

Never edit an old BLOCK comment to say pass — post a new verdict comment; the
gate reads the latest.

On an **advisory** repo, post the BLOCK as evidence. Do not stall or refuse
merge because of it. Fix confirmed findings when they are cheap and clearly
right; otherwise merge after local gates and leave the BLOCK on the PR.

### 4a. Round rules: full review once, then fix checks; after two BLOCKs only critical findings block (hard-gate)

Of 56 reviewed pull requests in the 10–15 Nov 2026 sample, 13 were blocked at
least once, and those then took a median of 3 rounds (mean 4.1). Most of the
extra rounds were spent on findings that could have waited. In the first batch
after the fast gate went live (#3844), the review loop took 30–38 minutes per
blocked pull request, against 8–16 minutes of implementation: round 2 was a
second full review that raised a new non-critical finding on code round 1 had
already read, which forced a round 3. Every one of those blocking findings was
non-critical. On the evening of 15 Nov, about 50 of 56 new issues came from
review follow-ups, many of them nits (#3903): rule 4 keeps nits out of the
backlog and sends defects through the issue budget. The rules:

1. **Count the rounds from the PR, not from memory.** The round count is the
   number of verdict comments (those carrying `<!-- kookr-independent-review -->`)
   whose verdict is `block`, counting at most one per `review-head-sha`, so a
   re-poll on the same head is not a new round. Give the
   reviewer that count with the comments (§2). The review in progress is round
   count + 1.
2. **Round 1 is the full review** (§2 round-1 brief, about 8 minutes). Critical
   findings and small defects block. Larger defects and nits are follow-ups
   (rule 4). The implementer fixes every small defect in one commit, so small
   real findings are fixed inside the PR before merge (operator decision,
   #3903), and round 2 only has to confirm the fixes.
3. **Round 2 and later are fix checks** (§2 round-2 brief, about 4 minutes):
   confirm each blocking finding of the latest BLOCK is fixed, then review
   only the lines the fix diff changes. What blocks:

   | Finding | Round 2 | Round 3 and later |
   |---|---|---|
   | A blocking finding of the latest BLOCK, not fixed | blocks | blocks only if critical |
   | New, critical, anywhere in the PR | blocks | blocks |
   | New, small `defect`, on a line the fix diff changes | blocks | follow-up |
   | New, larger `defect`, on a line the fix diff changes | follow-up | follow-up |
   | New, non-critical, on a line the fix diff does not change | follow-up | follow-up |
   | New `nit`, anywhere | follow-up | follow-up |

   **Critical** means a correctness defect, possible data loss or a security
   weakness (§2); it blocks in every round. From round 3 on (the PR already
   carries two or more BLOCKs) this is the round cap: only critical findings
   block.
4. **Follow-ups go into the verdict; only defects reach an issue, at most one
   per PR, through the issue budget.** The reviewer lists every non-blocking
   finding under `Follow-ups`, each with its class, the file, the line and
   what is wrong. With nothing blocking, the verdict is `pass`. Then:

   - **Nits stay in the verdict comment.** They are never filed as an issue
     and never fixed on request.
   - **Defects** (larger ones, and small ones a later round left as
     follow-ups) go into **one** issue for the whole PR, with one checklist
     item per defect. The Codex lane runs read-only, so the session that posts
     the verdict files it, before posting, and links it from the verdict body.
     Do this at **every** verdict that lists defect follow-ups, a BLOCK
     included, so none is lost when a later round adds nothing or the PR ends
     in a recorded blocker.
   - **An earlier round of this PR already filed the issue:** add the new
     items to it (`gh issue edit --body-file`, and `--title` when the files
     change) instead of opening a second. **Preserve** the existing
     `<!-- kookr-review-followup: ... -->` lineage marker verbatim and **never
     increment** `depth` when updating the same PR's follow-up issue. This opens
     nothing, so it needs no budget.
   - **Otherwise the filing goes through the issue budget and the logged
     dedupe** of `github-issue-workflow` §1 (`kookr emission plan`, then
     `kookr emission dedupe`). When a matching open issue exists, the
     checklist goes on it as a comment. When the budget refuses, or either
     check fails, no issue is opened: the checklist stays in the verdict
     comment on the PR, under "Follow-ups (defects, not filed: issue
     budget)", and the candidate is logged with `kookr emission defer`.
     Never fall back to a bare `gh issue create`.
   - **Title and label.** The issue carries the one label `review-followup`
     (created if missing). Its title, its first line, names the files the
     defects touch, and the body repeats them on its first line, so a later
     task can bundle follow-ups by file. Leading with the files also keeps the
     dedupe honest: a generic "Follow-ups from the review of #N" title matched
     another PR's follow-up issue at 0.94 similarity, while file-led titles
     for different files stayed near 0.2.
   - **Lineage marker and recursion-depth cap (`maxFollowupDepth = 2`, #4624).**
     Every newly created `review-followup` issue body includes
     `<!-- kookr-review-followup: depth=<N> root=<PR_or_issue> -->`. Root
     feature/non-followup PRs are `depth 0`, a first follow-up issue is
     `depth 1`, and a follow-up from that issue is `depth 2`; auto-filing is
     blocked when `newIssueDepth > 2` (i.e., `>= 3`). Always ensure the
     `review-followup` label is created and applied (`gh label create
     review-followup --repo "$REPO"` + `--label review-followup`).
     - **Single-issue PR:** read the marker from the **linked issue body
       only** (`gh issue view <N> --json body`), never comments (dedupe-match
       comments can carry a different marker). A missing marker — or a PR with
       no linked issues — defaults to `depth 0`.
     - **Multi-issue child bundle PR (`#4621`/`#4623`):** compute
       **`max(allLinkedIssueDepths) + 1`** across each linked issue's body
       only — never reset to `1` just because one bundled issue lacked a
       marker. Carry `root` from the deepest linked issue (on ties, pick the
       lowest issue number's `root`; when starting from `depth 0`, use `#<PR>`).
     - **When `newIssueDepth > 2` (cap reached):** Critical / P0 / P1 /
       regression introduced by this PR still **BLOCK** the PR (fix in-PR —
       never silently drop). For non-blocking / pre-existing defects, do not
       call `gh issue create`: record them in the PR verdict comment under
       `Follow-ups (depth cap reached — human triage)` and defer with
       `kookr emission defer` and reason `"review-followup depth cap
       (depth=$NEW_DEPTH > 2)"` (append `--reason-code deferred_depth_cap`
       only when the installed `kookr` CLI supports it; `origin/main` rejects
       unknown flags).

   ```bash
   FILES="<file>, <file>"   # the files the defect items touch
   TITLE="Review follow-ups: $FILES (#$PR)"
   NEW_DEPTH="<max(allLinkedIssueDepths) + 1>"   # body only; missing/none => 0; cap is 2
   ROOT="<root PR or issue>"                     # deepest linked root (lowest # on ties), or "#$PR"
   # Quoted heredoc: findings quote code in backticks, which an unquoted one would run.
   { printf 'Files: %s\n\nDefects from the independent review of #%s that were not fixed in it. Nits stay in the verdict comment.\n\n' "$FILES" "$PR"
     printf '<!-- kookr-review-followup: depth=%s root=%s -->\n\n' "$NEW_DEPTH" "$ROOT"
     cat <<'BODY'
   - [ ] <file>:<line> <what is wrong> (round <n>)
   BODY
   } > /tmp/kookr-followups-$PR.md
   case "${NEW_DEPTH:-}" in
     ''|*[!0-9]*)
       # Fail closed on missing or non-decimal NEW_DEPTH: defer instead of filing.
       kookr emission defer --repo "$REPO" --title "$TITLE" \
         --source independent-merge-review \
         --reason "review-followup invalid NEW_DEPTH=${NEW_DEPTH:-unset}"
       FOLLOWUP="not filed: invalid depth"
       ;;
     *)
       if [ "$NEW_DEPTH" -gt 2 ]; then
         # Depth cap reached (maxFollowupDepth = 2): defer non-blocking defects instead of filing.
         kookr emission defer --repo "$REPO" --title "$TITLE" \
           --source independent-merge-review \
           --reason "review-followup depth cap (depth=$NEW_DEPTH > 2)"
         FOLLOWUP="not filed: depth cap reached"
       else
         # Budget and logged dedupe first (github-issue-workflow §1). A failed check opens nothing.
         PLAN=$(kookr emission plan --repo "$REPO" --requested 1 --json) || PLAN=""
         ALLOWED=$(printf '%s' "$PLAN" | jq -r '.plan.allowedBudget // 0' 2>/dev/null)
         DEDUPE=$(kookr emission dedupe --repo "$REPO" --title "$TITLE" --json 2>/tmp/kookr-dedupe-$PR.log) || DEDUPE=""
         cat /tmp/kookr-dedupe-$PR.log 2>/dev/null || true
         MATCH=$(printf '%s' "$DEDUPE" | jq -r 'select(.isDuplicate == true) | .match.number' 2>/dev/null)
         if [ -n "$MATCH" ]; then
           gh issue comment "$MATCH" --repo "$REPO" --body-file /tmp/kookr-followups-$PR.md
           FOLLOWUP="#$MATCH"
         elif [ -n "$DEDUPE" ] && [ "${ALLOWED:-0}" -ge 1 ] 2>/dev/null; then
           gh label create review-followup --repo "$REPO" --color c5def5 \
             --description "Defects left by an independent review; one issue per PR" 2>/dev/null || true
           URL=$(gh issue create --repo "$REPO" --title "$TITLE" --label review-followup \
             --body-file /tmp/kookr-followups-$PR.md)
           FOLLOWUP="#${URL##*/}"
         else
           kookr emission defer --repo "$REPO" --title "$TITLE" \
             --source independent-merge-review --reason "issue budget refused or a check failed"
           FOLLOWUP="not filed: issue budget"
         fi
       fi
       ;;
   esac
   ```

5. **The capped pass needs a new head.** The merge wrapper keeps a BLOCK sticky
   for the head it reviewed (`sticky-block`), so a `pass` on the head that got
   the second BLOCK is refused. Commit the round-2 fixes first; the third
   review runs on that new head. If you rebut some round-2 findings, rebut
   them on the PR and push the fixes you do accept. If you rebut all of them,
   no fix means no new head, and the wrapper refuses any `pass` on that head:
   either make a change the findings call for, or record a blocker for the
   operator. An empty commit does not help, because the BLOCK's
   `review-patch-id` still matches.
6. The merge rule does not change: the latest verdict must be a `pass` bound to
   the current head (or to its `review-patch-id`).

**Worked example.** PR #4100 changes `src/core/task-archive.ts` and its test.

- **Review 1 on H1** (`a1b2…`), the full review, finds four things: one small
  defect, one larger defect and two nits. The larger defect is a follow-up, so
  the session runs the rule 4 block: the dedupe finds no match and the budget
  allows one issue, so it files #4101, "Review follow-ups:
  src/cli/tasks-prune.ts (#4100)", labelled `review-followup`, with one
  checklist item. The nits are not filed. It posts:

  ```
  <!-- kookr-independent-review -->
  kookr-review-verdict: block
  review-lane: codex
  review-head-sha: a1b2...
  review-patch-id: 7a6b...

  ## Independent reviewer verdict: BLOCK
  Round 1 of the review, the full review.

  1. [small defect] src/core/task-archive.ts:58 the new empty-history branch
     has no test. The fix is one test in src/core/task-archive.test.ts.

  Follow-ups (defects, one issue for this PR): #4101
  - [defect] src/cli/tasks-prune.ts: `--dry-run` does not say which tasks would
    be archived. This file is not in the PR, and the fix needs an output-format choice.

  Nits (this comment only, not filed):
  - src/core/task-archive.ts:12 `archiveName()` duplicates `slugify()` from src/core/slug.ts
  - src/core/task-archive.ts:40 the comment above `pruneTerminal()` still says "delete"
  ```

  The implementer adds the test in one commit (H2) and leaves both nits: neither
  sits in a line the fix changes.
- **Review 2 on H2** (`c3d4…`), a fix check on `git diff a1b2… c3d4…`: the new
  test covers the empty-history branch. The reviewer reads only the changed
  lines and returns PASS with nothing new; the session posts
  `kookr-review-verdict: pass` for `c3d4…`,
  repeating the follow-ups line for #4101 and the two nits. `kookr merge 4100`
  accepts this `pass`: it is the latest verdict and is bound to the current
  head H2.

The PR filed one issue, for the one larger defect. Had the budget refused,
there would be none: both verdicts would list that defect under "Follow-ups
(defects, not filed: issue budget)". Had the dedupe matched an open
follow-up issue for `src/cli/tasks-prune.ts`, the checklist would have gone
there as a comment. If review 2 had found a new non-critical finding on a line
the fix did not change, it would be a follow-up, not a block. A critical
finding anywhere in the PR blocks in every round, and from review 3 on only
critical findings block.

### 5. Latency budget — never turn timeout into quality

The reviewer verdict should land within **10 minutes**; the round-1 review aims
at about 8 and a fix check at about 4 (§2). If the reviewer
(including the Claude fallback) has not returned a verdict by then, record
telemetry:

```bash
gh label create review-skipped-timeout --repo "$REPO" \
  --color ededed --description "Autonomous merge proceeded without a reviewer verdict (latency budget exceeded)" 2>/dev/null || true
gh issue edit "$PR" --repo "$REPO" --add-label review-skipped-timeout
```

`review-skipped-timeout` is telemetry only.

- **Hard-gate:** the merge wrapper refuses the PR while timeout is the latest
  state; retry the reviewer, use the configured fallback, and after the default
  **10 correction/review attempts** record a concrete blocker. An explicitly
  lower project cap remains authoritative. A timeout, missing review, or stale
  review never counts as a successful quality improvement, and never authorizes
  the merge.
- **Advisory:** apply the label if useful and continue to merge after local
  gates. Timeout, missing, or stale review never become a task blocker.

**Waiting for the reviewer or a background gate.** Never wait with
`while pgrep -f "<pattern>"; do sleep …; done`: the loop's own shell contains the
pattern, so it matches itself and never exits. Wait on a PID or an exit-marker
file with the toolkit helper
(`${CLAUDE_PLUGIN_ROOT}/hooks/kookr-wait.sh --pid <PID>` or
`--file "$LOG.exit"`, both with an explicit `--timeout`), or on the background
task's completion notification.

Keep each wait under about ten minutes (`--timeout 540` or less), and wait
again if the reviewer has not finished. Kookr terminates a task that is in
progress and has shown no activity on any channel for longer than the operator
setting `hungSuspectTtlMinutes`: 25 minutes by default, 60 at most. A task that
holds an open, unmerged pull request is exempt, but with a fast pre-push gate the
reviewer starts before the pull request exists, so that wait is not covered.
Have the reviewer write its verdict to a file and poll that file: each wait
that returns counts as activity.

When capturing test output, keep the full log:
`cmd 2>&1 | tee "$LOG" | tail -40; echo "exit=${PIPESTATUS[0]}"`.

### 6. Correction budget and periodic reflection

On a **hard-gate** repo, one iteration is one implementation attempt followed by
one fresh independent review of the resulting head. A BLOCK must be fixed or
rebutted and followed by another review; a PASS is usable only for the exact
current head. The durable attempt counter belongs to the unit/continuation
lineage, survives restart and branch-head changes, and defaults to 10. It must
not reset when a successor task or reviewer task is launched. The §4a round
rules work inside this budget: in review 2 a non-critical finding blocks only on
a line the fix changed, and from review 3 on only critical findings start
another iteration, so the budget is reached only by a PR that keeps producing
them.

On an **advisory** repo this budget does not stall the implementation task.

Every five completed units, run a bounded self-reflection using blind or held-out
review data. Track mean iterations alongside precision, recall, F1, calibration,
fresh-review rate, exact-head binding, review coverage, and safe-merge rate.
Mutation may improve reviewer selection, prompts, mutators/judges, or gates only
when the quality sample is large enough and safety metrics are intact. Never
optimize for fewer iterations alone, and never let the reviewer weaken its own
gate to improve that number. Use `reviewer-distillation` for blind
prediction/judging/mutation and retain a held-out evaluation set.

## Trust model (a guardrail, not a sandbox)

The implementer agent relays the verdict (it runs `gh pr comment`), so the gate
cannot cryptographically distinguish a genuine reviewer verdict from a
hand-written one — author-pinning is not feasible when the same actor posts on
the reviewer's behalf. This is deliberately a **guardrail against silent
zero-review merges**, not a defense against an implementer that chooses to forge
a `pass`. The value is that the fresh-context reviewer step becomes an auditable
action with a visible artifact. On a hard-gate repo, skipping it is a
conscious violation, not an accidental degradation. On an advisory repo,
skipping after a failed reviewer attempt is the documented policy, not a
violation. Keep the reviewer genuinely fresh-context when it runs — that
independence is what the verdict is worth.

## Output Contract

Before declaring the merge review done, report:

- review-policy: `hard` / `advisory` (and how it was classified)
- lane used: `agy` (primary for Claude Kookr tasks) / `claude` (primary for Antigravity Kookr tasks) / `codex` (primary for other tasks) — and, if fallback was used because the primary lane was unavailable/quota-exhausted, the `review-lane-fallback:` reason
- verdict: `pass` / `block` / `skipped` (+ confirmed-finding count for block)
- verdict comment posted: yes (URL) / no
- for a hard-gate block that was resolved: fixed (new head SHA) / rebutted + re-reviewed
- review round (count of BLOCK comments before this verdict), whether it was the full review or a fix check, and its minutes
- follow-ups under §4a rule 4: the PR's one follow-up issue for defects, if
  any (or the matching issue it went to, or "not filed: issue budget"), and how
  many nits stayed in the verdict comment
- timeout label applied: no / yes (with reason)
- on advisory: whether merge proceeded after local gates despite missing/BLOCK/timeout

## See Also

- [[pre-pr-review]] — the reviewer-specialist fan-out this reuses
- [[pr-review-triage]] — triaging review comments after they arrive
- `kookr-post-push` step 6 (wait-then-merge) — where this gate runs before `kookr merge`
