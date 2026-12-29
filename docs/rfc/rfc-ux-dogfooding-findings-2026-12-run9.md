# RFC: UX Dogfooding Findings — December 2026, run 9

- **Status**: Complete
- **Author**: Claude (Opus 5.6), dogfooding session on the operator's live dashboard
- **Date**: 2026-12-29 (clock times are UTC)
- **Base**: `origin/main` @ `0292a8449`, the build production was running
- **Focus**: none given
- **Method**: read-only use of the live dashboard, API and command line; code reading for causes.
  No task was launched: 8 of 10 agent slots were in use, none was free for general work, and
  the operator is keeping the fleet stopped. This run looked at what shipped since run 8 and at
  answers and approvals already given, rather than repeating the search for missing-number bugs of runs 6 to 8.

## Findings

### R9-F1. `kookr peek` says "POSSIBLY HUNG" about agents that are waiting on their own job — severity: high

**What the operator sees.** Six of the eight agents running at 15:31 were reported as
`POSSIBLY HUNG — session health is provider-or-agent-stalled`. The agent's own last message,
printed just below, said the opposite: "Waiting for `npm run check` (`task-289`) to finish before
pushing". A supervisor that trusts the headline interrupts healthy work.

**Root cause.** An agent that waits on its own background job writes nothing. After 30 seconds of
silence `classifySessionHealth` (`src/core/session-health.ts`) calls that a stall. Kookr already
knew better: the agent's last `stop` event carried `activeBackgroundTaskCount: 1`, and the
watchdog and the hung-task reaper both use it (`src/server/task-attention-signals.ts:104`).
Session health never asked.

**Fix (built).** Ask the same two checks. Both have a time limit, so a job that never returns is still
reported. The headline becomes "WORKING — waiting on background work it started itself". An agent
that paused with a question is not covered: it waits on the operator, not on its job.

### R9-F2. The home page says "done" about the same agents — severity: medium

**What the operator sees.** Under **WORKING (8)**, seven rows read "· done ·". One agent is
therefore "Working" (section), "done" (row), "running" (overview) and "POSSIBLY HUNG" (command line).

**Root cause.** `healthyStatusLabel` (`src/frontend/presentation.ts:271`) returns "done" when the
last event is any `stop`, without reading whether the agent reported a job still running. This
sharpens R6-F7, which had proposed "idle" or "turn done"; both would also be wrong here.

**Fix (built, approved in question `90c15aafdb8b`).** "waiting on its own job" when the server still
counts the turn as open after the stop. "done" stays for a turn that really ended.

### R9-F3. The operator approved a change on 24 December and nobody built it — severity: high (process)

**What happened.** Run 2 asked what the dashboard should show between Launch and the agent being
ready (question `259fe59cc9dd`, finding D2-F3). The operator chose "A: a 'Starting' card in the
list" about 4 hours later. The asking task had ended, so the answer was recorded with
`taskDelivery: "skipped"` and reached no agent. Run 5 had closed an hour before the answer, so its
"no answer yet" was right; runs 7 and 8 still listed D2-F3 as undecided, and the final rollup on
#4589 asked the operator to decide it again.

The squeezed help text (D3-F4) is less clear. A comment of 26 December on #4589 says the operator
accepted the fix, but it is marked as written by an agent (see R9-F7). Asked again on
29 December, the operator approved it within minutes (question `ea44379fe4f2`).

**Root cause.** Four of the ten answered questions in the store were skipped this way.
#4606 shows earlier answers only to later tasks of the same chain. The playbook tells a run to
look for unpushed branches, but not for answers.

**Fix (built).** Both changes. While an agent boots, its task is now a card under Working:
"Starting Claude Code · 4 s". The state lives in memory only, so a launch whose starter died cannot
leave a card behind. The help text now sits under its input. The playbook gains a setup step: read
the answers to earlier runs' questions before listing anything as undecided.

**Still without a card:** agents restarted after a crash, and the seconds Kookr spends on checks
before it creates the task.

### R9-F4. `kookr status` counts finished tasks as agents and gives one agent's cost as the total — severity: low

**What the operator sees.** `Agents:  62` and `Cost:    $0.48`, while 8 agents were running and 61 of
the 62 reported no cost. This is R6-F1 on the command line. Its wording should follow the operator's
choice for the dashboard (question `90c15aafdb8b`).

**Fix (partly built).** The cost line now says how many agents reported no cost. The `Agents:` line
still counts finished tasks; the `Status:` line below it splits them by state.

### R9-F5. A hung Antigravity agent stays hidden for up to 12 hours — severity: high

**What the operator sees.** Nothing, and that is the problem: no alert and no automatic cleanup when
such an agent hangs. This is a regression from the change that production had just received (#4703).

**Root cause.** Before Kookr raises the alert, it checks whether the silent agent has a job of its own
running, so that a long training run is not killed. On this machine (WSL2) `nvidia-smi` cannot say
which process uses the graphics card. Kookr then treats any process it does not recognise as possible
training and waits 12 hours. Every Antigravity agent starts two such processes itself: a browser
bridge and the Open Artifacts helper. On 29 December the check was run on the startup processes of
the live agents: all seven Antigravity agents were covered. The cost of the rule was visible in a
counter too: `kookr_watchdog_unknown_gpu_fallback_total` stood at 268.

**Fix (built).** `src/core/long-running-jobs.ts` recognises the Open Artifacts helper, and treats a
process started with the agent as a helper when it launched a language or MCP server. With the fix,
none of the live Antigravity agents is covered by its helpers. A training run keeps its 12 hours,
even one started in the first two minutes.

**Rejected.** Shortening the 12 hours to 2 for everything: it would put real training at risk again.

### R9-F6. Three messages claim something that did not happen — severity: low to medium

Found by reading the code of features shipped since run 8, and fixed together:

| Message | What was true | Severity |
|---|---|---|
| "Installed Open Artifacts plugin", after pressing **Update** (`open-artifacts-service.ts`) | For Claude Code, Kookr ran an install, which leaves an old plugin at its old version. Read in the code, not tried on a real old plugin | medium |
| "Not answered — task will decide", on Telegram (`src/integrations/telegram/index.ts:986`) | Also shown when telling the task failed, because `decline()` ignores a failed delivery (`src/server/asks/ask-service.ts:702`). When the task has already ended, that popup does say so | low |
| "Answering from the board", by Lucy on Telegram at her budget cap (`turn.ts`) | No board text follows there. She now names the setting to raise | low |

### R9-F7. An agent's comment overrode the operator's own answer — severity: high (process)

**What happened.** On 24 December the operator answered "Leave them" to the question whether agents
should stop receiving two access tokens (`115e2ef246ca`). The answer was recorded with
`taskDelivery: "skipped"`. On 26 December a comment on #4589, marked `kookr:automation`, said the
operator had accepted "all recommended defaults", this change included. Run 6 relied on it and
merged #4602. Agents post under the operator's GitHub account, so the comment looks like the
operator's own. Whether the operator said this elsewhere could not be established.

**Fix.** The operator was asked directly (question `a4044fc93dc7`) and chose to keep the
change. The playbook now says that a
comment marked as automation is not an approval, and that a recorded answer wins over it.

## What was delivered

In the order of their value to the operator:

| Order | Finding | Pull request |
|---|---|---|
| 1 | R9-F5, R9-F1: tell a hung agent from a waiting one | #4707 |
| 2 | R9-F3: the "Starting" card and the squeezed help text | #4711 |
| 3 | R9-F2, R9-F4 (cost line), R6-F1, R6-F7: wording on the home page | #4708 |
| 4 | R9-F6: three untrue messages | #4709 |
| 5 | R9-F3: the playbook step, with this report | this pull request |

The four code changes were also merged together in a trial copy: 2,816 related tests and the type
check pass.

## Found, not fixed in this run

From the same reading of the code. Not tried on a running system.

- **Nothing shows that an alert is being held back** (medium). When Kookr decides that a silent agent is
  busy with its own job, no screen says so (`src/core/monitor.ts:1633`). A badge needs an approved design.
- **"Monthly" budget is really the last 30 days** (low), in Lucy's messages (`turn.ts:310`).
- **In economy mode Lucy blames the question, not the budget** (low), when she stops early (`turn.ts:236`).
- **The budget cap never triggers for a model without a known price**, for example on Baseten (low) (`pricing-tables.ts:248`).
- **A diagnostic says Lucy's unprompted calls are paused, but nothing pauses them** (low): `isLucyProactiveLlmPaused`
  has no caller (`diagnostics.ts:109`).
- **A held alert depends on the next check to end on time** (low). The stored end time is never read
  (`monitor.ts:643`, `:745`). Found by the independent reviewer.
- **The dashboard does not say when a declined question could not be delivered** (low). #4709 covers
  Telegram's short notice only (`ws-connection-handler.ts:627`). Found by the independent reviewer.

## Findings of earlier runs, checked again

Everything on #4589 is still open at `0292a8449`; no commit since run 8 touches it. Changed numbers:

| Item | On 29 December |
|---|---|
| R6-F1 spend that leaves out subscription agents | 61 of 62 agents report $0; "live spend" is the cost of one agent |
| R8-F6 finished tasks counted as active in the outcome ledger | 28 reported, 8 real |
| R7-F9 hook lag | 95th percentile 1.7 s, up from 0.13 s; the server had restarted 50 minutes before |
| Quota poller | Healthy again; it was disabled in run 8 |
| R7-F8 | Fixing it alone would not help R6-F1: subscription agents report a cost of 0, not a missing cost |

## Checked and dropped

- `kookr status` says `snapshot=488.0 KB` while `GET /api/snapshot` returned 3.6 MB. The first is the
  trimmed message sent to browsers, the second the full one for scripts. Both are intended.
- `kookr stop <unknown id>` exits 0. Documented: the command can safely be repeated.
- "Any tool call over 30 seconds looks hung": not confirmed. A 42-second call in this session still
  read as working.

## Things that worked well

- Launch errors for a missing folder and for a file given as a folder are precise (HTTP 400, `invalid_cwd`)
  and nothing is started.
- `kookr brief` says that an answer to an ended task "will be recorded, but not sent to an agent".
- The launch prompt warned that its playbook copy was 1083 commits old and gave the command to compare.
- `kookr peek` prints the agent's full last message, which is what exposed R9-F1.

## Session log

- 15:30 — Setup. Production on `0292a8449`, integration train running and idle, no unlanded branch from
  runs 1 to 8 of December. The older `rfc/*` branches without a pull request were judged settled by earlier runs.
- 15:31 — My first command printed `KOOKR_*` variables through a filter on names, which the current
  playbook forbids. It showed chat and user ids, no token or webhook. The older playbook copy I was given lacks that rule.
- 15:33 — Two read-only audits started: the open list of #4589, and the features shipped since run 8.
- 15:36 — One look at the live dashboard, without clicking anything in it but the tour's Skip. R9-F2 found.
- 15:38 — Question `90c15aafdb8b` sent with mock-ups for three wording changes. Not waited for.
- 15:40 — R9-F1 fixed and committed; three new tests fail without the fix.
- The operator approved all three wording changes ("All three"). Built in their own branch.
- The audit of recent features returned nine findings. R9-F5 confirmed on the live agents, with the
  check run before and after the fix.
- Independent review (Antigravity) stopped the first version of R9-F1 and of the wording change. Among the
  real defects: the documented time limits were wrong, an agent that paused with a question was
  reported as waiting on its job, and a new field had slipped into the JSON of `kookr status`.
- The "Starting" card was tried in a browser on a throwaway server with a simulated agent: the card
  appears, counts, and turns into the normal card. Not tried with a real agent.
- A Telegram test for "Don't answer" failed about one run in five, before and independently of this
  work. It now waits for what it checks, and passed 12 runs in a row.
- A review script of mine did not start because it was not executable, and a refused push looked like a
  success because the command after it succeeded. Both were caught by comparing the reviewed and
  pushed commits with the branch before going on.
