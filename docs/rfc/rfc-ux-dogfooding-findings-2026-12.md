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

**Suggested fix.** Give Claude the longer start-up wait Antigravity already received for the same
reason (#4486, 90 seconds). A fast start is not slowed, because the wait ends as soon as the input
box appears. Keep refusing to type into a dialog that really is still open.

### D-F2. A launch that failed is listed as "Recently completed", and its reason reads "unknown" (data trust) — severity: high

**Evidence.** At 00:17 the home page listed this chain's failed first start under "RECENTLY
COMPLETED: UX Dogfood Loop, 8m ago". The page's "COMPLETED" tile read 19, while the API had 14
completed and 7 terminated tasks at 00:12. The task record contradicts itself: `terminationReason`
is `unknown`, while `disposition.reason` is `launch_error` with the full explanation.

## Things that worked well (keep-list)

- Page files are served in under 20 ms each even at load 48.

## Session log

- 00:09 — Setup. Dashboard live, integration train running and idle, nothing on `staging` waiting
  for `main`. Earlier dogfooding branches with unpushed commits hold documents only.
- 00:12 — API cross-check, first look at the home page; D-F1 and D-F2 found.
- 00:16 — D-F1 reproduced with a real Claude process and no prompt sent.
