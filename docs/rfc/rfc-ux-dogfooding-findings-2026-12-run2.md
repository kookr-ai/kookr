# RFC: UX Dogfooding Findings — December 2026, run 2

- **Status**: Draft (living document, updated after every finding)
- **Author**: Claude (Opus 5.6), dogfooding session on the operator's live dashboard
- **Date**: 2026-12-24 (clock times are UTC)
- **Base**: `origin/main` @ `6c4eb3319`, the build production was running
- **Focus**: none given. Run 1 of the same night (`rfc-ux-dogfooding-findings-2026-12.md`,
  pull request #4575) had left
  four finished branches undelivered, so this run landed those first and looked for why.
- **Method**: read the previous run's session, the server log, the audit log and the agents' event
  files; follow the failure to `file:line`; count how often it happens before proposing a fix.

## Findings

### D2-F1. Kookr closes a task ten minutes after its first merge, even while it is delivering more (lifecycle) — severity: high

**What the operator sees.** A task that promised to deliver five changes ends as "Completed" with one
delivered. The task page says it was closed
automatically, but not that work was still running. Run 1 of this loop ended this way at 02:34: a push,
a report merge, a review and a production restart the operator had approved were all stopped
mid-way, and the next iteration started on top.

**Evidence.** The task's summary reads "Auto-completed on delivery: PR #4573 merged; post-merge
cleanup exceeded the 10m budget". Its last message, 72 seconds earlier, listed the four deliveries
still running, and its last `Stop` event told Kookr that five background jobs were active.

The audit log holds 711 tasks closed by this rule since 28 July. The count takes the
`task.deliveredAutoComplete` rows of `audit.jsonl` and `audit.jsonl.1` whose reason is
`post_merge_budget_exceeded`, and the rows older than 16 November, which have no reason because this was then the
only rule (#3982). Event files survive for 44 of those tasks, all closed since 26 November, so the shares below
describe that sample, not all 711.
At the time they were closed:

| What the agent was doing | Tasks |
|---|---|
| Waiting for its own background jobs | 20 |
| In the middle of a turn, last event under a minute old | 6 |
| Turn over, no background job reported | 18 |

"Waiting" is what the agent reported when its turn ended; some of those jobs may have been leftovers
that no longer mattered.

**Root cause.** The rule exists for agents that hang after merging (#1560), so it counts from the moment the server
first sees the merge and never asks whether the agent is still active (`classifyDeliveredCompletion`, `src/core/completion/delivered-task-completion.ts:292`).
The server already knows whether an agent is waiting on background work (`Watchdog.isBackgroundParked`,
`src/core/watchdog.ts:458`), and the check that marks a task as
probably hung respects it (`isTaskHungSuspect`, `src/core/hung-task-reaper.ts:213`), but this rule never asks. It does wait for other
things: another open pull request, an unsent operator draft, a paused provider, new work requested after the
merge. None applied in time: a background command
opened the next pull request 39 seconds before the close, and nothing shows the server had seen it by then.

**Fix (built in this run on branch `fix/delivered-close-live-work`; not on `main` at the time of writing).** Count the ten minutes from the agent's last activity, and wait while it is waiting on
its own background jobs (45 minutes at most, the watchdog's existing limit). Two hours after the last
merge, activity and background jobs stop counting, so a hung or looping agent still cannot keep a slot.

### D2-F2. A task closed by Kookr is recorded as closed by its own agent (data trust) — severity: medium

**Evidence.** The same task's terminal receipt says `source: task_self`, `reason: completed_normal`. The
agent never said it was finished; Kookr raised that signal on its behalf. A task that
the operator completed with the Complete button also says `task_self`, because its agent had signalled first.
Separately, the playbook chain
that launches each run after the previous one counted the cut-off iteration as healthy (`unhealthyStreak: 0`) and launched the next one.

**Root cause.** The sweep sends its own signal through the agents' signal outbox, and
`terminalContextFromCompletionPath` (`src/core/terminal-receipt.ts:81`) reads anything from that outbox as
the agent's own. For a completed iteration the chain does not look at the source:
it only checks that a session started and that the run did not end or stall within two minutes
(`classifyIteration`, `src/core/playbook-chain.ts:155`).

**Suggested fix.** Give closes by this rule their own source, so statistics can tell them from a finished task, and
let `classifyIteration` read it. The task page is already right about who closed the task: it shows "Auto-completed
on delivery". Not built in this run.

### D2-F3. A launched task is invisible while its agent starts (launch) — severity: medium

**What the operator sees.** They press Launch. The message "Launching task" goes away after 8 seconds. The
task is not in the list, and the counts have not changed. It looks as if the launch was lost, which
invites a second one.

**Evidence.** A task launched from the dialog was still missing from a screenshot taken 16 seconds later; its
agent needed 26 seconds to start. In the 33 launches with recorded timings, the agent's start took 8.4
to 41 seconds, always longer than the message. A fix from run 1 (#4573) lets a slow agent take up to 90 seconds.

**Root cause.** The dashboard's list is built from queued tasks, tasks with a session, and finished tasks. A task
being started has the status `open` and no session yet, and is skipped (`src/server/use-cases/snapshot-projection.ts:222`).
The message is an ordinary notice that lasts 8 seconds unless it has the pointer or the keyboard focus (`src/frontend/components/Toasts.tsx:7`).

**Suggested fix.** Show a "Starting" card in the list from the moment of the launch. This is a dashboard change,
so a proposal with mock-ups went to the operator at 02:57. Nothing is built before the answer.

### D2-F4. The error for a file given as working directory contradicts itself (wording) — severity: low

**Evidence.** Launching into `…/README.md` answers "Working directory is not a directory", followed by "The
working directory was not found on this machine". The path exists; it is a file.

**Root cause.** Both failures share one recovery text (`src/server/ws-handlers/launch-result.ts:27`).

**Suggested fix.** Word the second sentence for the case at hand, for example "This path is a file, not a folder".

## Things that worked well (keep-list)

- The previous run's branches, reviews and pull request texts were all on disk, so nothing had to be redone.
- A launch into an invalid folder creates no task, keeps the typed prompt and restores it with the agent choice.
- Launch, live progress, the finished signal and a reply all worked from the dashboard. The composer says "Signaled
  complete — review or send a follow-up", and the reply set the task back to work at once.
- Home page, task list and API agreed on the running, finished and waiting counts.
- `Stop` events carry the list of running background jobs, which made the cause provable after the fact.

## Suggested priority order

1. **D2-F1**: it silently drops finished work. Server only.
2. **D2-F3**: happens on every launch. Waits for the operator's choice.
3. **D2-F2** and **D2-F4**: small corrections.

## Session log

- 02:35 — Setup. Dashboard live; run 1's task found "Completed" with four branches undelivered.
- 02:39 — Integration train: halted at 02:21 on a red `main`, then cleared by itself and verifying again.
- 02:45 — D2-F1 found and counted. The operator was asked again about the restart that never ran.
- 02:50 — Run 1's leftovers: queued for push: agents added after start-up were ignored (#4576), and a failed launch
  is shown as "Did not start" (`fix/failed-launch-shown-as-failed`). Sent back for the review that had been cut off:
  spoken answers of Lucy, Kookr's assistant, can use OpenRouter (`fix/lucy-live-openrouter`).
- 02:51 — Live dashboard, read-only: home page and the closed task's page. Counts cross-checked with the API.
- 02:54 — One real task launched from the dialog (a read-only README audit in `knowledge-base-mcp-server`), after
  a deliberate wrong folder. D2-F3 and D2-F4 found. The audit reported five mismatches; the first matters for
  privacy: with `KB_LLM_PROVIDER=openrouter`, `kb ask` can send note text to a hosted service, which the README does not say.
- 02:55 — Reviews: the D2-F1 fix was blocked once (the two-hour limit restarted with the server) and the Lucy change
  once (missing request headers on spoken replies). Both corrected and sent back.
- 03:03 — The D2-F1 fix passed its second review. The Lucy change was blocked again on two small points; corrected.
