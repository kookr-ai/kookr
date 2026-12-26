# RFC: UX Dogfooding Findings — December 2026, run 6

- **Status**: Draft (living document, updated after every finding)
- **Author**: Gemini Helium (dogfooding session on the operator's live dashboard)
- **Date**: 2026-12-26 (clock times are UTC unless noted)
- **Base**: production runs `origin/main` @ `fdc181ccd` (same as `origin/staging`). All code references are to `origin/main` @ `fdc181ccd`.
- **Focus**: none given (broad API + live dashboard UI pass, unhappy-path validation, and mature-rerun reconciliation against run 5 and issue #4589).
- **Method**: Read-only inspection of `http://localhost:4800` API endpoints (`/api/snapshot`, `/api/projects`, `/api/projects/sidebar`, `/api/tasks`, `/api/tasks/:id`, `/api/health`, `/api/asks`, `/api/settings`, `/api/schedules`), `kookr ops digest`, Playwright DOM/geometry inspection via headless Chrome (CDP screenshot timed out on WSL compositor; DOM text and bounding boxes captured cleanly), and deliberate bad-input probes against `POST /api/tasks` (rejected HTTP 400 before spawning). No dogfood tasks were launched into `kookr-prod` or any repo (following mature-rerun guidance to avoid seeding junk `local/*` rows).

## Summary

The dashboard itself is clean on boot (zero console errors, zero page errors, zero failed network requests), and run 5's fixes (#4591, #4592) plus #4587/#4588 are live in production. Six concrete friction items remain — led by **silent cost under-reporting for subscription/zero-cost agents**, an **API-vs-sidebar project count contradiction** caused by WebSocket skipping temp-path filtering, **two server-only tokens still leaking into spawned agent envs** (approved for stripping on #4589), and **run 6 itself receiving a stale playbook copy** from a parked checkout (approved for comparison/warning on #4589).

## Findings

### R6-F1. Fleet and project spend silently omit zero-cost token-consuming `agy-cli` tasks (data trust) — severity: high

**What the operator sees.** The Overview home page displays `Claude 5 · AGY 19 · $18.02 live spend` with hover tooltip `"Total cost across running, waiting, and completed agents"`. Opening `jeanibarz/tactiswarm-jepa` displays `Spend $3.06` with no `~` or `(partial)` marker. Both read as complete totals even though **19 of the 24 live tasks (79%)** ran on `agy-cli` and consumed millions of tokens at `costUsd: 0`.

**Evidence (live, 2026-12-26 19:45–19:49 UTC).**
- `/api/tasks` token totals by project:
  - `github.com/jeanibarz/knowledge-base-mcp-server`: 7 `agy-cli` tasks, **4.52M input / 505k output / 106.79M cache-read**, `costUsd: 0` (`projects.costUsd: undefined`).
  - `github.com/kookr-ai/kookr`: 4 `agy-cli` tasks, **2.00M input / 243k output / 52.85M cache-read**, `costUsd: 0` (`projects.costUsd: undefined`).
  - `github.com/jeanibarz/tactiswarm-jepa`: 1 `claude-code` (`$2.86`, rising to `$3.06` during session) + 3 `agy-cli` tasks (**1.76M input / 343k output / 56.63M cache-read** combined), `costPartial: undefined`.
  - `github.com/jeanibarz/minicpm5-15b-speed`: 3 `claude-code` (`$7.23`) + 4 `agy-cli` tasks, `costPartial: undefined`.
  - `github.com/jeanibarz/agent-team-evolution`: 1 `agy-cli` task, **314k input / 24k output / 3.94M cache-read**, `costUsd: 0`.
- Overview DOM (`[data-testid="overview-runtime-mix"]`, `[data-testid="overview-fleet-cost"]`):
  - Text: `"Claude 5 · AGY 19 · $18.02 live spend"`
  - `title`: `"Total cost across running, waiting, and completed agents"`
- Project drawer DOM (`jeanibarz/tactiswarm-jepa`):
  - `"Spend\n$3.06"` (no `~`, no `(partial)`).

**Root cause.**
- `src/adapters/agy-transcript-scanner.ts:148-164` intentionally records `costUsd: 0` for unpriced Antigravity models (matching Grok Build's "honest-zero subscription" convention; see `#4512` and `src/core/outcome-ledger.test.ts:119`). Do **not** invent fake dollar prices or break `#4512`.
- `src/core/project-summary.ts:389-392`: `unpricedAgentCount` checks only `typeof a.tokenUsage.costUsd !== 'number' || !Number.isFinite(a.tokenUsage.costUsd)`. Because `0` is a finite number, `agy-cli` tasks with millions of tokens never increment it, so `costPartial` is never set.
- `src/frontend/components/OverviewEmptyState.tsx:263-267`: `fleetCostUsd` sums `agent.tokenUsage?.costUsd ?? 0` with no count of subscription/unpriced agents and labels the sum `"Total cost across running, waiting, and completed agents"`.
- `src/frontend/components/ProjectDetailDrawer.tsx:119-121, 351-358`: does not read or render `project.costPartial` at all (unlike `src/frontend/components/ProjectSidebar.tsx:184-186`, which already formats `~${formatCost(...)} (partial)`).

**Suggested fix (UI + contract decision — do not auto-ship UI without proposal approval).**
Keep `costUsd: 0` for subscription agents per `#4512`, and surface metered-vs-unpriced/subscription counts honestly:
1. In `ProjectDetailDrawer.tsx`, honor `project.costPartial` (matching `ProjectSidebar.tsx`).
2. In `OverviewEmptyState.tsx`, update the fleet cost label/tooltip when some live agents are subscription/unpriced zero-cost (e.g. `"$18.02 metered spend · excludes 19 subscription/unpriced"` or tooltip naming the breakdown).
3. Decide whether `ProjectSummary` should expose a separate `subscriptionAgentCount` / `unpricedAgentCount` (rather than conflating missing-price with honest-zero).

### R6-F2. Live sidebar shows 3 `/tmp` junk projects hidden from `GET /api/projects`, plus playbook-state dirs and `localPath` duplicates (API/UI contradiction) — severity: medium

**What the operator sees.** `GET /api/projects` returns **68** projects, while the dashboard sidebar renders **`All 69 projects`**. Three `/tmp` test-residue rows appear in the live sidebar (`local/tmp`, `local/claude-1000`, `local/ralph-verify-claude`) even though `GET /api/projects` filters them out.

**Evidence (live, 2026-12-26 19:45–19:49 UTC).**
- Diff between `GET /api/projects` (68) and sidebar `[data-testid^="project-icon-"]` (69 excluding `all`):
  - **In UI but NOT API**: `local/ralph-verify-claude`, `local/tmp`, `local/claude-1000`.
  - **In API but NOT UI**: `local/encheres-vo`, `local/lucy` (both listed in `GET /api/projects/sidebar` `hidden` array — intentional user config, not a bug).
- Additional list hygiene issues visible in **both** API and sidebar:
  - Internal Kookr playbook-state directories registered as first-class projects with `automationEnabled: true`:
    - `local/fb07f59f-e6e3-4222-843a-36589a15531f` → `/home/jean/.kookr/playbook-state/parallel-issue-batch/kookr-ai-kookr/fb07f59f-e6e3-4222-843a-36589a15531f`
    - `local/lucy-linkedin` → `/home/jean/.kookr/playbook-state/lucy-linkedin`
  - Four `localPath` duplicate pairs registered as separate rows: `tactiswarm-jepa`, `encheres-vo`, `lucy`, `olympus-challenges`. Both `tactiswarm-jepa` and `olympus-challenges` appear twice in the live sidebar (`jeanibarz/tactiswarm-jepa` + `Ttactiswarm-jepa`, `jeanibarz/olympus-challenges` + `olympus-challenges`). Automation pause syncs across `localPath` siblings (`project-config-store.ts:268`).
  - Subdirectory registered separately: `local/dashboard-design` (`/home/jean/git/oma-fleet/dashboard-design`) alongside `local/oma-fleet` (`/home/jean/git/oma-fleet`).

**Root cause.**
- `src/server/routes/project-routes.ts:20` wraps `getProjectSummaries(...)` in `filterDeadLocalProjects(...)`, which drops `local/*` projects whose `localPath` is blank, under `os.tmpdir()`/`/tmp`, or fails `fs.access()` (lines 253–274).
- WebSocket emitters bypass `filterDeadLocalProjects(...)` entirely and call `getProjectSummaries(...)` directly:
  - `src/server/bootstrap/create-realtime-services.ts:382`
  - `src/server/ws-connection-handler.ts:376`
  - `src/server/ws-connection-handler.ts:485`

**Fix (implemented in this run, unpushed).** Branch `fix/filter-temp-projects-ws` (`2c5f6ae2e`) extracts synchronous `filterTempLocalProjects` in `src/server/routes/project-routes.ts` and applies it to all three WebSocket `projectSummaries` emission sites (`create-realtime-services.ts`, `ws-connection-handler.ts`), keeping `hasActiveTask` protection (67/67 tests + `pnpm typecheck` green). Separately, consider excluding `~/.kookr/playbook-state/**` from project discovery (deferred as a policy/identity choice).

### R6-F3. `KOOKR_RELAY_ADMIN_TOKEN` and `KOOKR_HERMES_OBSERVER_TOKEN` still leak into spawned agent environments (security, D4-F1 remainder — approved on #4589) — severity: medium

**What the operator sees.** Every spawned agent receives `KOOKR_RELAY_ADMIN_TOKEN` and `KOOKR_HERMES_OBSERVER_TOKEN` in its inherited process environment. The operator explicitly approved stripping both in issue #4589 comment `8095794616` (2026-12-26).

**Evidence (live, 2026-12-26).**
- Checking key names only (`env | cut -d= -f1 | grep -iE 'DISCORD|TELEGRAM|RELAY|HERMES|KOOKR_.*TOKEN|KOOKR_.*SECRET'`) inside this Kookr-spawned task returns:
  - `KOOKR_HERMES_OBSERVER_TOKEN` (present)
  - `KOOKR_RELAY_ADMIN_TOKEN` (present)
  - `KOOKR_DISCORD_WEBHOOK_URL` (**absent** — #4587 confirmed working)
  - `KOOKR_TELEGRAM_BOT_TOKEN` (**absent** — #4587 confirmed working)
- Code search confirms `src/cli/kookr.test.ts:319` is the only CLI reference (`kookr push test`), and `composeSessionSpawnEnv` merges explicit `specEnv` after stripping, so deliberate callers still win.

**Root cause.** `src/adapters/session-spawn-env.ts:67-70` (`SERVER_ONLY_CREDENTIAL_ENV_VARS`) lists only `KOOKR_DISCORD_WEBHOOK_URL` and `KOOKR_TELEGRAM_BOT_TOKEN`.

**Fix (implemented in this run, unpushed).** Branch `fix/strip-relay-observer-tokens` (`9ade7a89a`) adds `KOOKR_RELAY_ADMIN_TOKEN` and `KOOKR_HERMES_OBSERVER_TOKEN` to `SERVER_ONLY_CREDENTIAL_ENV_VARS` with regression tests in `src/adapters/session-spawn-env.test.ts` (19/19 tests + `pnpm typecheck` green).

### R6-F4. This run itself executed a stale playbook copy from a parked checkout (D-F4 — approved on #4589) — severity: medium

**What the operator sees.** Tasks launched from `/home/jean/git/kookr` (currently on branch `feat-issue-2765-task-archive`, 1,025+ commits behind `origin/main`) silently run that old branch's `.kookr/playbooks/ux-dogfood-loop.md` instead of `origin/main`.

**Evidence (live, 2026-12-26).**
- The prompt handed to this task contained:
  - The obsolete `"Ask before push/PR"` rule (removed in #4156 on 2026-11-18).
  - Missing Phase 1 steps 4–5 (check prior unpushed branches, check integration train status).
  - Raw/blank template fragments (`focusing on ****`, `only in:  (default: the three private projects)`, `If **true** is not 'true'`).
- Issue #4589 comment `8095794616` approved comparing the playbook hash against the default branch at launch and warning when they differ.

**Root cause.** Playbook loading reads the working-tree file at `<cwd>/.kookr/playbooks/<id>` without comparing against `origin/main` (or the repo's default branch).

**Suggested fix.** Defer implementation to its own focused PR (depends on exact `preparePlaybookLaunch` contract): hash/compare against `git show <defaultBranch>:<relpath>` at launch and surface a warning banner/preamble note when the checkout copy diverges from the default branch.

### R6-F5. Zero-drain issue limit help text is squeezed into `68px × 162px` in Project Detail Drawer (D3-F4 — approved on #4589) — severity: low

**What the operator sees.** Opening a project's Settings in the Project Detail Drawer renders the Zero-drain issue limit description as a tall, unreadable 1–2 word-wide column to the right of the input box.

**Evidence (live DOM geometry, `jeanibarz/tactiswarm-jepa`, 1440×900).**
- `span.project-drawer-setting-hint`: `"Issues allowed when the repository closed none in the drain window. Leave blank to inherit -1 (unlimited)."`
- Bounding box: **`w: 68px, h: 162px`**.

**Root cause.**
- `src/frontend/components/ProjectDetailDrawer.tsx:517-540` places `<label>`, `<input>`, and `<span className="project-drawer-setting-hint">` inside a single `.project-drawer-setting` flex row (`display: flex; align-items: center; justify-content: space-between; gap: 8px;`, `src/frontend/styles.css:11210-11218`) with no `flex-wrap`. The helper class `.project-drawer-setting-block` already exists right below at `styles.css:11220`.
- The same layout hazard affects `Daily PR cap`'s `project-drawer-setting-error` (`ProjectDetailDrawer.tsx:497`).

**Suggested fix (UI — pending proposal approval per playbook).** Wrap the label+input row and place the hint/error span underneath inside `.project-drawer-setting-block`.

### R6-F6. WebSocket launch failure says `"not found"` when given a file as `cwd` (D2-F4) — severity: low

**What the operator sees.** Submitting a file path as the Launch working directory via the dashboard produces a recovery message claiming the directory `"was not found on this machine"`, contradicting the actual error `"Working directory is not a directory"`.

**Evidence (live, 2026-12-26).**
- `POST /api/tasks` with `{"cwd":"/home/jean/git/kookr/README.md","prompt":"run6-validation-test"}` → HTTP `400` `{"error":"Working directory is not a directory: /home/jean/git/kookr/README.md","code":"invalid_cwd"}`. (REST is accurate.)
- `POST /api/tasks` with `{"cwd":"/home/jean/git/does-not-exist-run6-xyz","prompt":"run6-validation-test"}` → HTTP `400` `{"error":"Working directory does not exist: /home/jean/git/does-not-exist-run6-xyz","code":"invalid_cwd"}`.

**Root cause.** `src/server/ws-handlers/launch-result.ts:27, 117` returns the single hardcoded `CWD_LAUNCH_RECOVERY_DETAILS` (`"The working directory was not found on this machine — nothing was launched."`) for every `CwdValidationError`, ignoring `src/server/launch-service.ts:1150` (`"Working directory is not a directory: ${cwd}"`).

**Fix (implemented in this run, unpushed).** Branch `fix/launch-cwd-not-directory` (`7e8058cad`) selects a dedicated not-a-directory recovery message when the `CwdValidationError` is for a non-directory path, with regression tests in `src/server/ws-handlers/launch-result.test.ts` (11/11 tests + `pnpm typecheck` green).

### R6-F7. Minor UI wording & formatting friction on home page — severity: low

**Evidence (live DOM, 2026-12-26).**
1. **Unformatted all-time spend**: `All time` renders `$64017.50` without thousands separator (`src/frontend/presentation.ts:463-467`, `formatCost`).
2. **Confusing `· done ·` under `WORKING (4)`**: `MiniCPM5 C2 optimization multi-slice loop` and `TactiSwarm Navigability Loop` appear under `WORKING (4)` with inline meta `· done · 522k tok` / `· done · 665k tok` (between turns, not completed — looks contradictory next to the heading).
3. **Unlabeled quota provider**: Bottom bar shows `Quota: host login | 7-day quota 19% (2d)` without naming the provider (Claude), even though `/api/health` explicitly reports `defaultAgentQuota` (`agy-cli`) as unsupported.
4. **Scripter note**: `POST /api/tasks/launch` returns 404 (the real endpoint is `POST /api/tasks`); `GET /api/projects` still uses `recentTasks[].taskId` while `/api/tasks` now includes both `id` and `taskId` (matching cleanly!).

### R6-F8. `kookr ops digest` warns on 28-day-old `pipelineStarvation` for a paused project and repeats duplicate `local/*` IDs — severity: low

**Evidence (live, 2026-12-26).**
- `kookr ops digest` emits:
  - `projectAutomation.pausedProjectIds`: 23 IDs on one long line, including `local/encheres-vo` and `local/lucy` duplicating their `github.com/*` siblings.
  - `pipelineStarvation.repos.jeanibarz/agent-notebook.consecutiveBlockedEmpty`: `consecutiveBlockedEmpty=3 (+8 more repo(s))`, even though `lastBlockedEmptyAt` is **`2026-11-28T01:51:23.531Z`** (28 days old!) and automation for `agent-notebook` is paused.
- `health.schedules.schedulesPausedByFailure`: 8 schedules paused by consecutive failures (`Codex CLI Daily Upstream Rebase` consecutiveFailures=4, plus 7 more at 3).

## Reconciliation against Run 5 and issue #4589

| Item | Status on `fdc181ccd` | Notes |
|---|---|---|
| D5-F1 (#4591) ended-task question reminders | **Landed in prod** | `/api/asks` cleanly exposes `taskEnded: true` on all 17 stored asks. |
| D5-F3 (#4592) stale degraded terminal backend | **Landed in prod** | `/api/health.terminalBackend.status` is now `'ok'` (with `startupRecovery.unverified: 1`, `errorCount: 1`). |
| D4-F1 (#4587) alert credentials in agent env | **Partial (landed for Discord/Telegram)** | `KOOKR_DISCORD_WEBHOOK_URL` and `KOOKR_TELEGRAM_BOT_TOKEN` are stripped; `KOOKR_RELAY_ADMIN_TOKEN` and `KOOKR_HERMES_OBSERVER_TOKEN` remain → **R6-F3** (fix built). |
| D4-F2 (#4588) `.env` changes on redeploy | **Landed in prod** | Verified in git history / prod commit. |
| D-F4 stale playbook copy | **Open** (approved on #4589) | Live-reproduced in this run → **R6-F4**. |
| D5-F2 chain ask withdrawal / prior answers | **Open** (approved on #4589) | Still enforced at `src/server/routes/ask-routes.ts:201` and `src/server/asks/ask-service.ts:710`. |
| D3-F4 squeezed help text in project settings | **Open** (approved on #4589) | Live-measured `68px × 162px` → **R6-F5**. |
| D2-F4 file-as-cwd error wording | **Open** | Confirmed at `src/server/ws-handlers/launch-result.ts:27` → **R6-F6** (fix built). |
| D2-F2 remainder (`classifyIteration`) | **Open** | Still at `src/core/playbook-chain.ts:155-182`. |

## Things that worked well (keep-list)

- **Zero runtime frontend errors**: 0 console errors, 0 page errors, 0 failed HTTP requests on initial load.
- **Strong Launch dialog safety**: defaults to the active project with clear inline warning when live agents already exist in that cwd (`"This working directory already has 2 live agents: TactiSwarm Navigability Loop, TactiSwarm Iterative Progress Cycle. Open one, or launch anyway."`).
- **Fast, accurate REST cwd validation**: both nonexistent directories and files passed as `cwd` return HTTP 400 `invalid_cwd` immediately without spawning a session.
- **Clean API parity on `/api/tasks` vs `/api/snapshot`**: 24/24 tasks match, 0 status mismatches, `activeAgents` matches `inProgress` task counts per project, `GET /api/tasks/:id` returns 200, and every task now carries matching `id` and `taskId`.
- **`#4587` & `#4592` verified live**: Discord/Telegram secrets are absent from spawned agent env, and `terminalBackend.status` recovered to `'ok'` even after 1 unverified startup check.
- **Integration train healthy**: `running: true`, `lastCycle.outcome: 'idle'`, `halted: null`, `alerting: false`.
- **Automation pause sibling sync works**: `local/encheres-vo` and `local/lucy` automatically share paused state with their `github.com/*` siblings.
- **Onboarding skip button now accessible**: has `aria-label="Skip tour"` and `data-testid="onboarding-skip"`.

## Suggested priority order

1. **Immediate (implemented locally on unpushed branches in this run):**
   - **R6-F3** (`fix/strip-relay-observer-tokens` @ `9ade7a89a`) — strip `KOOKR_RELAY_ADMIN_TOKEN` and `KOOKR_HERMES_OBSERVER_TOKEN` (operator-approved on #4589).
   - **R6-F6 / D2-F4** (`fix/launch-cwd-not-directory` @ `7e8058cad`) — accurate recovery copy when Launch receives a file as `cwd`.
   - **R6-F2** (`fix/filter-temp-projects-ws` @ `2c5f6ae2e`) — align WebSocket `projectSummaries` with REST `GET /api/projects` temp-path filtering.
2. **Next batch (UI proposals needing operator sign-off per playbook):**
   - **R6-F1** — honestly distinguish metered vs subscription/unpriced spend in `OverviewEmptyState` and honor `costPartial` in `ProjectDetailDrawer`.
   - **R6-F5 / D3-F4** — stack `project-drawer-setting-hint` / `error` underneath the input using `.project-drawer-setting-block` (already approved to batch on #4589).
   - **R6-F7** — thousands separator in `formatCost`, clearer turn-idle label than `· done ·` under `WORKING`, label Claude quota provider.
3. **Follow-up backend decisions (approved on #4589, dedicated PRs):**
   - **R6-F4 / D-F4** — compare playbook file hash vs default branch at launch and warn on drift.
   - **D5-F2** — allow same-chain runs to withdraw earlier runs' asks and include prior Q&A in prompt.
   - **R6-F8** — suppress/age-out `pipelineStarvation` warnings for paused projects or stale (>7d) timestamps.

## Session log

- 19:44 UTC — Phase 1 setup: confirmed prod live at `fdc181ccd` (clean boot, 24 tasks / 4 inProgress, 68 projects via API, integration train running & idle). Created RFC worktree `../kookr-dogfood-202612-run6` on `rfc/ux-dogfooding-202612-run6`.
- 19:45 UTC — Phase 2 API audit: cross-checked `/api/projects`, `/api/tasks`, `/api/snapshot`, `/api/health`, `/api/asks`, `/api/settings`, `/api/schedules`, and `kookr ops digest`. Found R6-F1 (`agy-cli` zero-cost omission), R6-F2 (dup `localPath` + playbook-state dirs), R6-F3 (relay/observer tokens in env), R6-F4 (stale playbook in this task), R6-F8 (stale `pipelineStarvation` warning).
- 19:46 UTC — Checked issue #4589 and found operator triage comment `8095794616` (2026-12-26) approving all 4 pending decisions.
- 19:49 UTC — Phase 2 UI inspection: drove headless Chrome against `http://localhost:4800` (1440×900). Captured full DOM for home page, `jeanibarz/tactiswarm-jepa` drawer, and Launch dialog (CDP screenshots timed out at 12s on WSL compositor; DOM text and bounding boxes captured cleanly). Confirmed R6-F1 live (`$18.02 live spend`, `Spend $3.06`), R6-F2 live (`All 69 projects` vs API `68` — 3 `/tmp` projects leaked over WS), R6-F5 live (`68px × 162px` hint box), and R6-F7 (`$64017.50`, `· done ·` under `WORKING`).
- 19:51 UTC — Phase 2 unhappy-path probe: verified `POST /api/tasks` returns HTTP 400 `invalid_cwd` cleanly for both nonexistent dir and file-as-cwd, and confirmed `launch-result.ts:27` contradicts file-as-cwd (R6-F6 / D2-F4).
- 19:52 UTC — Phase 3/4: committed RFC running log; moving to implement R6-F3, R6-F6, and R6-F2 in isolated worktrees (unpushed, pending user push/PR go-ahead).
- 19:55 UTC — Phase 4 complete: committed `fix/strip-relay-observer-tokens` (`9ade7a89a`, 19/19 + typecheck), `fix/launch-cwd-not-directory` (`7e8058cad`, 11/11 + typecheck), and `fix/filter-temp-projects-ws` (`2c5f6ae2e`, 67/67 + typecheck). None pushed; awaiting operator push/PR decision (UI items R6-F1, R6-F5, R6-F7 held as proposals).

## Not covered

- Visual screenshots timed out under headless Chrome/CDP on this WSL host (`cdp timeout 12s`); layout findings (`R6-F5`) were verified by exact DOM bounding-box geometry (`getBoundingClientRect()`).
- No live task was launched or completed end-to-end (mature-rerun scope choice to avoid seeding more junk `local/*` projects and hitting live `tactiswarm-jepa` sessions).
