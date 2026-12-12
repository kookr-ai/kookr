# Kookr Toolkit Hooks

Plugin hooks are registered through `plugin/hooks/hooks.json`, not through the
plugin manifest. Claude Code loads these hooks when the toolkit is supplied via
`--plugin-dir`.

## Registered Hooks

`reflect-memory-frontmatter-gate.sh` blocks unsafe memory writes from reflection
workflows when the frontmatter marks the entry as behavioral feedback. It is
registered for `Write`, `Edit`, and `MultiEdit` events.

## Skill Load Counter

`skill-load-counter.sh` is an append-only telemetry hook registered for
`PreToolUse` with matcher `Skill`. On every skill invocation it appends
`{"skill": "<name>", "ts": "<utc>"}` to `~/.claude/kookr-skill-load-log.jsonl`
(override the path with `KOOKR_SKILL_LOAD_LOG`; disable with
`KOOKR_SKILL_LOAD_COUNTER_SKIP=1`). It never blocks the invocation: every
failure path (missing jq, malformed payload, unwritable log) exits 0 silently.
The data informs which skills actually get used when scoping quality passes
(RFC plugin-skill-improvements, Phases 2-3).

## Shared Chrome Notice

Claude in Chrome (the browser extension behind the `mcp__claude-in-chrome__*`
tools) drives the operator's real Chrome profile, and several agents can use it
at once. Tabs are mostly safe: the extension gives each Claude Code session a
private tab group that other sessions cannot see, although subagents share
their parent session's group. The risk is everything else the profile shares:
sign-ins, the server-side state of the accounts behind them, and the downloads
folder. Modal dialogs (JavaScript alerts and confirmations) are a hazard too,
because one left open can stop the extension from responding.

`shared-chrome-notice.sh` is registered for `PostToolUse` with matcher
`mcp__claude-in-chrome__.*`. The first time an agent uses a Chrome tool, the
hook adds a short notice to that agent's context. The notice says: work only in
your own tabs, never log out or clear site data, change only the account data
your task needs, identify downloads by exact name, avoid triggering dialogs,
and stop and report to the operator if the task needs something forbidden.
Later Chrome calls by the same agent stay silent.

A subagent shares its parent's `session_id` but has its own context, so the
hook tracks every (`session_id`, `agent_id`) pair separately. It records which
agents were told with one marker directory per pair under
`${TMPDIR:-/tmp}/kookr-shared-chrome-notice-<uid>/` (override with
`KOOKR_SHARED_CHROME_NOTICE_DIR`; disable with
`KOOKR_SHARED_CHROME_NOTICE_SKIP=1`). Markers are never deleted by the hook;
the OS clears them with the temp directory. It requires `jq`; without it the
hook does nothing. It never blocks the tool call: every failure path exits 0
with no output.

Known limitation: the notice is shown once per agent. If `/compact` drops it
from the conversation summary, the agent is not told again, because compaction
keeps the same session and agent ids.

## Placement Gate

`placement-gate.sh` is an advisory `PreToolUse` hook for new skills and agents.
It performs deterministic path checks only:

- In the Kookr repo, new `.claude/skills/<name>/` files warn unless `<name>`
  starts with `kookr-`.
- In the Kookr repo, new `plugin/skills/kookr-*/` files warn because the
  `kookr-toolkit:` namespace already identifies distributed runtime skills.
- New `.claude/skills/<name>/` files warn when `plugin/skills/<name>/` already
  exists.
- In the Kookr repo, new `plugin/agents/kookr-*.md` files warn for the same
  namespace reason. Other repositories are not subject to Kookr's naming rule.
- In the Kookr repo, new `.claude/agents/<name>.md` files warn unless `<name>`
  starts with `kookr-`.

The gate ignores `node_modules/`, `dist/`, `build/`, `target/`, `.next/`,
`.svelte-kit/`, and Kookr-managed `.claude/worktrees/` paths.

By default the hook warns and allows the tool call. To make warnings block in a
repo, create `.kookr-placement-gate-strict` at the main checkout root. The hook
resolves this marker through `git rev-parse --git-common-dir`, so one marker
covers linked worktrees. For a deliberate one-off bypass, set
`KOOKR_PLACEMENT_GATE_SKIP=1` on the tool call environment.

For Bash tool calls, the hook inspects only literal writes using `cat >`,
`cat >>`, `printf ... >`, `echo ... >`, `tee`, `tee -a`, `cp`, and `mv`. It
does not try to evaluate variables, interpreter-internal writes, `dd of=`, or
Codex `apply_patch`. The push-time `hooks/skill-placement-gate.sh` remains the
cross-runtime final catch-net for the Kookr repo.

Claude Code loads plugin hooks via `--plugin-dir`, and Kookr's Codex fork now
loads both plugin skills and plugin hooks from that path. (Earlier revisions
noted the Codex fork loaded skills but not hooks; that gap is closed.) The
OSS-extension enforcement hooks nonetheless keep a user-global install (see
`docs/hooks-setup.md`) so they also fire for non-agent `gh pr create` — a plain
terminal or CI context, where no plugin is loaded at all.

## Bash Wait Nudge

`bash-wait-nudge.sh` is a `PreToolUse` hook on `Bash` that only nudges, never
blocks. It adds a short suggestion to the agent's context in four cases:

- a `while`/`until` loop that calls `pgrep -f`. The loop's own shell matches the
  pattern, so the loop never ends. The nudge points to `kookr-wait.sh`.
- a test or gate command (`pnpm test`, `vitest`, `scripts/verify.sh`, ...)
  piped into `tail` or `head` with no `tee`, `pipefail` or `PIPESTATUS`. That
  throws away the full log and hides the exit code. The nudge suggests
  `cmd 2>&1 | tee "$LOG" | tail -40; echo "exit=${PIPESTATUS[0]}"`.
  `git push` counts as a gate command: it runs the pre-push tests, and a cut
  log hides the name of the test that failed.
- `pkill -f PATTERN`. The agent's own shell has PATTERN in its command line,
  so pkill kills that shell too. The nudge suggests killing by PID, or
  stopping a background task by its id.
- `gh issue view N --comments` (or its short form `-c`) without `--json`.
  When its output is not a terminal it prints only the comments, and nothing
  for an issue without comments. The nudge suggests `gh issue view N --json title,body,comments`.

Safe forms stay silent. Set `KOOKR_BASH_WAIT_NUDGE_SKIP=1` to turn it off.

`kookr-wait.sh` is the safe wait primitive: `kookr-wait.sh --pid PID` or
`kookr-wait.sh --file MARKER` with an explicit `--timeout` (default 600 s,
exit 124 on timeout). For a job you start, write its exit code to a marker:
`( cmd >"$LOG" 2>&1; echo $? >"$LOG.exit" ) &` then
`kookr-wait.sh --file "$LOG.exit"`. Run it via
`${CLAUDE_PLUGIN_ROOT}/hooks/kookr-wait.sh`.

## Merge Retarget Guard

`merge-retarget-guard.sh` is a `PreToolUse` hook on `Bash` that blocks a
pull-request merge which would skip the integration branch (issue #3803). It
acts only when the repository of the command's working directory names an
integration branch in `.kookr/delivery-gate.json` on `origin/main`; anywhere
else it allows everything. There it denies:

- `pnpm merge` (also `pnpm -s merge`, `pnpm -C <dir> merge`, `npm run merge`) in
  a checkout whose `scripts/kookr-merge.sh` has no retarget step;
- `bash <path>/kookr-merge.sh` when that script has no retarget step;
- bare `gh pr merge` and `gh api --method PUT .../pulls/<n>/merge` when the pull
  request's base is `main`, or when its base cannot be read.

A `gh` merge aimed at another repository than the checkout's origin (with
`--repo`/`-R`, a pull-request URL, or a `repos/<owner>/<name>/...` REST path)
follows that repository's own `.kookr/delivery-gate.json`, read from GitHub. So
`gh pr merge 12 -R someone/other-repo` run from a Kookr checkout is allowed when
`other-repo` has no integration branch. If that file cannot be read for a
reason other than "not found" (network, auth), the checkout's rule still
applies.

The working directory starts at the event's `cwd` and follows `cd`, `pushd` and
`pnpm -C`, so `cd /old/checkout && pnpm -s merge 42` is caught. Words inside
quotes and heredocs are not commands, so a commit message that mentions
`pnpm merge` passes. The denial names the one correct command,
`kookr merge <PR> --repo <owner/name>`, which always runs the merge wrapper of
the deployed production checkout. `kookr merge` itself is always allowed.

## Closes Keyword Guard

`closes-keyword-guard.sh` is a `PreToolUse` hook on `Bash` (issue #4185) that
checks the body of a `gh pr create` or `gh pr edit` for a closing reference
GitHub will ignore. GitHub closes an issue on merge only when a closing keyword
(`close`, `fix`, `resolve` and their forms, followed by `#N` or
`owner/repo#N`) is written as plain text. Inside inline code or a fenced code
block it is ignored, and an inline `(#N)` reference closes nothing.

- A closing keyword that appears only inside code is denied. The denial prints
  the bare form to write instead. When the branch names an issue
  (`issue-<N>`), only that issue's keyword is checked, so a quoted `git log`
  line about another issue passes.
- When the branch names an issue and the body mentions `#N` only as `(#N)`, the
  command is allowed and the agent gets a warning that suggests `Closes #N`.

The scanned text is every heredoc body in the command, the quoted value of
`--body`/`-b`, and the `--body-file`/`-F` file when it already exists (a
relative path is looked up in the `--head` branch's worktree, then in the
directory the command runs in, following `cd`). The command is found after
`then`, `do` or `{`, and inside a `$( … )` substitution such as
`URL="$(gh pr create …)"`. `gh pr edit <N>` takes no issue from the
checked-out branch, since that branch may not be PR N's, so every closing
keyword in code is checked and no `(#N)` warning is given. The title and
chained commands are not scanned. The check used to live in the user-level
`hooks/pr-workflow-gate.sh` (issue #3642); it moved here because Kookr starts
its agents with `--setting-sources ''`, which skips user-level hooks but still
loads plugin hooks from `--plugin-dir`. It fails open: a crash or a missing
`node` allows the command, and a crash is logged to `~/.kookr/hook-errors.log`.

## Pull-Request Delivery Note

`pr-create-delivery-note.sh` is a `PostToolUse` hook on `Bash` (issue #3913).
`gh pr create` prints only the new pull request's URL, so an agent opening a
pull request against `main` in a repository that merges through an integration
branch is not told that this is expected, and may change the base or merge with
`gh`. After such a `gh pr create`, the hook adds one note to the agent's
context: the pull request is open against `main`, which is expected;
`kookr merge <PR> --repo <owner/name>` will retarget it to the integration
branch and merge it there; the train then runs the full suite and moves `main`,
and comments on the pull request; do not change the base and do not merge with
`gh`. A pull request opened against the integration branch directly gets a note
that this works but is not needed.

It says nothing when the repository has no integration branch
(`.kookr/delivery-gate.json` on `origin/main`), when `--repo` names another
repository, when the base is any other branch (a stacked pull request), or when
the output holds no pull-request URL (a failed create, `--web`). It reuses the
word splitter of `merge-retarget-guard.mjs`, so a commit message that mentions
`gh pr create` is not a pull request. It never blocks: it always exits 0, and a
crash or a missing `node` prints nothing.

## Rm Dynamic Path Guard

`rm-dynamic-path-guard.sh` is a `PreToolUse` hook on `Bash` that denies a
recursive `rm` whose target is computed by the shell (issue #3867). Claude Code
cannot see where such a path points, so it asks a human for permission even in
`bypassPermissions` mode. In an unattended task nobody answers: on 15 Nov 2026
two review agents cleaning up a temp directory with
`rm -rf "$(cat <scratchpad>/mutdir)"` waited 76 and 52 minutes. A hook denial
reaches the agent at once, so it retries instead of waiting.

It denies `rm` at command position (also `/bin/rm`, `sudo rm`, and after `&&`,
`;`, `|`, `do` or `then`) when it has a recursive flag (`-r`, `-R`, a cluster
such as `-rf`, or `--recursive`) and a target containing a variable or a
command substitution: `rm -rf "$(cat f)"`, ``rm -rf `cat f` ``, `rm -rf "$DIR"`,
`rm -r -- $X`. The denial tells the agent to print the path first and delete it
by its literal path, or to empty a directory with
`find /literal/dir -mindepth 1 -delete`.

Allowed: literal targets (`rm -rf /tmp/x/scratchpad/mutdir`), non-recursive
`rm "$f"`, `git rm -r dir`, a variable in a redirect (`2>>"$LOG"`) or a
here-string (`<<< "$x"`), and text that only mentions such a command (inside
quotes, a commit message, a grep pattern, a heredoc body, or a `#` comment with
no `;`, `&`, `|`, `(` or `)` before the `rm`). It reuses the word splitter of
`merge-retarget-guard.mjs`.

Known limits: it does not look inside `bash -c`, `eval`, `xargs rm` or
`find -exec rm`. The command is always also split without comment handling,
so a comment with an operator before the `rm` is read as a command and denied:
`# cleanup; rm -rf "$D"`, `x=1 # a | rm -r $D`. The splitter drops quoting, so
a single-quoted or escaped `$` (`rm -rf '$DIR'`) counts as a variable and is
denied. It never runs a
subprocess, and it fails open: a crash allows the command and is logged to
`~/.kookr/hook-errors.log`.

## Delivery-Step Stop Guard

`delivery-step-stop.sh` (Stop) stops an agent from ending its turn while the
task still owns an actionable delivery step. Ownership evidence is an open PR
from the checked-out branch. It blocks once, with a specific instruction, when:

- the last test/gate command in the transcript failed (red test, PR open);
- (merge-authority tasks only) the PR has no independent review verdict, or the verdict is `block`, or the
  head moved since the `pass` verdict (the agent launches the review itself);
- the PR has a fresh `pass` verdict and the task holds merge authority, as
  `taskHasMergeAuthority` decides (run `kookr merge`).

It stays silent for tasks without merge authority (they stop at an open PR; only the red-test nudge applies) and on repos documenting review as advisory,
when the Stop event reports `background_tasks` / `session_crons` (the agent is
parked on its own work, as in `needs_input:stop`), outside a Kookr task
(`KOOKR_TASK_ID` unset), and on the re-run after a block (`stop_hook_active`).
Every error path allows the stop. Opt out with `KOOKR_DELIVERY_STOP_SKIP=1`.

## Chain Handoff Stop Guard

`chain-handoff-stop.sh` (Stop) stops a self-continuation chain task from ending
its turn with no successor and no recorded stop reason (issue #3678). A chain
task that did this broke its chain with eligible issues still open, and the
task looked like a crash. The hook blocks, with an instruction, when the task:

- is a self-continuation task: playbook parameter `selfContinuation=true`, or a
  prompt carrying `- self-continuation: true`, the rendered
  ``**Self-continuation** — `true` `` toggle, or the continuation-envelope header
  at the start of a line;
- is not a playbook-chain iteration (Kookr launches the next one itself) and not
  an active Ralph loop;
- has no child task and has raised no completion signal.

The instruction covers the three cases: finish an unfinished unit instead of
ending the turn, spawn the successor with `kookr spawn -C <repository checkout>
... --parent-task-id "$KOOKR_TASK_ID"`, or record the stop reason with
`kookr signal completion-ready --note "chain end: <reason>"`. If the agent already
spawned a successor without `--parent-task-id`, it records that child with
`kookr signal completion-ready --note "successor <task id> spawned"` instead of
spawning a second one.

It does not use `stop_hook_active`, because the stop that ends the unit often
comes right after another Stop hook blocked. Instead it blocks at most 3 times
per task (a counter file under the temp directory). Once the task has handed
off (a child task or a signal seen), later stops are allowed even if an operator
message clears the signal. A task not flagged `unattended: true` whose last
message ends on a question (its last line ends in `?`, or that line is
followed only by a short option list; a summary bullet ending in `?` or an
offer such as "Want me to continue with the next issue?" does not count,
issue #4089) is allowed to stop without spending a block, since an operator may be there to
answer (issue #4047); a task flagged unattended is still blocked. Known limits:
any child task counts as the successor, and an unflagged task that asks without
a question mark still uses up the blocks. It stays silent when the
agent is parked on background work and outside a Kookr task. Every error path
allows the stop. Opt out with `KOOKR_CHAIN_HANDOFF_STOP_SKIP=1`.

## Git Add All Guard

`git-add-all-guard.sh` is a `PreToolUse` hook on `Bash` that, in a Kookr task
(`KOOKR_TASK_ID` set), denies a `git add` that stages the whole tree (issue
#3654): `git add -A`, `git add --all` and `git add .`. These stage every
untracked file, so output a test run or a script left in the worktree lands in
the commit; it happened with end-to-end run output, a scratch PR-body file and
pytest fixture output. The denial tells the agent to stage the paths it changed
by name (`git add path/a path/b`), or `git add -u` for tracked files.

It also denies the same forms spelled differently: `-A` inside a flag cluster
(`-fA`), `git add -- .`, `./`, `:/`, `git -C dir add -A`, and an `-A` whose only
paths are exclusions (`git add -A ':!data'`). Redirections are not
paths, so `git add -A 2>&1` and `git add --all >/dev/null` are denied too. Allowed: named paths, `-A` with a
named directory (`git add -A src/new-dir/`), `-u`, `-p`, `-i`, `--renormalize` and dry runs
(`-n`), and text that only mentions the command (a commit message, a quoted
string). It reuses the word splitter of `merge-retarget-guard.mjs` and does not
look inside `bash -c` or `eval`. Off outside a Kookr task and with
`KOOKR_GIT_ADD_ALL_GUARD_SKIP=1`. It fails open: a crash or a missing `node`
allows the command, and a crash is logged to `~/.kookr/hook-errors.log`.

## Worktree Dependency Hint

`worktree-deps-hint.sh` is a `PostToolUse` hook on `Bash` (issue #3652). After
`git worktree add`, when the new worktree has a JavaScript lockfile but no
`node_modules`, it adds one note to the agent's context with the exact install
command for that worktree, for example
`cd /path/to/repo-feat && npm ci`. Lockfiles: `pnpm-lock.yaml` gives
`pnpm install --frozen-lockfile`; `yarn.lock` gives `yarn install --immutable`
(Yarn 2+, `.yarnrc.yml` present) or `yarn install --frozen-lockfile`;
`package-lock.json` and `npm-shrinkwrap.json` give `npm ci`. Other ecosystems
are out of scope.

It only prints the command and never runs the install: an install can take
minutes, would hold the tool call in the foreground, and could race an install
the agent starts itself. The worktree path is read from the command (following
`cd`, `git -C` and the options of `git worktree add`), and the result is
checked on disk: no note unless the directory exists with a `.git` file, a
lockfile and no `node_modules`, so a failed add says nothing. It never blocks:
it always exits 0, and a crash or a missing `node` prints nothing. Off with
`KOOKR_WORKTREE_DEPS_HINT_SKIP=1`.

## Upstream Lag Notice

`upstream-lag-notice.sh` is a `SessionStart` hook (issue #3653). Agents branch
from `origin/main`, but they read code in the checkout they start in, and a
local `main` that lags or has diverged has ended up quoted as evidence in
issues, reviews and subagent briefs. When the session's checkout is behind its
remote default branch, the hook adds one line to the agent's context with the
count and the advice to read code from the remote ref
(`git show origin/main:<path>`) or from a fresh worktree.

The default branch is `origin/HEAD`, else `origin/main`, else `origin/master`.
The hook fetches it first, with a timeout of 1.5 seconds
(`KOOKR_UPSTREAM_LAG_FETCH_TIMEOUT_MS`), so with the network down it adds
under two seconds to the session start; hooks.json also gives it a hard
5-second timeout. The fetch never prompts: HTTPS prompts are off and ssh runs
with `BatchMode=yes` (unless you set your own ssh command), so a passphrase or
host-key question fails the fetch instead of reaching the terminal. When the
fetch fails or times out, it still compares against
the remote-tracking ref from the last fetch and says "at least N commits
behind ... as of the last fetch". That ref can only be older than the remote,
so the count can only be too low, never a false warning. (Issue #3653 asked
for silence when the network is down; on a loaded host a fetch often takes
longer than the timeout, and silence there would hide most real lags.)

It is silent outside a git checkout, without an `origin` remote or its
remote-tracking ref, when `HEAD` already contains the branch, and on a
compaction (`source: compact`), since the session was already told. It never
blocks: it always exits 0, and a crash or a missing `node` or `git` prints
nothing. Off with `KOOKR_UPSTREAM_LAG_SKIP=1`.

## Wisdom Lookup Record

`wisdom-lookup-record.sh` is a `PreToolUse` hook on `Bash` (issue #4316, slice
U1). It only records. At `git commit` and `gh pr create` it runs
`wisdom lookup "<query>" --point <commit|pr-create> --role hook` and throws the
answer away. The `wisdom` command appends one line per call to the store's
`lookups.jsonl`, so the log shows what the wisdom store would have returned at
each decision point. It injects nothing into the agent's context, never prints
a permission decision, and always exits 0. Its output is sent to `/dev/null`
in the `.sh`, so even a bug cannot print anything.

No text from the command reaches the query or the log. The command is used
only to detect the decision point, with the rules of the `agent-wisdom`
package's example hook (FR-HOOK-001..003). Detection fails closed: an
unterminated quote means no record. The query is fixed words plus git state in
the event's `cwd`: the staged paths for a commit (at most 20), the current
branch for a pull request. Git runs without a shell with a 2-second timeout,
the lookup with a 3-second timeout, and every failure is logged to
`~/.kookr/hook-errors.log` without the command.

It runs only in a Kookr task (`KOOKR_TASK_ID` set) and only in the task's own
session (`CLAUDE_CODE_ENTRYPOINT=cli`); a child `claude -p` started from the
task's shell runs as `sdk-cli` and is skipped. Off with
`KOOKR_WISDOM_LOOKUP_RECORD_SKIP=1`. See
[the wisdom-store reference](../../docs/reference/wisdom-store.md#the-record-only-hook-u1)
for how to read the log.

## Wisdom Store Write Guard

`wisdom-store-write-guard.sh` is a `PreToolUse` hook on
`Edit|Write|MultiEdit|NotebookEdit` and on `Bash` (issue #4316, slice M2b). In
a Kookr task it denies a direct write inside the private wisdom store
(`KOOKR_WISDOM_DIR`, else `WISDOM_DIR`, else `~/.kookr/wisdom`, the precedence
of `bin/wisdom.js`). The only writer left is
`wisdom apply <entry-file> --approval <approval.json>`, which requires an
approval record. The denial says so.

For the edit tools, the target path is resolved the way the kernel does (`~`
expanded, symlinks followed, `..` taken after them) and compared with the
store's own path and real path, so a symlink under another name is caught.
For Bash, it denies the common write forms aimed at the store: redirections,
`tee`, `rm`, `mv`, `cp`/`rsync`/`install`/`ln` into it, `sed -i`, `truncate`,
`chmod`/`chown`, `dd of=`, `find -delete`, `xargs rm`, tar and unzip
extraction, downloads, nested `bash -c`/`eval`, one-liners whose code names the
store and writes, and git run in the store with a subcommand outside a
read-only list. Reads stay allowed (`cat`, `ls`, `grep`, `cp` out of the store,
`git -C <store> log`), as does every `wisdom ...` command and text that only
mentions the store. A redirection is checked even on a `wisdom` command.

It is a heuristic, not a sandbox: a script file, a heredoc fed to an
interpreter, an alias or a variable it does not expand gets past it. Slice
M2c adds a pinned fingerprint of the store's core layer for that reason. The
Bash registration (`--bash`) skips node unless the event mentions `wisdom` or
the configured store's name; the edit registration always runs node. Off
outside a Kookr task and with `KOOKR_WISDOM_STORE_WRITE_GUARD_SKIP=1`. It
fails open: a crash or a missing `node` allows the call, and a crash is logged
to `~/.kookr/hook-errors.log`. See
[the wisdom-store reference](../../docs/reference/wisdom-store.md#writing-to-the-store).

## Notebook Lesson Trial

`lesson-trial.sh` runs on `UserPromptSubmit`, `PostToolUse` and
`PostToolUseFailure` (all tools). It supports a randomized trial of one
question: does showing an agent notebook lessons from shelves it did not open
help or hurt its task? It is off unless the operator writes
`~/.kookr/lesson-trial/config.json` with `"enabled": true`, and it only acts in
Kookr task sessions (`KOOKR_TASK_ID` set). Subagent tool calls are ignored.

**Arms.** A task is enrolled when its first prompt arrives while the trial is
open (`startsAt` to `endsAt`, at most `maxTasks` tasks). "First prompt" means
the session transcript has no assistant turn yet, so a task that was already
running when the trial started or resumed is never enrolled. A relaunch that
starts a fresh session counts as a new start. A hash of `salt` and the task id puts it in the
holdout arm `C` (share `holdoutShare`, default 0.2), which never sees lessons,
or arm `I`.

**Decision points.**
- `T0`: the first prompt (the task brief).
- `T1`: a later user or operator message of 20 characters or more.
- `T2`: a phase change: the first edit after at least `minReadsBeforeEdit`
  other calls (`T2-edit`), the first test run (`T2-test`), or the first
  commit, push, `gh pr create` or `pnpm deliver` (`T2-ship`).
- `T4`: every `periodicEvery` tool calls (default 30).
- `T3`: the same tool failing twice within 3 calls. It is logged only, and
  lessons are never shown there.

At each point the hook posts the query (the brief, the new message, or the
brief plus the last 30 tool calls) to `retrieverUrl`. It passes the repo slug,
the shelves the agent opened with `nb show`, and the lessons already shown.
The retriever is a local service the operator runs; it answers
`{lessons: [{id, shelf, text, score}], ranker_version}`.

In arm `I`, a coin flip with probability `pInject` (default 0.5) decides
whether the lessons are shown. Shown lessons are added to the agent's context
inside `<kookr-lessons>` … `</kookr-lessons>` markers, so a later blind review
of the session can remove them.

**Caps.** At launch, at most `launchLessons` (4) lessons. After launch, at most
`midLessons` (2) per point, at most `maxMidInjections` (3) such points, and
`maxLessons` (8) in all. Points must be at least `minGapCalls` (10) calls apart,
and a lesson is never shown twice. Context is only ever appended.

**Log.** Every point, in both arms and including the ones the caps made
ineligible, is appended to `~/.kookr/lesson-trial/events.jsonl`. Each record
holds: `ts`, `taskId`, `session_id`, `tool_use_id`, `call_index`, `trigger`,
`arm`, `p_inject`, `eligible`, `coin`, `delivered`, `lesson_ids`, `scores`,
`ranker_version`, `tokens`, `latency_ms` and `error`. Enrolments go to
`enrolled.jsonl`, and per-task state to `tasks/<taskId>.json`.

**Safety.** It never blocks a session: it always exits 0, and the retriever
call times out after `timeoutMs` (900). On a retriever timeout or error it
shows nothing and logs the error in `events.jsonl`; any other failure shows
nothing. The 10-call gap counts from launch even when launch showed nothing.
Per-task state is guarded by a lock directory. A lock older than 3 s belongs to
a hook that was killed at its 5 s timeout, and the next hook removes it (one
waiter at a time) instead of dropping its event; a hook waits up to 3.5 s. To stop the trial at once, create an empty
`~/.kookr/lesson-trial/OFF` file, or set `"enabled": false`.
