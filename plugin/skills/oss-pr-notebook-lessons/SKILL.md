---
name: oss-pr-notebook-lessons
group: oss-contribution
description: Helper scripts for the OSS PR Lessons to Notebooks playbook — dump reviewed PRs of one repository, queue repositories, run the mining workflow, and write verified lessons to nb shelves with promotion limits, eviction logging and a durable registry of processed repositories
keywords: oss, pr, lessons, notebook, nb, shelf, registry, prefetch, batch, workflow, promotion
related: [oss-pr-critic, notebook-role-reuse]
---

# OSS PR notebook lessons

This skill holds the scripts behind the `OSS PR Lessons to Notebooks` playbook. The playbook reads about 200 recently closed, human-reviewed PRs of one popular open-source repository after another and stores the durable lessons as one-line entries in the agent notebooks (the `nb` CLI). Read the playbook for the process; this file documents the files.

## File layout

The playbook keeps durable state under `~/.kookr/playbook-state/oss-pr-lessons-to-notebooks/`.

| Path | Purpose |
|------|---------|
| `registry.json` | Repositories already processed or excluded, across all runs. Never reprocess a repository listed here. |
| `runs/<UTC timestamp>/progress.json` | The run's queue, processed repositories and `generic_pool` of unpromoted cross-repo candidates. |
| `runs/<ts>/dumps/` | `<slug>.part0.txt`, `<slug>.part1.txt` and `<slug>.meta.json` per repository. |
| `runs/<ts>/domain-shelves-before/` | Snapshot of the unscoped domain shelves taken before any write. |
| `runs/<ts>/evictions.jsonl` | Entries that disappeared from a domain shelf after a promotion, for restoration. |
| `runs/<ts>/candidates.jsonl` | In dry-run, every write that would have happened. |
| `runs/<ts>/log.jsonl` | One line per batch. |

## Scripts

All scripts live in this skill's `scripts/` directory. Python scripts need only the standard library, `gh` and `nb`.

- `fetch_prs.py <owner/repo> [N] --out <dumpsDir> [--filter '<search qualifiers>']` exits non-zero without writing a dump when the repository cannot be resolved, the rate limit is exhausted or no PR matches; it resolves the canonical repository name first, so a renamed repository is dumped under its current slug, then writes the dump. Bot accounts are filtered, and PRs closed by a merge bot (title, comment or a `Merged` label) are labelled MERGED.
- `registry.py [--registry <path>] has|add|exclude|list|import-progress` manages `registry.json`. Lookups ignore case and writes are atomic.
- `next_batch.py --run-dir <dir> [--n 6] [--registry <path>] [--min-prs 50]` prints the small JSON args for the next ready repositories and explains on stderr why the others are not ready.
- `batch-workflow.js` is the script for the Workflow tool. It mines, curates, verifies and proposes promotions. Pass only small args (names, paths, limits, model).
- `apply_batch.py <workflow-output.json> --run-dir <dir> [--registry <path>] [--promotion-min-repos 3] [--promotions-per-batch 1] [--domain-shelves a,b] [--max-lessons-per-repo 14]` writes lessons with `nb add`, enforces the promotion rules, logs evictions, updates `progress.json` and the registry. With `--dry-run` it writes `candidates.jsonl` instead and makes no notebook or registry write.
- `prefetch.sh --run-dir <dir> [--ahead 12]` keeps dumps a few repositories ahead of the batches and exits when every queued repository has a dump or is recorded as failed.

## Tests

`scripts.test.mjs` runs the scripts against a fake `nb` on `PATH`. Run it with `pnpm exec vitest run plugin/skills/oss-pr-notebook-lessons`.
