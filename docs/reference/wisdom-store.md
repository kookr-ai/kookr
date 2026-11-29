# Wisdom store and the `wisdom` command

Tracking issue: [kookr-ai/kookr#4316](https://github.com/kookr-ai/kookr/issues/4316).

The wisdom store is a directory of *conditional entries*: short pieces of general judgment, each saying what to do, when it applies, when it fails, and what the opposite advice is plus the cue that picks between the two. An agent about to commit, open a PR or merge can run `wisdom lookup "<situation>"` and gets at most three entries, or none. Hooks that run it automatically come in later slices of #4316. The lookup is deterministic and read-only: no model call, no network.

## Where the command comes from

`wisdom` is the published npm package [`agent-wisdom`](https://www.npmjs.com/package/agent-wisdom), pinned in `package.json` at `0.1.1`. Kookr no longer carries its own copy. `bin/wisdom.js` is a thin wrapper, like `bin/nb.js` for `agent-notebook`, and `bin/wisdom` is the `sh` shim that Kookr's `bin/` puts on every agent's `PATH`. The entry format, the commands, the scoring rules and the lookup log are documented with the package, not here:

- [README](https://github.com/jeanibarz/agent-wisdom/blob/main/README.md): install, quickstart, entry format, commands.
- [Requirements](https://github.com/jeanibarz/agent-wisdom/blob/main/docs/requirements.md): the full behavior contract, including exit codes.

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

## What comes next

The remaining slices of #4316 are still open: write commands with write protection for the locked layer, and hooks that call `lookup` automatically at commit, PR and merge time. They will land in the package where they are generic and in Kookr where they depend on Kookr's task lifecycle.
