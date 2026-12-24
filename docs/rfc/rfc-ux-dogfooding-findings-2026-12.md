# RFC: UX Dogfooding Findings — December 2026

- **Status**: Draft (living document, updated after every finding)
- **Author**: Claude (Opus 5.6), dogfooding session on the operator's live dashboard
- **Date**: 2026-12-24 (clock times are UTC unless marked otherwise)
- **Base**: `origin/main` @ `9aca8020b`, the build production was running
- **Focus**: none given, so a broad pass over the classic workflows
- **Method**: read the live API and dashboard as a user would, cross-check numbers shown
  side by side, follow each failure back to `file:line`, and reproduce causes with real
  processes before writing them down. The host was busy throughout (load 45 to 50 on 16
  cores), which is how the operator normally runs it.

## Findings

### D-F1. Kookr kills healthy Claude agents that take longer than 15 seconds to start (launch) — severity: high

**What the operator sees.** They launch a task, wait about 25 seconds, and it dies. They launch
the same thing again and it works. This run's own chain was one of them: its first start failed
at 00:08 and the operator started it again a minute later.

**Evidence.** Of the 13 Claude Code tasks created between 23 December 10:00 and 24 December
00:10, five ended this way: `67d977ee`, `e53dc424`, `15fdaa02`, `4724a440`, `24adeb35`. All
five carry the same detail: "Agent startup UI is still blocking session … — not delivering the
prompt onto it".

The message is wrong. Claude's `SessionStart` hook only runs once its startup dialog has been
answered (#3295), and all five sessions wrote one. The agents were past the dialog and loading.

**Root cause.**

1. With permissions bypassed, Claude first shows a warning dialog. Kookr accepts it correctly.
2. Claude then loads for several seconds before it draws its input box.
3. Kookr's copy of the terminal only ever grows, so the dialog's words are still in it.
   `isClaudeStartupDialogBlocking` (`src/adapters/claude-readiness.ts:69`) therefore answers
   "blocked" until the input box is drawn.
4. The whole wait is limited to 15 seconds (`DEFAULT_PROMPT_READY_TIMEOUT_MS`,
   `src/adapters/agent-launch-context.ts:91`). When it ends, `waitForPasteReady` reads
   "blocked" and throws, and the adapter kills the session.

Real Claude starts on this host, no prompt sent: the input box appeared after 15.9 s at load 48,
and after 7.5, 5.4 and 7.9 s as the load fell to about 24. That is why the failure comes and goes.

**Suggested fix.** Give Claude the longer start-up wait Antigravity already received for the same
reason (#4486, 90 seconds). A fast start is not slowed, because the wait ends as soon as the input
box appears. Keep refusing to type into a dialog that really is still open.

### D-F2. A launch that failed is listed as "Recently completed", and its reason reads "unknown" (data trust) — severity: high

**Evidence.** At 00:17 the home page listed this chain's failed first start under "RECENTLY
COMPLETED: UX Dogfood Loop, 8m ago". The page's "COMPLETED" tile read 19, while the API had 14
completed and 7 terminated tasks at 00:12. The task record contradicts itself: `terminationReason`
is `unknown`, while `disposition.reason` is `launch_error` with the full explanation.

**Root cause.** `src/frontend/components/OverviewEmptyState.tsx:445` lists every finished task under one "completed" heading
and never reads the task's status; the task rail next to it does, and marks the same row
"Terminated" in red. On the server, the failed-launch path (`src/server/launch-service.ts:3002`)
ends the task without passing on the reason it has just recorded.

**Suggested fix.** Call the mixed list and its count "finished", as the rail does. Name the outcome
of any row that did not complete, with "Did not start" for a failed launch. Put `launch_failure` in
the task's terminal receipt. Leave `terminationReason` alone, because schedules and crash recovery
depend on it.

### D-F3. AI task naming has been broken since 17 December and the home page does not say so (visibility) — severity: medium

**Evidence.** Tasks appear under the first words of their prompt ("Tests are extremely long in this
repository, you are in charge to find huge spe…"). `GET /api/health` reports
`taskNamer.failingSince: 2026-12-17T02:55:44Z`, 308 failed attempts and `silent: true`. The server
log gives the reason: Baseten, the model provider, answers HTTP 402, payment required.

**Root cause.** The warning is easy to miss. The closed "System" button turns amber and its tooltip
says "task namer failing" (`src/frontend/components/SystemStatusDetails.tsx:122`), but the button
turns amber for many other reasons. The text is only inside the panel (line 541).

**Suggested fix.** On 24 December the operator decided to replace Baseten with OpenRouter. The
settings changed, Kookr was restarted, and naming has worked since 01:58 UTC. A line on the home page
for long naming failures was proposed and approved, then left out: the button already warns, and the
cause is gone.

### D-F4. A playbook launched from a parked checkout runs an old copy of itself (process) — severity: medium

**Evidence.** This run's text came from `~/git/kookr`, 995 commits behind `origin/main`. It said to
ask before every push, a rule the operator removed on 18 November (#4156). The current playbook
warns about this, but a task holding the old copy cannot see that warning.

**Root cause.** Project playbooks are read from the launch folder's own `.kookr/playbooks`
(`src/core/playbook-paths.ts:21`), whatever commit that folder is on.

**Suggested fix.** At launch, compare a project playbook with the version on the default branch and
say when they differ, or offer the newer one. Not built: which copy should win is the operator's
decision, because a local copy can also be a deliberate edit.

### D-F5. Kookr stops healthy Antigravity agents three minutes after they start (launch) — severity: high

**What the operator sees.** After a restart on a busy host, every Antigravity task ends as "Terminated"
three minutes in, although its agent was working.

**Evidence.** On 24 December three such tasks in a row were stopped with "no agent hook for 18x s
(deadline 180s)". Their event files held 60, 115 and 76 events. Two belonged to one playbook chain,
which Kookr then ended as "runaway".

**Root cause.** `agy --version` was too slow for the startup check, so Kookr added Antigravity later, as
it should since #4567. But `RoutingAgentAdapter` (`src/adapters/routing-agent-adapter.ts:34`) subscribed
to the agents' events only once, at startup. Every event from an agent added later was dropped. Codex,
Grok and OpenCode are added the same way.

**Fix.** Subscribe to an agent whenever it is added. Until that is deployed, the way out is a restart at a
quiet moment, when all agents answer the startup check in time.

## Things that worked well (keep-list)

- Page files are served in under 20 ms each even at load 48.
- A working directory that does not exist is refused at once with a plain message ("Working
  directory does not exist: …"), and no task is created (June's F12).
- The launch dialog says when the folder is Kookr's own runtime checkout, names the agents already
  working there and offers to open one instead (June's F13).
- `kookr ask` reached the operator and brought back an answer within seconds.

## Suggested priority order

1. **D-F1 and D-F5**: they lose the operator's launches and running work. Server only.
2. **D-F2 and D-F3**: the home page should say when something failed. Needs the operator's approval.
3. **D-F4**: needs a decision on which copy of a playbook wins.

## Session log

- 00:09 — Setup. Dashboard live, integration train running and idle, nothing on `staging` waiting
  for `main`. Earlier dogfooding branches with unpushed commits hold documents only.
- 00:12 — API cross-check, first look at the home page; D-F1 and D-F2 found.
- 00:13 — The operator allowed push, pull request and merge once gates pass. Separately, they asked
  that every UI change be proposed as an artifact and wait for approval.
- 00:16 — D-F1 reproduced with a real Claude process and no prompt sent.
- 00:20 — Launch dialog and missing-folder checks; D-F3 and D-F4 recorded.
- 00:25 — D-F1 and D-F2 fixed in separate worktrees, each with a test that fails without the fix.
- 00:34 — Proposal for the D-F2 and D-F3 interface changes published for the operator; the
  question went out at 00:36, after a first attempt failed to send. Nothing from either is pushed
  before the answer.
- 00:36 — The independent review of the D-F1 fix passed with no blocking finding.
- 01:54 — Kookr restarted on the operator's request, to switch to OpenRouter. Seven running tasks
  survived; one that was still launching was lost.
- 02:08 — The changed home page checked in a real browser. The rows it showed led to D-F5.
- 02:21 — The D-F1 fix merged to `staging` (#4573).

## Not covered

- No new task was launched only for this run, so the reply and rating steps were not exercised.
  Seven of ten task slots were in use and the host was at three times its core count.
