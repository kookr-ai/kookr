# RFC: Architecture Health Check v2 — persistent state, multi-root coverage, reductive checks, and anti-slop bounds

**Status:** Draft
**Date:** 2026-12-27
**Tracking:** kookr-ai/kookr#4624

---

## Problem

`architecture-health-check.md` (AHC) is meant to detect structural decay and feed bounded, high-leverage improvements into the delivery queue. In practice, a full-day audit on `tactiswarm-jepa` showed that AHC acts as a stateless churn amplifier: it re-scans the same single directory, bypasses its own structural gates by filing micro-fixes, spawns recursive review-followup chains, and watches monoliths keep growing while burning ~110 minutes of wall time and over 100M cached tokens.

### Empirical evidence (2026-12-27 `tactiswarm-jepa` audit, repo-external, tracked in `kookr-ai/kookr#4624`)

| Signal | Observed value | Why it matters |
|---|---|---|
| AHC run volume & spend | 12 runs, ~110 min wall; 7.85M input / 1.30M output / 100.1M cacheRead tokens across 7 retained runs plus RFC child `b574c223` | High recurring spend with no skip condition when nothing changed or WIP is saturated |
| Issue shape mix | 73 `fix:` vs 2 `arch:` + 1 `rfc-first` (Chain C iter 2/4 immediately filed `#1373`–`#1380` via the same bypass) | Local bug/guard fixes evade refactor caps and never shrink structural debt |
| Backlog share & recursion | 125 / 147 issues (85%) originated from AHC + recursive `review-followup` (up to 4 generations) | Self-feeding queue crowds out product work |
| File churn overlap | 36 overlapping files between Wave 1 and Wave 2 | Re-auditing without batching creates repeated churn on the same modules |
| Subagent utilization | 0 / 42 named plugin subagents used | Harnesses without named plugin subagent types silently drop parallel specialization; `architecture-drift-detector` is also missing from Phase 1 |
| Multi-root blind spot | 61.6% of the repo outside `src/` (`viewer/`, `tools/`, `sim/`) never scanned | Default single `srcRoot: src` ignores the majority of active code |
| Structural trend | Monoliths grew +4,706 LOC (`52,314` LOC combined); god modules `3 → 5`; SCCs `2 → 2` | After 12 runs and 125 issues, architecture got worse, not better |
| Cost telemetry | `costUsd: 0` on `agy-cli` runs (`#4512` honest-zero convention) | Spend is invisible in the outcome ledger without a separate API-equivalent estimate |

## Goals

- **G1. Stop churning when nothing changed or WIP is full** via minimal persistent state and a chain-safe short-circuit.
- **G2. Cover the whole codebase** via backwards-compatible `srcRoots` and `excludeGlobs`, with dated reports that stop clobbering `/tmp/arch-health-report.md`.
- **G3. Shift from micro-fixes to structural reduction** via same-run batching, a 2-line anti-churn implementation contract, and reductive checks folded into the existing 4 agents.
- **G4. Bound recursive issue creation** across both AHC and `review-followup` chains without dropping real P0/P1 regressions.
- **G5. Keep the design minimal and cross-harness** — no new subagent types, no per-root SHA/mtime databases, no custom regex DSL, and clean fallbacks for harnesses like `agy-cli` and `codex-cli`.

## Scope boundary (Phase 1 already shipping separately)

This RFC intentionally excludes Phase 1 fixes already shipping in a separate PR:

- Value-density governor `--source architecture-health-check` cap.
- Lucy pattern isolation via `REPO_METRIC_PROFILES`.
- Exact `mergedAt` window cutoff plus `--include-open-issues` seeding.
- Canonical single-`-` repo slug with legacy append guard (replacing `tr '/.' '--'` divergence across scripts).
- `kookr emission dedupe` conventional-prefix stripping and pagination.
- Phase 3 gate reordering to `dedupe → budget → value-density`.
- Using `KOOKR_PORT`-derived `KOOKR_DIR` (matching `resolveKookrDataDir(env)` in `src/cli/kookr-maintenance.ts:39-48` and `src/server/start.ts:149`: `~/.kookr` on port 4800, `~/.kookr-<port>` otherwise). **Note:** `KOOKR_DATA_DIR` does not exist as a runtime env var (`docs/reference/data-directory.md:8-9`); adding it would be a separate prerequisite.

**Correction on `kookr emission defer`.** Code inspection (`src/cli/kookr-emission.ts:1191-1223`) confirms the defer destination is **not** broken: it already writes both `emission-audit.jsonl` (with `refusalCode: 'deferred'`) and `deferred-ideas/` via `deferredIdeasPath()` and `buildDeferredIdeaRecord()`. Furthermore, `DeferredIdeaRecord` (`src/core/emission-budget.ts:233-242`) **already** defines optional `openBacklogCount` and `allowedBudget` fields — only CLI flag wiring is missing. What is actually missing is (a) CLI wiring plus optional `reasonCode` / `findingKey` fields (`bodyPreview` is truncated to 500 chars at `src/core/emission-budget.ts:708`) and (b) reading `deferred-ideas/` back out — today the file is write-only. Phase 2 closes both gaps.

## Non-goals

- Adding a 5th or 6th AHC subagent (token blowup; fold checks into the existing 4 agents).
- Introducing a `project-configs.json` regex DSL or custom per-language analyzer plugins.
- Cross-issue file-path hard-dedupe (suppresses legitimate distinct bugs in monoliths).
- Mutating `costUsd` or `totalKnownCostUsd` for subscription agents (preserves the `#4512` honest-zero invariant).
- Changing `playbook-chain.ts` health thresholds globally just to hide fast AHC exits.

## Design (Phases 2–6, independently shippable)

Each phase ships in its own PR with backwards-compatible defaults and no hard dependency on later phases.

### Phase 2 — Minimal persistent state & chain-safe short-circuit

**State file.** Store one small JSON file per repo under `KOOKR_DIR` (resolved from `KOOKR_PORT`, matching `resolveKookrDataDir(env)` at `src/cli/kookr-maintenance.ts:39-48` and `src/server/start.ts:149`):

```text
${KOOKR_DIR}/playbook-state/architecture-health-check/<repo-slug>/state.json
```

Write atomically via a sibling temp file + `rename(2)`. Schema:

```json
{
  "version": 1,
  "repo": "owner/repo",
  "roots": ["src", "sim", "viewer", "tools"],
  "lastAuditedCommit": "<40-char git SHA>",
  "lastRunAt": "2026-12-27T20:00:00Z",
  "noChangeStreak": 0,
  "reconsideredKeys": {}
}
```

**Explicitly excluded: per-root SHA/mtime maps, `recentlyFiledPaths`, `findings`, and `driftScore`.** File mtimes and worktree-local hashes churn constantly across detached git worktrees and rebases, generating false cache misses. Embedding `recentlyFiledPaths` or `findings` duplicates GitHub / `emission-audit.jsonl` state and grows unboundedly. `driftScore` has no Phase 2 consumer and stays in the Phase 4 report instead of `state.json` v1.

**Field ownership.**
- `noChangeStreak`: incremented by `1` whenever a run short-circuits on unchanged code; reset to `0` on every full audit. Consumed by the chain-stop guard (`noChangeStreak >= maxNoChangeStreak`, default `2`).
- `reconsideredKeys`: bounded map of `{ "<findingKey_or_normTitle>": "<ISO checkedAt>" }` for `deferred-ideas/` rows already re-evaluated, pruned past the 14-day TTL so checked rows are not re-evaluated on every run.

**Short-circuit rule (with `--force` override).** Add optional parameters `wipCap` (default `5`), `minChangedFiles` (default `3`), `minChangedLines` (default `100`), and `maxNoChangeStreak` (default `2`). Evaluate in order before running playbook Phases 1–3 when `!force`:

1. **Unchanged-code check (first):** `sorted(currentRoots) === sorted(state.roots)` AND `git status --porcelain` is empty AND `git merge-base --is-ancestor <lastAuditedCommit> HEAD` succeeds AND changed non-test files in `git diff --name-only <lastAuditedCommit>..HEAD -- <srcRoots>` is `< minChangedFiles` **AND** total added+deleted non-test lines in `git diff --numstat <lastAuditedCommit>..HEAD -- <srcRoots>` is `< minChangedLines` (prevents skipping a god module growing inside 1–2 files).
2. **WIP-cap check (second):** `openAhcIssues >= wipCap` — where playbook Phase 3 stamps `<!-- kookr-ahc-finding -->` into every filed AHC issue body (shipping with RFC Phase 2) and `openAhcIssues` counts **only** open issues carrying that marker (never fall back to `label:bug` + `label:architecture`). **Fail-open** to running the full scan if the GitHub query fails.

**Fail-open on uncertain git history.** On shallow clones, force-pushes, rebases, root-set changes, or a missing `lastAuditedCommit` ancestor, emit a warning and run the full scan rather than silently skipping.

**Commit checkpoint.** Update `lastAuditedCommit` **only after** playbook Phase 2 correlation and playbook Phase 3 finish cleanly. Never advance on: partial `gh` failure, `dedupe` failure, unrecorded `ALLOWED == 0` deferral, zero discovered source files, or `maxIssues: 0` report-only runs (so a later filing run still audits unfiled commits).

**Chain safety (`src/core/playbook-chain.ts:44,46,198-202,227-229,239-240`).** Today `CHAIN_MIN_HEALTHY_ITERATION_MS = 2 * 60_000` classifies any iteration ending in under 2 minutes as `healthy: false`, burning through `CHAIN_RUNAWAY_STREAK = 3` and terminating the chain as `runaway`. Because `stopRequest` (`:227-229`) is evaluated **before** `unhealthyStreak` (`:239-240`), calling `kookr chain stop` closes the chain cleanly with `chain.ended.reason === 'stopped'` (`src/shared/contracts/playbook-chain.ts:48-59`). Chains cannot sleep until a backlog drains, so **every** short-circuit inside an active chain stops the chain cleanly:

```bash
if [ -n "${KOOKR_TASK_ID:-}" ]; then
  kookr chain stop --reason "<short-circuit reason>" || true
fi
```

guarding against unset `$KOOKR_TASK_ID` (exit 2 at `src/cli/kookr-chain.ts:221-225`) and non-chain or already-ended HTTP 409 responses (exit 4 at `src/server/playbook-chain-service.ts:249-254`).

- **Sustained zero-change (`noChangeStreak >= maxNoChangeStreak`):** call guarded `kookr chain stop --reason "No qualifying code changes for ${noChangeStreak} consecutive runs"`.
- **WIP cap (`openAhcIssues >= wipCap`):** call guarded `kookr chain stop --reason "WIP cap reached (${openAhcIssues}/${wipCap} open AHC issues); re-run after backlog drains"` (skipping in `< 2 min` without `chain stop` would trip `healthy: false` → `runaway` after 3 iterations).

**Deferred-ideas loop closure & richer `defer` metadata.**

- Wire the already-defined `DeferredIdeaRecord` fields (`src/core/emission-budget.ts:233-242`) into `kookr emission defer` (`src/cli/kookr-emission.ts:1191-1223`) via optional flags:
  - `--open-backlog <N>`
  - `--allowed-budget <N>`
  - `--reason-code deferred_budget|declined_value_density|deferred_depth_cap` (new optional `reasonCode` field)
  - `--finding-key <key>` (new optional `findingKey` field for stable re-identification, avoiding reliance on the 500-char truncated `bodyPreview` at `src/core/emission-budget.ts:708`)
- In Phase 3, when `ALLOWED > 0`, read rows from `deferred-ideas/` that match **all** of:
  - `source === "architecture-health-check"` (since `deferredIdeasPath` is shared with `independent-merge-review`, `repository-idea-scout`, etc.),
  - `reasonCode !== "deferred_depth_cap"`,
  - newer than a 14-day TTL, and
  - absent from `state.reconsideredKeys` and not matching an existing open **or** closed issue via `kookr emission dedupe` / `gh issue list --state all` (or matching `findingKey`).
- If `kookr emission dedupe` fails for a row, skip resurfacing that row (never file blind). Record re-evaluated rows in `state.reconsideredKeys` so they are not retried on every run for 14 days. Surface eligible rows ahead of fresh low-value discoveries.

### Phase 3 — Multi-root coverage, dated reports & same-run batching

**Multi-root & exclusions.**

- Add string-only, comma-separated `srcRoots` and `excludeGlobs` playbook parameters (matching `interpolateParameters` in `src/core/playbook-parser.ts:138-155`, which accepts `Record<string, string>` only).
- **Deliberate default change:** change `srcRoot` default from `"src"` (`plugin/playbooks/architecture-health-check.md:5-8`) to `""` (empty = auto-detect). Without this change, `interpolateParameters` always populates `srcRoot: "src"` and the `auto-detect` branch is unreachable.
- Precedence: `srcRoots` > non-empty `srcRoot` > auto-detect across `src/`, `lib/`, `app/`, `sim/`, `viewer/`, `tools/`, and `packages/` (keeping only directories that exist).
- Default `excludeGlobs` skips generated/vendor/test trees (e.g., `node_modules/**`, `dist/**`, `build/**`, `*.test.*`, `__fixtures__/**`).
- Validate every root via `realpath` containment inside the resolved repo root (rejecting `..` traversal and symlinks escaping the repo).
- **Zero-root / zero-file guard:** if resolved roots contain zero scannable source files, emit a clear error/warning, skip FP001 ratio math (avoid division by zero), and do **not** advance `lastAuditedCommit`.

**Dated reports.** Stop clobbering `/tmp/arch-health-report.md`. Default `reportPath` to `${KOOKR_DIR}/playbook-state/architecture-health-check/<repo-slug>/runs/<YYYYMMDD-HHMM>.md` and prune older generated reports keeping the **last 10** runs (so neither `/tmp` nor state dirs grow unboundedly), while still honoring an explicit caller `reportPath`. Timestamp archiving in `plugin/playbooks/architecture-health-check.md:299` applies only when an explicit caller `reportPath` already exists (dated defaults never collide).

**Same-run finding batching (distinct from child-task bundling and cross-issue file dedupe).**

- Within a single AHC run, batch findings that share the same module or root cause into **one** issue. This is distinct from `#4621`/`#4623` multi-issue *child-task* bundling (which groups 4–8 separate issues into one delivery PR).
- Preserve `#4620` label homogeneity: **never** mix `changeShape: corrective` (`bug`) and `structural` (`{{issueLabel}}`) findings in the same batched issue.
- **Explicitly reject** hard-deduping new issues against any open issue that merely touches the same file path. On monoliths (5k–20k LOC), that rule suppresses real unrelated defects for weeks.

**2-line anti-churn implementation contract.** Append a two-line contract to every AHC-filed issue body:

> **Implementation contract:** Run the repository's lint/typecheck gate before finishing. Prefer deleting dead code or fixing the root cause over adding local `getattr` / `try` / fallback guards.

### Phase 4 — Lean language-agnostic agents & folded reductive checks

Keep exactly **4** AHC subagents (`architecture-smell-scanner`, `dependency-graph-analyzer`, `module-interface-auditor`, `architecture-drift-detector`). Today they total 556 lines (`151`, `125`, `141`, `139`); cap each at **≤150 lines**.

**Agent hygiene.**

- Rewrite rubrics to be pure and language-agnostic (remove TypeScript-only assumptions such as `dependency-graph-analyzer.md`'s "TypeScript import graph" description).
- Document cross-harness capability-tier mapping for the existing `sonnet` / `opus` `model:` aliases in `plugin/agents/*.md` (separate from `#4623`, which only added `--effort` routing in `parallel-issue-batch.md` and did not modify `plugin/agents/*.md`).
- Reference skills by logical name (`architecture-drift-signals`), not hardcoded `.claude/skills/architecture-drift-signals/SKILL.md` paths.

**Single stack appendix table.** Add **one** 25–40 line stack appendix table to `plugin/skills/architecture-drift-signals/SKILL.md` covering TS/JS, Python, C/CUDA, and Go/Rust with three columns: import extraction, cycle check, and lint/typecheck command. Drop the mandatory network-fetching `npx --yes madge --circular` command in favor of local/offline checks when available (reporting `unavailable` rather than downloading packages at audit time).

**Cross-harness fallback.** Add a 3-line fallback note to `architecture-health-check.md` explaining what to do when the active harness does not expose named plugin subagent types (e.g., Antigravity's built-in `research` subagent runs the same prompt rubric).

**Activate Phase 1D & fold 3 reductive checks.** `architecture-health-check.md` currently lists `architecture-drift-detector` in its `Context` block but omits it from Phase 1 (which has only 1A, 1B, and 1C). Add **Phase 1D — Drift & Reductive Health** invoking `architecture-drift-detector`, and fold three reductive checks across the existing 4 agents (no extra subagents):

1. **Dead surface:** dead exports, unused kwargs/ignored parameters, and unreferenced modules (`architecture-smell-scanner` / `module-interface-auditor`).
2. **Static-gate gaps (local pre-push or existing checks):** missing local lint/typecheck ratchets, broad `per-file-ignores`, or unchecked roots — never propose re-enabling disabled GitHub Actions (`CLAUDE.md`) (`dependency-graph-analyzer` / `architecture-drift-detector`).
3. **Doc-vs-code drift:** stale `In Progress` RFCs and `docs/system-models/` descriptions that diverge from current modules (`architecture-drift-detector`).

Reductive findings that remove features, alter defaults, or narrow support remain human-approval proposals in the report watch-list rather than auto-filed plain issues.

### Phase 5 — `review-followup` depth cap & batching

**Verify baseline labeling first.** Before treating label counts as ground truth, audit why only **3 / 57** follow-up issues in the `tactiswarm-jepa` sample carried the `review-followup` label (e.g., missing label creation permissions, manual filing bypassing the skill, or title-only tagging).

**Depth marker & cap (~15 lines in `plugin/skills/independent-merge-review/SKILL.md`).**

- Stamp every spawned follow-up issue with a single HTML marker:

  ```html
  <!-- kookr-review-followup: depth=<N> root=<PR_or_issue> -->
  ```

  Root PRs start at `depth = 0` (missing marker defaults to `0`). A first-generation follow-up issue gets `depth = 1`, and a follow-up spawned while reviewing a PR for a `depth = 1` issue gets `depth = 2`.
- **Multi-issue bundles (`#4621`/`#4623`):** compute `depth = max(allLinkedIssueDepths) + 1`, carrying the `root` of the deepest linked issue (earliest root on tie).
- **Same-PR round-2 updates (`plugin/skills/independent-merge-review/SKILL.md:652-655`):** when appending findings to an already-filed follow-up issue via `gh issue edit --body-file`, preserve the existing HTML marker verbatim and **do not** increment `depth`.
- Enforce `maxFollowupDepth = 2` (max 2 follow-up generations: root PR = `0`, first follow-up = `1`, second follow-up = `2`, auto-filing blocked when `newIssueDepth > 2`, i.e., `>= 3`):
  - **P0/P1 or regression introduced by the current PR:** **still BLOCKS in-PR.** Depth never suppresses a real blocker.
  - **Non-blocking or pre-existing defect when `newIssueDepth > 2`:** do not spawn another auto-dispatched child issue. Record it in the PR verdict comment and log it via `kookr emission defer --reason-code deferred_depth_cap` (`needs-triage` does not exist in `plugin/skills/github-labels/SKILL.md` today; registering that label would be a separate prerequisite before routing to an umbrella issue).
- Preserve all pinned contract strings asserted by `src/core/independent-merge-review-skill.test.ts:278-299` (single `gh issue create --repo`, quoted `<<'BODY'` heredoc, `review-followup` label creation, `Files:` prefix, `kookr emission defer`, and the `Follow-ups (defects, not filed: issue budget)` heading).

### Phase 6 (optional, tracked separately) — `agy-cli` equivalent-cost telemetry

Keep the `#4512` honest-zero invariant untouched: `HONEST_ZERO_BILLING_AGENTS` (`src/core/outcome-ledger.ts:56-59`, currently `'agy-cli'` and `'grok-build'`) and `totalKnownCostUsd` stay strictly separate so metered bills are never mixed with estimates.

**Correction on `agy-cli` billing.** `mapAgyUsageToTokenUsage()` (`src/adapters/agy-transcript-scanner.ts:148-167`) **does** populate `costUsd` when a model matches published pricing (e.g., Anthropic models routed via Antigravity), and records `costUsd: 0` otherwise — and currently omits `provider`. Because `agy-cli` is subscription-billed, **any** pricing-table match on `agy-cli` is a list-price estimate, **not** a metered bill: tag matched `agy-cli` rows as `costBasis: 'api_equivalent'` (never `'metered'`, preserving `#4512`) and unpriced rows as `costBasis: 'honest_zero'`. Note that `src/core/outcome-ledger.ts:235,339,454` currently sums every non-null `usage.costUsd` directly into `knownCostUsd` / `totalKnownCostUsd`; therefore RFC Phase 6 must keep `costUsd: 0` for `api_equivalent` rows (or exclude `costBasis === 'api_equivalent'` rows from `knownCostUsd` / `totalKnownCostUsd`) so `totalKnownCostUsd` strictly holds metered spend.

Update `mapAgyUsageToTokenUsage()` to populate `provider` matching the model's vendor per `src/shared/contracts/usage.ts:11`: `'google'` for Gemini / internal codenames, `'anthropic'` for Anthropic models routed via Antigravity.

Add purely additive optional fields across `TokenUsage`, `OutcomeLedgerTaskRow`, `OutcomeLedgerByAgentRow`, and `OutcomeLedgerSummary` (keeping `totalKnownCostUsd` strictly metered):

- `estimatedEquivalentCostUsd?: number`
- `costBasis?: 'metered' | 'api_equivalent' | 'honest_zero'`
- Widen `provider` from `'openai' | 'anthropic'` to `'openai' | 'anthropic' | 'google'` at all three sites:
  - `src/core/usage-types.ts:15`
  - `src/shared/contracts/usage.ts:14`
  - `src/core/schedule.ts:1823` (`normalizeLedgerTokenUsage` silently drops `'google'` if omitted)
  - Update the stale comment in `src/adapters/opencode-usage-scanner.ts:194` (`openai/anthropic only`).
- **Single pricing precedence:** check `lookupPricingWithEffortFallback` first; consult the separate `EQUIVALENT_API_PRICING` table (keyed on exact model ID) **only on miss** so no model is double-priced. If absent from both, omit `estimatedEquivalentCostUsd` rather than guessing Sonnet rates.

## Rejected alternatives & edge cases

| Alternative / edge case | Disposition | Reason |
|---|---|---|
| Per-root SHA/mtime maps in `state.json` | Rejected | Noisy across git worktrees and rebases; causes false invalidations without helping accuracy |
| Cross-issue file-path hard-dedupe | Rejected | Suppresses legitimate distinct bugs inside monoliths; use same-run batching instead |
| Silent early exit when short-circuiting in a chain | Rejected | Triggers `< 2 min` unhealthy classification (`playbook-chain.ts:44,198-202`) and burns `CHAIN_RUNAWAY_STREAK = 3`; call guarded `kookr chain stop` (`stopRequest` at `:227-229` precedes `unhealthyStreak` at `:239-240`) on both sustained `noChangeStreak >= maxNoChangeStreak` and WIP-cap skips |
| 5th and 6th dedicated AHC subagents | Rejected | Multiplies context/token overhead across every run; fold reductive checks into the existing 4 agents |
| `project-configs.json` regex DSL | Rejected | Over-engineered policy surface; a single 25–40 line appendix table covers TS/JS, Python, C/CUDA, Go/Rust |
| Populating `costUsd` directly for unpriced `agy-cli` models | Rejected | Violates `#4512` honest-zero contract and corrupts `totalKnownCostUsd` |
| Assuming `KOOKR_DATA_DIR` runtime env var | Rejected | Does not exist (`docs/reference/data-directory.md:8-9`); resolve `KOOKR_DIR` from `KOOKR_PORT` matching `resolveKookrDataDir` |
| Shallow clones, rebases, force-pushes, root-set change | Handled | `sorted(currentRoots) !== sorted(state.roots)` or failed `git merge-base --is-ancestor` → log warning, fail open to full scan |
| Dirty worktree | Handled | `git status --porcelain` non-empty → never short-circuit; run full scan |
| Path traversal / symlink escape in `srcRoots` | Handled | `realpath` containment check rejects `..` segments and symlinks resolving outside repo root |
| Zero roots or zero source files | Handled | Skip FP001 ratio math (no div-by-zero), emit warning, do not advance `lastAuditedCommit` |
| Upstream contract break on `kookr emission defer` | Handled | Existing `openBacklogCount`/`allowedBudget` wired plus optional `reasonCode`/`findingKey` |
| `depth > 2` hiding a real regression | Handled | P0/P1 and PR-introduced regressions always block in-PR regardless of depth |
| Same-PR round-2 follow-up edit inflating depth | Handled | `gh issue edit --body-file` preserves existing marker without incrementing `depth` |

## Rollout, rollback & measurable success criteria

**Rollout order.**
1. Phase 1 (already shipping separately).
2. RFC Phase 2 (`state.json` + chain-safe short-circuit + `<!-- kookr-ahc-finding -->` marker stamping + `defer` metadata & resurfacing; pre-marker open issues start counted as `0` until closed or replaced).
3. RFC Phase 3 (`srcRoots`/`excludeGlobs` + dated reports + same-run batching + 2-line contract).
4. RFC Phase 4 (lean ≤150-line agents + stack appendix + playbook Phase 1D + folded reductive checks).
5. RFC Phase 5 (`review-followup` label audit + depth marker & cap).
6. RFC Phase 6 (separate PR: additive `estimatedEquivalentCostUsd` & `provider: 'google'`).

**Plugin version bumping & contract tests.** Because `.kookr/delivery-gate.json` sets `"integrationBranch": "staging"`, `.hooks/pre-push:398-416` sets `TRAIN_BUMPS_PLUGIN_VERSION=1` and skips PR-level `plugin/.claude-plugin/plugin.json#version` bumps (the staging integration train bumps `plugin.json` once per promotion). Update and run `src/core/architecture-health-check-playbook.test.ts` (Phases 2–4) and `src/core/independent-merge-review-skill.test.ts` (Phase 5) alongside each PR.

**Rollback.** Every phase is additive and backwards-compatible:
- Revert the playbook/skill PR to restore previous behavior; existing callers passing only `srcRoot` keep working.
- Delete `${KOOKR_DIR}/playbook-state/architecture-health-check/<repo-slug>/state.json` to reset short-circuit state immediately without affecting `emission-audit.jsonl` or `deferred-ideas/`.
- Phase 6 fields are optional; older ledger consumers ignore them cleanly.

**Success criteria** (measured over a 2-wave / 14-day comparable audit window on `tactiswarm-jepa`):

- **Short-circuit cleanliness:** `0` spurious `chain.ended.reason === 'runaway'` endings when short-circuiting; unchanged/WIP-saturated iterations exit with `chain.ended.reason === 'stopped'` (when chained).
- **Multi-root coverage:** `viewer/`, `tools/`, and `sim/` scanned alongside `src/`, cutting the unscanned-code blind spot from `61.6%` to `< 5%` (excluding configured `excludeGlobs`).
- **Issue shape & volume:** AHC + `review-followup` share of newly filed issues drops from `85%` to `≤ 40%`; `0` spawned `review-followup` issues carry `depth > 2`.
- **Same-run consolidation:** `0` duplicate same-module/same-label issues filed within one run; overlapping modified files across consecutive waves drop from `36` to `≤ 12`.
- **Subagent execution:** Phases 1A–1D all record execution on both Claude and Antigravity harnesses (up from `0 / 42` named plugin subagents used).
- **Structural trend:** net monolith LOC delta `≤ 0` (down from `+4,706`) and god-module count `≤ 5` (halting `3 → 5` growth).
- **Cost visibility (if Phase 6 ships):** unpriced `agy-cli` rows remain `costUsd: 0` / `costBasis: 'honest_zero'`, pricing-matched `agy-cli` rows report `costBasis: 'api_equivalent'` (never `'metered'`), and `100%` of models present in `EQUIVALENT_API_PRICING` expose `estimatedEquivalentCostUsd`.

## Critic feedback incorporated

**Round 1** (fresh-context adversarial review `a5254472` on `8c58afcce`; 12 findings, all verified in code and resolved):

1. **`KOOKR_DATA_DIR` does not exist** — Replaced with `KOOKR_PORT`-derived `KOOKR_DIR` matching `resolveKookrDataDir(env)` (`src/cli/kookr-maintenance.ts:39-48`, `src/server/start.ts:149`, `docs/reference/data-directory.md:8-9`) in both Phase 1 summary and Phase 2.
2. **Phase 2 `state.json` & watermark safety** — Added `sorted(currentRoots) === sorted(state.roots)` requirement, default `wipCap = 5` / `minChangedFiles = 3`, `#4620`-aware `openAhcIssues` matching, explicit non-advance conditions (including `maxIssues: 0`), and dropped dead/unbounded `recentlyFiledPaths` and `findings` fields.
3. **`kookr chain stop` guards & field name** — Guarded unset `$KOOKR_TASK_ID` (exit 2, `src/cli/kookr-chain.ts:221-225`) and HTTP 409 (exit 4, `src/server/playbook-chain-service.ts:249-254`), cited `playbook-chain.ts:198-202,227-229,239-240`, and corrected `chain.endReason` → `chain.ended.reason` (`src/shared/contracts/playbook-chain.ts:48-59`).
4. **`deferred-ideas/` schema & line cite** — Fixed `kookr-emission.ts:1191-1223`; noted existing `DeferredIdeaRecord.openBacklogCount` / `allowedBudget` (`emission-budget.ts:233-242`) and 500-char `bodyPreview` truncation (`:708`); added optional `reasonCode` / `findingKey`, 14-day TTL, and `--state all` / `dedupe` exclusion.
5. **`review-followup` depth rules** — Defined `depth = 0` root / `1` first follow-up / `2` cap, `max(allLinkedIssueDepths) + 1` for bundles, preserve-without-increment on round-2 `gh issue edit --body-file` (`SKILL.md:652-655`), dropped nonexistent `needs-triage` assumption, and cited pinned tests (`independent-merge-review-skill.test.ts:278-299`).
6. **Phase 6 touchpoints & `agy-cli` pricing** — Fixed `outcome-ledger.ts:56-59`, added `src/shared/contracts/usage.ts:14`, `src/core/schedule.ts:1823`, and `opencode-usage-scanner.ts:194`, corrected `mapAgyUsageToTokenUsage()` (`agy-transcript-scanner.ts:148-167`) to derive `costBasis` per-row, and named all four target ledger structs.
7. **Policy & recent-PR alignment** — Renamed "CI static-gate gaps" to local static-gate gaps (never re-enable disabled GitHub Actions); cited `.hooks/pre-push:398-416` staging-train `plugin.json` bumping; separated AHC same-run finding batching from `#4621`/`#4623` child-task bundling while preserving `#4620` label homogeneity; corrected `#4623` scope (`--effort` only, not `plugin/agents/*.md`).
8. **Minor hardening & precision** — Added `realpath` containment, zero-file/zero-root guard, string-only comma-separated params (`playbook-parser.ts:138-155`) with precedence and default excludes, numeric windowed success criteria, contract tests in Rollout, explicit-only archiving note (`architecture-health-check.md:299`), and repo-external attribution for `tactiswarm-jepa` audit figures.

**Round 2** (`claude-review-lane.mjs` `BLOCK` on `99a363e0d`; 6 design fixes + 4 citation nits, all resolved):

1. **WIP cap provenance & chain stop scope** — Stamped `<!-- kookr-ahc-finding -->` in Phase 3 issue bodies, counted only marker-bearing open issues (dropped `label:bug` + `label:architecture` fallback), failed open on `gh` errors, and scoped permanent `kookr chain stop` strictly to `noChangeStreak >= maxNoChangeStreak` (default `2`) rather than transient WIP caps.
2. **Scoped `deferred-ideas/` resurfacing** — Filtered strictly to `source === "architecture-health-check"` and `reasonCode !== "deferred_depth_cap"`, skipped rows on `dedupe` failure, and added bounded `reconsideredKeys` (pruned past 14-day TTL) so checked rows are not re-evaluated every run.
3. **Reachable `srcRoots` auto-detect** — Explicitly changed `srcRoot` default from `"src"` (`architecture-health-check.md:5-8`) to `""` so `auto-detect` is reachable under `interpolateParameters`.
4. **Phase 6 `'api_equivalent'` & `provider` wiring** — Tagged pricing-matched subscription `agy-cli` rows as `costBasis: 'api_equivalent'` (never `'metered'`, preserving `#4512`) and specified populating `provider` in `mapAgyUsageToTokenUsage()`.
5. **Monolith-blind short-circuit & lean `state.json`** — Added `git diff --numstat` line threshold (`minChangedLines = 100` AND `minChangedFiles = 3`), defined `noChangeStreak` producer/consumer, and dropped unused `driftScore` from `state.json` v1.
6. **Depth clarity, report retention & citation nits** — Clarified `newIssueDepth > 2` (blocks generation 3), set dated report default under `${KOOKR_DIR}/playbook-state/architecture-health-check/<repo-slug>/runs/` keeping the last `10` reports, documented cross-harness alias mapping instead of "replace hardcoded provider model names", and fixed citations (`playbook-chain.ts:227-229,239-240`, `architecture-health-check.md:299`, `independent-merge-review-skill.test.ts:278-299`).

**Round 3** (`claude-review-lane.mjs` on `5172918f7`; 1 contradiction + 1 Phase 6 clarification + 2 wording nits, all resolved):

1. **WIP-cap `chain stop` consistency** — Ordered unchanged-code check (`noChangeStreak`) before WIP-cap check and had **both** sustained zero-change and WIP-cap short-circuits call guarded `kookr chain stop` (removing the dead escape clause and noting chains cannot sleep until backlog drains).
2. **Phase 6 self-consistency** — Cited `outcome-ledger.ts:235,339,454` to keep `api_equivalent` rows out of `knownCostUsd` / `totalKnownCostUsd`, set single pricing precedence (`lookupPricingWithEffortFallback` first, `EQUIVALENT_API_PRICING` only on miss), and specified vendor-based `provider` (`'google'` vs `'anthropic'` per `usage.ts:11`).
3. **Wording clarity** — Disambiguated "playbook Phase 3" vs "RFC Phase 2/3" and noted in Rollout that pre-marker open issues start at `0` until closed after `<!-- kookr-ahc-finding -->` ships in RFC Phase 2.
