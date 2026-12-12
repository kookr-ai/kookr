---
name: oss-pr-notebook-lessons
group: oss-contribution
description: Helper scripts for the OSS PR Lessons to Notebooks and OSS PR Lessons with a Local Model playbooks — dump reviewed PRs of one repository, queue repositories, run the mining workflow, write verified lessons to nb shelves with promotion limits, eviction logging and a durable registry, then distill the repository lessons into new general shelves and archive the repository shelves the run wrote; for the local-model route, mine with a model served on this machine into a staging folder, watch the daemon, consolidate the staged lessons and archive them
keywords: oss, pr, lessons, notebook, nb, shelf, registry, prefetch, batch, workflow, promotion, distill, archive, local model, staging, consolidate, daemon, inkling, llama.cpp, OpenAI-compatible
related: [oss-pr-lessons, notebook-role-reuse]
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
| `runs/<ts>/preexisting-shelves.json` | Every shelf that existed before the run's first write. The archive step refuses to touch any of them. |
| `runs/<ts>/written-shelves.json` | The repository shelves `apply_batch.py` wrote. Only these can be distilled and archived. |
| `runs/<ts>/distill/` | `corpus.jsonl`, `slice-<ecosystem>.txt`, `slices.json`, `clusters.txt` and the readers' `out/` files. |
| `runs/<ts>/final-lessons.json` | The general lessons kept per shelf, with the source lessons and repositories behind each, and every rejection. `applied` is true once they are written. |
| `general-shelves.json` | Next to `registry.json`: the general shelves earlier distillations created. Later runs may add to these and to no other existing shelf. |
| `runs/<ts>/evictions.jsonl` | Entries that disappeared from a domain shelf after a promotion, for restoration. |
| `runs/<ts>/candidates.jsonl` | In dry-run, every write that would have happened. |
| `runs/<ts>/log.jsonl` | One line per batch. |

## Scripts

All scripts live in this skill's `scripts/` directory. Python scripts need only the standard library, `gh` and `nb`; `cluster_lessons.py` also wants scikit-learn and degrades gracefully without it.

- `fetch_prs.py <owner/repo> [N] --out <dumpsDir> [--filter '<search qualifiers>']` exits non-zero without writing a dump when the repository cannot be resolved or no PR matches, and with status 75 when the rate limit is exhausted (a retryable failure); it resolves the canonical repository name first, so a renamed repository is dumped under its current slug, then writes the dump. Bot accounts are filtered, and PRs closed by a merge bot or landed by hand (bors title, `Merged` label, a "has been **merged**" comment, or a comment starting with Applied, Merged, Landed or Pushed plus to, in, into, as or on) are labelled MERGED. `fetch_prs.py --self-test` checks that decision.
- `registry.py [--registry <path>] has|add|exclude|list|import-progress` manages `registry.json`. Lookups ignore case and writes are atomic.
- `next_batch.py --run-dir <dir> [--n 6] [--registry <path>] [--min-prs 50]` prints the small JSON args for the next ready repositories and explains on stderr why the others are not ready.
- `batch-workflow.js` is the script for the Workflow tool. It mines, curates, verifies and proposes promotions. Pass only small args (names, paths, limits, model).
- `apply_batch.py <workflow-output.json> --run-dir <dir> [--registry <path>] [--promotion-min-repos 3] [--promotions-per-batch 1] [--domain-shelves a,b] [--max-lessons-per-repo 14] [--min-code-review-lessons 4]` writes lessons with `nb add`, enforces the promotion rules, the per-repository cap, the minimum for a `code-review@<slug>` shelf (fewer go to `patch-author@<slug>`) the removal of PR numbers from lesson text and the refusal to write to any shelf listed in the run's `preexisting-shelves.json`, logs evictions, updates `progress.json` and the registry. With `--dry-run` it writes `candidates.jsonl` instead and makes no notebook or registry write.
- `build_corpus.py --run-dir <dir> [--shelves-file <json list> | --registry <path> --since-run <id>] [--notebooks-dir <dir>]` collects the lessons of the shelves in `written-shelves.json` (it refuses any other shelf) with `nb show --json`, looks up each repository's primary language (unknown becomes ecosystem `other`), adds the `generic_pool`, and writes the corpus and one slice file per ecosystem under `<runDir>/distill/`.
- `cluster_lessons.py --run-dir <dir> [--min-repos 3] [--threshold 1.0]` groups similar lessons that span at least 3 repositories into `clusters.txt` (sentence-transformers when its model loads offline, else TF-IDF with SVD). Without scikit-learn it writes an empty file, prints a note and exits 0.
- `distill-workflow.js` is the script for the Workflow tool: one reader per ecosystem slice and one over the clusters, one synthesizer that designs at most 8 NEW shelves, three skeptics. Pass only small args (`distillDir`, `slices`, `hasClusters`, `model`, `maxShelves`, `minRepos`, `smallSliceMinRepos`, `existingShelvesNote`).
- `apply_general.py <workflow-result.json> --run-dir <dir> [--apply] [--min-repos 3] [--min-shelf-lessons 4] [--max-shelf-lines 45] [--general-shelves <path>] [--notebooks-dir <dir>]` gates the general lessons (skeptic verdict, 3 distinct repositories after bad source ids, new shelf only, or an earlier general shelf up to 45 lines) and writes them with `nb add`. Dry-run by default; it always writes `final-lessons.json`.
- `archive_shelves.py --run-dir <dir> --archive-dir <dir> [--apply] [--notebooks-dir <dir>]` archives only the shelves in `written-shelves.json`; it refuses when one existed before the run (`preexisting-shelves.json`) or when `final-lessons.json` is missing or not applied. It copies, verifies byte equality, then removes with `git rm` on explicit paths and one commit (or a plain delete outside git). Dry-run by default.
- `nbcommon.py` holds the helpers the scripts above share (notebooks directory lookup, `nb show --json`, atomic JSON writes).
- `prefetch.sh --run-dir <dir> [--ahead 12] [--rate-floor 300]` keeps dumps a few repositories ahead of the batches and exits when every queued repository has a dump or is recorded as permanently failed. It sleeps until the GraphQL reset when the remaining budget is under the floor, and retries rate-limited repositories instead of recording them as failed.

## Local-model route (`scripts/local/`)

The `OSS PR Lessons with a Local Model` playbook mines with a model served on the machine instead of Claude subagents. Mining writes only to a staging folder; the notebooks change only in the consolidation step, through `apply_general.py`. Read that playbook for the process and the measured results.

State lives under `$LOCAL_LESSONS_STATE` (default `~/.kookr/playbook-state/oss-pr-lessons-to-notebooks/local`) and staged lessons under `$LOCAL_LESSONS_DIR` (default `~/.kookr/local-lessons`).

| Path | Purpose |
|------|---------|
| `<state>/queue.txt` | Repositories to mine, one `owner/repo` per line. The daemon re-reads it before each repository. |
| `<state>/staged-registry.json` | Repositories staged or failed by this route. They are never mined again. The main `registry.json` is only read. |
| `<state>/dumps/`, `<state>/cache/<slug>/` | PR dumps and the model's raw answer per chunk. They make a restart resume. |
| `<state>/daemon.pid`, `daemon.log`, `STOP` | PID file, log, and the stop flag the loop checks. |
| `<staging>/<slug>.jsonl`, `_stats.jsonl` | One lesson per line (uid, repo, text, evidence PR numbers and verbatim quotes) and one stats row per mined repository. |
| `<state>/cycles/<ts>/` | One consolidation cycle: `distill/` (corpus, slices, clusters, `parts/`, `out/`), `manifest.json`, `workflow-result.json`, `final-lessons.json`. |
| `~/.kookr/local-lessons-archive/<date>/` | Staged files moved out after a successful apply, with the corpus and the lesson-to-source map. |

Scripts, Python standard library only (plus `gh`):

- `local/build_queue.py [--queue <file>] [--languages a,b] [--per-language 60] [--min-stars 8000] [--dry-run]` appends the most-starred repositories per language that are not queued, staged or in the main registry, and drops non-code projects by name into `queue_dropped.txt`.
- `local/run_repo.py <owner/repo> --base-url <url> --model <name> [--judge]` mines one repository end to end: dump (one retry on a transient GitHub error), chunks of 35 PRs, at most 12 lessons per chunk from the model, deterministic filters, staged file and stats row. Exit 0 done, 75 rate limit, 2 model endpoint failing, 1 permanent failure. The LLM judge stage is off unless `--judge` is given.
- `local/filters.py` holds the filters (tolerant JSON parsing, length, evidence quote found in the PR text, banned platitudes, PR-title copies, near-duplicates); `local/judge_local.py` is the optional judge stage.
- `local/queue_loop.py` mines the queue until a deadline, a STOP file or an empty queue, and waits when the GraphQL budget is low. `local/daemon.sh start|stop|status` runs it in the background by PID file; `BASE_URL`, `MODEL` and optionally `DEADLINE` come from the environment, and arguments after `--` go to `run_repo.py`. It never starts the model server.
- `local/staging_corpus.py --run-dir <dir>` builds the distill corpus from the staged files of completed repositories and writes `manifest.json` (file hashes). It only reads staging.
- `local/split_parts.py --run-dir <dir>` cuts the corpus into reader-sized parts (about 900 lessons per slice part, on repository boundaries; about 110,000 characters per cluster part) and leaves out lessons with no evidence quote.
- `local/consolidate-workflow.js` is the script for the Workflow tool: one reader per part, a shelf planner, assigners, one synthesizer per shelf, and a source skeptic plus an expert skeptic per lesson. Pass only small args (`distillDir`, `parts`, `existingGeneral`, `model` (default sonnet), `corpusNote`, `newShelfCap`, `existingShelfCap`, `minShelfLessons`, `minRepos`). Its result has the shape `apply_general.py` reads; each check also carries `wisdom_candidate` and `tradeoff`, which mark judgment-call lessons for the operator to consider for the wisdom store (the workflow writes nothing there). The agent count grows with the corpus: 43 readers and about 290 agents in all at 17,800 lessons.
- `local/rank_cap.py <workflow-result.json> --run-dir <dir> --existing-lines <json> --out <ranked.json>` orders each shelf's lessons by supporting repositories so that `apply_general.py` refuses the weakest when a shelf has no room.
- `local/archive_staging.py --manifest <manifest.json> --run-dir <dir> --final-lessons <file> [--apply]` moves exactly the manifest's files to the archive. It skips a file whose hash changed and refuses when the general lessons were not applied. Dry-run by default.

The model server is host-specific and not shipped. Any OpenAI-compatible server works. On the first host it was Inkling 2 Mini on the maya engine, started by a small script that warms the page cache, starts the server detached with `setsid`, records its PID and waits for `/v1/models`; llama.cpp's `llama-server --jinja` with thinking turned off served the other candidates.

## Tests

`scripts.test.mjs` runs the scripts against a fake `nb` on `PATH`, and `local/local.test.mjs` runs the Python unit tests of the local route (`local/test_*.py`) and checks `daemon.sh` and the workflow script. Run both with `pnpm exec vitest run plugin/skills/oss-pr-notebook-lessons`.
