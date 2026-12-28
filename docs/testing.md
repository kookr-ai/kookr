# Testing

This page is the durable entry point for "what testing means in Kookr." It explains the suite inventory, which workflow runs which command, how to interpret the coverage number that CI publishes, where to find live numbers on a PR, and what to do when something looks wrong.

For the design history, see [RFC: Testing Surfacing and Coverage Visibility](rfc/rfc-testing-surfacing.md).

## Suite Inventory

| Command | What it runs | Where it runs |
| --- | --- | --- |
| `pnpm test` | Vitest unit tests under the root `vitest.config.mts` include globs (no coverage). Excludes integration-style files (`*-integration.test.ts`, `*.integration.test.ts`, `*-e2e.test.ts`) under `src/` and `relay/`. Frontend tests run under `// @vitest-environment happy-dom` (a few that need jsdom-specific behavior use `jsdom`); `test/happy-dom-offline.setup.ts` makes every happy-dom `fetch`/XHR fail like a network error, so tests that need responses stub `fetch`. | Local (authoritative). Workflows under `.github/workflows/` document the historical CI shape; Actions are currently off — see [workflows README](../.github/workflows/README.md). |
| `pnpm test:integration` | Deterministic root Vitest lane (`vitest.integration.config.mts`) for the **self-contained** subset of the shared inventory (`scripts/integration-lane-inventory.mts`). No provider API keys required. Part of `pnpm verify` and the pre-push test path (docs-only pushes still skip it). When `.kookr/delivery-gate.json` on `origin/main` sets `"prePushGate": "fast"`, the pre-push hook runs only the tests related to the diff (`bash scripts/fast-gate-tests.sh`) instead of this lane and `pnpm test`; the [integration train](reference/integration-train.md) runs the full suite. When the diff touches `src/server/**` or `src/core/**` (test files aside) or the `scripts/local-only-smoke*.ts` scripts, the fast gate also runs `pnpm test:smoke`, so a new state file in the data directory fails the push instead of the train (issue #3995). The gate compares `HEAD` with its merge base with `origin/main`, or with the integration branch (`origin/staging`) when the branch was cut from it and that merge base is newer, so commits already waiting on the integration branch are not re-tested; the hook prints which base it used. | Local (authoritative). |
| `pnpm test:integration:live` | Opt-in live-LLM lane (`vitest.integration.live.config.mts`) for the **credential-gated** inventory subset. Files `skipIf` without provider keys so the command stays exit-0 when keys are absent. Not part of `pnpm verify` or pre-push. | Local / manual (needs API keys to execute). |
| `pnpm test:coverage` | Vitest with V8 coverage. | Local. |
| `pnpm test:watch` | Vitest watch mode. | Local. |
| `pnpm check:e2e` | TypeScript check for Playwright tests. | Local. |
| `pnpm check:frontend` | TypeScript check for the dashboard's production files under `src/frontend` (`tsconfig.frontend.json`; frontend tests are not included). Fails when a file has more errors of a TS error code than `scripts/frontend-type-baseline.json` records, and when it has fewer (shrink the baseline with `pnpm check:frontend --update-baseline`). Part of `pnpm verify` and pre-push. | Local. |
| `pnpm typecheck` | TypeScript check across server (`tsconfig.json`, excluding `src/test-utils`), E2E (`tsconfig.e2e.json`), frontend (`tsconfig.frontend.json`), relay (`tsconfig.relay.json`), and scripts (`tsconfig.scripts.json`). Test files (`*.test.ts(x)`) remain opt-in rather than part of this gate (1,368 pre-existing errors in non-frontend `src/**/*.test.ts` at the time of #4643); adding them should use a dedicated baseline gate like `scripts/check-frontend-types.ts`. | Local (relay and scripts also run in `pnpm verify` and pre-push). |
| `pnpm validate:docs-commands` | Verifies documented package scripts, local CLI binaries, and repo-local command entrypoints exist. | Local. |
| `pnpm validate:docs-env-vars` | Verifies `KOOKR_*` env vars read in source are documented (or allowlisted). Part of `pnpm verify` and pre-push, including docs-only pushes (issue #4061). | Local. |
| `pnpm validate:docs-api-routes` | Verifies every registered `/api/*` route is mentioned in `docs/reference/api.md` (or allowlisted as internal). | Local. |
| `pnpm exec playwright test` | Browser E2E. | Local. |
| `pnpm test:hooks` | Shell regression tests for project hooks. | Local. |
| `pnpm test:stt` | Installs and runs the `stt/` speech-to-text sidecar's own vitest unit suite (`stt/src/**/*.test.js`, minus the `*.integration.test.js` files, which need `STT_INTEGRATION=1` and the separate integration config). `stt/` is a standalone npm package outside the root vitest include globs. | Local. |
| `CANARY=1 pnpm exec playwright test e2e/canary.spec.ts` | Real-agent canary, validates mock event fixtures against real Claude Code (Haiku). Local/manual due to API cost. | Local only. |

`e2e/accessibility-smoke.spec.ts` adds axe-backed structural scans for the dashboard shell and core dialogs. It disables axe's `color-contrast` rule because the existing dark theme has broad contrast debt that would make the smoke layer noisy; do not add broader suppressions without documenting the reason here.

## Focused Regression Coverage

Some UI regressions are covered below the Playwright layer because they are data-shaping or component-lifecycle bugs:

- Prompt display hygiene: `src/server/launch-service.test.ts` verifies launches preserve the user-authored prompt separately from injected worktree guidance, `src/core/monitor.test.ts` verifies snapshots expose display-safe prompt text for both new and legacy tasks, and `src/frontend/components/Tooltip.test.ts` verifies hidden tooltip portals do not keep long prompt text mounted.
- Reliable empty-terminal Enter: `src/server/terminal-input-coordinator.test.ts` covers readiness versions, blocked/unknown/stale intent rejection, and the no-forward-Enter invariant; `src/server/dashboard-selection-controller.test.ts` covers atomic selection CAS and duplicate intents; `src/server/terminal-input-boundary.test.ts` guards direct raw backend writes outside the input boundary; `src/frontend/components/DetailPanel.empty-enter.test.ts` covers local empty-Enter navigation and the advance telemetry payload; `src/frontend/terminal-input-draft.xterm.test.ts` replays captured agent menu screens through a real xterm buffer to check that Enter on a menu is recognized wherever the menu sits on the screen, and that the input box redrawn after a dismissed question still advances; `src/frontend/components/TerminalPanel.test.ts` covers the turn-state guard (Enter forwarded while a question is pending on a screen the check cannot read) and the off switch on both Enter paths.

## CI Mapping (reference only)

GitHub Actions is **disabled** for this repository (operator decision). Local verification is the merge gate. The workflow files below are kept as a reference for which commands historically ran together; they do not execute while Actions remain off. See [`.github/workflows/README.md`](../.github/workflows/README.md).

| Workflow | Historical triggers | Jobs (reference) |
| --- | --- | --- |
| `.github/workflows/ci.yml` | Push to `main`, PRs targeting `main` (now `workflow_dispatch`-only). | `test` (typecheck, skill validation, playbook validation, Vitest + coverage, smoke gates, hook tests), `stt-tests` (the `stt/` sidecar's own npm vitest suite; path-filtered on `stt/**`), `build` (Playwright). |
| `.github/workflows/e2e.yml` | Manual `/run-e2e` PR comment (now `workflow_dispatch`-only). | Full Playwright run, uploads HTML report on every run, comments result on the PR. |
| `.github/workflows/staging.yml` | Staging-branch flow (now `workflow_dispatch`-only). | Plain `pnpm test` (no coverage). The testing-surfacing RFC defers staging coverage to a later phase. |

### Artifacts

| Artifact | Job | When uploaded | Retention |
| --- | --- | --- | --- |
| `coverage` (`coverage-summary.json` + `lcov.info`) | `test` | Every code-touching PR run, pass or fail (Vitest is invoked with `--coverage.reportOnFailure`); skipped on docs/skills-only PRs. | 14 days |
| `playwright-report` | `build` | Failed runs only on `ci.yml`; every run on `e2e.yml`. | 7 days |

## Finding the Live Coverage Numbers on a PR

The README links here, not to a live number. The numbers are produced per-PR by CI. To find them:

1. Open the PR's **Checks** tab.
2. Click the **`test`** job.
3. In the left sidebar, click **`Summary`**.
4. Scroll to the **Coverage summary** section at the bottom of the job summary.

The summary shows:

- A four-row metric table (Lines, Statements, Branches, Functions).
- A breakdown by the five risk layers the RFC names: orchestration, hooks, process lifecycle, terminal sessions, WebSocket state.
- Top-10 lists of files by uncovered lines/branches, suppressed when totals are healthy to avoid noise.

If the **`test`** job failed before coverage finalized, the summary will say "Coverage data unavailable" and a GitHub Actions `::notice::` annotation will surface in the Checks UI.

## Interpretation Rules

- **Coverage is a trend and gap-finding signal, not a target.** A high percent does not mean the code is well-tested; it means the lines were executed.
- **The published number covers all of `src`.** `vitest.config.mts` includes `src/**/*.{ts,tsx}` (tests and `src/server/start.ts` excluded). The step summary subtitles the figure as whole-`src` coverage so reviewers do not under-read it as server/core only.
- **Branch coverage matters more for orchestration code.** For hooks, lifecycle handlers, and WebSocket dispatch, branch coverage is the earliest warning that a code path is untested.
- **Browser report artifacts are for failure investigation.** Default CI uploads them only on failure; the manual `/run-e2e` workflow uploads on every requested run.

## Local Commands

Reproduce CI locally:

```bash
pnpm install --frozen-lockfile
pnpm test:coverage           # vitest --coverage; reporter list lives in vitest.config.mts
pnpm coverage:summary        # renders coverage/coverage-summary.json to Markdown
```

`pnpm coverage:summary` prints the same Markdown that CI writes to the GitHub Actions step summary, so you can preview the layer breakdown before pushing.

Open the HTML report locally with:

```bash
pnpm test:coverage
xdg-open coverage/index.html   # or `open coverage/index.html` on macOS
```

The HTML report is not uploaded by CI by default (it is large and noisy on routine runs).

### Running the browser suite locally

Build the complete application before running the browser suite so both the
frontend bundle and build metadata are current:

```bash
pnpm build
pnpm exec playwright test
```

Each browser worker reuses a fake-agent server. Its reset endpoint clears tasks,
launch budgets, and the reference to the last completed worktree-cleanup run,
so its report banner does not appear in later tests.
The configured launch limits still apply within each test. Fixed availability
checks replace checks for installed agent binaries.
Cost comparison reads Codex session records from a temporary directory rather
than the operator's history. Test snapshots use the same metadata enrichment as
production, preserving task names and project identities.

The prompt-delivery fixture enables bracketed-paste mode and renders the composer
footer before accepting input. Keep that fixture aligned with the production
readiness check; a generic startup banner does not mean the input reader is ready.

### Capturing a Playwright trace on a local E2E failure

CI captures a trace via `trace: 'on-first-retry'`, but locally `retries` is `0` (`playwright.config.ts`), so that path never fires and a failing spec produces no trace. Opt in with the `KOOKR_E2E_TRACE` env var to retain a trace (and screenshots) on any local failure:

```bash
KOOKR_E2E_TRACE=1 pnpm exec playwright test        # retain trace.zip + screenshots on failure
pnpm exec playwright show-trace test-results/<failed-test>/trace.zip
```

When `KOOKR_E2E_TRACE` is set, the config switches to `trace: 'retain-on-failure'` and `screenshot: 'only-on-failure'`, writing artifacts under `test-results/`. The env var is unset by default, so default local runs (no trace) and CI behavior/cost (`on-first-retry`, one retry) are unchanged.

## Troubleshooting

### Coverage artifact missing on a PR

The `Run tests with coverage` step likely exited before finalizing the report. With `--coverage.reportOnFailure` set, this should be rare; if it happens, check the test step logs for an early crash (process killed, OOM, native module failure).

### Step summary shows "Coverage data unavailable" or is blank

The summary script printed the unavailable notice because `coverage/coverage-summary.json` did not exist. This usually means the test step itself failed early. Inspect the `Run tests with coverage` step output for the upstream cause.

### `::error::` annotation in the Checks UI from the summary script

The script distinguishes three error paths:

- "Coverage JSON malformed at ..." — the file exists but cannot be parsed. Rerun the job or inspect the uploaded artifact.
- "Coverage JSON has no `total` key" — the reporter output is incompatible. Likely a version bump in `@vitest/coverage-v8` or `istanbul-reports` changed the schema.
- "coverage-summary.ts crashed: ..." — unexpected runtime error. The annotation text includes the error message.

### Coverage numbers look implausibly low or high

Check `vitest.config.mts` `include` and `exclude` lists. The most common cause is a new directory under `src/` that has no `*.test.ts` siblings yet (untested code dilutes the aggregate); also confirm you are not comparing against an older CI run that excluded the frontend.

### Preview the summary locally before pushing

```bash
pnpm test:coverage
pnpm coverage:summary
```

This prints the Markdown to your terminal so you can see the per-layer breakdown before relying on CI.

### `git-repo-guard: a test corrupted the shared git repository config`

`pnpm test` installs a vitest `globalSetup` (`test/git-repo-guard.ts`) that snapshots the shared `.git/config` before the suite and, on teardown, checks whether a test left the config poisoned — a test-domain `user.email` (e.g. `*@example.com`), a `core.bare` flip, or a bare-repo skeleton at the repo root. It **always heals the config automatically** (the actual prevention — nothing durable survives the run).

By default it **warns** but does not fail the run. Set `KOOKR_GIT_GUARD_STRICT=1` to make it fail (via `process.exitCode`) so CI/pre-push block on a poisoner. The default is lenient because the guard was rolled out on a codebase that already had a pre-existing poisoner; once that is located and fixed, strict mode becomes the default.

Cause: a git command in a test ran with a `cwd` that resolved into the real repo instead of an isolated temp dir. Worktrees share `.git/config`, so the write hit the whole repo. Fix the offending test to operate on a `mkdtemp` repo — pass `git -C <tmpdir> …` (or `cwd: tmpdir`) and set any identity there only, never in the ambient checkout.

### A test passes alone but fails in the full run, under `src/core`, `src/shared`, `src/cli`, `src/adapters`, `src/server`, `relay`, `plugin`, `test` or `scripts/lib`

These directories run in the `shared` Vitest project (`vitest.config.mts`, issue #3811). A worker runs one file after another without restarting, which uses about 40% less CPU than a fresh worker per file. Before each file, `test/shared-worker-reset.setup.ts` resets the module registry (so `vi.mock` and module-level state start fresh), the timer globals and `Date`; after each file, it restores `process.env` and the working directory. Anything else a file changes in the process stays for the next file in that worker: an event listener, a monkey-patched module export, a global the file assigns by hand.

To reproduce, run the project shuffled with the seed from the failing run, or with a few seeds:

```bash
npx vitest run --project shared --sequence.shuffle.files --sequence.seed=11 src/core
```

Then fix the file that leaks, the one that ran before the failing file in the same worker, not the victim. One known trap: `vi.spyOn(globalThis, 'setTimeout')` under fake timers records the fake as the original, and Vitest's end-of-file `restoreAllMocks` puts the fake back after `useRealTimers()`. Swap the global by hand instead (see `src/core/with-timeout.test.ts`). As a last resort, add a file that cannot be fixed to `SERIAL_TEST_FILES` in `scripts/lib/vitest-serial-files.mjs`: the `serial` project runs it in a fresh worker. Do not only add it to the `shared` project's `exclude`: the `unit` project excludes the shared directories too, so the file would run in no project at all.
