---
name: pre-pr-review
group: code-review
toggleExempt: true
description: Self-review checklist before creating a PR — repo checks, diff review, reviewer specialists, and gate state creation before gh pr create.
keywords: review, self-review, pre-PR, checklist, before PR, quality, validation, before merge, before submit
related: pre-push, pr-lifecycle, git-commit-discipline, testing-patterns, pr-review-triage, clear-technical-writing
---

# Pre-PR Review

> **Requires:** the reviewer specialists at `plugin/reviewer-specialists/` (bundled with the `kookr-toolkit` plugin since 0.5 — see `docs/hooks-setup.md`). If the directory is missing (e.g. plugin not installed), stop and report the missing dependency rather than fabricating review output. The repo-level checks (build, tsc, tests) below still run.

Run this checklist before creating a pull request. When Kookr is installed via `scripts/install-hooks.sh`, the `pr-workflow-gate` hook enforces this skill before every `gh pr create` in *any* repo on your machine.

## When to Use

- Before every `gh pr create`
- After finishing implementation, before declaring the task complete

## Checklist

### 1. Detect Project Type

Detect the project's build system from the working directory. Pick the first row whose condition is true:

| Detected                                                          | Build command                                                              | Test command   |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------- |
| **pnpm** (`pnpm-lock.yaml`)                                       | prefer `pnpm build`; else `pnpm tsc --noEmit` if `tsconfig.json` present   | `pnpm test`    |
| **npm** (`package-lock.json`)                                     | prefer `npm run build`; else `npx tsc --noEmit` if `tsconfig.json` present | `npm test`     |
| **yarn** (`yarn.lock`)                                            | prefer `yarn build`; else `yarn tsc --noEmit` if `tsconfig.json` present   | `yarn test`    |
| **Rust** (`Cargo.toml`)                                           | `cargo check`                                                              | `cargo test`   |
| **Python** (`pyproject.toml`)                                     | run configured typecheck (mypy / pyright) if any                           | `pytest` or `python -m pytest` if configured |
| **Other / unknown**                                               | skip step 2                                                                | skip step 3    |

"prefer X; else Y" means: run `X` only if the corresponding package-manifest script exists (check `package.json`'s `scripts` map); otherwise fall back to `Y`. If neither exists, skip the step and note "no build step detected" in the output contract.

Diff review (step 4) and commit hygiene (step 5) are **always** required regardless of project type.

### 2. Type Safety / Build

Run the build command from the detected row. Must be clean. No `any` casts introduced unless justified. No `@ts-ignore` added. For Rust, no new `#[allow(...)]` without a comment explaining why.

If the project is "Other / unknown", skip this step and state so in the output contract.

### 3. Tests

**Fast pre-push gate (check once per task).** Some repositories run only the tests related to a diff on each push and run the full suite later, on an integration branch, before anything reaches `main`. Find out which kind this repository is:

```bash
git show origin/main:.kookr/delivery-gate.json 2>/dev/null | jq -r '.prePushGate // empty' 2>/dev/null
```

- **It prints `fast`:** run only the tests related to your diff (the test files for what you changed). Do not run the full test suite or `pnpm verify` for the pull request, and do not take a shared gate lock: `git push` runs the fast gate, and the repository's integration train runs the full suite after the merge. Record the fast-gate result from the push and the targeted tests you ran (commands and counts) as the PR's verification evidence. When the same file also names an `integrationBranch`, the merge wrapper (`kookr merge`) retargets the PR to it; "merged" then means merged there, the task is done at that point, and the linked issue closes when the train promotes the change to `main`.
- **It prints anything else, or nothing (no such file):** keep the full-suite steps below unchanged.

While iterating, run targeted tests (`pnpm test:changed` or the touched files). Without a fast pre-push gate, run the full suite once on the final head, not after every fix; after the PR exists, the independent reviewer runs concurrently with the full gate on that head (see [[independent-merge-review]], "Ordering"). With one, the targeted tests are the whole test step; the push runs the fast gate.

Run the test command from the detected row (with a fast pre-push gate, scoped to the related test files). Must be green. New functionality should have tests. Modified behavior should have updated tests.

If the project has no test script / test suite, skip this step and state so in the output contract.

### 3b. Bug Fix Reproduction (required for `fix:` PRs)

If the PR is a bug fix, **reproduce the buggy behavior and verify the fix eliminates it** before proceeding. Unit tests passing is necessary but not sufficient — the old code path must be shown to fail and the new code path must be shown to work.

Concretely:
1. **Reproduce the bug** — write a script, REPL snippet, or test that demonstrates the broken behavior on the old code (or explains why the test alone covers it if the bug is purely logic).
2. **Verify the fix** — run the same reproduction with the new code and confirm the correct behavior.
3. **Verify no regression** — confirm the happy path still works.

This step catches fixes that pass tests but don't actually address the reported issue (partial fixes, wrong assumptions about the failure mode, tests that don't exercise the real code path).

4. **Document in the PR description** — add a "Verification" section showing the before/after behavior (old code output vs. new code output). Reviewers appreciate seeing concrete evidence that the fix works, not just "tests pass."

Skip this step only for trivial fixes where the unit test IS the reproduction (e.g., a typo in a string constant).

### 4. Diff Review

```bash
git diff --stat          # overview of changed files
git diff --cached        # staged changes in detail
git diff                 # unstaged changes
```

Check for:
- **Accidental files** — build artifacts, `.env`, `node_modules`, lock files you didn't intend to change
- **Debug leftovers** — `console.log`, `debugger`, `TODO` comments that should be resolved
- **Secrets** — API keys, tokens, passwords, connection strings in the diff
- **Unrelated changes** — formatting-only changes, unrelated refactors mixed in

### 4a. Scope Guard

Before opening the PR, compare the actual diff to the assigned issue or task scope. This is an agent self-check: catch unrelated reversions/deletions here instead of making the operator discover them during review.

First, write down the expected scope from the issue body, task prompt, or implementation plan:

- PR goal in one sentence
- Expected files or directories, if the issue declared them
- Explicitly expected deletions, if any

If the issue does not declare file scope, derive a conservative expected scope from the smallest implementation plan that satisfies the issue. Do not use "no scope was declared" as permission to keep unrelated edits.

Then inspect the changed paths and deletions against that scope:

```bash
BASE_REF=${BASE_REF:-origin/main}  # set to the intended PR base when it is not origin/main
git diff --name-status "$BASE_REF"...HEAD
git diff --summary "$BASE_REF"...HEAD
git diff --diff-filter=D --name-only "$BASE_REF"...HEAD
```

Treat these as blocking scope findings until fixed or explicitly justified in the PR body:

- Files or directories that do not directly serve the PR goal
- Deleted files outside the issue's stated scope
- Large deletions or rewrites when the issue asked for a narrow additive change
- Reversions of existing behavior that are not named in the issue
- Formatting-only churn in unrelated files

If the scope check finds unrelated changes, remove them from the branch before creating the PR. If a suspicious deletion or reversion is intentional, document why it is required for this issue in the PR description.

**Completing scope is not widening scope.** A narrow `Expected files ONLY` allow-list plus a "stop rather than widen scope" instruction can collide with the mandatory gates below — most often the docs-drift check (§8), which blocks the PR on a system-model / requirement / ADR doc that *your own diff just made stale*. Updating a doc or artifact that your change falsified **directly serves the PR goal** (shipping the change without drift), so it is *in* scope even when the task's file list did not enumerate it. Make the edit, note it in the PR body ("updated `<doc>` — kept in sync with this change"), and continue — do **not** stop to ask permission for it. Only stop and report the blocker when the required file is *explicitly forbidden* (e.g. named in a do-not-touch list because another task owns it) or when the gate demands *unrelated new work* rather than syncing an artifact your diff already invalidated.

### 4b. Portability Check

Scan **changed lines only** (not the full repo) for user-specific absolute paths in scripts, docs, skills, agent definitions, and PR-template content. Replace with portable equivalents where practical.

```bash
scripts/check-portability.sh        # defaults to base ref origin/main
scripts/check-portability.sh main   # explicit base ref
```

The helper exits 0 when clean and 1 when added lines contain matches. It looks at added diff lines so existing intentional references elsewhere in the repo do not produce noise.

Patterns flagged:

- `/home/<user>/...` (Linux home directories)
- `/Users/<user>/...` (macOS home directories)
- `C:\Users\<user>\...` (Windows home directories)
- Other machine-local install/cache paths in reusable scripts, docs, skills, and templates

Replace with one of:

- `$HOME` or `~`
- Repo-root-relative paths (e.g. `scripts/<name>.sh`, `.claude/skills/<skill>/SKILL.md`)
- Documented env vars (e.g. `CODEX_SRC`, `CODEX_INSTALL_DIR`, ...)
- Placeholders (`/path/to/repo`, `<USER>`) in examples

Allowed without conversion:

- Explicitly documented canonical paths for Kookr's own production/dev machine (the canonical prod-worktree path documented in CLAUDE.md)
- Test fixtures that intentionally exercise path parsing
- Examples that already use `$HOME`, env vars, or placeholders

If a flagged line is intentional, either append a `portability-ok` marker comment on the same line so the helper skips it, or justify it in the PR description.

For projects other than Kookr that do not ship the helper, do this step as a manual diff scan for the same patterns.

### 4c. Cross-Platform (macOS) Compatibility

Code that works on Debian/Linux can silently break on macOS, which ships **bash 3.2** (frozen at GPLv2) and **BSD** variants of `sed`/`grep`/`stat`/`date`/`readlink`. Most onboarding and runtime bugs on macOS trace to this.

Run the deterministic linter on changed lines:

```bash
scripts/check-shell-portability.sh        # defaults to base ref origin/main
```

It flags the statically-detectable class. Use the catalog below for manual review of anything it can't see (heredocs, runtime behavior):

**GNU-only coreutils flags → use the portable form:**

- `grep -P` / `-oP` → POSIX ERE (`grep -E`) or `perl`/`awk` (BSD grep has no PCRE)
- `sed -i 's/…'` → `sed -i.bak 's/…' && rm file.bak` (BSD `sed -i` requires an explicit suffix; the no-backup form is the two-arg `sed -i '' …`)
- `sed -r` → `sed -E`
- `readlink -f` → a portable realpath helper / `python`/`perl` (older macOS `readlink` lacks `-f`)
- `stat -c` → gate on `uname` (BSD `stat` uses `-f`)
- `date -d` → gate on `uname` (BSD `date` uses `-v` / `-j -f`)
- `find -printf`, `xargs -r` → GNU-only; restructure

**bash 4+ syntax (macOS system bash is 3.2):**

- `mapfile` / `readarray` → `while read` loop
- `${var,,}` / `${var^^}` case conversion → `tr`
- `declare -A` / `local -A` associative arrays → not available
- `echo -n` / `echo -e` → `printf` (literal under POSIX `/bin/sh`)

**Runtime-only traps the linter CANNOT catch — review by hand, and rely on the macOS CI job to actually exercise them:**

- **`set -u` + empty array:** `"${arr[@]}"` raises "unbound variable" on bash 3.2 when `arr` is empty. Use `"${arr[@]+"${arr[@]}"}"`.
- **Heredoc inside `$(...)`:** bash 3.2 cannot parse a heredoc nested in command substitution when the body contains a backtick. Move the program to a sibling file and invoke it by path.
- **No `/proc`:** resolve pids/process trees via `ps`, not `/proc`, when `/proc` is absent.
- **`/var` → `/private/var` symlink:** `mktemp` paths differ from `git rev-parse` / `realpath` output; resolve both sides with `realpath`/`pwd -P` before comparing.
- **pnpm drops the exec bit** on native binaries (e.g. node-pty's `spawn-helper`); restore `+x` in a `prepare` step.
- **Unix socket `sun_path` ≤ 103 bytes:** macOS `os.tmpdir()` is long; use a short `/tmp` base for socket paths.

When in doubt, spawn the `macos-compat-reviewer` subagent on the diff, and label the PR `macos` so the macOS CI job runs.

### 5. Commit Hygiene

- Commits follow Conventional Commits format (`feat:`, `fix:`, `chore:`, `docs:`, `test:`)
- Each commit is atomic — one logical change per commit
- No commits with messages like "wip", "fix", "temp"

### 6. PR Scope

Ask: **"Does every change in this diff directly serve the PR's stated goal?"**

If you find unrelated improvements, either:
- Remove them from the PR (stash for a separate PR)
- Or justify them in the PR description

### 6b. PR prose (cold-reader clarity)

Before `gh pr create`, draft the PR body with the `clear-technical-writing` skill:

1. **Intent first** (2–4 plain sentences; 1 for tiny fixes) — problem, change, why. No symbol dump in the Summary.
2. **Gloss jargon** on first use; put identifiers/thresholds/paths in Changes or a technical section.
3. **Mark** `<!-- kookr:check:prose -->` when the Summary would pass a one-month-cold-reader self-check. Strike with a one-line reason only for pure typo / formatting / mechanical renames.
4. **Second pass — required for any non-trivial PR body.** Spawn `kookr-toolkit:clear-writing-reviewer` with the draft body and fix every `BLOCK` / `NEEDS_REWRITE` finding before opening the PR. "Non-trivial" = anything past a one-line tiny fix: multi-concept, dense, or introducing new vocabulary. Skip **only** for pure typo / formatting / mechanical-rename PRs whose Summary is a single plain sentence — and when you skip, say so in one line (e.g. "prose reviewer skipped — one-line rename").

Do not treat "be concise" as permission to ship telegraphic identifier stacks. Concise means no filler; clarity still wins.

### 7. Architecture Sanity

For non-trivial changes, quick-check:
- Does the change follow existing patterns in the codebase?
- Are imports going in the right direction (no circular deps, no core importing from adapters)?
- Are new files in the right directory?

### 8. Subagent Review

Run specialized reviewer subagents in parallel against the diff. **Skip for trivial changes** (typo fixes, comment updates, single-line config changes).

#### One review pass in a fast-gate repository (issue #3792)

When the §3 check prints `fast`, do **not** run the panel below as a separate
step. The independent reviewer from `independent-merge-review` is the only
review the pull request gets. In a sample of 77 merged pull requests, review
caught real defects, but running the panel and then the independent reviewer
one after the other, and repeating both every round, cost far more than the
reviewers' own working time.

1. **Start the reviewer at the first commit.** Once head H is committed, start
   the `independent-merge-review` reviewer on H in the background, then push
   (the push runs the fast gate) while the reviewer works. Open the PR in the
   same window. The reviewer does not need the PR to exist; post its verdict
   comment once the PR exists.
2. **One reviewer covers the whole panel.** Run `select-specialists.sh` as below
   and put the body of every specialist it selects into the one reviewer
   prompt: `correctness`, `test` when listed, and the `lint-like` bodies
   (conventions, dead code, and docs drift when `DOCS_DRIFT=active`). Ask for a
   separate labelled verdict per concern. The reviewer runs at the
   `independent-merge-review` §2 strength floor and stays blind to your
   reasoning: never give it a context pack or your summary.
3. **Docs-only and test-only diffs get the lint-level pass alone.** That is a
   diff where every changed file is either prose Markdown that the pre-push
   hook counts as docs-only (under `docs/`, or a top-level `README.md`,
   `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `CLA.md` or `SECURITY.md`) or a test
   file (`*.test.*`, `*.spec.*`, including shell tests such as `*.test.sh`). Skill, playbook, agent, `CLAUDE.md` and other
   Markdown that defines behaviour is **not** docs. For such a diff, drop the
   `correctness` and `test` bodies and send only the `lint-like` bodies. This
   pass may run on the cheap `lint-like` model (for non-paired tasks); you still
   post the normal marked verdict comment (`independent-merge-review` §3) from
   its returned text, with "lint-level pass" in its summary line,
   because the merge wrapper needs a `pass` for every pull request. For Claude
   Kookr tasks (`KOOKR_AGENT_TYPE=claude-code`), run through Antigravity
   (`agy-review-lane.mjs`, `review-lane: agy`); for Antigravity Kookr tasks
   (`KOOKR_AGENT_TYPE=agy-cli`), run through Claude (`claude-review-lane.mjs`,
   `review-lane: claude`), falling back to same-harness fresh-context review
   with `review-lane-fallback: <reason>` only when the primary lane exits 3
   (unavailable or quota-exhausted).
4. **The marker records the started review.** The hook checks the marker
   before the fast gate runs, so the marker cannot mean "review passed".
   Write it right after starting the reviewer on H:
   `bash scripts/write-review-state-marker.sh --status approved --specialists independent-review`.
   It attests that the one review was started for that exact head. The
   merge-time verdict (`kookr merge` refuses without an exact-head `pass`) is
   the gate. The marker stays HMAC-signed and bound to H, so a new commit
   still needs a new marker. The hook skips the marker only when every changed
   path matches its `TRIVIAL_PATTERN` (`docs/`, `.github/`, top-level `*.md`,
   tests ending in `.test.` or `.spec.` plus `ts`, `tsx`, `js` or `jsx`, `tsconfig*.json`,
   `.gitignore`). A `.test.sh` or `.test.mjs` file is not in it, so write the
   marker for those.
5. **Blocks and the round rules** follow `independent-merge-review` §4 and §4a:
   round 1 is the one full review (about 8 minutes). Every later round is a fix
   check of about 4 minutes on the diff since the blocked head: it confirms
   each blocking finding is fixed and reviews only the changed lines. A new
   non-critical finding on a line that did not change is a follow-up, not a
   block. After two blocked rounds, only correctness, data-loss and security
   findings keep blocking. Round 1 blocks on critical findings and small
   defects, and the small defects are fixed inside the PR. Nits stay in the
   verdict comment, never filed or fixed on request; only larger defects go
   into at most one issue per PR, with a checklist, filed through `kookr
   emission plan` and the logged dedupe (§4a rule 4).

When the §3 check prints anything else, run the panel below unchanged.

#### Diff-adaptive panel selection (issue #1305)

Do **not** launch a fixed 5-agent fan-out on every PR. Select the panel from the
**content of the diff** — never from the implementer's self-report that "there's
nothing to review." Run the deterministic helper to get the selection and the
gating rationale:

```bash
plugin/skills/pre-pr-review/select-specialists.sh           # merge-base(origin/main) vs working tree (uncommitted tracked edits count)
plugin/skills/pre-pr-review/select-specialists.sh --base main
plugin/skills/pre-pr-review/select-specialists.sh --force   # escape hatch: full 5-panel
```

It prints a stable, machine-readable block you record verbatim in the aggregate
review result (see the Output Contract):

```
SPECIALISTS=correctness,lint-like,test
DOCS_DRIFT=active|inactive
FORCE=yes|no
COUNT=<n>
rationale:
  <one line per selected specialist>
```

The gating rules the helper encodes:

| Specialist | When it runs |
|---|---|
| **correctness** | **always** — unconditional, independent cross-check. Never gated. |
| **test** | when the diff changes **non-test logic** (a non-test, non-doc source file). |
| **lint-like** (consolidated) | on **any** change. Folds `conventions` + `deadcode` (+ `docs-drift` when active) into **one** reviewer with **per-concern verdicts**. |

The **docs-drift concern** inside `lint-like` activates (`DOCS_DRIFT=active`) when
the diff touches docs (`*.md`, `docs/**`) or public API (added `export`s) — the
signal comes from diff content, not from whether the author remembered to touch
docs. When dormant it stays a light check; when active it is expected to emit
concrete doc edits.

This makes review **proportional**: a small single-file source PR launches ≤3
specialists (`correctness`, `lint-like`, `test`); a docs- or test-only PR launches
2. It does **not** collapse cross-checking — `correctness` remains standalone and
independent, and the consolidated reviewer keeps each merged concern as a distinct
checklist item with its own verdict (one agent, but not one blurred opinion).

**Force-full-panel escape hatch.** For large, risky, or security-touching diffs,
pass `--force` (or `FORCE_FULL_PANEL=1`). This restores the full, **un-consolidated**
5-panel — `conventions`, `correctness`, `deadcode`, `test`, `docs-drift` as five
independent specialists — trading tokens for maximum redundant cross-checking.

**Composing the consolidated `lint-like` reviewer.** There is no separate
`lint-like` file. Spawn **one** agent whose prompt concatenates the bodies of
`conventions-specialist.md` + `deadcode-specialist.md` (and, when
`DOCS_DRIFT=active`, `docs-drift-specialist.md`), prefixed with an instruction to
return a **separate, labelled verdict per concern** (`conventions:`, `deadcode:`,
`docs-drift:`) rather than one merged opinion. Each body ends with the same Notebook
Protocol block, so tell the agent to follow one copy of it (at most one new lesson in
all). `correctness` and `test` stay
standalone specialists spawned from their own files.

**Per-lane model — cheap for nits, strong for defects (cost + speed).** Spawn the
consolidated `lint-like` reviewer on a **cheap, fast model** — `model: "sonnet"`
on the Claude lane, the equivalent lightweight model argument on the Codex
`spawn_agent` lane. `lint-like` folds only nit-tier concerns (conventions, dead
code, docs-drift), and a hand-checked A/B over 6 real diffs (`sonnet` vs the
`opus` default — see
[`rfc-review-gate-consolidation-ab-lintlike.md`](../../../docs/rfc/rfc-review-gate-consolidation-ab-lintlike.md))
found **no loss of substantive findings**: the only divergences were nit-level
and symmetric. Keep **`correctness` and `test` on the default/strong model** —
`correctness` is the deep audit, and `test` is **not** a pure nit (a missed
coverage gap can hide a real defect), so `test` is downgraded only if its own
A/B shows no finding loss; until then it stays strong. This is a spawn-site pin:
no contract field, no schema change. Without it, every lane inherits the
session's (opus-class) model — pricing a nit-level lint like a deep audit, which
the [evidence pack](../../../docs/rfc/rfc-review-gate-consolidation-evidence.md)
measured as the panel's dominant token waste.

#### Structured fan-out — mark launches as machine events (issue #1149)

The reviewer fan-out is a **structured workflow**, not a series of ad-hoc user
prompts. The model (specialist role, diff scope, repo/worktree, status, result
summary) lives in `src/shared/contracts/reviewer-fanout.ts`; the orchestration
helpers (`createReviewerFanoutWorkflow`, `buildSpecialistLaunch`,
`aggregateReviewerRuns`) live in `src/core/reviewer-fanout.ts`.

When you launch a specialist, **prefix its prompt with the machine-event marker
header** so the session analyzer classifies the launch as workflow traffic
instead of an organic repeated user instruction:

```
[[kookr-workflow:reviewer-fanout]] role=<role> workflow=reviewer-fanout:<branch>
Repo: {repoDir}
Diff scope: <base>..<head> (<n> changed file(s))

<verbatim specialist instructions, with {repoDir} inlined>
```

The specialist instruction bodies (`plugin/reviewer-specialists/*.md`) are
unchanged — only the transport/metadata shape around them is new. Legacy
launches without the marker still work (the analyzer keeps a compatibility shim
that recognizes the `You are the <role>-specialist reviewer…` opening).

When the panel finishes, roll the per-specialist runs into **one** parent-visible
aggregate (`aggregateReviewerRuns`) — per-specialist statuses and findings in a
single review result — rather than reporting N loose reviewer messages.

**Two reviewer layers are available:**

#### Layer 1: Reviewer Specialists (`plugin/reviewer-specialists/`)
Narrow prompt templates for PR-level review. Use for all non-trivial PRs:
- **conventions-specialist** — style, naming, imports, code organization
- **correctness-specialist** — logic bugs, edge cases, data flow, security
- **deadcode-specialist** — unused code introduced or orphaned by the PR
- **test-specialist** — test quality, tautologies, missing coverage
- **docs-drift-specialist** — whether the code change leaves documentation stale (requirements, MBSE/system-models, ADRs, architecture, user-facing docs, API contracts); emits the concrete doc edit to prevent drift
- **a11y-specialist** — ARIA validity, accessible names, keyboard semantics (UI-component diffs only)

The **docs-drift-specialist** runs on every non-trivial PR — not only doc-touching ones — because the drift it catches is exactly the doc the author *forgot* to update. It is especially load-bearing when the repo carries a requirements spec (`docs/requirements.md`) or MBSE/system-model docs (`docs/system-models/**`, `docs/adr/**`), where a silent code change can falsify a `SHALL` requirement's Evidence line or a documented state machine.

Each specialist expects:
- `{repoDir}` — path to the full repo checkout (the worktree)
- PR context: the branch diff against its merge base with the fetched PR base — `git fetch origin`, then `git diff "$BASE_REF"...HEAD` and `git diff --stat "$BASE_REF"...HEAD` (`BASE_REF` as in the scope check above, default `origin/main`). Never diff against local `main`: in a task checkout it can be hundreds of commits behind, and a two-dot diff then shows files the branch never touched, or files added on the base as deletions.

#### Layer 2: Architecture Agents (kookr-toolkit plugin agents)

> **Invocation note:** Agent names below appear unqualified for readability. When calling `Agent({ subagent_type: "..." })`, prepend `kookr-toolkit:` (e.g., `kookr-toolkit:dependency-graph-analyzer`). Unqualified `subagent_type` does not resolve for plugin-namespaced agents.

Use when the change touches module boundaries, imports, or public APIs:
- **dependency-graph-analyzer** — import graph, circular deps, layering violations
- **module-interface-auditor** — public API clarity, leaky abstractions
- **architecture-drift-detector** — doc/code divergence

**Selection guide:**

| Change type | Which reviewers |
|---|---|
| Any non-trivial code change | run `select-specialists.sh` — `correctness` + `lint-like` (consolidated conventions/deadcode/docs-drift) + `test` when non-test logic changed (Layer 1) |
| Large / risky / security-touching diff | `select-specialists.sh --force` — restores the full un-consolidated 5-panel |
| Change touches behavior cited by a requirement, ADR, or system-model doc | docs-drift concern is mandatory (blocking findings expected); force the full panel if in doubt |
| UI-component change (`.tsx` / `.jsx` / `.vue` / `.svelte` touching `aria-*`, `role=`, semantic HTML, or spreading props onto HTML elements) | + a11y-specialist |
| Module boundary / import refactor | + dependency-graph-analyzer, module-interface-auditor |
| New public API / API changes | + api-surface-auditor, module-interface-auditor |
| State / workflow logic | + state-machine-verifier, failure-mode-analyst |

**How to run:**
1. Prepare context: `git fetch origin`, then `git diff "$BASE_REF"...HEAD` and `git diff --stat "$BASE_REF"...HEAD` (three dots, against the fetched base; see the PR context bullet above), then run `select-specialists.sh` (see *Diff-adaptive panel selection* above) to decide the panel and capture the gating rationale.

   **Use a review context pack when one exists (cold-start saver).** This applies
   only to the panel; with one review pass (above) there is no panel and the
   reviewer never receives a pack. If a review
   pack has already been built for this unit (e.g. `parallel-issue-batch` writes
   `/tmp/<unit-slug>.review.md` via `kookr context-pack`), inline it into **every**
   Layer-1 specialist prompt so each one warm-starts instead of re-reading the
   same files and re-grepping the same tree cold. When no pack exists (interactive
   work, OSS PRs, plugin-consumer repos), proceed cold — the pack is an
   optimization, never a precondition, so review is never skipped for lack of one.
   Two hard rules: (a) the pack is a **floor, not a ceiling** — a specialist stays
   free (and is expected) to re-read source to verify any load-bearing claim, and
   treats pack contents as hints to check against the diff, not as settled fact;
   (b) the pack is for the **pre-push panel only** — the `independent-merge-review`
   reviewer **never** receives it, because it carries implementer-chosen content
   and that reviewer must stay blind to the implementer.
2. Launch the selected agents **in parallel** as subagents, passing the diff and repo path. Compose the consolidated `lint-like` reviewer as described above; spawn `correctness` (and `test` when selected) standalone.
   For the test-focused reviewer, explicitly ask whether the changed runtime path is tested directly or only inferred through helper/unit coverage.

   **Give every specialist both code-review shelves.** A fan-out specialist is a `general-purpose` subagent — it gets no SessionStart index injection, so the shelves to open reach it only through the launch prompt. Add a `Notebook shelf:` line to the header of every specialist prompt that names both layers: the domain shelf `code-review` (true in any repo) and the project shelf `code-review@<owner>-<repo>` (true only in this repo; `<owner>-<repo>` is this session's `KOOKR_REPO_SLUG`). Name the project shelf only when the diff under review belongs to the session's own repo. For an external upstream PR, or when `KOOKR_REPO_SLUG` is unset, name `code-review` alone and tell the specialist why. The how (open both layers, project wins on conflict, write to the narrowest layer that is true) is the shared **Notebook Protocol** section that ends every `plugin/reviewer-specialists/*.md` body. It has one source, `plugin/skills/notebook-role-reuse/references/notebook-protocol.md`, stamped in by `node scripts/apply-notebook-protocol.mjs`, so do not restate it in the prompt. `buildSpecialistLaunch` in `src/core/reviewer-fanout.ts` builds this header line.

   **Claude Code:** spawn each Layer-1 specialist via the `Agent` tool, reading the specialist's `.md` file from `plugin/reviewer-specialists/` as the prompt body, prefixed with the machine-event marker header (see *Structured fan-out* above):
   ```
   # correctness + test: strong model (deep audit) — no model override, inherits the session default
   Agent({ subagent_type: "general-purpose", prompt: "[[kookr-workflow:reviewer-fanout]] role=correctness workflow=reviewer-fanout:<branch>\nNotebook shelf: code-review@<owner>-<repo> (project layer) and code-review (domain layer)\n<contents of plugin/reviewer-specialists/correctness-specialist.md, with {repoDir} and the diff inlined>" })
   # lint-like (consolidated nits): cheap, fast model — see "Per-lane model" above
   Agent({ subagent_type: "general-purpose", model: "sonnet", prompt: "[[kookr-workflow:reviewer-fanout]] role=lint-like workflow=reviewer-fanout:<branch>\nNotebook shelf: code-review@<owner>-<repo> (project layer) and code-review (domain layer)\n<conventions + deadcode (+ docs-drift when active) bodies, with {repoDir} and the diff inlined>" })
   ```
   For Layer-2 architecture agents use `Agent({ subagent_type: "kookr-toolkit:<name>" })`.

   **Mutation checks and temp directories (put this rule in every specialist prompt).** For a mutation check, run `kookr mutation-check` instead of building a scratch copy by hand: it changes one line in a throwaway git worktree, runs the test before and after, prints `killed` or `survived`, and removes the worktree. Example: `kookr mutation-check --file src/limits.ts --line 17 --from 'n < MAX' --to 'n <= MAX' --vitest src/limits.test.ts` (`--help` lists the options; use `-- <test command>` for a runner other than vitest). Create any other scratch directory with `mktemp -d "<scratchpad>/<name>.XXXXXX"` (the session scratchpad directory, or `/tmp` when there is none), note the path it prints, and remove it by that literal path, for example `rm -rf /tmp/claude-1000/<session>/scratchpad/mut.ab12cd`. Never run `rm -r` on a path built from a variable or a command substitution (`rm -rf "$(cat f)"`, `rm -rf "$DIR"`): Claude Code asks a human before running it even in bypass mode, so an unattended task stalls until someone answers (issue #3867).

   **Codex CLI:** spawn each Layer-1 specialist via the `spawn_agent` tool with the specialist's `.md` content as the task instructions. This is an *authorized skill-workflow spawn* under clause (b) of the `spawn_agent` tool description — you do NOT need the user to re-confirm. Pattern:
   ```
   spawn_agent({
     task_name: "review_correctness",
     instructions: "[[kookr-workflow:reviewer-fanout]] role=correctness workflow=reviewer-fanout:<branch>\nNotebook shelf: code-review@<owner>-<repo> (project layer) and code-review (domain layer)\n<contents of plugin/reviewer-specialists/correctness-specialist.md, with {repoDir} and the diff inlined>"
   })
   ```
   For the `lint-like` lane, pass the equivalent **lightweight/cheap model**
   argument that `spawn_agent` exposes; keep `review_correctness` and
   `review_test` at the default strong model (see "Per-lane model" above).
   Then `wait_agent` on all spawned ids. Do NOT fall back to forging a `.review-state/<branch>.json` marker via shell — that bypasses the review the gate exists to enforce. Layer-2 architecture agents on Codex follow the same `spawn_agent` pattern, naming the role in `task_name`.
3. Collect findings — fix any **blocking** issues before proceeding.
4. Note informational findings in the PR description if relevant.

### 9. OSS base-branch policy check (external upstream PRs only)

If this PR targets an **external upstream** (i.e. `gh pr create -R <other>/<repo>`
against a fork you own), verify the `--base` argument matches the recon's
declared policy. This catches cases where upstream added a guard workflow that
rejects fork→main PRs (real incident: `berriai/litellm` added `Guard main branch`
mid-April 2026).

```bash
# Variables you already know at this point:
#   REPO      = {owner}/{repo} (the upstream, not the fork)
#   BASE      = the --base argument you will pass to gh pr create
#
SLUG=$(echo "${REPO}" | tr '/' '-' | tr '.' '-')
RECON="${HOME}/.claude/${SLUG}-recon/recon-report.md"
if [ -f "${RECON}" ]; then
  # Strict grammar: "- external_pr_base: <branch>" (one space after dash, one after colon)
  RULE=$(grep -oP '^- external_pr_base: \K\S+' "${RECON}" || true)
  if [ -n "${RULE}" ] && [ "${RULE}" != "${BASE}" ]; then
    echo "ERROR: recon says external_pr_base=${RULE} but PR targets ${BASE}."
    echo "Either retarget (git rebase --onto upstream/${RULE} upstream/${BASE} \${BRANCH}"
    echo "+ gh api repos/${REPO}/pulls/N -X PATCH -f base=${RULE}) or update the recon"
    echo "if the upstream policy has genuinely changed."
    exit 1
  fi
fi
```

If the recon has no `## Policies` section or no `external_pr_base:` line, skip
silently — absence means "no declared policy for this repo." Do not invent a rule.

For non-OSS PRs (internal to Kookr or any repo where `-R` is not used), skip
this step entirely — the check only applies when pushing from a fork to an
upstream that declares a base-branch rule.

## Waiting and test output

Run the gate (the full gate, or the push in a fast-gate repository) with `cmd 2>&1 | tee "$LOG" | tail -40; echo
"exit=${PIPESTATUS[0]}"` so the full log survives and the exit code is not
masked by `tail`. To wait on a background job, use
`${CLAUDE_PLUGIN_ROOT}/hooks/kookr-wait.sh --pid <PID>` or `--file "$LOG.exit"`
(explicit `--timeout`), never a `while pgrep -f` loop: it matches its own shell
and never exits. The `bash-wait-nudge.sh` hook flags both mistakes.

## Create Gate State File

**After ALL mandatory checks above pass**, create the state file that allows `gh pr create` through the hook gate. The key must match the hook's derivation, which prefers `-R owner/repo` / `--head` parsed from the command and only falls back to the cwd when a flag is absent — so deriving `REPO_NAME` from the git remote URL matches both paths:

Important: the hook parses the raw shell command text before the shell expands variables. If the eventual `gh pr create` command uses `--head "$BRANCH"` or `--head "$SYNC_BRANCH"`, the hook may look for a gate marker keyed to the literal variable token rather than the branch value. Prefer writing the final `gh pr create` command with a literal `--head branch-name`. If the PR head is not the currently checked-out branch, set `PR_HEAD_BRANCH` below to that exact head branch; the snippet converts `/` to `-`.

```bash
# Match pr-workflow-gate.sh's `-R owner/repo` parsing by deriving REPO_NAME
# from the remote URL, not the worktree's directory basename. Worktrees
# typically have dir names like `kookr-feature-x` while the remote and the
# hook agree on `kookr`; using the basename there produces a key the hook
# never looks up. See issue #406.
#
# Issue #1968: do NOT raw-touch the pre-done file. The gate requires a
# producer-token JSON marker from the writer script (empty touch is rejected).
REMOTE_URL=$(git config --get remote.origin.url 2>/dev/null || true)
REPO_NAME=$(basename -s .git "${REMOTE_URL:-$(git rev-parse --show-toplevel)}")
PR_HEAD=${PR_HEAD_BRANCH:-$(git rev-parse --abbrev-ref HEAD)}
# Prefer the repo-local writer when present; fall back to the toolkit-relative
# path for plugin installs that ship the script next to this skill.
if [ -f scripts/write-pr-gate-marker.sh ]; then
  bash scripts/write-pr-gate-marker.sh --repo "$REPO_NAME" --branch "$PR_HEAD"
elif [ -f "$(git rev-parse --show-toplevel 2>/dev/null)/scripts/write-pr-gate-marker.sh" ]; then
  bash "$(git rev-parse --show-toplevel)/scripts/write-pr-gate-marker.sh" \
    --repo "$REPO_NAME" --branch "$PR_HEAD"
else
  echo "ERROR: scripts/write-pr-gate-marker.sh not found — cannot mint a producer-token gate marker." >&2
  echo "Install/update kookr (or copy the script) rather than forging /dev/shm/.pr-gate-*-pre-done." >&2
  exit 1
fi
```

**Do NOT create the state file if any mandatory check failed.** Fix the issue first, re-run the checks, then create it.

**Do NOT** `touch /dev/shm/.pr-gate-*-pre-done` by hand — the hook rejects empty/forged markers (issue #1968).

The state file is the contract between this skill and the `pr-workflow-gate` hook. The hook verifies a producer HMAC token before allowing `gh pr create`.

## Output Contract

Before you conclude this skill, report the checklist result explicitly:

- detected project type: `pnpm|npm|yarn|rust|python|other`
- type/build checks: passed / failed / skipped (with reason)
- tests: passed / failed / skipped (with reason)
- bug reproduction (fix PRs only): reproduced / verified / skipped with reason
- diff review: done
- scope guard: clean / flagged (with fix or PR-body justification)
- portability check: clean / flagged (with reason or fix) / skipped
- PR prose (cold-reader): drafted via clear-technical-writing; clear-writing-reviewer pass run (required for non-trivial bodies) with findings fixed / reviewer skipped (state the one-line tiny-only reason)
- reviewer specialists: run / one review pass started (fast-gate repository; full or lint-level) / skipped, with reason — record the exact `SPECIALISTS=…` selection, whether `--force` was used, and the per-specialist gating `rationale:` block from `select-specialists.sh`
- docs-drift: no drift / drift found (list stale docs + suggested edits) / skipped with reason — call out any requirement or system-model doc left stale; note whether the docs-drift concern was `active` or dormant per the gating decision
- OSS base-branch policy (external PRs only): matched / failed / skipped with reason
- gate file: created / not created

Do not say the branch is PR-ready without stating whether the reviewer specialists were run and whether the gate file was actually created.

## Quick Version

For small/obvious changes, the minimum is: run the detected build + test commands, then `git diff --stat`, then create the state file (see above).

## See Also

- [[pre-push]] — Delivery-cycle entrypoint before push (project-specific)
- [[pr-lifecycle]] — Full PR lifecycle after this checklist passes
- [[git-commit-discipline]] — Commit message and branch safety
- [[testing-patterns]] — Test configuration and isolation
