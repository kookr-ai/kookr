# Wisdom store and the `wisdom` command

Tracking issue: [kookr-ai/kookr#4316](https://github.com/kookr-ai/kookr/issues/4316).

The wisdom store is a directory of *conditional entries*: short pieces of general judgment, each saying what to do, when it applies, when it fails, and what the opposite advice is plus the cue that picks between the two. An agent about to commit, open a PR or merge can run `wisdom lookup "<situation>"` and gets at most three entries, or none. A plugin hook already runs it at `git commit` and `gh pr create`, but only to record what it would return ([the record-only hook](#the-record-only-hook-u1)); a hook that shows entries to the agent is a later slice of #4316. The lookup is deterministic and read-only: no model call, no network.

## Where the command comes from

`wisdom` is the published npm package [`agent-wisdom`](https://www.npmjs.com/package/agent-wisdom), pinned in `package.json` at `0.3.0`. Kookr no longer carries its own copy. `bin/wisdom.js` (with its logic in `bin/wisdom-lib.js`) is a thin wrapper, like `bin/nb.js` for `agent-notebook`, and `bin/wisdom` is the `sh` shim that Kookr's `bin/` puts on every agent's `PATH`. The entry format, the commands, the scoring rules and the lookup log are documented with the package, not here:

- [README](https://github.com/jeanibarz/agent-wisdom/blob/main/README.md): install, quickstart, entry format, commands.
- [Requirements](https://github.com/jeanibarz/agent-wisdom/blob/main/docs/requirements.md): the full behavior contract, including exit codes.

Since 0.2.0, entries can link to each other by id (`supersedes`, `promotes`, and on a precedent `distinguishes` and `dissent`), `validate` checks those links, `lookup` stops serving an entry that a served entry supersedes, and `wisdom graph [--around <id>] [--hops N] [--format mermaid|json]` draws them. The fields are described in the package's [entry format](https://github.com/jeanibarz/agent-wisdom/blob/main/docs/entry-format.md) and the command in its [README](https://github.com/jeanibarz/agent-wisdom/blob/main/README.md).

Since 0.3.0, `wisdom fingerprint` prints a hash of the `core/` layer, a pinned hash makes the store refuse a changed core, and `wisdom apply` is the one command that writes an entry. Kookr pins the hash in its own source; see [Locked core](#locked-core) and [Writing to the store](#writing-to-the-store).

## What Kookr adds

`bin/wisdom.js` pins Kookr's defaults on top of the package's own `WISDOM_*` variables, and never touches anything else:

| Package variable | Kookr value | Rule |
| --- | --- | --- |
| `WISDOM_DIR` | `$KOOKR_WISDOM_DIR`, else an existing `WISDOM_DIR`, else `~/.kookr/wisdom` | `KOOKR_WISDOM_DIR` wins over `WISDOM_DIR`, because it is Kookr's documented variable. |
| `WISDOM_TASK` | `$KOOKR_TASK_ID` | Only when `WISDOM_TASK` is unset. |
| `WISDOM_REPO` | `$KOOKR_REPO_SLUG` | Only when `WISDOM_REPO` is unset. |
| `WISDOM_CORE_FINGERPRINT` | The content of `config/wisdom-core.fingerprint`, trimmed | Always, when the file has any text: it overrides a value in the environment. The package's `--core-fingerprint` flag is refused (exit 2). See [Locked core](#locked-core). |

A blank value counts as unset (a blank pin file too). The log fields defer to an explicit `WISDOM_TASK` or `WISDOM_REPO` because those name the caller on purpose, while the store location is Kookr's own setting. `KOOKR_TASK_ID` and `KOOKR_REPO_SLUG` are injected into every task, so each line that `wisdom lookup` appends to `<store>/lookups.jsonl` records which task and repository asked. The exit code of the package passes through unchanged.

## Where it lives, and why it is private

The store is `~/.kookr/wisdom` by default (see [the data directory](data-directory.md)). Entries are private to the operator and never live in this repository; the tests use synthetic fixtures in temp directories. The code is public, the content is not.

## Locked core

The `core/` layer holds the rules the store keeps fixed. No command writes it, not even `wisdom apply`. To make a hand edit visible, Kookr pins a fingerprint of `core/` in its own source, in `config/wisdom-core.fingerprint`: one line, the sha256 that `wisdom fingerprint` prints. When the store's `core/` no longer matches it, the **whole store refuses to serve**, not only the core:

- `wisdom lookup` returns no entry, exactly as on an empty store, prints the error on stderr, exits 0 so a hook never breaks, and logs its line with `refused: "core-fingerprint"`;
- `list`, `show`, `validate` and `graph` exit 1, and `apply` is refused.

The full contract is the package's [FR-FP-001..005](https://github.com/jeanibarz/agent-wisdom/blob/main/docs/requirements.md#fr-fp-001).

**How `bin/wisdom` applies the pin.**

- It reads the file from a fixed path, `../config/wisdom-core.fingerprint` relative to `bin/wisdom.js` itself, so it is the pin of the checkout that `wisdom` runs from. No environment variable and no working directory can point it elsewhere.
- The value overrides `WISDOM_CORE_FINGERPRINT` in the environment, so exporting the variable, even blank, cannot unpin the store. The package ranks its `--core-fingerprint` flag above the variable, so `bin/wisdom` refuses that flag with exit 2 while a pin is set, wherever it appears and even next to `--help`.
- The pin also applies when `KOOKR_WISDOM_DIR` points at another store. A test store or a second store is therefore refused unless its core matches the operator's. The tests run the shim's logic with a temp pin file instead (`src/cli/wisdom-bin.test.ts`).
- A missing, empty or whitespace-only file means no pin. Every command except `--help` then prints `wisdom: warning: no core pin in <path> (missing or empty), so Kookr does not lock core/` on stderr and serves the store. A `WISDOM_CORE_FINGERPRINT` in the environment still applies in that case, because it can only make the check stricter.
- Any other text, for example a truncated digest or two lines, is passed to the package as it is. The package refuses a pin that is not 64 hex characters, so a damaged file fails closed. A file that exists but cannot be read refuses the store too.

`config/` is not in `package.json`'s `files`, so an npm install of Kookr ships no pin: the pin names the operator's own store, and a store of anyone else would never match it. Someone running a clone of this repository with their own store puts their own value in the file.

**Changing the core.**

1. Edit `core/` by hand in the store, as a human. The write guard denies agents this edit, and `wisdom apply` refuses it.
2. Run `wisdom fingerprint` with `KOOKR_WISDOM_DIR` unset, so it hashes the real store (`~/.kookr/wisdom`). It works on a refused store, prints the new value on stdout, and adds a note on stderr that the value differs from the pin.
3. Open a pull request that replaces the line in `config/wisdom-core.fingerprint` with that value, and merge it through the normal review.

From step 1 until the new pin is merged and running, the whole store refuses to serve: lookups return nothing and the other commands exit 1. That gap is intended. It is the signal that the core changed, and nothing reads a core that nobody approved.

**Residual risk.** The pin is only as strong as the file it lives in.

- The file is a tracked file in the checkout that `bin/wisdom` runs from. Its protection is that a change reaches the operator's runtime only through a reviewed pull request. An agent that edits the file in the runtime checkout itself, or in any checkout whose `bin/wisdom` it then runs, can repin the store to a core it changed. The [write guard](#writing-to-the-store) does **not** cover this file. It protects only the store directory, and agents edit checkouts all the time.
- The pin binds only calls through `bin/wisdom`. Running the package directly (`npx agent-wisdom`, `node node_modules/agent-wisdom/dist/cli.js`, or a script that imports it) skips the pin. The hooks and the documented commands all use `bin/wisdom`.

So the pin turns a silent hand edit of the core into a visible one: either the store stops serving, or the pin file changes in a pull request or in a checkout's `git status`.

## Writing to the store

Kookr agents run with permission checks bypassed, and the store holds a locked core and approved entries. So writes go through one door, `wisdom apply`, shipped in `agent-wisdom` 0.3.0:

```sh
wisdom apply <entry-file> --approval <approval.json>
```

It writes one value or technique entry, new or replacing the same id, and only when an approval record backs it. The layer comes from the entry's `kind`. Before writing, it validates the store as it would be after the write, under `validate --strict` rules. Then it writes the file atomically under a lock and appends the approval to `<store>/approvals.jsonl`, with the old and new content hashes. When the store is a git repository, it commits both files as `wisdom apply <id>`. It refuses, with exit 1 and nothing changed: a core entry or anything aimed at `core/`, an entry that would make the store invalid, an invalid approval, and a store that the [core pin](#locked-core) refuses. There is no delete: to retire an entry, apply it with `status: retired`.

The approval record is a JSON object:

| Field | Required | Value |
| --- | --- | --- |
| `approved_by` | yes | Who approved, as a role or reviewer label. |
| `method` | yes | `panel`, `operator` or `rule`. |
| `at` | yes | An ISO 8601 date-time with a zone, such as `2026-11-29T10:00:00Z`. |
| `evidence` | yes | A non-empty list of strings: what the approval rests on. |
| `probes` | for a value entry | `{ passed, ref? }`. A value entry needs `passed: true`. |
| `dissent` | no | A list of `{ by, claim, ref? }`. |

Unknown keys are refused, so a misspelt field never passes silently. An agent never writes the approval for its own change. The package documents the details: [`wisdom apply` in the entry format](https://github.com/jeanibarz/agent-wisdom/blob/main/docs/entry-format.md#writing-an-entry-wisdom-apply), [FR-APPLY-001..009](https://github.com/jeanibarz/agent-wisdom/blob/main/docs/requirements.md#fr-apply-001) and its [AGENTS.md](https://github.com/jeanibarz/agent-wisdom/blob/main/AGENTS.md).

To change the store from a task, write the entry file somewhere outside the store (the task's worktree or a scratch directory), get the approval record, then run `wisdom apply` on both files. Reading is free: `cat`, `ls`, `grep`, `wisdom list|show|lookup|fingerprint` and `git -C ~/.kookr/wisdom log` all work.

**The write guard.** `plugin/hooks/wisdom-store-write-guard.sh` (slice M2b) is a Claude Code `PreToolUse` hook that closes the other doors. The store it protects is the same one `bin/wisdom.js` uses: `KOOKR_WISDOM_DIR`, else `WISDOM_DIR`, else `~/.kookr/wisdom`.

- **Edit, Write, MultiEdit, NotebookEdit.** Denied when the target path is the store or inside it. The path is resolved as the kernel would: relative paths from the session's directory, `~` expanded, symlinks followed, and `..` taken after them. A symlink that reaches the store under another name is caught. So is a file in a directory that does not exist yet. A sibling such as `~/.kookr/wisdom-backup` is not inside.
- **Bash.** Denied when a command writes, moves or deletes inside the store. That covers redirections, `tee`, `rm` and `unlink`, `mv` either way, `cp`/`rsync`/`install`/`ln` into the store (or into its parent under the store's own name, as in `cp -r /tmp/wisdom ~/.kookr/`), `sed -i`, `truncate`, `chmod`/`chown`, `dd of=`, `find -delete` and `find -exec rm`, `xargs rm`, tar and unzip extraction, `curl -o` and `wget`, nested `bash -c` and `eval`, and git run in the store (`-C`, `--git-dir`, `--work-tree`, `GIT_DIR` or the current directory) with any subcommand outside a read-only list. `rm -r` or `mv` of a parent of the store counts too. A Python, Node, Perl or Ruby one-liner (`-c` or `-e`) is denied when its code names the store and calls a write function. The directory follows `cd` within the command, and `$HOME`, `$KOOKR_WISDOM_DIR` and `$WISDOM_DIR` are expanded.
- **Allowed.** Every `wisdom ...` command (`wisdom`, `bin/wisdom`, `node bin/wisdom.js`, `npx agent-wisdom`). Reads, including `cp` out of the store and `git -C <store> log`, `status`, `show` or `diff`. Commands that only mention the store, such as a commit message, a grep pattern or a heredoc body. A redirection into the store is denied even on a `wisdom` command, because the shell writes the file, not `wisdom`.

The denial tells the agent to use `wisdom apply <entry-file> --approval <approval.json>` and points here.

**When it runs.**

| Gate | Rule |
| --- | --- |
| Kookr task | `KOOKR_TASK_ID` set. Child sessions, such as a `claude -p` reviewer, are guarded too. |
| Kill switch | `KOOKR_WISDOM_STORE_WRITE_GUARD_SKIP=1` turns it off. Set it in the environment Kookr launches tasks with, not in a Bash command: a hook reads the session's environment, not the shell's. |
| Fail open | An internal error, such as a symlink loop in a path, allows the call and is logged to `~/.kookr/hook-errors.log`. A missing `node` allows the call. |

For Bash, a prefilter in the `.sh` skips node unless the event mentions `wisdom` or the last path component of the configured store or of its real path. The edit tools always reach node, because only resolving the path tells whether a symlink leads into the store.

**Residual risk.** The Bash half is a heuristic over free-form shell, not a sandbox. A script file, a heredoc fed to an interpreter, an alias, a variable other than the three it expands, a symlink made by an earlier command under an unrelated name, or a hard link gets past it. Codex tasks do not run plugin hooks at all (see [Codex](#codex) below). A determined agent can therefore still change the store. That is why Kookr also pins a fingerprint of the `core/` layer in its source and the store refuses to serve a mismatch ([Locked core](#locked-core)): the guard stops the ordinary mistakes, and the fingerprint catches a core edit that gets past it. Entries outside the core have no such check; a direct edit to them shows only as a change with no line in `approvals.jsonl` and no `wisdom apply` commit in the store's git history.

## The record-only hook (U1)

`plugin/hooks/wisdom-lookup-record.sh` (slice U1 of #4316) is a Claude Code `PreToolUse` hook on `Bash`. At `git commit` and `gh pr create` it runs `wisdom lookup "<query>" --point <commit|pr-create> --role hook` and discards the answer. The lookup itself appends the line to `lookups.jsonl`, so the log shows what the store would have returned at each decision point. The hook adds nothing to the agent's context, never prints a permission decision, and always exits 0. Its purpose is to measure, before any entry is shown to an agent, how often the store has nothing to say and whether what it returns is relevant.

**What the query contains.** No text from the command reaches the query or the log, because a shell command can carry secrets (tokens, `Authorization` headers) and cannot be parsed safely enough to pick a safe part of it. The command is used only to detect the decision point, with the rules of the `agent-wisdom` example hook ([FR-HOOK-001..003](https://github.com/jeanibarz/agent-wisdom/blob/main/docs/requirements.md#fr-hook-001)). Detection is anchored at the start of a command segment and fails closed: an unterminated quote means no record. The query is built from:

- fixed words: `commit`, or `open pull request`;
- git state in the hook event's `cwd`, read with git run without a shell and a 2-second timeout: the staged paths for a commit (`git diff --cached --name-only -z`, at most 20) or the current branch name for a pull request, split into words. The query is at most 200 characters.

If git fails or `cwd` is not a repository, the query is the fixed words alone.

**Synchronous, with short timeouts.** The lookup runs with a 3-second timeout, so git (2 s) and the lookup stay under 5 seconds, and `hooks.json` gives the hook a 10-second ceiling. A lookup normally takes about 150 ms. The hook runs synchronously, not detached, for three reasons: the staged paths must be read before the commit runs anyway, every other Kookr `PreToolUse` hook is synchronous, and nothing is left running after the hook exits. A missing `wisdom`, a timeout or a non-zero exit is written to `~/.kookr/hook-errors.log`, without the command.

**When it runs.**

| Gate | Rule |
| --- | --- |
| Kookr task | `KOOKR_TASK_ID` set. |
| Kill switch | `KOOKR_WISDOM_LOOKUP_RECORD_SKIP=1` turns it off. |
| The task's own session | `CLAUDE_CODE_ENTRYPOINT=cli` only. Anything else, including unset, is skipped. |

The last gate is how a child `claude -p` session is told apart from the task's own session. Kookr launches every Claude Code task as an interactive session. A `claude -p` started from the task's shell, for example a reviewer, inherits the task's environment, including `KOOKR_TASK_ID`, and loads the same plugin hooks. Inside a hook, the two sessions differ in `CLAUDE_CODE_ENTRYPOINT`. Claude Code sets it to `cli` for an interactive session when it is unset, and `claude -p` changes an inherited `cli` to `sdk-cli`. It keeps any other inherited value, so Kookr strips the variable from the environment it gives a task at launch (`NON_INHERITABLE_AGENT_ENV_VARS` in `src/adapters/session-spawn-env.ts`), and each task session sets its own. This was observed on Claude Code 2.1.332. `CLAUDE_CODE_CHILD_SESSION` cannot be used for this: Claude Code sets it to `1` in the hook environment of top-level sessions too. Kookr strips it from a task's launch environment too, but every session then sets it for its own children. Subagents that the task starts with the `Agent` tool are not exempt, because they belong to the task's session (same `session_id`) and an implementer subagent makes the task's real commits.

**What the numbers mean.**

- **Attempts, not commits.** The hook fires before the command runs, and before another guard can deny it. A denied commit that is retried is counted twice.
- **The session directory, not the `cd` target.** The event's `cwd` is the session's working directory, not the directory that a `cd <worktree> && git commit` or `git -C <dir> commit` runs in. The hook does not read a directory out of the command either. For a task that starts in the main checkout and commits in a sibling worktree, the commit query is often just `commit` (nothing is staged in the main checkout), and the pull-request query names the main checkout's branch. This biases the "nothing matches" rate up. Read the rate per task, together with where the task's session started. Follow-up: [#4320](https://github.com/kookr-ai/kookr/issues/4320).

**Reading the log.** The share of hook lookups that returned nothing, per decision point:

```bash
jq -s 'map(select(.role == "hook")) | group_by(.point) | map({point: .[0].point, lookups: length, empty: (map(select(.returned | length == 0)) | length)})' ~/.kookr/wisdom/lookups.jsonl
```

Each line also carries `task`, `repo`, `query` and the returned ids with their scores, so a labelled sample for relevance is `jq -c 'select(.role == "hook")'` on the same file.

### Codex

Not covered. Kookr's Codex build takes `--plugin-dir`, but by its own `--help` it loads only the plugin's `skills/` from it, not `hooks/hooks.json`. The hooks that the Codex adapter writes into Codex's `--settings` (`src/adapters/codex-cli-adapter.ts`) are Kookr's own event observers. So plugin hooks, the record-only hook and the write guard included, do not run in Codex tasks.

## Weekly distillation (M3)

Once a week, the playbook `plugin/playbooks/wisdom-distill.md` turns what the fleet recorded into new store entries and leaves a report for the operator. It is the store's only scheduled writer. Its sibling `capitalize-wisdom` writes knowledge-base notes about one body of work, not store entries.

A run has three steps. Only the middle one uses a model in the task itself:

1. `kookr wisdom-distill collect` checks that the ISO week (UTC) has no report yet, takes the run's lock, and builds a **pool** of short items from the sources. It writes the pool, with the claims already in the store, to the week's work directory.
2. The task's agent reads the pool and drafts at most 20 candidates into `drafts.json`, next to the pool. Each candidate is either a **guard** or a **judgment**. A guard is a mechanical, checkable rule that a script or hook could enforce, so it goes into the report only. A judgment becomes an entry.
3. `kookr wisdom-distill run` sorts and checks each candidate, applies at most 5 entries with `wisdom apply`, and writes the report.

The code is `src/core/wisdom-distill/` (pool, gate, run) and `src/cli/kookr-wisdom-distill.ts` (the production wiring). The tests are `src/core/wisdom-distill/*.test.ts`.

### Sources

They are read in this order, each with a bound, because a model reads the pool:

| Source | What is read | Bound | Task recorded |
| --- | --- | --- | --- |
| `agent-task-lessons` | The KB shelf of post-task lessons, listed with `kb ls` (which applies the KB's quarantine) and read from `$KNOWLEDGE_BASES_ROOT_DIR` (default `~/knowledge_bases`). | 120 newest | No |
| Notebook domain shelves | `nb show` of every shelf except project shelves (`<situation>@<slug>`, which are repo-specific) and `fleet-global` (written only by promotion from the others). | 10 per shelf, 250 in all; entries with a recorded task first, then by score | Yes, when the notebook usage log has the entry's `add` row |
| `_wisdom` | The KB tier that `local-research-agent`'s `promote.py` fills on Sundays at 13:00 UTC, read-only. Active documents only. | 30 newest | No |

Each item keeps its text cut to 700 characters, a pointer (`kb:agent-task-lessons/<file>`, `nb:<shelf>#<entry>`, `kb:_wisdom/<file>`) and a hash of its text. `run` reads the sources again and rejects a candidate whose cited items changed or disappeared, so a draft can cite only real items. The report's `sources` field counts the items read from each source.

**Operator corrections are not a source.** The only structured record Kookr keeps is the task completion feedback: a thumbs-down with `downReason: agent_behavior` and a note. This host had no such record when M3 was built. The feedback bundles in `~/.kookr/feedback/` also carry raw transcript slices, which the distillation does not read. A later slice can add the completion feedback once there are records to read.

**What is excluded.** An item whose text looks like a secret (tokens, keys, `Bearer` headers, `password=`), personal data (an e-mail address, a phone number) or a message between agents (`<teammate-message>`, `<task-notification>`) is dropped from the pool. Home directories in paths become `~`. A drafted entry that names a repository, an issue or PR number, or a source file path is rejected as repo-specific. A drafted text that looks like a secret is rejected and shown as `[withheld]` in the report.

**Task provenance.** The package's source rule counts different tasks only from real `task` labels, so the run never invents one. A notebook entry gets the Kookr task that added it: Kookr sets `NB_SESSION` to the task id, and the usage log (`~/.kookr/notebooks/.nb-usage.log` and its rotated `.1`) records it on each accepted `add`. That log reaches back about two weeks, so older entries have no task. A KB lesson or a `_wisdom` document records no task at all. Such an item still counts as a source, but adds no task. In practice a judgment needs at least two notebook entries recorded by two different tasks.

### The gate

Every judgment goes through these checks, cheapest first. A failure rejects the candidate, with the reason in the report.

- **Shape and substance.** The fields of the entry format are present. `fails_when` and `opposite` are real: not "never", "n/a" or another stock phrase, and not a restatement of the claim or of `applies_when`. `kind` is `technique` or `value`. A `core` draft is always rejected, because the core changes only by hand.
- **(b) Source independence**, the package's rule ([DP-9](https://github.com/jeanibarz/agent-wisdom/blob/main/docs/requirements.md#dp-9)): at least 3 sources after de-duplication by (kind, ref, task), from at least 2 different tasks, with all `_wisdom` sources counting as one. It runs before anything that costs, so a weak candidate never reaches a model.
- **Duplicates.** A claim close to an entry already in the store (any status, from `wisdom list` and `wisdom lookup --no-log`), or to another candidate of the run, is rejected.
- **(a) `wisdom validate --strict`** on a temp copy of the store with the entry added. The copy holds the store's layer files, so its `core/` matches the pin. A problem the store already had in another file does not count, as with `wisdom apply` itself.
- **(c) A blind check by a second model family.** A model of a different family than the drafter's reads only claim, applies_when, fails_when and opposite, with no sources, task ids, notebook text or reasoning, and answers keep or reject with a reason. The checker is DeepSeek V4.1 Flash (`deepseek/deepseek-v4.1-flash-1017`) on OpenRouter, the model kb-scout uses. It is the only one: the OpenRouter account's data policy leaves no endpoint for the other families tried (Qwen, Gemini and Mistral answered 404), so a DeepSeek drafter gets "gate unavailable". The model id is fixed in the code, never read from `KOOKR_LLM_MODEL`, which could name the drafter's own family. The key is `KOOKR_OPENROUTER_API_KEY` or `OPENROUTER_API_KEY`. Families come from the model ids: the drafter writes its own id in `drafts.json`.

**Fail closed.** The gate is unavailable when there is no OpenRouter key, when the drafter's family cannot be told from its model id, or when the provider refuses the key or cannot be reached. The run then applies nothing, says `gate unavailable: <why>` in the report's `errors`, and rejects each judgment that reached the check. When the provider stops answering in the middle of a run, the entries already applied stay, and nothing more is applied. A reply with no clear keep or reject rejects that one candidate.

### What a candidate becomes

| Outcome | What the run does |
| --- | --- |
| Guard | Listed in the report's `guards`, with `issue_url: null`. No issue is filed: this repository is public, and guards come from private notebooks. |
| `technique` that passes | Applied with `status: active` through `bin/wisdom`, so the core pin applies. Its approval record has `method: "panel"`, names the drafter and the checker in `approved_by`, and lists in `evidence` the week, the source count, the validate result and the checker's verdict and reason. Entry ids are `w-<slug>` when the drafter proposes a kebab-case `slug` (2 to 7 words, starts with a letter) that no store entry uses, else `w-<yyyy>-w<ww>-<nn>`. A malformed or taken slug is ignored, not a rejection. |
| `value` that passes | Listed in `values`, never applied: `wisdom apply` needs value probes for a value entry, and those are slice M5. |
| `core` | Never drafted, never written. |
| Anything else | Listed in `rejected` with the reason. |

### Bounds and safety

- At most 20 candidates are read from `drafts.json` (the rest are rejected as over the bound) and at most 5 entries are applied per run.
- **One report per ISO week.** `collect` and `run` both stop with exit 0 and `already ran` when the week's report exists, and the report is created with an exclusive link, so a report is never overwritten. Entries applied by a run that died before its report are kept in the week's journal (`.work/<week>/applied.jsonl`) and count toward the 5. Each apply is first noted in `.work/<week>/applying.jsonl`, so a slug-named entry applied just before a crash is still found.
- **Lock.** `collect` creates `.distill.lock` with a token. `run` checks that it still holds that token and removes the lock at the end. A second run while the lock is held stops with exit 3. A lock older than 6 hours was left by a dead run, and the next run takes it over. A lock also records the Kookr task (`KOOKR_TASK_ID`) that took it: a retried `collect` of the same task takes its own lock back at once instead of waiting 6 hours. A takeover runs under a short-lived `.distill.lock.break` guard and removes only the lock it judged stale, so two runs that find the same stale lock cannot both take it. A `run` whose lock was taken for a week before last week refuses to apply from that old pool (exit 1): collect again.
- `--dry-run` applies nothing, and writes `distill-<YYYY>-W<ww>.dry-run.json`, never the real report name. A dry run does not count as the week's run.
- **Pause (contract B).** While `pause.json` exists in the reports directory, a run still drafts, gates and reports, with `"paused": true`, and applies nothing. The M4 review flow writes this file. The run checks for the file again before each apply, so a pause written in the middle of a run stops the applies that follow. That report says `"paused": true` but can still list entries applied before the pause.
- A candidate that passed the gate but was not applied because the run was paused, or because it is over the bound of 5, is listed in `rejected`, with a reason that starts with `passed the gate`. In a dry run the candidates that would be applied (at most 5) are listed in `would_apply` instead, so a dry run's `rejected` count compares with a real run's. `applied` lists only real writes.
- After the report is written, the run removes the week's work directory, which holds copies of private source text.

### The report (contract A)

The weekly digest of slice M4 reads it. One file per run, written atomically to `$KOOKR_WISDOM_REPORTS_DIR` (default `~/.kookr/wisdom-reports/`), as `distill-<YYYY>-W<ww>.json`:

```json
{
  "schema": 1,
  "week": "2026-W48",
  "started": "2026-11-29T15:30:00.000Z",
  "finished": "2026-11-29T15:41:12.000Z",
  "dry_run": false,
  "paused": false,
  "sources": { "agent-task-lessons": 120, "notebooks": 209, "_wisdom": 30 },
  "applied": [{ "id": "w-2026-w48-01", "kind": "technique", "status": "active", "claim": "..." }],
  "values": [{ "claim": "...", "reason": "passed the gate (...); value entries need value probes (slice M5), so this run never applies one" }],
  "rejected": [{ "claim": "...", "reason": "source independence: 3 sources from 1 tasks (need 3 from 2)" }],
  "would_apply": [],
  "guards": [{ "title": "...", "issue_url": null }],
  "errors": []
}
```

Other files in the directory: `pause.json` (contract B), `.distill.lock`, and `.work/`. Only the reports match `distill-*.json`. The [write guard](#writing-to-the-store) protects only the store, so it lets writes to this directory through. `plugin/hooks/wisdom-store-write-guard.test.mjs` tests that.

### Schedule

Schedules live in the server's `~/.kookr/schedules.json`, not in this repository, and nothing in the repository creates this one. Create the schedule only once M4's weekly digest is live, so that no entry lands without the operator hearing about it. With the server running:

```bash
curl -sS -X POST "${KOOKR_API_BASE_URL:-http://127.0.0.1:4800}/api/schedules" \
  -H 'content-type: application/json' \
  -d '{
    "name": "Weekly Wisdom Distillation",
    "enabled": true,
    "cron": "30 16 * * 0",
    "cwd": "/home/<user>/git/kookr",
    "playbook": { "path": "wisdom-distill.md", "scope": "plugin", "parameters": { "dryRun": "no" } }
  }'
```

`kookr schedule` has no create command; `list`, `run`, `enable` and `disable` work on the schedule once it exists. The scheduler reads cron in the server's local time zone. Sunday at 16:30 in Europe/Paris is 15:30 UTC in winter and 14:30 UTC in summer. Both are after `promote.py` (Sundays at 13:00 UTC) and still in the same ISO week. On a server in UTC, 16:30 is also after it. Leave `agentType` and `modelTier` out: drafting is synthesis across sources, which a small model does badly. The first time, launch the playbook by hand with `dryRun` set to `yes` and read the dry-run report.

### A dry run over the real sources

The dry run made when M3 was built used the real sources and the real checker. The store was a synthetic temp store reached through the test seam. It read 120 lessons, 209 notebook entries (160 of them with a recorded task) and 30 `_wisdom` documents, and dropped none. Seven judgments and two guards were drafted. Six judgments passed the gate, and one of them was a value. The seventh was rejected for independence: its 3 sources came from 1 task. DeepSeek answered all six checks with keep. Sent three bad entries by hand (a platitude, an opposite that restates the claim, and unsafe advice), it rejected all three, with reasons.

## Review and delivery

Slice M4 of #4316 puts the store in front of the operator, who reads it instead of looking for it: a **monthly blind review** on Telegram and in the dashboard, a **weekly digest** on Telegram, and a **pause** on new entries when reviews stop happening. M4 never writes to the store; it reads it through `bin/wisdom` (`wisdom list --json`, then `wisdom show <id> --json` for the chosen entries), so the [core pin](#locked-core) applies. Acting on a rating, for example retiring an entry rated wrong, is a later slice: M4 only records ratings.

### Files

Everything lives in the reports directory, `$KOOKR_WISDOM_REPORTS_DIR` (default `~/.kookr/wisdom-reports/`), outside the store:

| Path | Written by | Content |
| --- | --- | --- |
| `distill-<YYYY>-W<ww>.json` | the weekly distillation (M3) | Contract A: `{schema: 1, week, started, finished, dry_run, paused, sources, applied[], values[], rejected[], would_apply[], guards[], errors[]}` (`would_apply[]` is only filled by a dry run, and may be missing in older reports). `*.dry-run.json` files are ignored. |
| `pause.json` | the review service (M4) | Contract B: `{schema: 1, since, reason: "two reviews skipped"}`. While it exists, M3 stops applying entries. |
| `reviews/<YYYY-MM>.json` | the review service (M4) | One record per monthly review: which entry or control each item was, the ratings, the comment and the result. |
| `review-start.json` | the review service and `kookr wisdom-review start` (M4) | The last start of a review and how it went (`{at, month, status, error?}`), so a failed start shows in the digest. |

M4 reads Contract A defensively: a missing directory or file, a file cut short, or a `schema` other than 1 is named in the digest and never crashes anything. Every write is atomic (temp file, fsync, rename). The pause flag is written once and never rewritten, so its `since` stays the date the pause began.

### The monthly review

**What it shows.** Up to 10 store entries and 3 proverb controls, 13 items in random order. An item shows only its claim, when it applies and when it fails. Nothing marks an item as a control, and no item shows an entry's id, kind or sources: not the Telegram messages, not their buttons, not the dashboard page, not the socket payload. The controls are well-known public-domain proverbs from a fixed list in `src/core/wisdom-review/controls.ts`, written in the same form as entries; a review avoids last month's controls when it can. They are the yardstick: if the store's entries score no better than proverbs, the distillation is not adding judgment, and the result says so.

**Which entries.** Active and candidate entries of `values/` and `techniques/`, never `core/` and never precedents. In order of preference, then by id:

1. entries never rated in a review;
2. entries a distillation applied after their last rating (Contract A's `applied`, timed by the report's `finished`);
3. the rest, the longest since their last rating first.

Queued values (Contract A's `values`) are not entries yet, so they appear in the weekly digest, not in the review. With fewer than 10 eligible entries the review shows all of them, still with 3 controls. With none, no review is sent and the month does not count as skipped. A store that cannot be read (for example one the core pin refuses) is an error, reported by `kookr wisdom-review start`, not an empty store.

**Rating.** One tap per item: 👍 helpful, 😐 neutral or 👎 wrong or odd, plus an optional comment. Ratings from Telegram and the dashboard go into the same record, and the first rating of an item wins.

**How it reaches the phone.** Telegram, natively. After a short intro, the bot sends one message per item, each with three inline buttons, in the operator's existing private chat with the bot. A closing message carries a **Finish** button. Callback data is `wr:<token>:<h|n|w|f>`, where the token is 16 random hex characters kept in the review record. It never holds an entry id, and the server accepts a tap only from the message the token was sent on, and only from an allowed user. The review goes to the bot owner's chat, so with several allowed Telegram users it is not sent (dashboard only). The messages are spaced 1.1 seconds apart, under Telegram's one-message-a-second limit for a chat, and a `429` is retried after its `retry_after`. Review taps have their own rate bucket (60 a minute), so rating 13 items quickly never trips the 10-a-minute limit that protects task launches. A text reply to any review message becomes the review's comment, never a task request. If the server restarts while sending, it sends what is missing on boot.

*Why not `kookr ask --link`, as the issue first said.* A link needs a page a phone can open. Kookr has no phone-reachable HTTPS origin today (`KOOKR_REMOTE_CHAT_DASHBOARD_URL` is unset), the asking-the-operator skill forbids `localhost` links, and the store is private, so the page may not be put on a third-party host or an unauthenticated public URL. A `kookr ask` question also carries at most 4 options and one answer, while a review is 13 independent one-tap ratings. Telegram's inline buttons do exactly that, in a chat the operator already uses, with nothing new exposed. When `KOOKR_REMOTE_CHAT_DASHBOARD_URL` is set, the intro also links to the dashboard panel (`<origin>/?wisdom-review=1`).

**The dashboard.** While a review is open, a banner under the top bar says how many items are rated and opens the review panel; it can be dismissed for this month's review, and it goes away by itself when the review is submitted on Telegram or in the dashboard. The panel shows the same blind items with the same three buttons, the comment box and **Submit review**, then the result. The server pushes the review on the owner's dashboard socket (`wisdomReview`, on connect and on every change), and ratings come back on it (`wisdomReviewRate`, `wisdomReviewSubmit`, `wisdomReviewComment`). Viewer connections get none of it. There is deliberately no HTTP route that records a rating, so an agent cannot rate the operator's review; see [the API reference](api.md#wisdom-review).

**When it closes.**

- On Telegram, rating every item submits the review; **Finish** submits it with fewer (at least one).
- In the dashboard, **Submit review** submits it (at least one rating).
- Otherwise it closes 7 days after delivery ended (`WISDOM_REVIEW_RESPONSE_WINDOW_MS` in `src/core/wisdom-review/record.ts`). With at least one rating it closes as submitted: the operator answered, if not every item. With none it is **skipped**. Seven days, because the review arrives on a Sunday and a week always holds one more weekend; closing after one week leaves three before the next review, so the two skips that pause new entries are two separate misses, not one slow month. It is also the longest a `kookr ask` opinion request waits.
- A review that never fully reached the operator's Telegram chat (the sends failed, the bot was not running, or several users are allowed) and got no rating closes as `undelivered`. It is not a skip: the operator may never have received it. The dashboard still shows it while it is open.

A send that fails is tried three times (after a `429`, as long as Telegram asks; otherwise 2 then 4 seconds later). While a review is open and not fully sent, the server tries again at start-up and every hour, sending only the messages still missing, and the 7 days start again when the review is finally sent with no rating yet. The server closes due reviews at start-up and every hour too. When a review closes, the buttons left on its unrated Telegram items are removed, the closing message says how it ended, and a submitted review gets a result message.

**A start blocked by an older review.** The schedule fires only on the first Sunday. If the previous month's review is still open then (its 7 days restarted after a long Telegram outage), `kookr wisdom-review start` answers `review_open` and creates nothing. `review-start.json` records the attempt for **this** month with `blockedBy` naming the older month, and the digest says so. The server's hourly check starts this month's review by itself once the older one has closed, as long as the month has not changed; it does not start a review in a later month.

**The result.** A score is the mean of helpful +1, neutral 0 and wrong −1. The result gives the entries' score against the controls' score, says "The entries scored no better than the proverbs" when that is so, and lists the items rated wrong or odd. Only here, after the review closed, is a control named as one.

**The pause.** When the two latest counted reviews were both skipped, the server writes `pause.json`. Undelivered reviews, a month with nothing to review, and a review still open are passed over: they neither count as a skip nor reset the count. The next completed review removes the flag.

### Weekly digest

`kookr wisdom-review digest` spools one operator signal of kind `info` from source `wisdom-digest`, keyed `wisdom-digest:<YYYY>-W<ww>`. It sums up the latest Contract A report (taken by its `finished` time; a report whose `week` is not the current ISO week, or without a `week` and older than 6 days, means "no distillation report this week"; the previous ISO week counts when the report finished within the last 24 hours, because on a server hours behind UTC Sunday evening is already Monday in UTC. When `.distill.lock` is younger than 6 hours, the digest says a distillation run is still in progress instead): entries applied, queued values with their reason, rejected candidates, guards (report-only for now, so `issue_url` is null: the repository is public), errors, and whether the run was a dry run. It then gives the pause state, the open review or the date of the next one, and the last review's entries-against-controls result. A missing folder, a missing report, a damaged one and an unknown schema each get their own sentence: the digest is never silent. Lists are cut at 5 items with "and N more", and the text stays under 3,000 characters, inside Telegram's 4,096.

Delivery follows the existing [signal outbox](signal-outbox.md#not-the-operator-alert-outbox): the file goes to `~/.kookr/playbook-state/operator-signals/` (or `KOOKR_OPERATOR_SIGNAL_DIR`) and the server's delivery service batches and sends it. The source is on Telegram's info allowlist, so it reaches the phone at the default `KOOKR_SIGNAL_TELEGRAM_LEVEL=decisions`, and because it quotes the private store it never goes to the Discord webhook (see [Operator Signal Delivery](environment-variables.md#operator-signal-delivery)). The digest is spooled once per ISO week: a rerun that week does nothing (the last week is kept in `.wisdom-digest-state.json` next to the outbox), unless `--force`. It needs no running server to be spooled.

### Schedules

Two playbooks ship in `.kookr/playbooks/`: `wisdom-digest-weekly.md` runs `kookr wisdom-review digest`, and `wisdom-review-monthly.md` runs `kookr wisdom-review start`. Both run on Sunday evening, after the [weekly distillation](#schedule) (Sunday 16:30 local, itself after `promote.py` at 13:00 UTC) has had time to draft, gate and write its report: the digest at 19:30 and the review at 19:45 on the first Sunday of the month (`0#1`). Kookr's cron runs in the server's local time zone; on a CET/CEST host 19:30 is 18:30 UTC in winter and 17:30 UTC in summer, still in the same ISO week. The same crons are `WISDOM_DIGEST_CRON` and `WISDOM_REVIEW_CRON` in `src/core/wisdom-review/digest.ts`, which the digest uses to name the next review date. If a distillation run ends after 19:30, move both later. The digest counts a report as this week's when its `week` is the current ISO week (UTC), as the distillation names it, or the previous one when it finished in the last 24 hours.

The schedules live in the daemon's state (`~/.kookr/schedules.json`), so this change does not create them. Their `cwd` is the production runtime checkout (`~/git/kookr-prod` on the operator's host, as for the other Kookr project-tier schedules): a `project` playbook is read from `<cwd>/.kookr/playbooks/`, so the checkout must have this change. With the server running (port 4800), create both **disabled**, validate a round trip (below), then enable them:

```bash
curl -sS -X POST http://127.0.0.1:4800/api/schedules -H 'content-type: application/json' -d '{
  "name": "Wisdom Digest (weekly)", "enabled": false, "cron": "30 19 * * 0",
  "cwd": "/home/<user>/git/kookr-prod", "agentType": null, "modelTier": "small",
  "playbook": { "path": "wisdom-digest-weekly.md", "scope": "project", "parameters": {} }
}'
curl -sS -X POST http://127.0.0.1:4800/api/schedules -H 'content-type: application/json' -d '{
  "name": "Wisdom Review (monthly)", "enabled": false, "cron": "45 19 * * 0#1",
  "cwd": "/home/<user>/git/kookr-prod", "agentType": null, "modelTier": "small",
  "playbook": { "path": "wisdom-review-monthly.md", "scope": "project", "parameters": {} }
}'
kookr schedule list   # both appear; the review's cron reads "First Sun of the month at 19:45"
```

`src/server/wisdom-review/schedules.test.ts` checks these two bodies against the schedule validator and the shipped playbooks.

### Validating a round trip

The issue asks for one **scheduled** round trip under the real account before the schedules run on their own. `kookr schedule run <id>` fires a schedule now, through the same launch path as its cron, and works on a disabled schedule. Each step is safe to repeat:

```bash
kookr wisdom-review start --dry-run      # what would be sent and where; writes and sends nothing
kookr wisdom-review digest --dry-run     # prints this week's digest; spools nothing
kookr schedule run <review-schedule-id>  # the scheduled task runs `kookr wisdom-review start`
# on the phone: rate a few items and tap Finish (or rate all 13); see the result message
kookr wisdom-review status               # submitted, N of 13 rated; skipped in a row: 0
kookr schedule run <digest-schedule-id>  # the digest arrives on Telegram within about a minute
kookr schedule enable <review-schedule-id>
kookr schedule enable <digest-schedule-id>
```

A review is created only when its month has none. So the review sent during validation is that month's review, and the scheduled run later that month does nothing. The dry run prints counts only (how many entries came from each selection rule), not the items, so it does not spoil the review. `kookr wisdom-review start` and `digest` also run by hand, outside a schedule.

A start that fails (the store refused, no server reached, an error answer) is recorded in `review-start.json` in the reports directory. `kookr wisdom-review status` prints it, and the next weekly digest says the month's review did not start, so a broken schedule reaches the operator.

### Switches

| Variable | Effect |
| --- | --- |
| `KOOKR_WISDOM_REPORTS_DIR` | The reports directory (default `~/.kookr/wisdom-reports`). |
| `KOOKR_WISDOM_REVIEW=0` | Turns the server side off: no review routes (they answer `503`), no Telegram review buttons, no banner, and no hourly check, so no `pause.json` is written or removed. Test servers start with it off. |
| `KOOKR_OPERATOR_SIGNAL_DIR` | Where `digest` spools (default `~/.kookr/playbook-state/operator-signals`). |

## What comes next

Slice M1b (typed links and the graph view) shipped in `agent-wisdom` 0.2.0. Slice M2, write protection, is shipped: the write path `wisdom apply` with approval records and the core fingerprint (M2a, `agent-wisdom` 0.3.0, the version pinned here), the hook that blocks direct writes to the store (M2b), and the core pin in Kookr's source (M2c). No separate `wisdom propose` command was built: `apply` takes a complete entry file, so a proposal is that file plus its approval record. Slice M3, the [weekly distillation](#weekly-distillation-m3), is shipped. Slice M4, the [operator review and push delivery](#review-and-delivery), is shipped once its pull request merges; the scheduled round trip is then validated under the operator's account before the schedules are enabled. The remaining slices of #4316 are still open, including the hook that shows matching entries to the agent at commit and PR time (U2). They will land in the package where they are generic and in Kookr where they depend on Kookr's task lifecycle.
