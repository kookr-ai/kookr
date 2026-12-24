# RFC: UX Dogfooding Findings — December 2026, run 5

- **Status**: Draft (living document, updated after every finding)
- **Author**: Claude (Opus 5.6), dogfooding session on the operator's live dashboard
- **Date**: 2026-12-24 (clock times are UTC)
- **Base**: production ran `origin/main` @ `136cdadac` at 06:30. Code references are to `origin/staging` @ `d16acacb9`, from which
  this branch and the fixes were cut, because it holds run 4's fixes, not yet in production.
- **Focus**: none given.
- **Method**: fifth and last run of one night. Runs 1 to 4 covered launching, the home page, completing and restarting. This run
  looks at what a task leaves behind for the operator when it ends: its questions, and the warnings about it. Read-only on the
  live system: no task launched, and no live question answered or withdrawn. It closes with the state of every December finding.

## Findings

### D5-F1. Kookr says "Still waiting for your answer" when nothing is waiting any more (questions) — severity: medium

**What the operator sees.** Their phone repeats "⏰ Still waiting for your answer". They answer, and only then read "Recorded.
The task has ended, so nothing was typed into it." `kookr brief` does not say it beforehand either: the task "asks you a question".

**Evidence.** Kookr keeps questions for seven days. Of the 21 stored, one was Kookr's own and two never reached Telegram. The other 18:

| Outcome | Questions |
|---|---|
| Answered, and the answer reached the task | 6, all answered within 10 minutes |
| Answered, but the task had ended | 3, answered after 1, 17 and 21 hours |
| Expired after two days without an answer | 5 |
| Still open | 4, all from tasks that have ended |

A finish time is stored for the tasks behind 14 of the 18. Their questions caused 48 reminders, and 36 of those were sent after the task had ended.

One example: "Computer is available — Arm 0 training finished cleanly […]. Ready to resume?" was asked on 20 December at 12:21. The agent's last
recorded event came five seconds later. After seven reminders the operator chose "Resume now", 21 hours after the question, and no agent
received it. (No finish time is stored for this task. Its agent recorded nothing more, and the answer was not delivered, so it had ended or been
relaunched.) A folder for
a later training arm in the same project, `runs/era3_c4/era3_arm1_s43`, is dated 20 December, 20:12, so the work may already have moved on
by then; whether it is the same experiment was not established.

**What is not wrong.** Keeping such a question open is intended: the operator asked that a task carry on and take the opinion later
(#3920, #3926). They also chose the reminder schedule (#3929). Only the wording is wrong.

**Root cause.** The server knows when the task has ended, and Lucy, the dashboard's assistant, says so. The reminder (`reminderText`,
`src/server/asks/ask-service.ts:887`) and the list behind `kookr brief` (`src/server/operator-inbox.ts:276`) do not check.

**Fix (built in this run).** Once the task has ended, the reminder reads "Question still open: asked 5 h ago, closes in 19 h. The task
that asked has ended. Your answer will be recorded, but not sent to an agent unless you reopen the task first." `kookr brief` and `/brief` on Telegram say the same. The schedule
is unchanged.

The dashboard is already right: "Needs you" leaves out the questions of ended tasks, and Lucy's panel lists them apart, as opinion requests.

### D5-F2. In a chain, the next run cannot receive an answer or withdraw an outdated question (questions) — severity: medium

**What the operator sees.** Four questions are open. Three come from earlier runs of this chain. One of them asks "Restart now?", although Kookr
has restarted four times since, and has run the fix that makes this restart unnecessary since 04:58.

**Evidence.** Run 2 asked it at 02:45 and ended at 03:57. Run 4 noticed at 05:18 that it was out of date, but could only ask a new question
whose background text says that it "replaces the earlier question". The old one stays open.

**Root cause.** Among tasks, only the one that asked may withdraw a question (`src/server/routes/ask-routes.ts:201`), and an answer is typed
only into the session that asked, or one that resumed it (`src/server/asks/ask-service.ts:710`). Both rules are deliberate: another task never saw the question.
But a chain is one piece of work spread over several tasks, and Kookr knows which tasks belong to it.

**Suggested fix.** Let a later run of the same chain withdraw an earlier run's question, and list the earlier runs' questions and answers at the start
of the next run's prompt. Not built: it changes who may act on a question, which is the operator's decision.

### D5-F3. After a restart, Kookr reports a damaged terminal connection until the next restart (health) — severity: medium

**What the operator sees.** `kookr ops digest` warns "terminalBackend.status=degraded". The warning is about a session that worked for almost an hour
after the restart and has since ended.

**Evidence.** After each restart Kookr checks that every agent's terminal still delivers output. In the last four restarts, 8 of
17 checks ended in "unverified". Every time, the agent recorded new events within about two minutes of the restart: all eight were working.
The session in the current warning, `kookr-e267ae8b`, belonged to
run 4, which opened and merged pull requests after it. It ended at 06:22, and the warning was still there afterwards.

**Root cause.** In seven of the eight, the agent was silent for the few seconds of the check, which looks the same as a broken connection. That is
hard to avoid. (In the eighth, Kookr could not confirm that the process was the agent.)
But nothing withdraws the finding later: a recovery clears three other kinds of fault and leaves this one out on purpose
(`isRecoverableSessionFault`, `src/adapters/terminal-backend.ts:140`).

**Fix (built in this run).** Withdraw the finding when that terminal delivers output again, or when the session ends. Another fault that is still current is then
reported instead. A process that could not be confirmed stays reported until its session ends.

## State of the December findings

"Production" means the commit production runs at 06:30 (`136cdadac`) contains the fix. Everything marked **Open**
is collected in issue #4589, because no run of this chain follows.

| Finding | State |
|---|---|
| D-F1 slow Claude starts were killed | Fixed, in production (#4573) |
| D-F2 failed launch listed as completed | Fixed, in production (#4579) |
| D-F3 task naming failed silently | Cause removed (new model provider); the approved warning was left out by run 1 for that reason |
| D-F4 a playbook runs an old copy of itself | **Open**, fifth run in a row; needs a decision |
| D-F5 / D3-F3 Antigravity stopped after three minutes | Fixed, in production (#4576) |
| D2-F1 tasks closed while still delivering | Fixed, in production (#4577) |
| D2-F2 / D3-F2 wrong record of who closed a task | Fixed, in production (#4583). **Open**: a chain still counts a cut-off run as healthy |
| D2-F3 nothing visible while an agent starts | **Open**; mock-ups sent, no answer yet |
| D2-F4 wrong error text for a file given as folder | **Open** |
| D3-F1 failed launches vanish from their project | Fixed, in production (#4583) |
| D3-F4 squeezed help text in project settings | **Open**; dashboard change |
| D4-F1 alert credentials handed to agents | Fixed on `staging` (#4587). **Open**: the operator must replace both credentials |
| D4-F2 `.env` changes ignored on redeploy | Fixed on `staging` (#4588) |
| D4-F3 waiting task called stuck after a redeploy | Fixed on `staging` (#4585) |
| D5-F1 "Still waiting" after the task ended | Fix built on branch `fix/ended-task-questions`, delivered with this report |
| D5-F2 a chain's next run and earlier questions | **Open**; needs a decision |
| D5-F3 terminal reported as damaged until the next restart | Fix built on branch `fix/stale-degraded-backend`, delivered with this report |

## Things that worked well (keep-list)

- An answer given within ten minutes always reached the agent.
- Kookr never pretends an answer was delivered: the closing message on Telegram states what happened.
- Everything needed to trace a week-old question was still there: the question, its reminders, the answer and the task's events.
- The fixes of runs 1 to 3 reached production the same night.

## Suggested priority order

1. **Replace the Discord webhook and the Telegram bot token** (D4-F1), once #4587 and #4588 are in production.
2. **D5-F2** and **D-F4**: two decisions about how chains and playbooks behave.
3. **Dashboard changes, proposed together**: D2-F3 and D3-F4.
4. **D2-F4** and the rest of **D2-F2**: small corrections.

## Session log

- 06:20 — Setup. The text this task received again says to ask before pushing (D-F4). The operator removed that rule in #4156 and confirmed it for
  this chain at 00:13.
- 06:21 — This run's first command printed the environment, and with it the Discord address, as in runs 1 to 4. The fix (#4587) is not in production
  yet, so this says nothing against it.
- 06:24 — `kookr brief` listed four questions, all from ended tasks. The integration train is running and idle; four commits on `staging` wait for `main`.
- 06:30 — All stored questions matched with their tasks. D5-F1 and D5-F2 found; D5-F3 followed from the `kookr ops digest` warning.
- 06:38 — Both fixes built on separate branches, server and command line only. The new tests fail without them. Independent reviews started.
- 06:50 — The review of the D5-F3 fix blocked it: withdrawing one report could hide another fault. Corrected. The review of this report blocked it for a
  false claim about the dashboard, made from reading one line of code. Corrected here and in #4589.

## Not covered

- The dashboard was not opened. Statements about it come from the code and from runs 1 to 4.
- No reminder was sent through a real Telegram chat; the new text is covered by tests with a stand-in.
