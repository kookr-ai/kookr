# RFC: UX Dogfooding Findings — December 2026, run 11

- **Status**: Complete (Cluster A non-UI verified + reviewed `PASS`, ready to ship; Clusters B, C, D UI changes verified locally in preview build + Chromium and held pending operator proposal approval)
- **Author**: Antigravity (Gemini Helium), dogfooding session on the operator's live dashboard
- **Date**: 2026-12-31 (local CET; UTC timestamps marked `Z`)
- **Base**: `origin/main` @ `1cf9083b3` (live production on port 4800, built `2026-12-30T23:56:00.670Z`); plugin code cross-checked against `origin/staging` @ `ae7af08fc` (PR `#4754`, merged `2026-12-30T23:58:56Z`)
- **Focus**: Fixes, improvements, and overhaul of the **Inbox panel** and the **Plugin panel**
- **Method**: Read-only headed Playwright walkthrough under `xvfb-run` at desktop (`1440×900`, `1280×720`) and mobile (`390×844`) with `deviceScaleFactor: 2` and audio muted/disabled; live `getComputedStyle` and compiled CSS bundle inspection (`dist/frontend/assets/index-CqljfYzc.css`, `styles-XJGQ1HXi.css`); live API timing and payload cross-checks (`/api/operator/inbox`, `/api/asks`, `/api/interrupted-tasks`, `/api/plugins`, `/api/plugins/auto-update`, `/api/plugins/config-drift`, `/api/plugins/fleet`, `/api/plugins/loadouts`, `/api/settings`, `/api/snapshot`, `/api/tasks?view=compact`, `/api/health`); direct host timing of `claude plugin list --json` and `claude plugin details`; and source root-cause analysis on `origin/main` and `origin/staging`. No autonomous tasks were launched into `kookr-prod`, and no live operator asks were clicked.
- **Reconciliation note**:
  - All prior `rfc/ux-dogfooding-202612*` branches are landed via squash merges (no unpushed run-10 branches remain). `pnpm train:status` reports `running: true`, `halted: null`.
  - Earlier operator answers read from `GET /api/asks`: `3f781f89ed55` reconfirmed delivering non-UI changes per `origin/main`'s playbook ("Push, PR and merge when gates pass"), while the 24 Dec 2026 rule in `origin/main` holds UI changes local pending a visual side-by-side proposal.
  - PR `#4754` (on `origin/staging` @ `ae7af08fc`) already fixed the duplicate module-level `inFlightPluginsRequest` slot in `PluginManagerDialog.tsx` by sharing `getPluginsWithMeta` from `src/frontend/api/plugins.ts`, and added `invalidatePluginRouteCaches(app)`. That issue is not re-filed here.
  - R10-F10 is confirmed fixed on live `1cf9083b3` (`SCHEDULES PAUSED` replaces `NEXT SCHEDULED` when all schedules are paused).

## Summary

The single highest-impact discovery in this run is a **systemic production CSS cascade inversion**: Vite/Rolldown emits `@layer features` **before** `@layer reset` and `@layer legacy` in `dist/frontend/assets/index-CqljfYzc.css` with no upfront `@layer` order statement. As a result, `*, *::before, *::after { margin: 0; padding: 0; }`, legacy `.dialog` / `.dialog label` / `.dialog input`, and `.hermes-lane-root { position: fixed; bottom: 16px; }` beat **every** `@layer features` stylesheet across the dashboard — visually destroying the brand-new Round 3 Wave 2 **Plugins & skills** dialog, crushing **Inbox** header controls, slicing the docked **Hermes Fleet** pill in half inside the footer, and collapsing the `390×844` mobile topbar onto the Inbox heading.

Beyond the CSS cascade bug, deep auditing of both panels surfaced concrete functional, data-truth, and UX defects:
- **Plugins**: `/api/plugins` takes `6.7–7.5s` cold (spawning `claude plugin details` for all 8 built-in plugins), `/api/plugins/auto-update` takes `1.6–1.9s` cold (spawning `claude plugin list --json` a second time instead of reading the registry file), both routes mask failures as HTTP `200` empty arrays, the entire live Fleet Set + Loadouts backend (3 active project overrides for `rust-analyzer-lsp`) is invisible in the UI, built-ins start expanded with bogus `Open in /plugin` labels, tri-state `Default` looks identical to `Disabled` next to a `Disable` link, and `Escape` closes the whole dialog while a confirmation panel is open.
- **Inbox**: `onSecondaryItemAction` is never wired in `App.tsx` (making secondary `Open PR` a silent dead click), `onOpenItem` ignores `item.url` for PRs and has no handler for orphan `coordinator` or `lucy` items, `Quiet mode` is a 100% no-op state variable, `Lucy Policy` uses urgent action-needed purple and opens unfocused Settings, `/api/operator/inbox` reports `0` waiting while Home says `0` and Inbox shows `2` (and neither Inbox shows `quota_poller:backoff`, while UI Inbox omits `train` halts and `completion_ready` reviews and marks 8 failure-paused schedules as blue `info`), card 0 shows a permanent teal focus outline before keyboard use, `j`/`k` never scrolls into view, `Escape` does not collapse expanded `<AskCard>` items, and unmounting silently cancels pending Undo commits.

## Findings

### R11-F1. Production CSS bundle inverts `@layer` cascade order (`features` before `reset` and `legacy`) — severity: high (critical systemic)

**What the operator sees.** Every feature stylesheet wrapped in `@layer features` loses to `@layer reset` and `@layer legacy`:
- **Plugins & skills** (`r11-04-plugins-1440.png`, `r11-04b-plugins-mid.png`, `r11-06-plugins-1280.png`, `r11-07-plugins-mobile.png`):
  - Search magnifying glass sits directly on top of `"S"` in `"Search plugins or marketplaces…"`.
  - Every pill (`Always-on tokens: ~10,235 tok`, `13 installed`, `Fetched 01:04 AM`, `Protected`, `Toolkit`, `Enabled`, `Up to date`, `Default`, `probe unchecked`) and button (`All 13`, `Update`, `Close`) computes `padding: 0px` — text touches rounded borders.
  - Every `Auto-update` `<label>` stacks vertically with wide dropdowns because `.dialog label { flex-direction: column; margin-bottom: 12px; }` wins.
  - `.pm-dialog` computes `width: 900px; padding: 24px` at `1440×900` and shrinks to `640px` at `1280×720` instead of `min(840px, calc(100vw - 32px))` with `padding: 0`.
  - `.pm-header` computes `padding: 0px`.
- **Inbox** (`r11-02-inbox-1440.png`, `r11-08-inbox-mobile.png`):
  - `.inbox-quiet-toggle` and `.inbox-policy-link` compute `padding: 0px`.
- **Footer & Hermes Fleet** (`r11-01-home-1440.png`, `r11-02-inbox-1440.png`, `r11-03-inbox-1280.png`):
  - `"Hermes Fleet · awaiting pulse · bridge ok"` floats at `position: fixed; bottom: 16px` (`y: 855..884`) instead of `position: static` inside the `30px` `FooterStatusBar` (`y: 870..900`), slicing off the top half of the pill.
- **Mobile `390×844` topbar** (`r11-08-inbox-mobile.png`):
  - `queue-info-reserved` remains `92px` wide, `command-trigger--compact` is crushed to `10px`, `system-indicator` (`Degraded`) shifts to `y: -24` (clipped off-screen), and `permission-mode-chip` shifts to `y: 28` (overlapping `"Needs Your Attention (2)"` at `y: 48`).

**Empirical evidence.**
Compiled `dist/frontend/assets/index-CqljfYzc.css` (236 KB, loaded first in `<head>`) contains **zero** `@layer ...;` order statements, and emits layers in this first-appearance order:
```
byte   8114: @layer features{
byte 210027: @layer reset{
byte 210430: @layer legacy{
byte 223647: @layer tokens{
byte 225544: @layer primitives{
byte 233899: @layer layouts{
```
The lazy chunk `styles-XJGQ1HXi.css` (336 KB) emits `@layer reset;@layer tokens,primitives,layouts,features;` (omitting `legacy` and arriving after `index-*.css` has already locked layer order).

**Live `getComputedStyle` verification (`http://127.0.0.1:4800`):**
- `.pm-dialog`: `width: 900`, `padding: 24px` (at 1280×720: `width: 640`)
- `.pm-header`: `padding: 0px`
- `[data-testid="plugin-token-budget"]`: `padding: 0px`
- `.pm-footer .pm-btn`: `padding: 0px`, `width: 38`
- `.inbox-quiet-toggle`: `padding: 0px`, `width: 74`
- `.inbox-policy-link`: `padding: 0px`, `width: 93`
- `.hermes-lane-root`: `position: fixed`, `bottom: 16px`, `y: 855`, `b: 884` (vs `footer-status-bar`: `y: 870`, `b: 900`)
- Mobile topbar `390×844`: `queue-info-reserved w: 92`, `command-trigger w: 10`, `system-indicator y: -24`, `permission-mode-chip y: 28`, `.inbox-header__heading y: 48`

**Root cause.**
- `src/frontend/index.html` declares no inline `<style>@layer reset, legacy, tokens, primitives, layouts, features;</style>` in `<head>`.
- `src/frontend/App.tsx:152-164` statically imports `./critical.css` alongside feature stylesheets, `src/frontend/components/PluginManagerDialog.tsx:34` imports `../styles/features-r3-plugins.css`, and `src/frontend/App.tsx:1052` loads `./styles.css` lazily.
- `src/frontend/styles.css:5` (`*, *::before, *::after { margin: 0; padding: 0; }`), `:4606` (`.dialog`), `:5745` (`.dialog label`), `:5920` (`.dialog input, .dialog textarea`), and `:17391` (`.hermes-lane-root`) sit in `@layer legacy`, which beats `@layer features` in the emitted bundle.
- `src/frontend/design-tokens.test.ts:703-706` and `scripts/check-css-ratchet.mjs` check source files only, never the compiled `dist/frontend/index.html` or `assets/index-*.css`.

**Suggested fix.** Put `<style>@layer reset, legacy, tokens, primitives, layouts, features;</style>` as the first style element inside `src/frontend/index.html` `<head>` (before any Vite-injected stylesheet), and assert its presence in `dist/frontend/index.html` inside `scripts/build-frontend.mjs` (plus a unit test). Re-verify Plugins, Inbox, Footer, and Mobile topbar visually after fixing `@layer`, because feature rules will activate for the first time.

---

### R11-F2. `/api/plugins` takes `6.7–7.5s` cold, `/api/plugins/auto-update` takes `1.6–1.9s` cold, and both mask failures as HTTP `200` empty arrays — severity: high

**Live evidence.**
- `GET /api/plugins` cold: `6740ms` (curl), `7465ms` (browser); warm: `20–41ms` (5,133 B).
- `GET /api/plugins/auto-update` cold: `1637ms` (curl), `1939ms` (browser); warm: `20–21ms` (1,948 B).
- Direct host CLI timing:
  - `claude plugin list --json`: `1352ms` (13 plugins: 5 in `installed_plugins.json`, 8 `cc-plugin-*@builtin`).
  - `claude plugin details -- <id>`: `1276–2026ms` each (`claude-notifications-go@claude-notifications-go` fails with non-zero exit after `1278ms`, yielding `alwaysOnTokens: null`; `cc-plugin-agents-md@builtin` burns a full CLI spawn despite having `installedVersion: "unknown"` and rendering `unmeasured`).

**Root cause.**
1. `src/server/plugin-manager/read-model.ts:80-89` invokes `sources.cli.details(id)` for every installed plugin, including `@builtin` plugins (8 of 13 plugins).
2. `src/server/plugin-manager/auto-update-wiring.ts:76-85` calls `assembleManagedPlugins` (running `claude plugin list --json` a second time) even though line `60` of the same file documents using sub-millisecond `readInstalledPlugins(hookHomeDir)` instead of `claude plugin list`.
3. `src/server/routes/plugin-routes.ts:268-274` and `src/server/routes/plugin-auto-update-routes.ts:71-76` catch failures and return **HTTP `200`** with `{ plugins: [], toolkit: null }` and `{ plugins: [], recentDecisions: [], applyEnabled: false }`, omitting any error signal.

**Suggested fix.**
1. Skip `sources.cli.details(id)` for built-in marketplaces (`builtin`, `built-in`, `bundled`, `claude-builtin`, `claude-code-builtin`, `anthropic-builtin`) in `read-model.ts` (keep `alwaysOnTokens: null`).
2. In `auto-update-wiring.ts`, derive `fleetPluginIds()` from `readInstalledPlugins(hookHomeDir)` unioned with any IDs already tracked in `AutoUpdateStore`, cutting cold `/api/plugins/auto-update` latency from `~1.9s` to `<25ms` without spawning the CLI.
3. Return HTTP `503` with `{ error: string }` on real read failures in both `GET /api/plugins` and `GET /api/plugins/auto-update` so the frontend renders its error + Retry state honestly instead of pretending zero plugins are installed.

---

### R11-F3. `"Plugins & skills"` is buried inside the health popover / `Ctrl+K`, and completely omits Fleet Set, Loadouts, and Skills — severity: high

**Live evidence.**
- `GET /api/plugins/loadouts` returns active project overrides: `earnings-watch`, `grok-build`, and `lag-watch` all set `rust-analyzer-lsp@claude-plugins-official: true`.
- `GET /api/plugins/fleet` returns live fleet status (`activation.state: "on"`, `KOOKR_PLUGIN_LOADOUTS=1`).
- Yet `git grep -n "/api/plugins/fleet\|/api/plugins/loadouts" src/frontend/` returns **0 matches**. In `PluginManagerDialog` (`r11-04-plugins-1440.png`), `rust-analyzer-lsp` displays only `Disabled`, hiding that 3 project loadouts enable it for spawned agents.
- No skills are surfaced anywhere in `"Plugins & skills"`.
- The only click entrypoint is inside the TopBar system status popover (`TopBar.tsx:731`, inside the `Degraded` dropdown) or via `Ctrl+K > Manage plugins & skills` (`App.tsx:2181`); nothing appears in Settings.

**Root cause.** `src/frontend/components/PluginManagerDialog.tsx` and `src/frontend/api/plugins.ts` only wire `/api/plugins`, `/api/plugins/config-drift`, and `/api/plugins/auto-update`.

**Suggested fix.** Add `getFleetStatus()` and `getPluginLoadouts()` to `src/frontend/api/plugins.ts`, give `PluginManagerDialog` a clean tab strip (**Installed**, **Fleet & Loadouts**, **Activity**), show a `"Loadout: N projects"` (or playbook/task-type) pill directly on plugin rows with active overrides, clarify in the header that skills live inside plugins (until a skill-inventory endpoint exists), and add a discoverable `Plugins & skills` link inside `SettingsDialog` (or the primary shell).

---

### R11-F4. Plugin Manager interaction & copy flaws (tri-state switch confusion, expanded built-ins, bogus `Open in /plugin`, raw enums, Escape bug, missing `ModalPortal`, mobile scrollbar) — severity: medium

**Evidence (`r11-04-plugins-1440.png`, `r11-04b-plugins-mid.png`, `r11-04c-plugins-bottom.png`, `r11-07-plugins-mobile.png`).**
- **Tri-state switch ambiguity**: `claude-notifications-go` and all 8 built-ins (`enablement: 'default'`) render an OFF-looking white toggle next to a teal **`Disable`** link (`PluginManagerDialog.tsx:800-828`). Visually indistinguishable from `Disabled` (`rust-analyzer-lsp`), leaving operators guessing whether the plugin is active.
- **Built-ins expanded by default**: `useState(true)` (`PluginManagerDialog.tsx:319`) shows 8 unversioned built-in rows above `Recent auto-update activity` and `+ Add a plugin` (scroll height `1481px` inside a `508px` viewport).
- **Misleading `Open in /plugin` on built-ins**: `PluginManagerDialog.tsx:848-854` renders `Open in /plugin` whenever `!p.marketplaceRegistered`, telling users to update bundled built-in plugins in `/plugin`.
- **Raw auto-update enum values**: `<select>` displays `off`, `notify`, `apply-when-idle` even when `applyEnabled === false` (`KOOKR_PLUGIN_AUTO_UPDATE` is off), and renders on `kookr-toolkit` too with no friendly labels.
- **Escape closes the entire modal while `pending` confirmation is open**: `useEscapeToClose(onClose)` (`PluginManagerDialog.tsx:274`) does not cancel `pending` first.
- **Missing `ModalPortal`**: Unlike `PluginInstallBanner.tsx:53`, `PluginManagerDialog` renders inline inside `App.tsx`, risking ancestor stacking-context clipping.
- **Mobile filter scrollbar (`r11-07-plugins-mobile.png`)**: `pm-filters` shows a thick horizontal scrollbar clipping `Disabled` to `"D"`, and `Close` wraps onto its own line.
- **Unrelated footer placement**: `Open Artifacts wizard →` sits beside `"All tracked sessions current"` drift copy (`PluginManagerDialog.tsx:1265-1280`).

**Suggested fix.** Collapse Built-in plugins by default; label `Default` rows clearly (`Default (native)` badge, clearer switch aria/hint + `Enable` / `Disable` state caption); render `Bundled` instead of `Open in /plugin` for built-in plugins; display friendly auto-update option labels (`Off`, `Notify only`, `Auto-apply when idle (off by env)`); intercept `Escape` to clear `pending` before closing the dialog; wrap `PluginManagerDialog` in `<ModalPortal>`; hide the mobile filter scrollbar cleanly with tighter spacing; and group `Open Artifacts wizard →` cleanly away from the drift indicator.

---

### R11-F5. `PluginInstallBanner.tsx` renders OS shield emoji — severity: low

**Evidence.** `src/frontend/components/PluginInstallBanner.tsx:93` renders `<span>🛡</span>` instead of `<Icon name="shield" size={16} />`, violating the Wave 2/3 emoji-free UI convention.

**Suggested fix.** Replace the emoji with `<Icon name="shield" size={16} />`.

---

### R11-F6. Inbox `Open PR` / `Open Coordinator` / `Acknowledge` are silent dead clicks, and `onSecondaryItemAction` is unwired — severity: high

**Root cause.**
- `src/frontend/App.tsx:2535-2610` does **not** pass `onSecondaryItemAction` to `<UnifiedInboxView>`. Whenever a PR has unresolved comments or requested changes, `inbox-model.ts:818` sets `primaryActionLabel: 'Reply'` and `secondaryActionLabel: 'Open PR'`, so clicking secondary `Open PR` (`UnifiedInboxView.tsx:1254`) silently does nothing.
- `App.tsx:2556-2581` `onOpenItem` checks `relay`, `breaker`, `schedule`, `agentId`, and `taskId` — it **never** handles `item.source === 'pr'` (`item.url`), `item.source === 'coordinator'` (when no live agent matches), or `item.source === 'lucy'`. If the PR's task is terminal/historical (not in `agents`), clicking `Open PR` on `tactiswarm-jepa #1558` is a dead click; while live, it jumps to the task terminal rather than opening the PR URL.

**Suggested fix.** Wire `onSecondaryItemAction` in `App.tsx` (opening `item.url` via safe `https?://` check with `noopener,noreferrer` for `Open PR`). In `onOpenItem`, open `item.url` when `item.source === 'pr'` (or fallback to task if `primaryActionLabel === 'Reply'` and task exists), open the coordinator panel for orphan `coordinator` items, and allow dismissing/acknowledging `lucy` notices.

---

### R11-F7. Inbox `"Quiet mode"` is a 100% no-op toggle, and `"Lucy Policy"` uses urgent purple styling without focusing Lucy — severity: high

**Root cause.**
- `git grep -n "quietMode" src/frontend/App.tsx` returns only `line 604` (`const [quietMode, setQuietMode] = useState(false);`) and `line 2552` (`quietMode={quietMode}`). Nothing in the application reads `quietMode`: clicking the toggle turns the pill purple and changes zero behavior (no filtering, no announcement muting, no persistence).
- `src/frontend/App.tsx:2554` passes `onOpenLucyPolicy={() => { setSettingsFocus(undefined); openModal('settings'); }}`, opening generic Settings with no Lucy focus, while `.inbox-policy-link` (`features-wave2-inbox.css:120-134`) uses `--truth-action-*` purple — the urgency color reserved for blocking asks.

**Suggested fix.** Make `Quiet mode` actually filter out `severity === 'info'` items (with a clear active count + tooltip `"Hide informational items"` + `localStorage` persistence), and restyle `Lucy Policy` to neutral secondary styling (with tooltip/label `"Policy & Settings"` or focusing the relevant Settings section).

---

### R11-F8. Three-way attention count contradiction across `/api/operator/inbox`, Home `Needs you`, and Inbox — plus missing `train`, `review`, and `quota_poller:backoff` — severity: high

**Live evidence (`2026-12-31T00:03Z`).**
- `GET /api/operator/inbox` → `items: []`, `"Nothing is waiting on you. 3 tasks are working in 3 projects."`, `totals: { permission:0, question:0, flagged:0, review:0, train:0 }`.
- Home sidebar `Needs you` (`r11-01-home-1440.png`) → `0 nothing waiting`.
- Inbox rail badge & heading (`r11-02-inbox-1440.png`) → **`2`** (`Reconciled: 1 blocking + 0 opinions wanted + 1 info`: PR `#1558` failed check + `8 schedules paused`).
- `/api/health` → `rollup.status: "degraded"`, `reasons: ["quota_poller:backoff", "schedules_paused_by_failure:8 (7 timeout-paused)"]`.

**Root cause.**
- `src/server/operator-inbox.ts` counts `{ permission, question, flagged, review, train }`.
- `src/frontend/components/inbox/inbox-model.ts` counts `{ breaker, relay, finding, ask, opinion, permission, coordinator, schedule, pr, lucy }` — omitting `train` halts and `completion_ready` `review` items (`git grep` returns zero matches in `src/frontend/components/inbox/`).
- `inbox-model.ts:744` classifies `schedule:paused` as `severity: 'info'` (blue pill), contradicting `/api/health` which marks `schedules_paused_by_failure:8` as `degraded` (amber pill).
- `quota_poller:backoff` does not appear in either Inbox.

**Suggested fix.** Elevate `schedule:paused` to `warning` when `schedulesPausedByFailure.length > 0` (matching TopBar `Degraded`), add a concise health-reason indicator (including `quota_poller:backoff` when active) or clear source-group reconciliation note in Inbox, and make the rail badge tooltip/aria-label clarify how Inbox items differ from live task `Needs you`. (Track full `operator-inbox.ts` ↔ `inbox-model.ts` unification — including `train` and `review` — as a follow-up contract decision if `/api/operator/inbox` schema should expand.)

---

### R11-F9. Inbox interaction, keyboard, copy, and layout polish gaps — severity: medium

**Evidence (`r11-02-inbox-1440.png`, `r11-03-inbox-1280.png`, `r11-08-inbox-mobile.png`, `UnifiedInboxView.tsx`).**
- **Permanent focus ring on card 0 on initial load**: `focusedIndex` initializes to `0` (`UnifiedInboxView.tsx:234`), drawing a bright teal focus box before any keyboard navigation occurs.
- **No scroll-into-view on keyboard move**: `j`/`k`/`ArrowDown`/`ArrowUp` (`UnifiedInboxView.tsx:700-740`) never calls `scrollIntoView({ block: 'nearest' })`.
- **`Escape` does not collapse expanded `<AskCard>`**: `UnifiedInboxView.tsx:650-680` closes confirm bars and clears selection, leaving expanded ask panels open.
- **Unmount drops pending Undo commits**: `UnifiedInboxView.tsx:443-453` clears `undoTimerRef` without flushing `commitPendingUndoRef.current(latest)`, so navigating away within 10s of dismissing/snoozing silently cancels the action.
- **No filter chips or search**: Long queues cannot be filtered by `All` / `Blocking` / `Opinions` / `PRs` / `System`.
- **Duplicate copy on `Schedules · Paused`**: Title reads `8 schedules paused`, summary repeats `8 schedules paused after consecutive failures · ... · Open Schedules to review paused jobs` next to an `Open Schedules` button (`inbox-model.ts:744-749`).
- **Destructive `Close PR` unstyled & orphaned on mobile**: `Close PR` uses plain `ghost` styling next to `Open PR`; on `390×844` (`r11-08-inbox-mobile.png`), 3 buttons in a 2-column grid leave `Close PR` alone at half-width on row 2.
- **`Skip` on critical items**: Critical `relay` and `breaker` items can be skipped into `localStorage` indefinitely with the same unassuming `Skip` label as info cards.
- **Breadcrumb truncation at `1280×720`**: `r11-03-inbox-1280.png` truncates `"Inbox"` to **`/ I..`** (`features-r3-shell.css:35` `max-width: 340px` shares space with `queue-info-reserved`).

**Suggested fix.** Initialize `focusedIndex` to `-1` until keyboard/row interaction; attach row refs and call `scrollIntoView({ block: 'nearest' })` on keyboard move; collapse `expandedAskIds` on `Escape`; flush pending undo commits on unmount; add compact Inbox filter pills (`All`, `Blocking`, `Opinions`, `PRs`, `System`); tighten `Schedules · Paused` copy; tint `Close PR` subtly destructive and span odd trailing mobile action cleanly; and widen/adjust `.topbar-zone-left` at `1280–1439px` when `queue-info-reserved` is empty.

---

### R11-F10. Docked `Hermes Fleet` pill clipped vertically & mobile topbar collides into Inbox heading — severity: high (resolved by R11-F1; verify post-fix)

Tracked separately as a visual verification checkpoint for R11-F1:
- `features-overlays.css:185` (`.hermes-lane-root--docked { position: static; }`) was beaten by `styles.css:17391` (`.hermes-lane-root { position: fixed; bottom: 16px; }`).
- `features-wave2-inbox.css:547-605` (`.topbar.compact` mobile rules) and `features-shell.css:1237-1275` were beaten by `styles.css`.
Both must be re-verified in Chromium at `1440×900`, `1280×720`, and `390×844` after fixing R11-F1.

---

### R11-F11. `Ctrl+K` quick-peek clips `GLOBAL ROUTE CHORDS` — severity: low

**Evidence.** `r11-04z-ctrlk-plugin.png`: inside the command palette when searching `> plugin`, the left column's `GLOBAL ROUTE CHORDS` grid is clipped behind the right quick-peek pane (`g s Sche`, `g i Insigl`, `g d Syste`, `g n Next`), and `Section` + `(tools)` touches the right border. Also note on Home (`r11-01-home-1440.png`), `SCHEDULES PAUSED` shows just 1 row (`Codex CLI Daily Upstream Rebase paused`) rather than summarizing the 8 failure-paused / 56 total.

**Suggested fix.** Defer to a small follow-up polish PR (outside the Inbox + Plugins clusters unless touched by R11-F1).

### R11-F12. Install banners (`--z-banner: 260`) float above open modals (`--z-modal: 200`) and block tab clicks — severity: high

**Evidence.** Caught during live Chromium verification of the combined B+C+D preview (`r11-after-01-plugins-installed-1440.png`): when `OpenArtifactsInstallBanner` renders (for example on a cold/mocked `/api/open-artifacts/status` response), it paints directly across the top of `SettingsDialog` and `PluginManagerDialog`, intercepting pointer events on the `Fleet & Loadouts` tab and throwing a Playwright timeout.

**Root cause.** `src/frontend/styles.css:76` and `src/frontend/styles/tokens.css:89` set `--z-banner: 260` (above `--z-modal: 200`, asserted by `src/frontend/design-tokens.test.ts:679-681`), and `OpenArtifactsInstallBanner` / `PluginInstallBanner` stay mounted while `activeModal !== null`.

**Suggested fix.** Suppress (or hide) non-dialog install banners while a modal is open (`activeModal !== null`), while keeping `--z-banner-dialog` (`270`) above `--z-modal` for the install confirmation dialog itself.

### R11-F13. Unchecked switches in `SettingsDialog` lose visible track contrast — severity: medium

**Evidence.** Observed while verifying the new `Plugins & skills` link inside `SettingsDialog` (`r11-after-10-settings-entry.png`): the unchecked toggles for `Avatar panel` and `Lucy autonomy` render as a bare white thumb dot on dark navy with no visible track border or fill.

**Suggested fix.** Follow-up polish in `SettingsDialog` / `features-r3-settings.css` to ensure unchecked toggle tracks carry explicit border and background contrast against `--surface-panel`.

### R11-F14. Inbox `Needs Input` card shows raw truncated Markdown from agent's last message — severity: low

**Evidence.** `r11-after-06-inbox-1440.png`: `Agent is waiting for input. Last message: "Given your **real workload** and **current RTX 3090 state**, the short answer is: **\`LFM3-1.7B\` (alr"`.

**Suggested fix.** Strip Markdown emphasis/backticks inside `humanizeInboxSummary` (`src/frontend/components/inbox/inbox-model.ts`) and truncate on a word boundary with an ellipsis.

## Things that worked well

- **Zero runtime errors**: `0` console errors, `0` uncaught page errors, `0` failed network requests (`>=400`) across Home, Inbox, `Ctrl+K`, and Plugins at `1440×900`, `1280×720`, and `390×844`.
- **Zero horizontal document overflow**: `scrollWidth === innerWidth` on every probed route and viewport (`1440`, `1280`, `390`).
- **PR `#4754` cache consolidation**: Shared `getPluginsWithMeta` + `invalidatePluginRouteCaches(app)` cleanly eliminates the duplicated in-flight slot and cross-route stale reads.
- **Honest `R10-F10` fix confirmed live**: Home overview now labels the paused schedule block `SCHEDULES PAUSED` rather than `NEXT SCHEDULED`.
- **Solid server-side plugin safety**: `PluginMutationService` locking, backup-and-restore on failure, config-epoch drift tracking, and uninstall guard on `kookr-toolkit` are well engineered.
- **Solid Inbox safety foundations**: Guarded 5s hold with `Idempotency-Key` + `Cancel (Ns)`, two-step `Approve safe` / `Close PR` confirmations, `localStorage` persistence for `ignoredInboxIds`, and honest worst-of-health empty state (`computeWorstOfHealth`).
- **Integration train healthy**: `pnpm train:status` reports `running: true`, `halted: null`, idle.

## Priority order & shippable clusters

| Cluster | Findings | Type | Base | Branch | Commit | Scope |
|---|---|---|---|---|---|---|
| **A** | R11-F2 | Non-UI (reviewed `PASS` — deliver per cycle) | `origin/staging` (`ae7af08fc`) | `fix/r11-plugins-backend-perf-truth` | `0eaceebf2` + `b2bb2e589` | Skip `cli.details` for built-in plugins; read registry file in `auto-update-wiring.ts`; return HTTP `503` instead of silent `200 []` on read failure; update `docs/reference/api.md` |
| **B** | R11-F1, R11-F10 | UI (held local pending proposal) | `origin/staging` (`ae7af08fc`) | `fix/r11-css-layer-order` | `0e2164215` | Inline `@layer` order declaration in `src/frontend/index.html` `<head>` + build assertion in `scripts/build-frontend.mjs`; `1280px` breadcrumb + `390×844` mobile topbar resets |
| **C** | R11-F3, R11-F4, R11-F5 | UI (held local pending proposal) | `origin/staging` (`ae7af08fc`) | `fix/r11-plugins-ui-overhaul` | `66609e455` + `942335fee` | Tabbed Plugins v2 (`Installed` / `Fleet & Loadouts` / `Activity`), loadout override pills on rows, `SettingsDialog` link, collapsed built-ins, `Bundled` label, friendly auto-update labels, inline `.dialog .pm-auto-update__label`, `Escape` clears `pending`, `<ModalPortal>`, mobile filter polish, shield `<Icon>` |
| **D** | R11-F6, R11-F7, R11-F8, R11-F9 | UI (held local pending proposal) | `origin/staging` (`ae7af08fc`) | `fix/r11-inbox-ux-overhaul` | `d5c1ef829` | Wire `onSecondaryItemAction` + PR/coordinator/lucy `onOpenItem`; real `Quiet mode` (`info` filter + persistence); neutral `Lucy Policy`; health degraded strip (`quota poller backoff` + `schedules paused`); Inbox filter pills; `keyboardNavActive`, `scrollIntoView`, `Escape` collapses `<AskCard>`, flush unpaused undo on unmount; copy & mobile `Close PR` polish |

Note: `origin/main` promoted `ae7af08fc` (`#4754`) during Phase 4, so all four branches sit cleanly atop current `origin/main` = `origin/staging`. Follow-ups recorded outside these four clusters: `R11-F11` (`Ctrl+K` quick-peek clipping), `R11-F12` (install banners at `--z-banner: 260` floating above open modals at `--z-modal: 200`), `R11-F13` (unchecked `SettingsDialog` toggle track contrast), and `R11-F14` (raw truncated Markdown in `Needs Input` summary).

## Session log

- `2026-12-31T00:01Z` — Confirmed dashboard live (`1cf9083b3`, 4 snapshot tasks, 0 pending asks, 13 answered asks, 4 cancelled, 2 expired) and integration train running/idle (`lastCycle 2026-12-30T23:58:42.327Z`). Reconciled prior run-10 branches (all squash-merged) and `origin/staging` (`ae7af08fc`, PR `#4754`).
- `2026-12-31T00:03Z` — Created RFC worktree `../kookr-dogfood-202612-run11` (`rfc/ux-dogfooding-202612-run11` @ `1cf9083b3`). Benchmarked live APIs: `/api/plugins` `6740ms` cold / `20ms` warm; `/api/plugins/auto-update` `1637ms` cold / `20ms` warm; `/api/operator/inbox` `0` items while Inbox UI shows `2`.
- `2026-12-31T00:04–00:05Z` — Ran headed Playwright walkthrough under `xvfb-run` (`1440×900`, `1280×720`, `390×844`, `deviceScaleFactor: 2`, audio disabled). Captured 11 screenshots to `/tmp/kookr-ux-shots/r11-*.png` + `r11-metrics.json`. Zero console errors, zero page errors, zero failed requests, zero document overflow.
- `2026-12-31T00:05–00:09Z` — Visually inspected every retina screenshot and ran `getComputedStyle` + compiled CSS bundle inspection. Discovered **R11-F1**: inverted `@layer` order in `dist/frontend/assets/index-CqljfYzc.css` (`features` emitted before `reset` and `legacy`). Root-caused `R11-F1`–`R11-F11` across server and frontend sources; verified `claude plugin list`/`details` host timings directly (`1352ms` list, `1276–2026ms` per details call).
- `2026-12-31T00:10Z` — Updated RFC with all 11 findings, keep-list, and 4 shippable clusters (A: non-UI; B–D: UI held local pending proposal). Proceeding to Phase 4 implementation fan-out.
- `2026-12-31T00:11–00:18Z` — Mapped all 4 clusters with parallel read-only agents (catching R10-F19's `schedule:paused` contract, `CoordinatorFindingsPane` mount gating, and the paused-undo unmount test), created 4 isolated worktrees from `origin/staging` (`ae7af08fc`, now promoted to `origin/main`), and implemented all 4 clusters in parallel:
  - **Cluster A** (`0eaceebf2` + `b2bb2e589`): 4 files / 57 tests + `pnpm typecheck` green; independent fresh-context review verdict **`PASS`** (8 files / 146 tests + `tsc --noEmit` green).
  - **Cluster B** (`0e2164215`): 4 files / 76 tests + `pnpm typecheck` + `pnpm build:frontend` green.
  - **Cluster C** (`66609e455` + `942335fee`): 5 files / 175 tests + `pnpm typecheck` green; inline `.dialog .pm-auto-update__label` specificity fix verified (`css-ratchet` + `design-tokens` 67/67).
  - **Cluster D** (`d5c1ef829`): 6 files / 113 tests + `pnpm typecheck` green.
- `2026-12-31T00:19–00:22Z` — Octopus-merged B+C+D cleanly in `../kookr-r11-preview` (zero conflicts), built `dist/frontend` (`1.60–1.73s`), and verified all AFTER screenshots in headed Chromium (`1440×900`, `1280×720`, `390×844`, `0` console errors). Confirmed `@layer` cascade, Plugins tabs + `Loadout: 3 projects`, collapsed built-ins, mobile filter wrap, Inbox `Quiet mode` + filter chips + health strip + no spurious focus ring + `/ Inbox` at `1280px` + `48px` mobile topbar with zero collision. Visual inspection caught `R11-F12` (`--z-banner` over open modals), `R11-F13` (unchecked `SettingsDialog` toggle track contrast), and `R11-F14` (raw Markdown in `Needs Input` summary), plus `.dialog .pm-auto-update__label` stacking (fixed in `942335fee`).
