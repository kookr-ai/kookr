# RFC: UX Dogfooding Findings — December 2026, run 4

- **Status**: Draft (living document, updated after every finding)
- **Author**: Claude (Opus 5.6), dogfooding session on the operator's live dashboard
- **Date**: 2026-12-24 (clock times are UTC)
- **Base**: production ran `origin/main` @ `b1b6a8504` at the start and `538b22703` from 04:58, when Kookr
  redeployed itself. Code references are to `origin/staging` @ `0607794f9`.
- **Focus**: none given.
- **Method**: fourth run in one night, so not another tour of the same screens. This run looks at what a restart
  and a launch carry over without telling anyone: the settings and the state passed from one Kookr process to the
  next, and from Kookr to its agents. Secrets were compared by hash and are not reproduced here.

## Findings

### D4-F1. Every agent is handed the operator's alert credentials, and an ordinary command prints them (security) — severity: high

**What happens.** An agent types `env` to look at its settings. The address of the operator's private Discord alert
channel, and often the Telegram bot token, is written into the session's transcript and sent to the model provider.
Anyone holding the Discord address can post in that channel; anyone holding the token can act as the bot.

**Evidence.** Of the 2,884 Claude transcripts on this host (23 November to 24 December), 45 contain one of the two
credentials in a command's output: the Discord address in 44, the bot token in 13. In every case the command listed the environment; none
read the `.env` file. Runs 1 to 4 of this playbook are among them, this run through its own second command. Kookr's own event
files hold further copies of the Discord address: 84 files in `activity`, 99 in `hooks`.

**Root cause.** Two gaps:

1. An agent inherits the whole environment of the server, except a short list of names
   (`NON_INHERITABLE_AGENT_ENV_VARS`, `src/adapters/session-spawn-env.ts:44`). Grok agents get an allowlist instead and are not affected.
2. `redactSecrets` (`src/shared/redact-secrets.ts:124`), which cleans text before it is shown, shared or sent to the helper
   model, knows the shape of a Telegram token but not of a Discord webhook address.

**Fix (built in this run).** Do not pass those two settings to agents: only the server reads them. Add the webhook
shape to the redaction list. This prevents accidents. It is not a security boundary: an agent runs as the same user and can still read
`.env`. The two credentials also need replacing, which only the operator can do.

**Left for the operator.** Agents also inherit model-provider keys, the relay's admin token and the Hermes observer token.
Some projects need the provider keys (`tactiswarm-jepa` reads `KOOKR_OPENROUTER_API_KEY`), so removing them is a decision, not a cleanup.

### D4-F2. Kookr ignores changes to `.env` when it redeploys itself (settings) — severity: high

**What the operator sees.** They change a setting in `.env`. Kookr redeploys itself, as it does after each merge, and still
uses the old value. Nothing says so. Replacing a leaked credential in `.env` would have the same result: alerts would keep going to
the old address.

**Evidence.** The server that started at 04:58 had already received all 48 settings of `.env` from its parent process, before reading the
file. A value received that way wins: with `old-value` inherited and `new-value` in the file, Node's `process.loadEnvFile` keeps `old-value`; without
the inherited one it gives `new-value`. The same server also carries two leftovers: the session id of a dogfooding task that ended at 02:34, and
"switch helper LLM to OpenRouter" as the reason for its restart, which was the reason three restarts earlier. Run 1 met the problem when the operator
changed model provider, and worked around it by building a clean environment by hand.

**Root cause.** The redeploy starts the update script with a copy of the running server's environment
(`src/server/routes/deploy-routes.ts:500`), and the script starts the next server with it. The same happens when an agent runs
`pnpm prod:restart`, because agents inherit the server's environment too.

**Fix (built in this run).** The server records which settings came from `.env`. The restart script removes those before starting the
next server, so the file is read afresh. A value exported in a shell that Kookr did not start still wins, and the server now names in its log
the settings where that happens. The first redeploy with the fix still starts from the old server, so a credential replaced before then needs one restart from a clean shell.

### D4-F3. After every redeploy, a task waiting for its own background job is called stuck (triage) — severity: high

**What the operator sees.** Just after a redeploy, a healthy task moves to "Needs you" with "No activity for 9 min — agent may be
stuck or disconnected". Its last message says what it is waiting for.

**Evidence.** Task `adf194e6` ended its turn at 04:57:58 with one background job running, and Kookr recorded that. The server restarted at
04:58. At 05:00:36 the task was flagged, and at 05:07, when the message above was read, it was the only item in "Needs you".

**Root cause.** Kookr rebuilds its state after a restart by replaying the agents' events, but it leaves out "waiting for a
background job" on purpose (`src/core/watchdog.ts:394`). Replayed events were stamped with the time of the replay, so each restart would have
given an abandoned wait another 45 minutes.

It costs more than a false alarm since tonight. The fix that stops Kookr from closing a task that is still delivering (#4577, run 2) asks for this same
state, so for a waiting task that protection was lost at every redeploy.

**Fix (built in this run).** Each event file records when the event was written. Restore the wait with that time, so the 45 minutes count from when it began.
Replaying the real event file of `adf194e6` up to the restart gives "stuck" at 05:00:36 without the fix and "waiting for background work" with it.

## Things that worked well (keep-list)

- Merged fixes reached production without anyone acting: `main` moved, and Kookr redeployed itself. The interface was away for 35 seconds and the running
  tasks survived.
- Run 1's change to the home page is live: the list is called "Recently finished", and the counts agree with the task list and the API.
- The task page and `kookr peek` both show the last message of a task flagged as stuck, so the false alarm could be checked in seconds.

## Suggested priority order

1. **D4-F2**, because replacing a credential has no effect without it.
2. **D4-F1**, together with new credentials.
3. **D4-F3**.

## Session log

- 04:46 — Setup. The text this task received still says to ask before pushing (D-F4, fourth time). The operator removed that rule in #4156 and
  confirmed it for this chain at 00:13.
- 04:50 — D4-F1 found when this run's own command printed the Discord address. Exposure counted over all transcripts.
- 04:58 — Kookr redeployed itself. The new server's environment led to D4-F2.
- 05:05 — Home page read in a real browser, without clicking on live items. D4-F3 found.
- 05:10 — All three findings fixed on separate branches, server only. For each, a new test fails without the fix.
- 05:28 — Independent reviews. Two fixes passed at once. The `.env` fix was sent back: a setting bash cannot unset could have stopped a
  restart after the old server was gone, and the restart script lost settings it reads later. Both corrected.

## Not covered

- No task was launched, since runs 2 and 3 exercised launch, reply and rating a few hours earlier.
- The fix for agents added after start-up (#4576) is deployed, but every agent answered the start-up check this time, so the case did not occur.
