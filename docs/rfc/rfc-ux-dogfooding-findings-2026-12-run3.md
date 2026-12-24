# RFC: UX Dogfooding Findings — December 2026, run 3

- **Status**: Draft (living document, updated after every finding)
- **Author**: Claude (Opus 5.6), dogfooding session on the operator's live dashboard
- **Date**: 2026-12-24 (clock times are UTC)
- **Base**: production runs `origin/main` @ `bf0e14097`. Code references are to `origin/staging` @ `c2c682f24`,
  which holds run 1 and run 2's fixes, not yet in production.
- **Focus**: none given.
- **Method**: third run in one night, so not another tour of the same screens. Check what the earlier findings
  became, compare the numbers the API shows side by side, and exercise the step neither run covered:
  completing a finished task with a rating.

## Findings

### D3-F1. A launch that fails disappears from its project (data trust) — severity: high

**What the operator sees.** They select a project and launch a task. If the launch fails, that project's list does
not show it: no failed row, no reason, nothing to relaunch. It is visible only under "All projects".

**Evidence.** At 04:05 the Kookr project listed 7 tasks on the live dashboard. Six more tasks launched in that folder in the
previous nine hours had failed to start (`15fdaa02`, `4724a440`, `24adeb35`, `daabe9df`, `4ed453da`, `ccce82b9`), and none was
listed. All ten tasks in the live list that failed to start have no project. Since 30 October, 55 of 2,336 recorded tasks have none.

**Root cause.** A task's project is looked up only after its agent has started
(`src/server/agent-lifecycle.ts:201`). A launch that fails earlier never gets there. The dashboard's project
filter compares projects exactly (`src/frontend/agent-buckets.ts:100`), as do the archive list, the project cards
and "clear finished tasks" for one project.

**Suggested fix.** Look the project up as soon as the task record exists.

### D3-F2. The record says the agent closed a task that the operator closed (data trust) — severity: medium

This extends D2-F2 with counts and with a second cause.

**Evidence.** The audit log says who completed each task; the task's own receipt should agree. Of 465 tasks completed
from the dashboard whose record could be found, 129 (28%) say `task_self`, the agent itself. So do 341 of 346 tasks that Kookr
closed after a merge.

At 04:27 this run pressed Complete in the dashboard on a task that had signalled it was finished, and the record said
`task_self`.

**Root cause.** The receipt is derived from the kind of "finished" signal that was pending
(`terminalContextFromCompletionPath`, `src/core/terminal-receipt.ts:81`), not from who completed the task. `completeTask`
(`src/server/agent-lifecycle.ts:680`) knows the actor but does not pass it on.

**Suggested fix.** Pass it on: `user` for a completion from the dashboard, and a source of its own for a task Kookr closed
after its merge without a "finished" signal.

### D3-F3. Every task launched with the default agent still dies after three minutes (launch) — severity: high

This is run 1's D-F5, still live. It is recorded again because a restart, the way out suggested then, did not help.

**What the operator sees.** They press Launch without choosing an agent. The dialog proposes Antigravity. The agent
works for three minutes, then the task ends as "Terminated".

**Evidence.** The scan launched from the dialog at 04:07 (`c73661e3`) was stopped at 04:10 with "no agent hook for 185s
(deadline 180s)". Its event file held 43 events, and `kookr peek` could show its progress. Production had restarted at 03:17.
Its log explains why that changed nothing: `agy` did not answer the start-up check, and was added 15 seconds later.

**Root cause.** Events from an agent added after start-up are dropped (run 1, D-F5). On a busy host the check fails at
nearly every start, so another restart is a gamble.

**Fix.** Merged to `staging` in #4576, not yet in production. Until then, choose Claude in the launch dialog.

### D3-F4. A help text in the project settings is squeezed into an unreadable column (layout) — severity: low

**Evidence.** In a project's side panel, the text under "Zero-drain issue limit" takes ten lines of two or three words,
beside a field too narrow to show its own placeholder ("-1 (u").

**Root cause.** The label, the field and the help text sit in one horizontal row (`.project-drawer-setting`,
`src/frontend/styles.css:11198`; markup in `src/frontend/components/ProjectDetailDrawer.tsx:517`).

**Suggested fix.** Put the help text on its own line under the field. Not built: the operator approves dashboard changes
first, and this one is best proposed together with D2-F3.

## Things that worked well (keep-list)

- Completing with a rating: the finished task came to the top of "Needs you", marked "Signaled complete". The dialog named it,
  made the rating optional, and the rating was saved.
- Typing in the launch dialog and changing the agent kept the project's folder.
- `kookr peek` showed a task's whole last message, also for a task that had already been stopped.
- The integration train tests a red `staging` a second time by itself before blaming a change.

## Suggested priority order

1. **D3-F3**: needs no new work, only #4576 in production. It is the most costly one: the default choice fails.
2. **D3-F1** and **D3-F2**: fixed in this run, server only.
3. **D3-F4**, together with D2-F3 (nothing visible while an agent starts): dashboard changes, for the operator to approve.

## Session log

- 03:57 — Setup. Dashboard live, seven commits on `staging` waiting for `main`, load about 40 on 16 cores.
  All of run 2's pull requests are merged to `staging`. The operator's 00:13 answer allows push, pull request and merge for
  this chain; the text this task received still said to ask (D-F4, third time).
- 04:00 — API pass over projects, tasks, snapshot, schedules and health.
- 04:05 — Live dashboard, read-only: home page and the Kookr project. D3-F1 and D3-F2 found and counted over the
  task archive and the audit log.
- 04:07 — A read-only dead-code scan launched from the dialog in `knowledge-base-mcp-server`, to reach the rating step.
  Kookr stopped it three minutes later: D3-F3. Launched again at 04:14 with Claude chosen in the dialog.
- 04:09 — D3-F1 and D3-F2 fixed on `fix/task-record-project-and-closer`; each new test fails without its part of the fix.
  Independent review started.
- 04:15 — Integration train: `staging` tested red at 03:41 on `b1b6a8504`, then ran again by itself. The re-run's first pass
  had two failures (`viewer-grants.test.ts`, `hook-watcher.test.ts`); both files passed when repeated.
- 04:19 — The review blocked the fix on two test gaps. Both corrected, together with one unreachable branch.
- 04:25 — The scan finished: one exported function in `knowledge-base-mcp-server` is used nowhere
  (`unmanagedInstallDisappeared`, `src/llm-profiles.ts:270`), and four more need no `export`. Completed from the dashboard with
  a thumbs-up at 04:27.
- 04:27 — The second review of the D3-F1 and D3-F2 fix passed. This report and the fix go out as two pull requests, merged together.
