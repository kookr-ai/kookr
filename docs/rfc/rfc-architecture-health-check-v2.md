# RFC: Architecture Health Check v2 — persistent state, multi-root coverage, reductive checks, and anti-slop bounds

**Status:** Draft
**Date:** 2026-12-27
**Tracking:** kookr-ai/kookr#4624

---

## Problem

`architecture-health-check.md` (AHC) is meant to detect structural decay and feed bounded, high-leverage improvements into the delivery queue. In practice, a full-day audit on `tactiswarm-jepa` showed that AHC acts as a stateless churn amplifier: it re-scans the same single directory, bypasses its own structural gates by filing micro-fixes, spawns recursive review-followup chains, and watches monoliths keep growing while burning ~110 minutes of wall time and over 100M cached tokens.

### Empirical evidence (2026-12-27 `tactiswarm-jepa` audit)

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
- Honoring `KOOKR_DATA_DIR` instead of hardcoding `$HOME/.kookr`.

**Correction on `kookr emission defer`.** Code inspection (`src/cli/kookr-emission.ts:1200-1223`) confirms the defer destination is **not** broken: it already writes both `emission-audit.jsonl` (with `refusalCode: 'deferred'`) and `deferred-ideas/` via `deferredIdeasPath()` and `buildDeferredIdeaRecord()`. What is actually missing is (a) CLI metadata flags (`openBacklogCount`, `allowedBudget`, refined `refusalCode`) and (b) reading `deferred-ideas/` back out — today the file is write-only. Phase 2 closes both gaps.

## Non-goals

- Adding a 5th or 6th AHC subagent (token blowup; fold checks into the existing 4 agents).
- Introducing a `project-configs.json` regex DSL or custom per-language analyzer plugins.
- Cross-issue file-path hard-dedupe (suppresses legitimate distinct bugs in monoliths).
- Mutating `costUsd` or `totalKnownCostUsd` for subscription agents (preserves the `#4512` honest-zero invariant).
- Changing `playbook-chain.ts` health thresholds globally just to hide fast AHC exits.

## Design (Phases 2–6, independently shippable)

Each phase ships in its own PR with backwards-compatible defaults and no hard dependency on later phases.

### Phase 2 — Minimal persistent state & chain-safe short-circuit

**State file.** Store one small JSON file per repo at:

```text
${KOOKR_DATA_DIR:-$HOME/.kookr}/playbook-state/architecture-health-check/<repo-slug>/state.json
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
  "driftScore": 0.0,
  "recentlyFiledPaths": ["src/foo.ts"],
  "findings": []
}
```

**Explicitly excluded: per-root SHA/mtime maps.** File mtimes and worktree-local hashes churn constantly across detached git worktrees and rebases, generating false cache misses and merge-unrelated diffs. A single `lastAuditedCommit` plus `roots` is sufficient.

**Short-circuit rule (with `--force` override).** Before running Phases 1–3, skip the audit when `!force` AND either:

1. `openAhcIssues >= wipCap` (do not emit more architecture work while prior AHC issues remain open), **or**
2. `git status --porcelain` is empty AND `git merge-base --is-ancestor <lastAuditedCommit> HEAD` succeeds AND the count of changed files in `git diff --name-only <lastAuditedCommit>..HEAD -- <srcRoots>` is `< minChangedFiles`.

**Fail-open on uncertain git history.** On shallow clones, force-pushes, rebases, or a missing `lastAuditedCommit` ancestor, emit a warning and run the full scan rather than silently skipping.

**Commit checkpoint.** Update `lastAuditedCommit` **only after** Phase 2 correlation and Phase 3 emission finish cleanly. A crashed or aborted run must never advance the watermark.

**Chain safety (`src/core/playbook-chain.ts:44,46,198-201`).** Today `CHAIN_MIN_HEALTHY_ITERATION_MS = 2 * 60_000` classifies any iteration ending in under 2 minutes as `healthy: false`, burning through `CHAIN_RUNAWAY_STREAK = 3` and terminating the chain as `runaway`. When AHC short-circuits inside a playbook chain, it **must** call:

```bash
kookr chain stop --reason "<short-circuit reason>"
```

so the chain closes cleanly with `reason: 'stopped'` (`src/cli/kookr-chain.ts`) instead of faulting as `runaway`.

**Deferred-ideas loop closure & richer `defer` metadata.**

- Extend `kookr emission defer` (`src/cli/kookr-emission.ts`) with optional flags:
  - `--open-backlog <N>`
  - `--allowed-budget <N>`
  - `--reason-code deferred_budget|declined_value_density|deferred_depth_cap`
- In Phase 3, when `ALLOWED > 0`, read eligible rows from `deferred-ideas/` (excluding rows already closed/filed) and surface them as candidates ahead of fresh low-value discoveries so `deferred-ideas/` is no longer write-only.

### Phase 3 — Multi-root coverage, dated reports & same-run batching

**Multi-root & exclusions.**

- Add backwards-compatible `srcRoots` (superseding single `srcRoot` when set) and `excludeGlobs`.
- When neither `srcRoots` nor `srcRoot` is explicitly supplied, perform lightweight top-level detection across `src/`, `lib/`, `app/`, `sim/`, `viewer/`, `tools/`, and `packages/` (keeping only directories that exist).
- Reject any root containing `..` path traversal or resolving outside the repo root.

**Dated reports.** Stop clobbering `/tmp/arch-health-report.md`. Default `reportPath` to a dated filename (e.g., `/tmp/arch-health-report-<repo-slug>-<YYYYMMDD-HHMM>.md` or under `${KOOKR_DATA_DIR:-$HOME/.kookr}/playbook-state/architecture-health-check/<repo-slug>/reports/`) while still honoring an explicit caller `reportPath`.

**Same-run batching (not cross-issue file dedupe).**

- Within a single AHC run, batch findings that share the same module or root cause into **one** issue (aligned with `#4623`'s 4–8 issue child bundles). This removes duplicate micro-issues without suppressing genuinely separate bugs.
- **Explicitly reject** hard-deduping new issues against any open issue that merely touches the same file path. On monoliths (5k–20k LOC), that rule suppresses real unrelated defects for weeks.

**2-line anti-churn implementation contract.** Append a two-line contract to every AHC-filed issue body:

> **Implementation contract:** Run the repository's lint/typecheck gate before finishing. Prefer deleting dead code or fixing the root cause over adding local `getattr` / `try` / fallback guards.

### Phase 4 — Lean language-agnostic agents & folded reductive checks

Keep exactly **4** AHC subagents (`architecture-smell-scanner`, `dependency-graph-analyzer`, `module-interface-auditor`, `architecture-drift-detector`). Today they total 556 lines (`151`, `125`, `141`, `139`); cap each at **≤150 lines**.

**Agent hygiene.**

- Rewrite rubrics to be pure and language-agnostic (remove TypeScript-only assumptions such as `dependency-graph-analyzer.md`'s "TypeScript import graph" description).
- Replace hardcoded provider model names with capability-tier `model:` hints compatible with `agy-cli` / `codex-cli` effort routing (`#4623`).
- Reference skills by logical name (`architecture-drift-signals`), not hardcoded `.claude/skills/architecture-drift-signals/SKILL.md` paths.

**Single stack appendix table.** Add **one** 25–40 line stack appendix table to `plugin/skills/architecture-drift-signals/SKILL.md` covering TS/JS, Python, C/CUDA, and Go/Rust with three columns: import extraction, cycle check, and lint/typecheck command. Drop the mandatory network-fetching `npx --yes madge --circular` command in favor of local/offline checks when available (reporting `unavailable` rather than downloading packages at audit time).

**Cross-harness fallback.** Add a 3-line fallback note to `architecture-health-check.md` explaining what to do when the active harness does not expose named plugin subagent types (e.g., Antigravity's built-in `research` subagent runs the same prompt rubric).

**Activate Phase 1D & fold 3 reductive checks.** `architecture-health-check.md` currently lists `architecture-drift-detector` in its `Context` block but omits it from Phase 1 (which has only 1A, 1B, and 1C). Add **Phase 1D — Drift & Reductive Health** invoking `architecture-drift-detector`, and fold three reductive checks across the existing 4 agents (no extra subagents):

1. **Dead surface:** dead exports, unused kwargs/ignored parameters, and unreferenced modules (`architecture-smell-scanner` / `module-interface-auditor`).
2. **CI static-gate gaps:** missing lint/typecheck ratchets, broad `per-file-ignores`, or unchecked roots (`dependency-graph-analyzer` / `architecture-drift-detector`).
3. **Doc-vs-code drift:** stale `In Progress` RFCs and `docs/system-models/` descriptions that diverge from current modules (`architecture-drift-detector`).

Reductive findings that remove features, alter defaults, or narrow support remain human-approval proposals in the report watch-list rather than auto-filed plain issues.

### Phase 5 — `review-followup` depth cap & batching

**Verify baseline labeling first.** Before treating label counts as ground truth, audit why only **3 / 57** follow-up issues in the `tactiswarm-jepa` sample carried the `review-followup` label (e.g., missing label creation permissions, manual filing bypassing the skill, or title-only tagging).

**Depth marker & cap (~15 lines in `plugin/skills/independent-merge-review/SKILL.md`).**

- Stamp every spawned follow-up issue with a single HTML marker:

  ```html
  <!-- kookr-review-followup: depth=<N> root=<PR_or_issue> -->
  ```

  When reviewing a PR that closes or references an issue carrying that marker, propagate `depth = N + 1` and preserve `root`. Missing markers default to `depth = 0`.
- Enforce `maxFollowupDepth = 2`:
  - **P0/P1 or regression introduced by the current PR:** **still BLOCKS in-PR.** Depth never suppresses a real blocker.
  - **Non-blocking or pre-existing defect at `depth > 2`:** do not spawn another auto-dispatched child issue. Record it in the verdict comment and (if worth tracking) link it to a single `needs-triage` umbrella issue instead. Log the deferral via `kookr emission defer --reason-code deferred_depth_cap`.

### Phase 6 (optional, tracked separately) — `agy-cli` equivalent-cost telemetry

Keep the `#4512` honest-zero invariant untouched: `costUsd: 0` and `HONEST_ZERO_BILLING_AGENTS` (`src/core/outcome-ledger.ts:53-59`, currently `'agy-cli'` and `'grok-build'`) stay exact so `totalKnownCostUsd` never mixes metered bills with estimates.

Add purely additive optional fields for reporting visibility:

- `estimatedEquivalentCostUsd?: number`
- `costBasis?: 'metered' | 'api_equivalent' | 'honest_zero'`
- Widen `provider` in `src/core/usage-types.ts:15` from `'openai' | 'anthropic'` to `'openai' | 'anthropic' | 'google'`.
- Compute `estimatedEquivalentCostUsd` from a separate `EQUIVALENT_API_PRICING` table keyed on exact model ID. If a model ID is absent from the table, omit `estimatedEquivalentCostUsd` rather than guessing Sonnet rates.

## Rejected alternatives & edge cases

| Alternative / edge case | Disposition | Reason |
|---|---|---|
| Per-root SHA/mtime maps in `state.json` | Rejected | Noisy across git worktrees and rebases; causes false invalidations without helping accuracy |
| Cross-issue file-path hard-dedupe | Rejected | Suppresses legitimate distinct bugs inside monoliths; use same-run batching instead |
| Silent early exit when short-circuiting in a chain | Rejected | Triggers `< 2 min` unhealthy classification (`playbook-chain.ts:44,198-201`) and burns `CHAIN_RUNAWAY_STREAK = 3`; must call `kookr chain stop` |
| 5th and 6th dedicated AHC subagents | Rejected | Multiplies context/token overhead across every run; fold reductive checks into the existing 4 agents |
| `project-configs.json` regex DSL | Rejected | Over-engineered policy surface; a single 25–40 line appendix table covers TS/JS, Python, C/CUDA, Go/Rust |
| Populating `costUsd` directly for `agy-cli` | Rejected | Violates `#4512` honest-zero contract and corrupts `totalKnownCostUsd` |
| Shallow clones, rebases, force-pushes | Handled | `git merge-base --is-ancestor` fails → log warning, fail open to full scan |
| Dirty worktree | Handled | `git status --porcelain` non-empty → never short-circuit; run full scan |
| Path traversal in `srcRoots` | Handled | Reject `..` segments or paths resolving outside repo root |
| `KOOKR_DATA_DIR` override | Handled | State, reports, and deferred queues all resolve via `${KOOKR_DATA_DIR:-$HOME/.kookr}` (aligned with Phase 1) |
| Upstream contract break on `kookr emission defer` | Handled | New `--open-backlog`, `--allowed-budget`, `--reason-code` flags are strictly optional |
| `depth > 2` hiding a real regression | Handled | P0/P1 and PR-introduced regressions always block in-PR regardless of depth |

## Rollout, rollback & measurable success criteria

**Rollout order.**
1. Phase 1 (already shipping separately).
2. Phase 2 (state file + chain-safe short-circuit + `defer` metadata & resurfacing).
3. Phase 3 (`srcRoots`/`excludeGlobs` + dated reports + same-run batching + 2-line contract).
4. Phase 4 (lean ≤150-line agents + stack appendix + Phase 1D + folded reductive checks).
5. Phase 5 (`review-followup` label audit + depth marker & cap).
6. Phase 6 (separate PR: additive `estimatedEquivalentCostUsd` & `provider: 'google'`).

**Rollback.** Every phase is additive and backwards-compatible:
- Revert the playbook/skill PR to restore previous behavior; existing callers passing only `srcRoot` keep working.
- Delete `.../playbook-state/architecture-health-check/<repo-slug>/state.json` to reset short-circuit state immediately without affecting `emission-audit.jsonl` or `deferred-ideas/`.
- Phase 6 fields are optional; older ledger consumers ignore them cleanly.

**Success criteria** (measured over the next comparable multi-wave cycle on `tactiswarm-jepa`):

- **Zero wasted unchanged/WIP-saturated iterations:** short-circuit triggers cleanly with `chain.endReason === 'stopped'` (0 spurious `runaway` endings).
- **Multi-root coverage:** `viewer/`, `tools/`, and `sim/` scanned alongside `src/` (blind spot drops from 61.6% to ~0% excluding `excludeGlobs`).
- **Issue shape & volume:** AHC + `review-followup` share of newly filed issues drops sharply from 85%; `review-followup` recursion never exceeds `depth = 2`.
- **Same-run consolidation:** duplicate same-module micro-issues eliminated; overlapping churn across consecutive waves drops well below 36 files.
- **Subagent execution:** all 4 phases (1A–1D) execute cleanly on both Claude and Antigravity harnesses (no silent 0/42 skip).
- **Structural trend:** monolith LOC growth and god-module count flatten or reverse rather than rising (+4,706 LOC, `3 → 5`).
- **Cost visibility (if Phase 6 ships):** `agy-cli` rows remain `costUsd: 0` / `costBasis: 'honest_zero'` while surfacing `estimatedEquivalentCostUsd` whenever pricing exists.

## Critic feedback incorporated

_Pending independent adversarial review pass._
