# Wisdom store and the `wisdom` CLI (read path)

Tracking issue: [kookr-ai/kookr#4316](https://github.com/kookr-ai/kookr/issues/4316). This page covers slice M1 only: the store layout, the entry schema, and the read-only commands `validate`, `list`, `show` and `lookup`. Write commands (`propose`, `apply`), write protection, and the hooks that call `lookup` automatically arrive in later slices.

## What it is

The wisdom store is a directory of *conditional entries*: short pieces of general judgment, each saying what to do, when it applies, when it fails, and what the opposite advice is plus the cue that picks between the two. It is meant to turn the many task-specific lessons agents record into something an agent can apply to a new situation and the operator can read.

The `wisdom` command is a deterministic, read-only tool over that directory. It uses no model call and no network. It ships in Kookr's `bin/`, which is prepended to every agent's `PATH`, so agents can run `wisdom lookup "..."` directly.

## Where it lives, and why it is private

The store is `$KOOKR_WISDOM_DIR`, or `~/.kookr/wisdom` when that is unset. Entries are private to the operator and never live in this repository; tests use synthetic fixtures in temp directories. The code is public, the content is not.

## Layout

One Markdown file per entry, `<layer>/<id>.md`. YAML frontmatter holds the fields; the body is optional prose.

| Layer | Holds | Notes |
| --- | --- | --- |
| `core/` | `kind: core` | Locked layer (protection comes in M2). |
| `values/` | `kind: value` | The operator's house values. |
| `techniques/` | `kind: technique` | Testable entries. |
| `precedents/` | rulings | "In situation S, A beats B because of cue C." |

## Entry schema (core, values, techniques)

```yaml
---
id: w-narrow-test-first        # ^w-[a-z0-9][a-z0-9-]*$, unique, equals the filename stem, never derived from the text
kind: technique                # core | value | technique; must match the layer
claim: Run the narrow test before the full suite   # required, at most 300 characters
applies_when: a change touches one module           # required
fails_when: the change alters shared fixtures       # required
opposite:                      # text and cue required except for kind: core
  text: Run the full suite first
  cue: shared fixtures changed
  entry: w-full-suite-first    # optional; must be an existing id
triggers: [commit, review]     # non-empty; commit pr-create merge reply plan triage review any
tags: [testing]                # list of strings
sources:                       # kind: lesson | notebook | correction | wisdom-kb | citation | operator | research
  - { kind: lesson, ref: some-ref, task: task-1 }   # task is optional
status: active                 # candidate | active | retired
created: 2026-01-01
updated: 2026-01-02
---
Optional prose body.
```

## Precedent schema

```yaml
---
id: p-speed-vs-safety          # ^p-[a-z0-9][a-z0-9-]*$
situation: speed versus safety on a hotfix
ruling: win                    # win | draw | open
winner: w-a                    # winner and loser: required when ruling is win; must be existing entry ids
loser: w-b
cue: blast radius
created: 2026-02-01
sources: []
---
```

## Commands

Run `wisdom --help` for the same summary.

### `wisdom validate [--strict] [--json]`

Checks every file. Errors: schema violations, layer/kind mismatch, duplicate ids, filename mismatch, dangling references (`opposite.entry`, `winner`, `loser`), unparseable YAML. Warnings: an `active` technique or value with fewer than 3 sources, or with sources from fewer than 2 distinct `task` values. All `wisdom-kb` sources together count as at most one source (and contribute at most one task value). `--strict` turns warnings into errors. Exit 1 when there are errors, otherwise 0. A missing store directory prints a note and exits 0.

```
$ wisdom validate
error: techniques/w-x.md: claim is required
warning: values/w-y.md: active value has 2 source(s) (need 3; wisdom-kb counts as one in total)
3 file(s) checked: 1 error(s), 1 warning(s)
```

### `wisdom list [--layer L] [--status S] [--json]`

One tab-separated line per entry: id, layer, kind, status, claim.

### `wisdom show <id> [--json]`

Prints one entry or precedent in full. Exit 1 when the id is not found.

### `wisdom lookup "<situation>" [--point <trigger>] [--limit N] [--role critic|debate|hook|human] [--json] [--no-log]`

Finds entries relevant to a situation. Example:

```
$ wisdom lookup "about to commit a change to one module" --point commit
w-narrow-test-first [technique, score 3] Run the narrow test before the full suite
  applies: a change touches one module
  fails: the change alters shared fixtures
  opposite: Run the full suite first
  cue: shared fixtures changed
```

When nothing matches it prints `no matching entry` (JSON: `[]`) and exits 0. Returning nothing is a valid result.

#### How scoring works

1. Only `status: active` entries and every `core` entry are considered.
2. With `--point`, an entry must list that trigger or `any`.
3. The query is lowercased and split on non-alphanumerics; tokens shorter than 3 characters and a small stopword list are dropped; duplicates are collapsed.
4. Score = (number of query tokens found among the words of `claim` + `applies_when`) + 2 x (number of query tokens equal to a tag).
5. Entries with score at least 1 are returned, highest score first, ties broken by id. `--limit` defaults to 3 and is clamped to at most 3.

No embeddings, no model: the same store and query always give the same answer.

#### The lookup log

Unless `--no-log` is given, each lookup appends one JSON line to `<store>/lookups.jsonl`:

```json
{"ts":"2026-03-04T05:06:07.000Z","task":"<$KOOKR_TASK_ID or null>","repo":"<$KOOKR_REPO_SLUG or null>","role":null,"point":"commit","query":"(first 400 chars)","returned":[{"id":"w-narrow-test-first","score":3}]}
```

Logging fails open: if the line cannot be written, the lookup still succeeds. The log lets later slices measure how often lookups return nothing and how relevant results are. A missing store directory is never created by `lookup`.
