# Wisdom store and the `wisdom` command

Tracking issue: [kookr-ai/kookr#4316](https://github.com/kookr-ai/kookr/issues/4316).

The wisdom store is a directory of *conditional entries*: short pieces of general judgment, each saying what to do, when it applies, when it fails, and what the opposite advice is plus the cue that picks between the two. An agent about to commit, open a PR or merge can run `wisdom lookup "<situation>"` and gets at most three entries, or none. A plugin hook already runs it at `git commit` and `gh pr create`, but only to record what it would return ([the record-only hook](#the-record-only-hook-u1)); a hook that shows entries to the agent is a later slice of #4316. The lookup is deterministic and read-only: no model call, no network.

## Where the command comes from

`wisdom` is the published npm package [`agent-wisdom`](https://www.npmjs.com/package/agent-wisdom), pinned in `package.json` at `0.2.0`. Kookr no longer carries its own copy. `bin/wisdom.js` is a thin wrapper, like `bin/nb.js` for `agent-notebook`, and `bin/wisdom` is the `sh` shim that Kookr's `bin/` puts on every agent's `PATH`. The entry format, the commands, the scoring rules and the lookup log are documented with the package, not here:

- [README](https://github.com/jeanibarz/agent-wisdom/blob/main/README.md): install, quickstart, entry format, commands.
- [Requirements](https://github.com/jeanibarz/agent-wisdom/blob/main/docs/requirements.md): the full behavior contract, including exit codes.

Since 0.2.0, entries can link to each other by id (`supersedes`, `promotes`, and on a precedent `distinguishes` and `dissent`), `validate` checks those links, `lookup` stops serving an entry that a served entry supersedes, and `wisdom graph [--around <id>] [--hops N] [--format mermaid|json]` draws them. The fields are described in the package's [entry format](https://github.com/jeanibarz/agent-wisdom/blob/main/docs/entry-format.md) and the command in its [README](https://github.com/jeanibarz/agent-wisdom/blob/main/README.md).

## What Kookr adds

`bin/wisdom.js` pins Kookr's defaults on top of the package's own `WISDOM_*` variables, and never touches anything else:

| Package variable | Kookr value | Rule |
| --- | --- | --- |
| `WISDOM_DIR` | `$KOOKR_WISDOM_DIR`, else an existing `WISDOM_DIR`, else `~/.kookr/wisdom` | `KOOKR_WISDOM_DIR` wins over `WISDOM_DIR`, because it is Kookr's documented variable. |
| `WISDOM_TASK` | `$KOOKR_TASK_ID` | Only when `WISDOM_TASK` is unset. |
| `WISDOM_REPO` | `$KOOKR_REPO_SLUG` | Only when `WISDOM_REPO` is unset. |

A blank value counts as unset. The log fields defer to an explicit `WISDOM_TASK` or `WISDOM_REPO` because those name the caller on purpose, while the store location is Kookr's own setting. `KOOKR_TASK_ID` and `KOOKR_REPO_SLUG` are injected into every task, so each line that `wisdom lookup` appends to `<store>/lookups.jsonl` records which task and repository asked. The exit code of the package passes through unchanged.

## Where it lives, and why it is private

The store is `~/.kookr/wisdom` by default (see [the data directory](data-directory.md)). Entries are private to the operator and never live in this repository; the tests use synthetic fixtures in temp directories. The code is public, the content is not.

## Writing to the store

Kookr agents run with permission checks bypassed, and the store holds a locked core and approved entries. So writes go through one door: `wisdom apply <entry-file> --approval <approval.json>`, which arrives with `agent-wisdom` 0.3.0 (slice M2a of #4316). It writes an entry only when an approval record backs it. Until that version is pinned here, the store has no sanctioned writer inside a Kookr task, which is intended.

To change the store from a task, write the entry file somewhere outside the store (the task's worktree or a scratch directory), get the approval record, then run `wisdom apply` on both files. Reading is free: `cat`, `ls`, `grep`, `wisdom list|show|lookup` and `git -C ~/.kookr/wisdom log` all work.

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

**Residual risk.** The Bash half is a heuristic over free-form shell, not a sandbox. A script file, a heredoc fed to an interpreter, an alias, a variable other than the three it expands, a symlink made by an earlier command under an unrelated name, or a hard link gets past it. Codex tasks do not run plugin hooks at all (see [Codex](#codex) below). A determined agent can therefore still change the store. That is why slice M2c pins a fingerprint of the `core/` layer in Kookr's source and the store refuses to serve a mismatch: the guard stops the ordinary mistakes, and the fingerprint catches what gets past it.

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

## What comes next

Slice M1b (typed links and the graph view) shipped in `agent-wisdom` 0.2.0, the version pinned here. The hook that blocks direct writes to the store (M2b) is in place; see [Writing to the store](#writing-to-the-store). The remaining slices of #4316 are still open: `wisdom propose` and `wisdom apply` with approval records (M2a, `agent-wisdom` 0.3.0), the pinned fingerprint of the core layer (M2c), and a hook that shows matching entries to the agent at commit and PR time (U2). They will land in the package where they are generic and in Kookr where they depend on Kookr's task lifecycle.
