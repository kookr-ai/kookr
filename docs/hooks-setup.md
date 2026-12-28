# Hooks setup

Kookr relies on two independent layers of hooks:

1. **Repo git hooks** — `.hooks/pre-push`, auto-installed via `pnpm install`. Enforces type-check and test pass before `git push`. **Required** for all contributors.
2. **Claude Code user-global hooks** — `~/.claude/hooks/*.sh`, wired into `~/.claude/settings.json`. Enforces the PR / OSS-contribution / scout workflow inside Claude Code and Codex CLI sessions. **Optional** — only relevant if you run those agents on this repo.

This document walks both newcomers through the setup, from the "I just want to contribute a PR" path (5 seconds) to the full "I want the same guardrails when running autonomous agents" path (a few minutes).

## OSS extension hooks (bundled with the repo)

> **Status:** The OSS-extension skills now ship with the `kookr-toolkit` marketplace plugin (`plugin/skills/pr-contribution-excellence/`, `plugin/reviewer-specialists/`, `plugin/skills/pre-pr-review/`). The PreToolUse / PostToolUse **hooks** stay in this repo at `hooks/` and `scripts/` (not under `plugin/`) because they require explicit user-global hook installation, which also fires them for non-agent `gh pr create` (plain terminal, CI) — the Codex fork now loads plugin hooks via `--plugin-dir`, so plugin delivery is no longer blocked, but user-global install still covers the non-agent contexts. `scripts/install-hooks.sh` installs:
>
> - `hooks/oss-stale-scout-gate.sh` → `~/.claude/hooks/oss-stale-scout-gate.sh`
> - `hooks/pr-workflow-gate.sh` → `~/.claude/hooks/pr-workflow-gate.sh`
> - `hooks/oss-contribution-gate.sh` → `~/.claude/hooks/oss-contribution-gate.sh`
> - `hooks/gh-pr-merge-gate.sh` → `~/.claude/hooks/gh-pr-merge-gate.sh`
> - `hooks/post-merge-keyword-scan.sh` → `~/.claude/hooks/post-merge-keyword-scan.sh`
> - `hooks/kb-context-inject.sh` → `~/.claude/hooks/kb-context-inject.sh` (nudge|inject modes; off by default)
> - `plugin/skills/pre-pr-review/` → `~/.claude/skills/pre-pr-review/`
> - `plugin/reviewer-specialists/` → `~/.claude/reviewer-specialists/`
> - `plugin/skills/pr-contribution-excellence/` → `~/.claude/skills/pr-contribution-excellence/`
>
> `scripts/install-oss-tracking-hook.sh` installs the PostToolUse tracking hook from `scripts/oss-contribution-gate-posttool.sh`.
>
> The remaining user-global pieces (`claim-gate`, `ai-coauthor-push-guard`, plus the `oss-gate` and `oss-registry-check` CLIs) live outside this repo because they target unrelated workflows; bundling them is a separate effort and out of scope here.
>
> `pr-workflow-gate.sh` is **scope-gated**: it consults `~/.kookr/pr-gated-repos.json` and forms an opinion only about repos listed there. If the file is absent the hook falls back to the previous "gate everything" behavior — the upgrade is opt-out, not opt-in. See `Minimum install` below for the scope-list format and the "silent mode" (`[]`) recipe.

## KB context-injection hook (`kb-context-inject.sh`)

`hooks/kb-context-inject.sh` is a `UserPromptSubmit` hook with two modes (see
**Modes** below): a fast, judge-free `nudge` and the RFC 018 §11 `inject` path.

In **`inject`** mode it implements the RFC 018 §11 consumer contract. RFC 018
lives in the companion `knowledge-base-mcp-server` repository, not this one; it
defines how relevance-gated knowledge-base context is injected into an agent
turn, and its milestones (M1, M2, M3) are referenced below as the staging plan
for that rollout. In this mode, before an agent turn it runs a relevance-gated
`kb search` and injects the post-gate knowledge-base context into the turn:

- Calls `kb search "<prompt>" --gate --task-context-file=<f> --format=json`.
- Assembles `task_context` from the prompt, stamped with a monotonic
  per-session turn id (the freshness contract).
- Validates the response's `gate_verdict` against the vendored
  relevance-gate schema (`src/core/relevance-gate-schema.ts`).
- Honors the verdict — `no-relevant-context` / `empty-index` inject nothing;
  `injected` + `low_confidence` injects but flags every snippet
  `[low-confidence]`.
- Echoes `gate_verdict` (state, by-stage drop counts, `degraded`) to stderr —
  the collapsed debug channel.

### Modes: `nudge` (recommended) vs `inject`

`KOOKR_KB_CONTEXT_INJECT` selects the mode:

- **`nudge`** — on a *substantive* turn (short glue/approval/command turns are
  skipped) the hook runs ONE fast, ungated `kb search` and, only when the top
  hit is clearly close (FAISS distance ≤ `KOOKR_KB_NUDGE_MAX_DISTANCE`, default
  `0.8`), appends a one-line, non-blocking suggestion that the agent run `kb`
  itself, naming the matching shelves. No LLM judge, no injected content, no
  per-turn judge latency — and it preserves agent agency (the agent reads the
  real results, so a false positive costs one ignored line). This is the
  recommended way to turn the hook on. Logic: `src/core/kb-relevance-nudge.ts`.
- **`inject`** (also the legacy `1`/`true`/`on`/`yes`) — the RFC 018 §11 path
  above: `kb search --gate` (Stage-B LLM judge) and inject the gated context.
  Slower and judge-dependent; RFC 018 M1 returned a **NO-GO** for defaulting it
  on (see `docs/rfcs/018-m1-canary-report.md` in `knowledge-base-mcp-server`),
  and when the judge endpoint is unhealthy it silently degrades.

**OFF by default** — inert unless the var names a mode. Opt in for a session:

```bash
export KOOKR_KB_CONTEXT_INJECT=nudge     # recommended: fast, judge-free
# export KOOKR_KB_CONTEXT_INJECT=inject  # RFC 018 gated injection (slower)
# export KOOKR_KB_NUDGE_MAX_DISTANCE=0.7 # tighten nudge precision (lower = stricter)
```

`scripts/install-hooks.sh` symlinks and registers the hook like the others.
When enabled it needs the `kb` CLI (`knowledge-base-mcp-server`) on `PATH`
and `node` + `tsx` (resolved from the `node_modules` of the repo the hook
symlinks back to — run `pnpm install` there). It is fail-open: a missing
dependency, an unreachable judge, a malformed response, or any crash
degrades to "inject nothing" — the turn always proceeds.

## PR checklist gate (`pr-workflow-gate.sh`, opt-in)

The `pr-workflow-gate.sh` hook also runs a second, **independent** gate (P3 of
`docs/rfc/rfc-pr-checklist-contract.md`): before `gh pr create`, it
machine-verifies the anti-drift checklist markers in the PR body against the
actual diff, via the shared engine:

```
kookr pr-checklist verify --from-command "<the raw gh pr create …>" --run-commands none
```

The engine is deterministic (no AI): for each `<!-- kookr:check:id -->` (or
legacy `<!-- pr:id -->`) box it proves a fact about the diff — a checked box
whose mapped file is not in the diff fails; a struck box (`- [ ] ~~…~~ reason`,
box first) is waived, while a row struck from the leading dash fails as
malformed; a blank box fails. It never executes repo commands (`--run-commands
none`; `ci` is reserved for P4).

The CI workflow `.github/workflows/pr-checklist.yml` exists in this repository
but is **currently disabled** (manual `workflow_dispatch` only) by a standing
operator decision — see the CI policy in `CLAUDE.md`. So in the Kookr repository
the local gate below is the **only** enforcement of the PR template; nothing on
GitHub re-checks the body after `gh pr create`. If you adopt the CI workflow in
your own repo (verifying the final PR body with the engine checked out from the
PR's base SHA so a PR cannot weaken its own verifier), it becomes a second layer
and can be made a required status check.

**A repo opts in by putting markers in its PR template.** The gate turns itself
on for a `gh pr create` whenever the target repo (the session cwd, or the
worktree of `--head`) ships a PR template — `.github/pull_request_template.md`
or `PULL_REQUEST_TEMPLATE.md`, at the repo root, `.github/` or `docs/` — that
contains at least one `<!-- kookr:check:id -->` (or legacy `<!-- pr:id -->`)
marker, or a `.kookr/pr-checklist.json` rule config. No per-repo entry in any
`~/.kookr` file is needed. The probe is a `grep` in bash **before** Node is
spawned, so a repo without markers (for example an upstream OSS repo such as
`rust-lang/rust`) gets no opinion and pays no startup cost; the engine applies
the same rule (`kookr pr-checklist verify` on such a repo prints "No opinion" and
exits `0`, and runs none of its structural diff rules).

The probe looks at the repo toplevel, so a session inside a subdirectory still
finds the template. The hook does not try to guess which repo a command targets:
it hands marker repos to `kookr pr-checklist verify`, whose tokenizer reads the
real `--repo`/`-R` value (`-R x/y`, `--repo=x/y`, quoted, `HOST/OWNER/REPO` or URL forms; a value that is expanded, repeated or unparseable is never treated as foreign) and
ignores `-R` prose inside heredoc or multi-line quoted bodies. If that value is
not one of the session repo's git remotes, the engine reports "No opinion" — a PR
for some other repo run from a Kookr checkout is not judged by Kookr's template
(this costs one Node start for such a PR). A tracked template that cannot be read
safely (outside the repo, over the size cap, unreadable) fails the check closed
rather than reporting "no opinion". If the session repo opted in but the `--head`
worktree cannot be mapped, the gate fails open **with** a degrade-log record.

This is **separate from `~/.kookr/pr-gated-repos.json`**, which only scopes the
heavy pre-PR review (state-file) gate described above. The checklist gate never
reads that file.

Legacy opt-ins still work but are deprecated now that the template decides: the
env var `KOOKR_PR_CHECKLIST=1` and the scope list
`~/.kookr/pr-checklist-repos.json` (`["owner/repo", …]`) force the gate on for a
repo even when it has no marker template (the engine then reports no opinion
unless the repo has markers or a rule config).

`KOOKR_PR_CHECKLIST=0` is a **kill-switch** — it force-disables the gate even
when a repo is in the scope list. When the gate is off it exits *before*
spawning Node, so it adds no latency to `gh pr create` on non-adopting repos.

**Authority: where the CI workflow is disabled, this local gate is the only
enforcement.** Its fail model:

- **Fail-closed** (blocks `gh pr create`) on a real verification failure or a
  repo-input error (engine exit `2`). Fix the items or strike the N/A boxes,
  then retry.
- **Fail-open** (allows, but never silently) only on kookr-internal faults —
  `kookr` not on `PATH`, an unresolvable session cwd, or engine exit `70`. Each
  fail-open prints `checklist gate degraded (<reason>)` to stderr **and**
  appends a JSON line to `~/.kookr/pr-checklist-degrade.log`. While it is
  failing open, nothing checks the PR body.

**PR title.** When the repo tracks a commitlint config that extends
`@commitlint/config-conventional`, the gate also checks a literal
`--title`/`-t` on the command against that preset's header rules. A title that
would fail is **reported as a `⚠` warning and never blocks** `gh pr create`:
the check re-implements commitlint from the config's text, so it cannot be
proven identical to the repo's real commitlint, and a mismatch must not deny a
PR. A title containing `$` or a backtick (for example `--title "$TITLE"`), or a
repeated `--title`, is not checked. A repo can turn the check off with
`{ "disable": ["pr-title"] }` in `.kookr/pr-checklist.json`. To write a body the
gate accepts without remembering the row syntax, start from
`kookr pr-checklist scaffold` (see [the CLI reference](reference/cli.md#scaffold)).

**Which `gh pr create` body shapes the gate verifies** (the hook forwards the raw
command to `kookr pr-checklist verify --from-command`):

| Body shape | Result |
| --- | --- |
| `--body "<text>"` / `-b` / `--body=` | Verified. A short inline body that omits the template's markers fails (`pr-template`). |
| `--body "$(cat <<'EOF' … EOF)"` (quoted, unquoted, `"EOF"`, or `<<-EOF`; with or without the surrounding quotes) | Verified. The heredoc text is read statically from the command (never executed) and checked like an inline body. This is the recommended shape for agents. |
| `--body-file <path>` / `-F` | Verified, if the file is inside the repo/worktree. A path outside it fails closed with a message telling you to use a heredoc or an in-repo file. |
| `--fill*`, or no body flag at all | **Fails** when the repo PR template declares `kookr:check` markers (gh would build a body without the checklist). Passes degraded, with a printed note, when the template has no markers or does not exist. |
| `--web` | Degraded (printed): the body is composed in the browser, which prefills the template. |
| `--body-file -` (stdin), or any other expansion (`$(…)` that is not a `cat` heredoc, backticks, `${…}`) | **Attest-unverified**: attestation is skipped with a printed note. Nothing else checks it when CI is disabled, so avoid these shapes. |

A `cat` heredoc is only recognised when the `$(cat <<DELIM` opener ends its
line, the delimiter line appears on its own, and the closing `)` follows it;
piped or otherwise modified heredocs are treated as other expansions.

Check whether the gate has been quietly failing open:

```bash
kookr pr-checklist doctor          # human summary of recent fail-open events
kookr pr-checklist doctor --json   # { status, total, last24h, last7d, recent }
```

`status` is `warn` when any fail-open occurred in the last 7 days — a signal
that the local gate isn't actually enforcing and you should rely on CI and fix
the underlying cause (usually `kookr` missing from the agent's `PATH`).

## Fast path: repo pre-push hook only

```bash
git clone git@github.com:kookr-ai/kookr.git
cd kookr
pnpm install         # runs `prepare` → `git config core.hooksPath .hooks`
```

That's it. Every `git push` from this point on will run `pnpm build:server`, `pnpm check:e2e`, `pnpm check:frontend`, `tsc -p tsconfig.relay.json --noEmit --incremental false`, `tsc -p tsconfig.scripts.json --noEmit`, `pnpm test`, and `pnpm test:integration` before uploading (docs-only prose pushes still skip those TypeScript/Vitest lanes). If any of those fail, the push is rejected, with one exception for flakes: when at most five unit-test files fail in `pnpm test`, the hook re-runs only those files once. If they pass, the push continues with a `FLAKY` notice and each file is logged to `kookr-flaky-tests.log` in the git common dir (`git rev-parse --git-common-dir`). A second failure, more than five failed files, an unhandled error, or a crashed test worker still rejects the push. When `.kookr/delivery-gate.json` on `origin/main` sets `"prePushGate": "fast"`, the hook instead runs `bash scripts/fast-gate-tests.sh`, which runs only the tests related to the diff, and the integration train runs the full suite (see [integration train](reference/integration-train.md)).

You don't need to do anything else if you don't use Claude Code on this repo.

## Full path: Claude Code workflow guardrails

If you use Claude Code (or Codex CLI) to work on this repo, there is a larger hook stack that enforces PR-creation workflow, rate-limits external OSS contributions, and blocks zombie PRs. All of these live in `~/.claude/hooks/` and are wired via `~/.claude/settings.json` **per user**, not per repo — Claude Code loads settings from the user's home, not the working directory.

### Hook inventory

| Hook | Event / Matcher | Purpose | Source |
|------|-----------------|---------|--------|
| `pr-workflow-gate.sh` | `PreToolUse` / `Bash(gh pr create*)` | Blocks `gh pr create` until the `pre-pr-review` skill has written a **producer-token** pre-done marker via `scripts/write-pr-gate-marker.sh` (raw `touch` is rejected — issue #1968). Also runs an **opt-in PR checklist gate** (default OFF — see below) that machine-verifies the PR body's anti-drift checklist against the diff | **In this repo at `hooks/pr-workflow-gate.sh`** |
| `gh-pr-merge-gate.sh` | `PreToolUse` / `Bash(gh pr merge*)` | In Kookr-managed sessions (`KOOKR_TASK_ID` set) with `KOOKR_MERGE_REQUIRE_REVIEW` on (default), blocks bare `gh pr merge` on `kookr-ai/kookr` and steers agents to `pnpm merge` / `scripts/kookr-merge.sh` (issue #1968). Repos whose `CLAUDE.md` / `AGENTS.md` documents independent review as advisory (issue #3027) are allowed through so consuming repos such as Lucy are not stalled | **In this repo at `hooks/gh-pr-merge-gate.sh`** |
| `oss-contribution-gate.sh` | `PreToolUse` / `Bash` | Rate-limits external OSS PRs (default 1/day/repo) and enforces the blocked-repo list (`~/.kookr/rate-limits.json`) | **In this repo at `hooks/oss-contribution-gate.sh`** |
| `oss-contribution-gate-posttool.sh` | `PostToolUse` / `Bash(gh pr create*)` | Captures successfully-created PRs into `~/.kookr/oss-attempts.json` via Kookr's HTTP API | **In this repo at `scripts/oss-contribution-gate-posttool.sh`** |
| `oss-stale-scout-gate.sh` | `PreToolUse` / `Bash(gh pr create*)` | Blocks `gh pr create` when the PR body references an already-closed upstream issue (any of the 9 GitHub closing keywords + cross-repo refs + URL form) | **In this repo at `hooks/oss-stale-scout-gate.sh`** |
| `claim-gate.sh` | `PreToolUse` / `Bash` | Blocks issue-claim comments (`gh issue comment`, `gh api .../comments -X POST`) if a competing PR or assignment already exists | User-global, not bundled |
| `ai-coauthor-push-guard.sh` | `PreToolUse` / `Bash(git push*)` | Rejects `git push` to external remotes when commits carry AI attribution markers (`Co-Authored-By: Claude`, etc.) that the target repo forbids | User-global, not bundled |
| `kookr-prod-readonly-guard.sh` | `PreToolUse` / `Edit`, `Write` | Blocks edits to files under `../kookr-prod` (the production worktree at `~/git/kookr-prod`) so agents can't accidentally mutate prod | User-global, not bundled |
| `fix-bare-after-worktree.sh` | `PostToolUse` / `EnterWorktree` | Unsets `core.bare` on the main repo if a worktree creation set it, preventing "fatal: this operation must be run in a work tree" errors | User-global workaround |
| `oss-gate` (CLI) | N/A (invoked manually) | Status / reset / log / health commands for the rate-limit gate | User-global helper |
| `oss-registry-check` (CLI) | N/A (invoked manually) | Resolves a repo against the `~/.kookr/oss-repos.json` registry to check eligibility | User-global helper |

**The four OSS-extension PreToolUse / PostToolUse hooks (`pr-workflow-gate`, `oss-stale-scout-gate`, `oss-contribution-gate`, `oss-contribution-gate-posttool`) have canonical source in this repo under `hooks/` and `scripts/`, alongside the `pre-pr-review` and `pr-contribution-excellence` skills at `plugin/skills/`, and the reviewer specialists at `plugin/reviewer-specialists/`. The hooks are not under `plugin/` because they require explicit user-global hook installation, which also fires them for non-agent `gh pr create` (plain terminal, CI) — the Codex fork now loads plugin hooks via `--plugin-dir`, so plugin delivery is no longer blocked, but user-global install still covers the non-agent contexts.** Remaining items — `claim-gate.sh`, `ai-coauthor-push-guard.sh`, `kookr-prod-readonly-guard.sh`, `fix-bare-after-worktree.sh`, plus the `oss-gate` and `oss-registry-check` CLIs — still live as standalone files in `~/.claude/hooks/` and `~/.local/bin/`. Bundling those is tracked in the "Future work" section at the bottom.

### Interaction with `kookr spawn`

`kookr spawn` (see `README.md` Terminal Usage section) is a CLI that POSTs prompts to `POST /api/tasks`. Hooks like `pr-workflow-gate.sh` and `oss-stale-scout-gate.sh` inspect `tool_input.command` — the entire bash command text, including argv.

**Hook-safe — prompt NOT on the bash command line:**
- `kookr spawn --prompt-file /tmp/prompt.md` — hook sees only the flag and the path.
- `cat /tmp/prompt.md | kookr spawn` — hook sees only the pipe, not the file contents.

**Not hook-safe — prompt IS on the bash command line:**
- `kookr spawn "please gh pr create for the release branch"` — positional argv.
- `kookr spawn --criteria "ensure gh pr create succeeds"` — flag values are argv too.

If your prompt or criteria contain strings that PreToolUse hooks match on (`gh pr create`, `git push --force`, `rm -rf`, closing-issue keywords on upstream issues), use `--prompt-file` or piped stdin. The CLI does not try to auto-detect Claude Code sessions or inject workaround magic — see the `kookr spawn --help` text for the human-facing rule.

### Minimum install for running Claude Code agents in this repo

1. **Install the bundled hooks and skill** with a single command:

   ```bash
   # Run from the main kookr checkout (NOT a worktree)
   cd ~/git/kookr
   bash scripts/install-hooks.sh
   ```

   The script creates these symlinks and registers the hooks in `~/.claude/settings.json` idempotently:

   - `~/.claude/hooks/oss-stale-scout-gate.sh` → `$(repo-root)/hooks/oss-stale-scout-gate.sh`
   - `~/.claude/hooks/pr-workflow-gate.sh` → `$(repo-root)/hooks/pr-workflow-gate.sh`
   - `~/.claude/hooks/oss-contribution-gate.sh` → `$(repo-root)/hooks/oss-contribution-gate.sh`
   - `~/.claude/hooks/gh-pr-merge-gate.sh` → `$(repo-root)/hooks/gh-pr-merge-gate.sh`
   - `~/.claude/hooks/post-merge-keyword-scan.sh` → `$(repo-root)/hooks/post-merge-keyword-scan.sh`
   - `~/.claude/hooks/kb-context-inject.sh` → `$(repo-root)/hooks/kb-context-inject.sh`
   - `~/.claude/skills/pre-pr-review` → `$(repo-root)/plugin/skills/pre-pr-review`
   - `~/.claude/skills/pr-contribution-excellence` → `$(repo-root)/plugin/skills/pr-contribution-excellence`
   - `~/.claude/reviewer-specialists` → `$(repo-root)/plugin/reviewer-specialists`

   Re-running is safe; it never duplicates entries or clobbers non-symlink files or directories.

   After this, `pr-workflow-gate.sh` will fire on every `gh pr create` whose target repo is listed in `~/.kookr/pr-gated-repos.json`. The active repo's branch must first produce a `/dev/shm/.pr-gate-<repo>-<branch>-pre-done` state file via the `pre-pr-review` skill. One-time bypass: `touch /dev/shm/.pr-gate-<repo>-<branch>-bypass`.

2. **Configure the PR-gate scope list** (opt-out default preserved if you skip this step):

   ```bash
   # Gate PRs only for these repos; stay silent on every other gh pr create.
   # IMPORTANT: the tmp file must live next to the target so `mv` is a
   # rename(2) and therefore atomic. Cross-filesystem mv is copy+unlink,
   # not atomic, and torn reads during edits become routine.
   cat > ~/.kookr/pr-gated-repos.json.tmp <<'EOF'
   [
     "kookr-ai/kookr"
   ]
   EOF
   mv ~/.kookr/pr-gated-repos.json.tmp ~/.kookr/pr-gated-repos.json
   ```

   Entries are matched case-insensitively against the target `owner/repo` of every `gh pr create`. Resolution order:
   1. `-R owner/repo` on the command line, if present.
   2. `gh`'s persisted default remote (set via `gh repo set-default`), recorded under `remote.<name>.gh-resolved` in git config.
   3. `upstream` remote, then `origin`.

   **Semantic of the file:**
   - Absent → gate everything (previous behavior; safe for maintainer upgrades).
   - JSON array of strings (`["owner/repo", ...]`) → gate only those; exit 0 on every other `gh pr create`.
   - Empty array (`[]`) → gate nothing (silent mode — the hook is installed but forms no opinion).
   - Any other shape / invalid JSON → log to `~/.kookr/hook-errors.log` and fall through to gate-everything (never silently drops the gate on a corrupt file).

3. **Install the PostToolUse OSS tracking hook** (optional, recommended for OSS contribution workflows):

   ```bash
   bash scripts/install-oss-tracking-hook.sh
   ```

   Copies `plugin/hooks/oss-contribution-gate-posttool.sh` to `~/.claude/hooks/` and prints the `~/.claude/settings.json` snippet to register it under `PostToolUse`.

4. **(Optional) Install the still-user-global hooks.** A few hooks are not bundled because they target unrelated workflows: `claim-gate`, `ai-coauthor-push-guard`, `kookr-prod-readonly-guard`, `fix-bare-after-worktree`. Options:
   - On the maintainer's machine they are already at `~/.claude/hooks/`.
   - To replicate on a new machine, read the RFCs listed above — each RFC includes the hook pseudocode and its behavior contract in enough detail to re-implement from scratch.
   - Register each hook in `~/.claude/settings.json` under `PreToolUse` or `PostToolUse` as the RFC specifies.

### Verifying your setup

After installing, sanity-check the stack:

```bash
# 1. Confirm the repo pre-push hook is wired
git config core.hooksPath
# Expected: .hooks

# 2. Confirm the Claude Code hooks and skill are symlinked
ls -l ~/.claude/hooks/oss-stale-scout-gate.sh ~/.claude/hooks/pr-workflow-gate.sh
ls -l ~/.claude/skills/pre-pr-review
# Expected: symlinks pointing to your kookr checkout's hooks/ and .claude/skills/ dirs

# 3. Confirm settings.json entries exist
jq '.hooks.PreToolUse[] | select(.hooks[0].command | test("oss-stale-scout-gate|pr-workflow-gate|oss-contribution-gate|gh-pr-merge-gate"))' \
  ~/.claude/settings.json
# Expected: four JSON objects (one per PreToolUse hook)

# 4. Run the hook tests
pnpm test:hooks
# Expected: all cases pass across oss-stale-scout-gate, pr-workflow-gate, no-personal-paths

# 4b. Confirm the PR-gate scope list (if you created one)
cat ~/.kookr/pr-gated-repos.json 2>/dev/null \
  || echo "(no scope list — hook will gate every gh pr create)"

# 5. End-to-end smoke test against a known-closed issue
# (Replace with an issue you know is closed in a repo you have read access to.)
printf '{"tool_name":"Bash","tool_input":{"command":"gh pr create --repo OWNER/REPO --title t --body \"%s\""},"cwd":"/tmp"}' \
  '$(cat <<<EOF\nFixes #N\nEOF\n)' \
  | bash ~/.claude/hooks/oss-stale-scout-gate.sh
# Expected: a JSON deny payload naming the closing PR.
```

If step 3 returns empty or step 4 shows any failure, re-run `bash scripts/install-hooks.sh` and check its output.

### Uninstall

Easiest:

```bash
cd ~/git/kookr
bash scripts/install-hooks.sh --uninstall
```

This removes both hook symlinks, the `pre-pr-review` skill symlink, and the corresponding `settings.json` entries. Manual equivalent:

```bash
# 1. Remove the hook and skill symlinks
rm -f ~/.claude/hooks/oss-stale-scout-gate.sh
rm -f ~/.claude/hooks/pr-workflow-gate.sh
rm -f ~/.claude/hooks/oss-contribution-gate.sh
rm -f ~/.claude/hooks/gh-pr-merge-gate.sh
rm -f ~/.claude/skills/pre-pr-review

# 2. Remove the settings.json entries
tmp=$(mktemp)
jq 'del(.hooks.PreToolUse[] | select(
      (.hooks // [])[0].command // "" | test("oss-stale-scout-gate|pr-workflow-gate|oss-contribution-gate|gh-pr-merge-gate")
    ))' ~/.claude/settings.json > "$tmp" && mv "$tmp" ~/.claude/settings.json
```

The Kookr repo pre-push hook stays active unless you also run `git config --unset core.hooksPath` and re-install.

### How hook enforcement actually works

Key things to know if you're debugging a denied action or a missing block:

- **Claude Code runs matched PreToolUse hooks in parallel**, not sequentially. Registration order in `settings.json` is cosmetic. See `rfc-oss-stale-scout-gate.md` §Hook parallelism for the full story.
- **`deny` wins** — when multiple hooks return different decisions, any `deny` blocks the tool call.
- **Every hook in this stack fails open** — if the script crashes, times out, or returns a non-zero exit without a permissionDecision payload, Claude Code treats that as "no opinion" and the tool call proceeds. Failures are logged to `~/.kookr/hook-errors.log`, not surfaced as block errors.
- **State files live in `/dev/shm`** — tmpfs, cleared on reboot. This is deliberate: developer bypasses are short-lived escape hatches, not durable config.
- **Ledger is `~/.kookr/contribution-ledger.jsonl`** — append-only JSONL, authoritative for OSS PR counting and stale-scout block history. Inspect with `oss-gate log` or `jq`.

### Common troubleshooting

| Symptom | Likely cause | Fix |
|---------|--------------|-----|
| `gh pr create` denied with "Pre-PR review has not been completed" | You ran `gh pr create` without first running the `pre-pr-review` skill | Run `pre-pr-review` (or use the `pre-push` skill which composes it), then retry. One-time bypass: `touch /dev/shm/.pr-gate-<repo>-<branch>-bypass` |
| `gh pr create` allowed through without a state file for a repo I expected to be gated | Repo is not listed in `~/.kookr/pr-gated-repos.json`, or the scope list is `[]` (silent mode) | Add `owner/repo` to the scope list, or delete the file to fall back to gate-everything |
| `gh pr create` denied on a repo I don't care about | The scope-list file is absent — the hook defaults to gating every `gh pr create` | Create `~/.kookr/pr-gated-repos.json` with only the repos you want gated (use `[]` to disable globally) |
| `gh pr create` denied with "Rate limit exceeded" | You already created 1 PR to this repo today | Wait until UTC midnight, or `oss-gate reset <owner/repo>` if the previous PR failed |
| `gh pr create` denied with "BLOCK: ... is closed" | The referenced issue is already closed upstream (stale-scout hook) | Either pick a different issue, or bypass deliberately: `touch /dev/shm/.stale-scout-<owner>-<repo>-<N>-bypass` |
| `gh pr create` denied with "Repository X is blocked" | Target repo is on the blocked list in `~/.kookr/rate-limits.json` | Intentional — these are anti-AI-policy repos. Don't bypass |
| `gh issue comment` denied with "Claim blocked" | Another open PR already references this issue, or it's assigned to someone else | Pick a different issue |
| `git push` denied with "Commits contain AI attribution" | You're pushing to an external remote with `Co-Authored-By: Claude` in a commit | Either remove the trailer if the target repo forbids it, or push to a fork and wait for the external policy check |
| Edit/Write denied with "kookr-prod readonly" | You tried to edit a file under `../kookr-prod` | Edit the main repo; prod gets updated via `pnpm prod:update` |
| A hook used to fire and now doesn't | `~/.kookr/hook-errors.log` has silent fail-open entries, OR the symlink / settings entry was removed | Re-run `bash scripts/install-hooks.sh`, then `cat ~/.kookr/hook-errors.log \| tail -20` |

### Future work

The four OSS-extension PreToolUse / PostToolUse hooks and the `pr-contribution-excellence` skill are bundled. Remaining user-global hooks (`claim-gate`, `ai-coauthor-push-guard`, `kookr-prod-readonly-guard`, `fix-bare-after-worktree`) and CLIs (`oss-gate`, `oss-registry-check`) are not bundled because they sit outside the OSS PR workflow this stack targets — bundling them is a separate effort. The scope-gate that `pr-workflow-gate.sh` uses (consults `~/.kookr/pr-gated-repos.json`) is implemented; an analogous scope-gate for `oss-contribution-gate.sh` (so non-Kookr users can adopt the bundle without forcing rate-limits on every `gh pr create`) is a follow-up.
