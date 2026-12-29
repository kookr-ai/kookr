# RFC: UX Dogfooding Findings — December 2026, run 9

- **Status**: Draft (running log)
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

**Fix.** Ask the same two checks. Both have a time limit, so a job that never returns is still
reported. The headline becomes "WORKING — waiting on background work it started itself".

### R9-F2. The home page says "done" about the same agents — severity: medium

**What the operator sees.** Under **WORKING (8)**, seven rows read "· done ·". One agent is
therefore "Working" (section), "done" (row), "running" (overview) and "POSSIBLY HUNG" (command line).

**Root cause.** `healthyStatusLabel` (`src/frontend/presentation.ts:271`) returns "done" when the
last event is any `stop`, without reading whether the agent reported a job still running. This
sharpens R6-F7, which had proposed "idle" or "turn done"; both would also be wrong here.

**Proposed fix (needs approval).** "waiting on its own job" when the stop event says so.

### R9-F3. The operator approved a change on 24 December and nobody built it — severity: high (process)

**What happened.** Run 2 asked what the dashboard should show between Launch and the agent being
ready (question `259fe59cc9dd`, finding D2-F3). The operator chose "A: a 'Starting' card in the
list" about 4 hours later. The asking task had ended, so the answer was recorded with
`taskDelivery: "skipped"` and reached no agent. Run 5 had closed an hour before the answer, so its
"no answer yet" was right; runs 7 and 8 still listed D2-F3 as undecided, and the final rollup on
#4589 asked the operator to decide it again.

The squeezed help text (D3-F4) had the same fate: the operator's comment of 26 December on #4589
accepted the fix for "the next batch", and three later runs still listed it as waiting for approval.

**Root cause.** Four of the ten answered questions in the store were skipped this way.
#4606 shows earlier answers only to later tasks of the same chain. The playbook tells a run to
look for unpushed branches, but not for answers.

**Fix.** Both approved changes are built in this run. The playbook gains a setup step: read the
answers to earlier runs' questions before listing anything as undecided.

### R9-F4. `kookr status` counts finished tasks as agents and gives one agent's cost as the total — severity: low

**What the operator sees.** `Agents:  62` and `Cost:    $0.48`, while 8 agents were running and 61 of
the 62 reported no cost. This is R6-F1 on the command line. Its wording should follow the operator's
choice for the dashboard, so it waits for the same answer (question `90c15aafdb8b`).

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
