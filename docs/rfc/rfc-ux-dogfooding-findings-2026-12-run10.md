# RFC: UX Dogfooding Findings — December 2026, run 10

- **Status**: Complete (local — all 7 fix clusters A–G + RFC + playbook update committed across 8 clean worktrees; nothing pushed yet)
- **Author**: Antigravity (Gemini Helium), dogfooding session on the operator's live dashboard
- **Date**: 2026-12-30 (clock times are UTC)
- **Base**: `origin/main` @ `8da59fd6a` (also `origin/staging` and production on port 4800)
- **Focus**: none given — broad pass over freshly merged Round 2 UI/UX overhaul Waves 1–3 (`#4737`–`#4739`), Wave 1–3 overhaul (`#4726`–`#4728`), QuickLaunch cap/worktree (`#4733`), audit/breakers (`#4734`), and mark-not-complete hold (`#4717`), plus live API/CLI cross-checks and `#4589` reconciliation
- **Method**: Read-only Playwright walkthrough of `http://127.0.0.1:4800` at desktop (`1440×900`, `deviceScaleFactor: 2`) and mobile (`390×844`, `deviceScaleFactor: 2`) using headed Chromium under `xvfb-run` with audio muted/disabled; live API cross-checks (`/api/snapshot`, `/api/tasks`, `/api/tasks?view=compact`, `/api/projects`, `/api/projects/sidebar`, `/api/health`, `/api/schedules`, `/api/asks`, `/api/outcome-ledger`, `/api/cost-comparison`); CLI checks (`kookr status`, `kookr peek`); invalid-input launch test (`POST /api/tasks` with nonexistent `cwd`); and source root-cause reading in this worktree cut from `origin/main`. No autonomous task was launched into the operator's live fleet (23 projects have automation paused; all 56 schedules are paused).

## Summary

The Round 2 overhaul visually transformed the dashboard: zero console errors, zero failed network requests, zero horizontal overflow on desktop and mobile, crisp dark hierarchy, a 5-scope `Ctrl+K` command bus, and honest detector-quarantine cards. The main friction now sits in **data parity across the new views** (Insights shows a live red parity mismatch and divides Claude-only spend by all-agent completions, producing `$1.71` instead of `~$18.33`), **three sharp CSS/layout regressions** (a `194px`-wide cwd input in a `900px` Launch dialog, a right-clipped System popover, and `Ctrl+K` `: PRs` titles colliding with status badges), and **status/CLI omissions** (`kookr status` drops `completionHeld`, `session-health.ts` checks `browserStalled` before `waitingOnOwnWork`, the System page omits `quota_poller:backoff`, and `NEXT SCHEDULED` displays a paused schedule when all 56 are paused).

## Findings

### R10-F1. Insights displays a live red `Parity mismatch` (`pricedTaskCount` expected `203`, got `23`) — severity: high

**What the operator sees.** Opening **Insights** (`7d` window) displays a red banner:
`Parity mismatch (1 check failed) — pricedTaskCount expected 203, got 23 — Priced task counts differ (ledger 203 vs cost 23).`
Screenshot: `/tmp/kookr-ux-shots/route-insights.png`.

**Live API evidence.**
- `GET /api/outcome-ledger?window=7d`: `quality.costKnownTasks: 203`, `byAgent`: `agy-cli` `taskCount: 185, totalKnownCostUsd: 0, costCoverage: 0.973` (180 tasks), `claude-code` `taskCount: 32, totalKnownCostUsd: 311.65, costCoverage: 0.71875` (23 tasks).
- `GET /api/cost-comparison?window=7d`: `aggregate` contains only `claude-code` (`taskCount: 32, pricedTaskCount: 23, totalCostUsd: 311.65`, `coverage.excludedTaskCount: 9`).

**Root cause.** Three modules disagree on whether unpriced `agy-cli`/`grok-build` runs recording `costUsd: 0` are "priced":
1. `src/core/outcome-ledger.ts:56-59, 220-227, 421` defines `HONEST_ZERO_BILLING_AGENTS = new Set(['agy-cli', 'grok-build'])`, skips flagging them as `zero_cost`, and counts their `0` in `costKnownTasks` (`180 + 23 = 203`).
2. `src/core/cost-comparison-aggregator.ts` only aggregates `claude-code` and `codex-cli` (`23`).
3. `src/frontend/components/insights/insights-metrics.ts:488-499` compares `ledgerPricedCount` (`203`) directly against `comparisonPricedCount` (`23`) with no scoping to metered/priced-eligible agents.

**Suggested fix.** Align the parity check to compare priced task counts over the same metered agent set (or exclude `HONEST_ZERO_BILLING_AGENTS` from `ledgerPricedCount` when comparing against `cost-comparison`), and show a clear non-error breakdown (`23 metered priced · 180 unpriced AGY`).

### R10-F2. Insights `$ / COMPLETED (PRICED)` divides Claude-only spend by all-agent completions (`$1.71` vs `~$18.33`) — severity: high

**What the operator sees.** On **Insights** (`7d` window):
- `COMPLETED (7D)`: `91%` (`182 / 200 · verified 6 (3%)`)
- `PRICED SPEND (CLAUDE)`: `$311.65`
- `$ / COMPLETED (PRICED)`: **`$1.71`** with badge **`n=23`**

`$311.65 / 182 = $1.71`, which understates Claude's actual spend per completed Claude task (`$311.65 / 17 = $18.33`) by **>10×** (and per priced Claude task `$311.65 / 23 = $13.55` by **~8×**).

**Root cause.** `src/frontend/components/insights/insights-metrics.ts:752-754`:
```ts
const costPerCompleted = pricedSpendUsd !== null && pricedTaskCount > 0 && completedCount !== null && completedCount > 0
  ? `$${(pricedSpendUsd / completedCount).toFixed(2)}`
  : '\u2014';
```
When `costComparison` is present, `pricedSpendUsd` is Claude/Codex-only (`$311.65`) and the badge displays `n=${pricedTaskCount}` (`23`), yet the denominator `completedCount` is `ledger.summary.completedTaskCount` (`182`, which includes `165` completed unpriced `agy-cli` runs).

**Suggested fix.** Use the completed count from the same priced agent scope as `pricedSpendUsd` (from `ledger.byAgent` restricted to the agents covered by `pricedSpendUsd`), or clearly compute per-priced-task (`pricedSpendUsd / pricedTaskCount`) and update the label and badge so numerator, denominator, and `n=` always refer to the same cohort.

### R10-F3. Insights footnote shows live-store AGY count (`19`) instead of the selected 7d window count (`185`) — severity: medium

**What the operator sees.** Inside the `7d` window card `PRICED SPEND (CLAUDE)`:
`19 AGY runs marked Unpriced (≠ $0.00) · 9 excluded (incomplete pricing)`.
In the `7d` ledger (`GET /api/outcome-ledger?window=7d`), `agy-cli` has **`185`** tasks, not `19`.

**Root cause.** `src/frontend/components/insights/insights-metrics.ts:738-741` reads `unpricedAgents.agyUnpriced` (derived from the live store, which holds only recent tasks — 19 `agy-cli` rows in the UI) instead of `ledger.byAgent` for the active window (`24h`/`7d`/`30d`/`all`).

**Suggested fix.** Prefer the selected window's `ledger.byAgent` count for unpriced agents when `ledger` is loaded, falling back to live-store counts only when ledger data is absent.

### R10-F4. Launch dialog `Working directory` input is `194px` wide in a `900px` modal, clipping paths — severity: high

**What the operator sees.** In **Launch New Task** (`Manual` tab), the `Working directory` text field renders as a short stub showing `/home/jean/git/tactiswarm-jep` (missing the trailing `a` of `tactiswarm-jepa`), while `Task description` (`844px`), `Agent` (`850px`), and `Completion criteria` (`844px`) all span the full dialog width.
Screenshot: `/tmp/kookr-ux-shots/04-launch-dialog.png`. DOM measurement: `/tmp/kookr-ux-shots/launch-geom.json` (`INPUT` `w: 194`, `dlgW: 900`).

**Root cause.** `src/frontend/components/LaunchTaskDialog.tsx:793` wraps `<input id="launch-task-cwd">` inside `<div className="combo-input">`. In `src/frontend/styles.css:6464-6466`, `.combo-input` only sets `position: relative;` and has no `width: 100%` rule on `.combo-input > input`. Unlike inputs sitting directly under flex-column `.dialog label`, this input shrinks to the browser's default `size=20` width (`194px`).

**Suggested fix.** Add `.combo-input > input { width: 100%; box-sizing: border-box; }` (and check `QuickLaunch.tsx` / any other `.combo-input` caller so all benefit consistently).

### R10-F5. Topbar `Degraded` system popover clips its right edge — severity: high

**What the operator sees.** Clicking the `Degraded · sche...` pill in the topbar opens the vitals popover (`Machine comfortable`), but the entire right column of the popover is cut off: `Tightest: CP`, `≥165 tok/s  pe`, `≥19.9k tok/s  peak`, `23 /min  p`, `Pin to t`.
Screenshot: `/tmp/kookr-ux-shots/pop-system.png`.

**Root cause.** `src/frontend/styles/features-shell.css:979-993` (`@layer features`) narrowed `.system-popover` to `width: min(380px, calc(100vw - 24px))` (`354px` inner content box), while unlayered `src/frontend/components/FleetVitals.css:17-31` hardcoded `.vitals { width: 392px; }` — `38px` wider than the popover content box. `.ops-health-pills` (`src/frontend/styles.css:9837`) also lacked `flex-wrap: wrap;`.

**Suggested fix.** Ensure the popover has sufficient `min-width` / responsive `max-width: calc(100vw - 24px)` and no child overflows its box (allow wrapping or `flex-wrap`/`min-width: 0` cleanly).

### R10-F6. `Ctrl+K` `: PRs` list rows overlap `Merged`/`Open` status badges — severity: medium

**What the operator sees.** Opening `Ctrl+K` and typing `:` (`: PRs (14)`) renders long PR titles straight across the `Merged`/`Open` badge on the right side of the row with zero gap (`#158`+`Merged`, `8.77.0`+`Open`, `#1605`+`Merged`). The bottom visible row is also sliced mid-line behind `GLOBAL ROUTE CHORDS`.
Screenshot: `/tmp/kookr-ux-shots/ctrlk-prs.png`.

**Root cause.** Two legacy-to-features CSS leaks: (1) `src/frontend/styles/features-shell.css:1500-1506` overrode `.cmd-row-label` to `display: flex; flex-direction: column;` without resetting `align-items: baseline` from legacy `src/frontend/styles.css:17242`, allowing `.cmd-row-primary`/`.cmd-row-sub` to expand past `.cmd-row-label` onto `.cmd-row-meta`; (2) `features-shell.css:1346-1357` did not reset legacy `margin-top: 11vh` (`styles.css:17177`), crowding vertical height above `GLOBAL ROUTE CHORDS`.

### R10-F7. `kookr status` omits `completionHeld` from `Capacity:` breakdown (arithmetic mismatch) — severity: medium

**What the operator sees.**
`Capacity: active=2/10 free=8 freeGeneral=7  util=20% effective=10%  effectiveWorking=1 phantom=1  working=1 finishedAwaitingAck=0 hungSuspect=0 launching=0`
`1 + 0 + 0 + 0 = 1`, not `active=2`, and `phantom=1` has no explanation — even though `/api/health` explicitly reports `capacity.byClass.completionHeld: 1` (for task `74ff605d`, held after `#4717`).

**Root cause.** `bin/kookr-status.js:542-547` hardcodes `CAPACITY_BY_CLASS_KEYS = ['working', 'finishedAwaitingAck', 'hungSuspect', 'launching']` and omits `'completionHeld'`. Additionally, `bin/kookr-status.js:1289` (degraded fallback, left over from Run 9 review) prints `Cost: ${formatCost(ts.totalCost)}` without the unpriced-agent count, and `:1293` still labels all `21` tasks (including 19 finished) `Agents: 21`.

**Suggested fix.** Render `completionHeld` (when present, and optionally only if `> 0` or alongside the other keys while keeping JSON backward compatibility tested) and append unpriced count in degraded fallback when available.

### R10-F8. `classifySessionHealth` checks `browserStalled` before `waitingOnOwnWork` — severity: medium

**What the operator sees.** `kookr peek 74ff605d-f302-475f-aa16-f7363bbc01d3` returned:
`Run-state: POSSIBLY HUNG — session health is browser-bridge-stalled`
while the agent's last message just below read "`task-2575` (~2 min) is running...". One minute later the exact same command returned `WORKING — waiting on background work it started itself` (`waitingOn: "own-background-work"`), with `signals.hooks.ageMs: 167987` and `activeBackgroundTaskCount: 1`.

**Root cause.** `src/core/session-health.ts:168-189` checks `else if (browserStalled)` at line 168 *before* `else if (input.waitingOnOwnWork === true)` at line 181. A browser-bridge byte hiccup therefore masks an agent that Kookr knows is legitimately waiting on its own background job.

**Suggested fix.** Evaluate `input.waitingOnOwnWork === true` before `browserStalled` (keeping transport loss/recovery and `turnState === 'blocked'` higher priority), or attach `waitingOn: 'own-background-work'` / non-hung headline when the browser bridge (not the agent!) is what stalled. Add a regression test verifying `browserStalled: true` + `waitingOnOwnWork: true` does not report the agent as `POSSIBLY HUNG`.

### R10-F9. `System` page, topbar pill, and popover omit `quota_poller:backoff` from degradation reasons — severity: medium

**What the operator sees.** `/api/health` reports:
`"rollup": { "status": "degraded", "reasons": ["quota_poller:backoff", "schedules_paused_by_failure:8 (7 timeout-paused)"] }`
with `quotaPoller: { state: "backoff", lastError: "Rate limited (429). Next retry in 3600s", consecutiveFailures: 7 }`.
Yet the topbar pill says `Degraded · schedules paused`, the popover says `Needs a look: schedules paused`, and **System** (`route-system.png`) says `Active reasons: schedules paused` with zero mention of the quota poller 429 backoff.

**Root cause.** `src/frontend/components/SystemStatusDetails.tsx:175-200` (`useSystemAttentionReasons`) reads `prodSmokeTick`, `resourceWatchdog`, `capacityResidual`, `launchDependencies`, `pausedSchedules`, `timerHealth`, `taskNamer`, `unavailableAgents`, `resourceStatus`, and `currentVramLevel` — it never reads `quotaPoller` / `health.rollup.reasons`.

**Suggested fix.** Thread `quotaPoller` state (or `backoff`/`auth_failed`) into `systemAttentionReasons` so the System banner, `Active reasons` list, and topbar status tooltip accurately reflect all active degradation causes.

### R10-F10. `OverviewEmptyState` displays a paused schedule under `Next scheduled` — severity: medium

**What the operator sees.** With all 56 schedules paused (`enabled: 0`), the home overview shows:
`NEXT SCHEDULED` → `Codex CLI Daily Upstream Rebase   paused`.
Screenshot: `/tmp/kookr-ux-shots/01-home-desktop.png`.

**Root cause.** `src/frontend/schedule-format.ts:75-80`:
```ts
const fireable = schedules.filter(isFireableSchedule);
const pool = fireable.length > 0 ? fireable : schedules;
```
When zero schedules are fireable, it deliberately falls back to paused schedules and still renders them under the heading `Next scheduled`.

**Suggested fix.** Return `null` from `pickNextOverviewSchedule` when `fireable.length === 0` (so the `Next scheduled` block hides cleanly, or show a distinct muted "All 56 schedules paused" link to Schedules instead).

### R10-F11. `Inbox` opinion card renders `"Untitled task"` placeholder badge (and singular reconciliation test gap) — severity: low

**What the operator sees.** On **Inbox** (`route-inbox.png`):
- Subtitle reads `Reconciled: 1 blocking + 1 opinion wanted` (initially misread as missing `1` during visual scan — **verified in code** that `formatReconciliationLine` at `src/frontend/components/inbox/inbox-model.ts:384-390` always emits `${counts.opinionsWantedCount}` and `UnifiedInboxView.tsx:717-719` passes it verbatim; no existing test covered singular `opinionsWantedCount === 1`).
- Card 1 reads `Opinion · 89h left · Untitled task · Finished task asks: Fleet reflection, 27 Dec... · reconciled from ended-task opinion queue` — duplicating `Untitled task` as a placeholder badge.

**Root cause.** `OperatorAskView` (`src/shared/contracts/asks.ts:403-436`) carries no `projectId`/`cwd`, and `inbox-model.ts:524` did not consult `agentByTaskId` (`:413-417`) when `ask.taskName` was absent or a raw ID, while always assigning `projectLabel: taskLabel` (`:542`).

**Fix (implemented locally in Cluster D).** Consult `agentByTaskId` when `ask.taskName` is absent/raw; omit `projectLabel` (or use the matched agent's project label) instead of repeating `"Untitled task"` as a badge; add a unit test covering singular `"1 blocking + 1 opinion wanted"`.

### R10-F12. `Schedules` page duplicates the pause breakdown string verbatim — severity: low

**What the operator sees.** On **Schedules** (`route-schedules.png`, `Paused (56)` tab):
- Line 1: `46 user-paused + 7 timeout-paused + 1 failure-paused + 2 trigger-limit`
- Line 2: `7 timeout-paused of 56 paused (46 user-paused + 7 timeout-paused + 1 failure-paused + 2 trigger-limit)`

**Root cause.** `src/frontend/components/automation/SchedulesLifecycleView.tsx:889-891` renders `pausedBreakdown.label` as a badge, and line `944` immediately renders `` `${pausedBreakdown.summary} (${pausedBreakdown.label})` `` below it.

**Suggested fix.** Render only `pausedBreakdown.summary` in line `944` (or drop the redundant parenthetical when the badge above already displays `pausedBreakdown.label`).

### R10-F13. `System` page detector list renders raw lowercase `llm` — severity: low

**What the operator sees.** In **System** (`route-system.png`), detector rows read `Needs Input`, `Permission`, `Stale Agent`, `Merge Conflict`, `Hook Disconnected`, `Repeated Error`, followed by bare lowercase `llm`.

**Root cause.** `llm` is a circuit-breaker name (`src/server/bootstrap/create-core-stores.ts:133-140`: `'llm'`, `'github'`, `'hook-watcher'`, `'stt'`, `'tts'`), rendered directly beneath detector rows in `src/frontend/components/system/DetectorQuarantinePanel.tsx:233-270` using the same `.quarantine-row__name` styling with no label formatter and no `"Circuit Breakers"` section heading when expanded.

**Suggested fix.** Map `llm` (and verify other breaker IDs) to a human Title Case label (e.g., `Helper LLM`).

### R10-F14. Mobile `Task` tab badge shows `0`/`1` (`selectedAgent ? 1 : 0`) next to `WORKING (2)` — severity: low

**What the operator sees.** On mobile (`390×844`, `05-home-mobile.png`), two tabs read `Findings 0 | Task 0` directly above `TASKS 20 tasks · 0 findings` and `WORKING (2)`.

**Root cause.** `src/frontend/App.tsx:2661-2667` sets the `Task` tab badge to `{selectedAgent ? 1 : 0}`, which looks like a task count (`0` tasks!) when no task is selected.

**Suggested fix.** Omit the badge when no task is selected (or show the active task dot / count of active tasks instead of `0`).

### Phase 2 follow-up items — now implemented locally in Clusters E–G (`R10-F15..F23`)

- **R10-F15 (fixed in Cluster E, `614d1120e`) — Boot fetch deduplication & `recent-prompts` playbook filtering**:
  - `GET /api/anomaly-stats` 2× on boot was caused by `useAnomalyTelemetry` (`src/frontend/components/insights/detector-quarantine.ts:620-660`) putting `version` (bumped by `QUARANTINE_UPDATED_EVENT`) in the fetch `useEffect` deps; split into `quarantineVersion` so hydration re-evaluates locally with 1 fetch.
  - `GET /api/plugins` and `GET /api/settings` 2× on boot deduplicated via in-flight promise sharing (`src/frontend/api/plugins.ts`, `src/frontend/api/settings.ts`, `TopBar.tsx` issuing `getToolkitStatus()` concurrently with `getDeployStatus()`, mutation invalidation + test reset helpers).
  - `GET /api/tasks/recent-prompts` (145 KB; fires when opening Launch on `manual` tab, not on dashboard boot) excluded giant rendered playbook bodies (`playbookId`/`playbookSource` with `> _Kookr playbook context — ` or matching `prompt`) via `isRenderedPlaybookPrompt` in `src/core/recent-manual-prompts.ts`.
  - **Contract note**: bare `GET /api/tasks` and bare `GET /api/snapshot` were deliberately left unchanged because `task-routes.test.ts:305` and `get-snapshot.test.ts:482-506` explicitly pin full fidelity (the dashboard already fetches `GET /api/tasks?view=compact`).
- **R10-F16 (fixed in Cluster F, `8e103bc4a`) — Mobile `390×844` logo, project chips & pill dots**: replaced baked-text bitmap `<img src="/kookr-mark-32.png">` with crisp inline `KookrLogoMark` SVG; rendered readable pill chips (`.project-nav-name`, `max-width: 140px`) on mobile horizontal strip; removed redundant trailing `.system-attention-dot` while keeping `.health-dot-connected|disconnected`.
- **R10-F17 (fixed in Cluster F, `8e103bc4a`) — Desktop `1440×900` topbar pills & sidebar hygiene**: widened `.system-indicator` (`max-width: 236px`) and `.quota-pill` (`max-width: 280px`) — verified in headless Chromium (`topbarOverflow: false`, `sysTextClipped: false`, `quotaTextClipped: false`); disambiguated colliding `olympus-challenges` labels (`(local)` / `(<owner>)`); filtered inactive `/.kookr/playbook-state` rows in `filterTempLocalProjects` (REST + WS); moved `OrganizerButton` (`⋮`) inline beside `Projects` when `labelled && labelledLayoutWide`.
- **R10-F18 (fixed in Cluster G, `b44d16763`) — `outcome-ledger` `activeTaskCount` (`R8-F6` on `#4589`)**: excluded stale non-terminal historical snapshots absent from `liveTaskIds` (`isStaleHistoricalActive`) in `src/core/outcome-ledger.ts` (preserving `terminalTaskCount + activeTaskCount === taskCount` and direct callers omitting `liveTaskIds`).
- **R10-F19 (fixed in Cluster G, `b44d16763`) — `schedule:paused` counted as `blocking` in Inbox**: reclassified `schedule:paused` from `severity: 'warning'` to `severity: 'info'` (`"0 blocking + 1 opinion wanted + 1 info"`, preserving `totalCount` invariant) and added `infoCount` to `PrimaryRail` `ariaLabel`.
- **R10-F20 (fixed in Cluster F, `8e103bc4a`) — `QuotaPill` preview popover**: clicking the topbar `Quota` pill now opens a compact dialog popover (`<QuotaRows />`, 24h API spend, unpriced AGY count, and explicit `Open Insights` button; Escape & outside-click dismiss).
- **R10-F21 (fixed in Cluster F, `8e103bc4a`) — Playbooks tab hang/collapse & `?` chord**: added optional `error` on `playbooks` WS contract and `try/catch` in `playbook-handler.ts`, checked `send()` return value in `LaunchTaskDialog.tsx`, added `min-height: 220px` to `.playbook-empty` (verified `220px` in Chromium), and allowed `toggle_shortcuts_help` (`?`) to match `{ key: '/', code: 'Slash', shiftKey: true }`.
- **R10-F22 (fixed in Cluster G, `b44d16763`) — Open `#4589` backend/copy items**:
  - `src/core/monitor.ts`: enforced `hold.capExpiresAt > now` in `getOsJobHold`, `isEvidencedWaitSuppressed`, and `buildAgentState`.
  - `src/shared/contracts/cost-comparison.ts` + `src/core/cost-comparison-aggregator.ts`: widened `medianDurationMs` / `p95DurationMs` / `maxDurationMs` to `number | null` with `null` defaults when `_durations` is empty.
  - `src/server/open-artifacts-service.ts` + `src/shared/contracts/open-artifacts.ts` + `OpenArtifactsWizardDialog.tsx`: emitted Claude update commands when outdated; widened `status` to `'ok' | 'warn' | 'blocked'`; returned `'warn'` for still-outdated and unverifiable post-action states with amber feedback styling.
  - `src/core/lucy-operator/turn.ts`, `prompt.ts`, `src/server/lucy-live/create-lucy-live.ts`: changed `"Monthly Lucy budget reached"` to `"30-day Lucy budget reached"` and added `LUCY_ECO_CAP_SENTENCES` so eco-mode caps blame reduced budget rather than the question.
  - `src/core/lucy-operator/diagnostics.ts`: removed dead `isLucyProactiveLlmPaused` export (zero production callers; `proactivePaused` on snapshot retained).
- **R10-F23 (updated in this RFC branch) — Playbook drift & worktree install gotcha**: updated `.kookr/playbooks/ux-dogfood-loop.md` to advise `--ignore-scripts` on parallel `pnpm install` (followed by `pnpm build:dtach && pnpm fix:native-perms`) and running `css-ratchet.test.ts` + `design-tokens.test.ts` whenever any `.css` file is touched. (Runtime-only notes on `#4589`: `hookIngestion` p95 `2091ms`, `staleProcesses.dtach: 2`, and `~/git/kookr` parked checkout remain environment observations.)

## Things that worked well

- Zero console errors, zero failed HTTP requests, and `0px` horizontal overflow on both `1440×900` desktop and `390×844` mobile.
- `POST /api/tasks` with a nonexistent `cwd` returns crisp HTTP `400` with `code: "invalid_cwd"` and a cause-first message (`"Working directory does not exist: ..."`), launching nothing.
- `Ctrl+K` 5-scope command bus (`@ Repos (68)`, `# Tasks (20)`, `: PRs (14)`, `/ Playbooks`, `> Verbs (23)`) with quick-peek pane and global route chords looks sharp and responsive.
- `Schedules` exact partition math (`0 + 56 + 0 = 56`), `Simulation mode — no live runs` toggle, and `Runtime Circuit Breaker` timeline are clear and trustworthy.
- `System` / `Insights` `Noisy Detector Quarantine` caught `API Error · 74.5% fire rate (1,522 / 2,044 checks)` and cleanly shadowed it with TTL + `Restore` + `Inspect trace`.
- Task `74ff605d` cleanly displays `waiting on its own job` in the task list row (when not briefly flipped by `browser-bridge-stalled`, see R10-F8), and `Resume Agent Team Evolution Work` displays `Delivered then hung`.
- `Launch` dialog proactively warns `"This working directory already has 1 live agent"` with `Open existing` / `Launch anyway`, and offers `Copy kookr spawn`.
- `kookr status` surfaces `Integration train: running branch=staging lastCycle=idle`, `Readiness: ready (7 checks)`, and `Lesson yield: rate=0.94`.

## Priority order & shippable clusters

1. **Cluster A — Insights & Outcome-Ledger Cost Parity (`R10-F1`, `R10-F2`, `R10-F3`)** — *high, non-UI data-correctness core + minimal UI label alignment*. Eliminates the live red parity mismatch banner, fixes the >10× `$ / COMPLETED` distortion (`$1.71` → true cohort ratio), and fixes the `19` vs `185` AGY window mismatch.
2. **Cluster B — Launch CWD Width, System Popover Clip & `Ctrl+K` PR Row Overlap (`R10-F4`, `R10-F5`, `R10-F6`)** — *high/medium CSS/layout regressions* (local commits only — hold push for UI proposal approval per operator rule).
3. **Cluster C — Status/CLI/Health Rollup Truthfulness (`R10-F7`, `R10-F8`, `R10-F9`, `R10-F10`)** — *medium, mostly non-UI backend/CLI*. Fixes `kookr status` `completionHeld` omission + degraded unpriced count, `session-health.ts` `waitingOnOwnWork` vs `browserStalled` ordering, `quota_poller:backoff` in `useSystemAttentionReasons`, and `pickNextOverviewSchedule` returning `null` when nothing is fireable.
4. **Cluster D — Inbox, Schedules, System & Mobile Copy Polish (`R10-F11`, `R10-F12`, `R10-F13`, `R10-F14`)** — *low UI polish* (local commits only — hold push for UI proposal approval).

## Session log

- 17:10 — Setup. Production (`kookr-prod`), `origin/main`, and `origin/staging` all at `8da59fd6a` (`#4739`). Integration train running and idle (`pid 3444635`). Readiness `ready (7 checks)`, rollup `degraded` (`quota_poller:backoff`, `schedules_paused_by_failure:8 (7 timeout-paused)`).
- 17:10 — Hygiene note: initial setup command ran `env | grep '^KOOKR_'` before reading `origin/main`'s playbook (which forbids env dumps; the stale checkout copy lacked that rule). Subsequent commands list names only; zero values recorded in any artifact.
- 17:11 — Checked prior `rfc/ux-dogfooding-202612*` branches, answered `kookr ask` questions, and `#4589` run 9 rollup. Created worktree `../kookr-dogfood-202612-run10` (`rfc/ux-dogfooding-202612-run10`).
- 17:11 — Live API cross-checks across `/api/snapshot`, `/api/tasks`, `/api/projects`, `/api/health`, `/api/schedules`, `/api/outcome-ledger`, `/api/cost-comparison`. Verified `POST /api/tasks` invalid cwd returns HTTP 400 `invalid_cwd`. Caught `kookr peek 74ff605d` flickering to `browser-bridge-stalled` (`R10-F8`), `completionHeld` omission in `kookr status` (`R10-F7`), and payload triplication (`R10-F15`).
- 17:12–17:15 — Read-only headed Playwright tour under `xvfb-run` (desktop `1440×900` + mobile `390×844`) across Home, `Ctrl+K` (+ `: PRs`), Launch (`Manual` + `Playbooks`), Inbox, Schedules, Insights, System, Settings, and topbar popovers. Captured screenshots to `/tmp/kookr-ux-shots/`, confirmed zero console errors / failed requests / horizontal overflow, and deleted all temporary probe scripts.
- 17:15–17:16 — Root-caused `R10-F1`–`R10-F14` against `origin/main` source. Confirmed red `Parity mismatch` (`203` vs `23`), `$1.71` cohort bug, `194px` cwd input, clipped System popover, `Ctrl+K` PR badge overlap, `quota_poller:backoff` omission, paused `NEXT SCHEDULED`, duplicate Schedules breakdown, and lowercase `llm` label.
- 17:17 — Committed RFC locally in `../kookr-dogfood-202612-run10`; proceeding to Phase 4 (parallel Explore mapping, fresh worktree per cluster, parallel local implementation subagents — no push/PR without explicit go-ahead).
- 17:18–17:22 — Mapped all four clusters in parallel, created four isolated worktrees from `origin/main` (`8da59fd6a`), implemented all four clusters in parallel, and committed each locally (nothing pushed, no PRs opened):
  - **Cluster A (`R10-F1..F3`)**: `../kookr-r10-f1-insights-parity` (`fix/r10-insights-cost-parity`, `7b3ca819a`) — 4 files / 97 tests + `pnpm typecheck` green.
  - **Cluster B (`R10-F4..F6`)**: `../kookr-r10-f4-layout-clips` (`fix/r10-cwd-popover-ctrlk-layout`, `3ccd55aa9`) — 7 files / 151 tests (incl. `design-tokens`, `css-ratchet`) + `pnpm typecheck` + headless Chromium geometry check green.
  - **Cluster C (`R10-F7..F10`)**: `../kookr-r10-f7-status-health` (`fix/r10-status-health-rollups`, `364b82bd0`) — 8 files / 587 tests + `pnpm typecheck` green.
  - **Cluster D (`R10-F11..F14`)**: `../kookr-r10-f11-copy-polish` (`fix/r10-inbox-schedules-copy-polish`, `89b254cbd`) — final review caught an off-scale `font-size: 11px` in `features-wave3-insights.css` via `css-ratchet.test.ts`; fixed to `12px`, amended commit, and verified `css-ratchet.test.ts` (2/2) + `design-tokens.test.ts` (65/65) + 5 component suites (41/41) + `pnpm typecheck` green.
- 17:23 — Note for playbook: parallel `pnpm install` across fresh worktrees raced in `.prepare` (`git config core.hooksPath .hooks` hitting the shared `.git/config` lock); running `pnpm install --ignore-scripts` or retrying `pnpm build:dtach && pnpm fix:native-perms` after the first install avoids the race.
- 17:23 — Status: all 5 branches committed locally, zero branches pushed, awaiting user go-ahead on which branches to push/PR (note UI-proposal rule applies to UI clusters B and D, plus UI portions of A/C).
- 17:45–17:53 — User requested "fix all" / "do all recommanded improvements you suggested". Mapped and implemented remaining items in three fresh worktrees cut from `origin/main` (`8da59fd6a`), using `pnpm install --ignore-scripts` + `pnpm build:dtach && pnpm fix:native-perms` (zero `.git/config.lock` collisions):
  - **Cluster E (`R10-F15`)**: `../kookr-r10-f15-payload-boot` (`fix/r10-payload-diet-boot-fetches`, `614d1120e`) — 14 files / 397 tests + `pnpm typecheck` green.
  - **Cluster F (`R10-F16, F17, F20, F21`)**: `../kookr-r10-f16-shell-mobile-polish` (`fix/r10-mobile-topbar-sidebar-ux`, `8e103bc4a`) — 15 files / 312 tests (incl. `css-ratchet`, `design-tokens`, `App.styles`) + `pnpm typecheck` + Chromium `1440×900` check (`topbarOverflow: false`, `sysTextClipped: false`, `quotaTextClipped: false`, `playbookEmptyH: 220`) green.
  - **Cluster G (`R10-F18, F19, F22`)**: `../kookr-r10-f18-ledger-inbox-4589` (`fix/r10-ledger-active-inbox-4589`, `b44d16763`) — 18 files / 566 tests (incl. `design-tokens`, `css-ratchet`) + `pnpm typecheck` green.
  - **Playbook (`R10-F23`)**: updated `.kookr/playbooks/ux-dogfood-loop.md` in this RFC worktree.
  - **3-way `git merge-tree` check across all 7 fix branches**: `D+F`, `E+F`, `C+F`, `B+F`, `B+G`, `F+G` all merge cleanly; only `D+G` has a trivial append conflict in `src/frontend/components/inbox/inbox-model.test.ts` (two adjacent new tests at EOF).
  - Status: 8 clean local branches ready for push/PR confirmation. Nothing pushed yet.
