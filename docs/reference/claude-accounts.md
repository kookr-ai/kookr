# Claude accounts and account switching

Kookr can run Claude Code tasks on more than one Claude subscription, and can
move a task from one subscription to another while it runs. Use it when one
host has access to several plans (a personal Max plan and a team plan, say) and
a usage limit on one of them should not stop the work.

## How it works

Claude Code reads an OAuth token from the `CLAUDE_CODE_OAUTH_TOKEN` environment
variable and prefers it over the login stored in `~/.claude/.credentials.json`.
`claude setup-token` prints such a long-lived token for the account you are
signed in to in the browser.

Kookr keeps named tokens in a registry and gives a task's agent the token of
the account the task is on. Everything else stays shared: settings, plugins,
and the `~/.claude/projects` transcripts. Because the conversation is a local
transcript, a task moved to another account continues the same conversation
with `claude --resume`.

The account named `host` is the host's own `claude login`: no token is
injected. It always exists and it is the default, so a host that never adds an
account behaves exactly as before.

## Adding accounts

On any machine with a browser, sign in to the subscription you want and run
`claude setup-token`. Then, on the Kookr host:

```bash
claude setup-token | kookr account add work     # pipe the output in, or
kookr account add personal                      # paste the token when asked
kookr account test work                         # one tiny request on that account
kookr account list
```

`kookr account add` reads the token from stdin, never from the command line,
and finds it inside the full `setup-token` output. `kookr account list` never
prints a token, only its last four characters. Running `add` again with an
existing name replaces its token.

`kookr account test` also prints the account's plan usage at that moment on
the same line, for example `Claude account "work" works. (5h 56%, 7d 99% near
limit)`. "near limit" is Claude Code's own warning that the window is close to
its limit. With `--json` the windows are in `details.quota`.

The registry is `~/.kookr/claude-accounts.json`, readable by your user only
(mode `0600`). It is shared by every Kookr instance of that user (prod on 4800
and dev on 4801), like `~/.claude` is. `KOOKR_CLAUDE_ACCOUNTS_FILE` moves it.

## Choosing the account for new tasks

```bash
kookr account default work                 # new tasks run on "work"
kookr spawn --account personal "Tidy the docs"  # this task runs on "personal"
kookr account default host                 # back to the host login
```

`--account` implies `--agent claude-code`. A task is pinned to an account at
its first launch (the `--account` it was spawned with, else the default at
that moment; nothing is pinned while no account is registered), stored as
`metadata.claudeAccount`. Changing the default later does not move tasks that
already started; crash recovery, queue promotion and Reopen all relaunch a task
on its pinned account.

## Switching a task

```bash
kookr account switch <taskId> personal
```

- **Running task:** Kookr stops its agent and relaunches it in place on the new
  account, continuing its conversation. The task keeps its worktree, branch,
  issue claims and parent; the switch itself never cancels it. (If the
  relaunch then fails, the task is cancelled like any failed launch, and the
  command reports `relaunch_failed`.) The agent is told the process
  was restarted and to re-check its state, and an agent that was waiting for an
  answer is told to ask again. If no slot is free the task waits in the queue
  and the command says so. The resume request of a queued task is held in
  server memory, as for Reopen: if the server restarts before the task
  relaunches, it starts fresh from its prompt.
- **Task not running** (pending, finished, reaped): only the pin changes. The
  next launch, for example `kookr reopen`, uses the new account.

A switch is refused for a task that is not Claude Code, for an active Ralph
loop (every iteration starts fresh, so there is no conversation to move), and
for a running task that has not recorded a conversation yet or whose
transcript is gone (relaunching it would start over from the prompt). Each switch writes a
`task.claudeAccountSwitch` row to `audit.jsonl`.

The server side is `POST /api/tasks/:id/claude-account`; see the
[API reference](api.md#post-apitasksidclaude-account).

## Usage limits and the quota gate

Kookr's plan-quota admission gate (and the quota bars in the sidebar) reads
the usage of the host login only. A launch on another account is therefore not
refused or rotated to another agent because the host account is exhausted.
Kookr does not follow the usage of other accounts over time: it sees an
account's usage only when that account is tested (below), and the gate never
reads it. Claude Code reports a usage limit on the account a task runs on in the
usual way, and the task shows as provider-paused. Switching it to another
account is the way out.

When new tasks default to another account, the soft-quota orchestration pause
no longer reads the host's usage either: `GET /api/orchestration/status`
reports the quota sample as unsupported. The sidebar quota bars and the soft-quota orchestration sample still show the
host's usage only. The timers that reclaim a provider-paused task use the reset
time of the account the task runs on when automatic failover has marked that
account out of quota (below). For an account with no mark they have no reset to
wait for and apply their usual limits (never past the hard limit, 2 hours by
default).

## Automatic failover (opt-in)

Off by default. When one account hits its usage limit, Kookr can move the task
to another account for you. You choose which accounts it may use, and in what
order, with the `claudeAccountFailoverOrder` setting (`~/.kookr/settings.json`,
or `PUT /api/settings`), for example `["pro", "team"]`. An empty or missing list
means the feature is off. Only accounts in the list are used, so Kookr never
spends a subscription you did not name; a name that is not registered is
skipped. The list is read live, no restart needed.

What triggers a move. A running claude-code task whose own Claude Code reports
a usage limit: a `stop_failure` with error `rate_limit`, `rate_limit_error`
(or another `rate_limit...`) or `quota_exceeded`. Nothing else triggers it:
rate-limit wording that only appears in the pane, in tool output or in a
message does not (an agent that read about a rate limit is not rate limited),
and neither do billing errors or sign-in failures, which another account would
not fix. These are the same signals the provider-pause detection treats as a
real pause; see [#4233](https://github.com/kookr-ai/kookr/issues/4233).

What happens. The task is moved with the same command as `kookr account switch`:
in place, conversation resumed, worktree and claims kept, and the move is
written to `audit.jsonl` as a `task.claudeAccountSwitch` row with
`actor.source` set to `auto-failover`. The target is the first account in the
list that the task has not already run on; each account is tried at most once
per task. If the move fails (for example the task has no recorded conversation
to resume), automatic recovery is turned off for that task. A refused move
leaves it provider-paused like before; a move that stopped the agent and then
failed to relaunch it cancels the task, as any failed launch does. A limit the
agent already worked through (it ran tools or received a prompt after the
`stop_failure`) is not acted on, and at most three tasks move per liveness
tick, so a burst of paused tasks does not hold the tick up. The task's history is in
`metadata.claudeFailover` (`tried`, and `autoRecoveryOff` after a failure).

Out-of-quota state and moving back. A usage-limit stop marks the account the
task was on as out of quota. The hold lasts until the reset time in the
`stop_failure`'s own message when Kookr can read it with confidence (a clock
time such as `resets 3pm` or `resets Mon 9am` in the host's time zone), else
5 hours, the length of Claude's short window. This only dates a pause the
first-party error already caused; it never triggers a move. Accounts marked out
are skipped as targets, so tasks are not moved onto an account that would stop
at once; when every listed account is out, a task stays where it is, paused as
before. The state is kept in memory and in `<kookrDir>/claude-account-quota.json`,
so a restart does not forget it. A successful **Test** in Settings clears the mark early (`kookr account test`
runs on its own and does not reach the server).

A task moved off account A remembers it in `metadata.claudeFailover.reclaim`.
Once A is no longer marked out, the task is moved back to A with the same
command (its audit row says `actor.source: auto-failover-reclaim`) and its tried
list starts over, but only when it needs it: it is stopped on a usage limit right
now with no other account to go to, or the account it is on is itself marked out.
A task running fine on the second account is not restarted when the first one
returns. If A is marked out again meanwhile, the task stays where it is, and a
failed move back turns automatic recovery off for the task. Moves and moves back
share the limit of three tasks per tick. A move you make yourself (the dashboard's Move back, `kookr account switch`) starts that history over, so a later limit can fail the task over again.

New launches. With a failover list set, a launch that names no account and whose
default account is marked out of quota starts on the first account in the list
that is not marked out (pinned like any explicit choice). A default that is not
marked out is used as before, and when every listed account is out the launch
stays on the default. A launch that names an account is never rerouted.

The provider-pause reclaim timers (the hold on a known reset, the soft and hard
limits and the scheduled resume of a claimed issue) read the reset of the account
the task runs on from this same state, not the host's.

## From the dashboard

Everything above also works without a terminal:

- **Settings -> Accounts** lists the accounts (never a token), marks the default, and lets you add an account, replace its token, give it a label (for example its email address), choose the default and remove it. Paste the whole output of `claude setup-token`; Kookr finds the token inside it. A token is write-only: once saved it is never shown again, only its last four characters.
- **Test** on an account sends one tiny request and reports one of four results: **works**, **out of quota** (the account signed in but its plan limit is reached; the line shows when it resets), **sign-in failed** (the token was refused: expired, revoked or mistyped), or **test failed** for anything else (the `claude` CLI missing, a timeout), with its first line. An account that is out of quota keeps its Test button, so you can check whether its quota is back. A test also reads the account's 5-hour and 7-day usage from Claude Code's answer and shows it with the same bars as the host login, under the account in Settings and in the footer popover, with the time it was measured. The bars grey out five minutes after the test, even if the page stays open; test again for current usage. A window Claude Code marks as close to its limit turns the account's status into **Near limit**. Kookr keeps this reading in the page only, so a reload clears it.
- **Switch to the next account automatically** (shown once a second account exists) is the failover list above: add accounts, reorder them with Up and Down, remove them. An empty list is off. It saves `claudeAccountFailoverOrder` through `PUT /api/settings`.
- The **sidebar footer** shows the account new tasks will run on and lets you change it, once a second account exists. Tasks already started keep their account.
- A claude-code task shows an **account badge** once a second account exists. Its menu moves the task to another account, as `kookr account switch` does: a running task restarts in place and continues its conversation. A task stopped by a usage limit shows a banner offering to continue on an account not known to be out of quota. A queued task launched on *Default* reads **Default (name)** until it starts, because the account is recorded on the task only at launch; pinning it to any account from the menu, the default included, keeps it there.
- A task on an account that is marked out of quota shows an **Out of quota** chip next to its account badge (hover for when the hold ends), and the badge menu marks such accounts. A task that automatic failover moved shows **Moved from X to Y** with a **Move back to X** button (disabled while X is still marked out); it uses the same command as the badge menu. The list of recent switches is not shown: it is in `audit.jsonl` but no route serves it yet.
- The **Launch** form has a **Claude account** picker for claude-code tasks; leaving it on *Default* uses the default at launch time.
- Moving a task from the dashboard goes over the dashboard's own connection (the `switchClaudeAccount` WebSocket command), so it works whether or not `KOOKR_SUPERVISOR_TOKEN` is set. It runs the same command as `kookr account switch` and writes the same `task.claudeAccountSwitch` audit row. The HTTP endpoint `POST /api/tasks/:id/claude-account`, which the CLI uses, still needs the supervisor token when one is set.
- The account list reloads when the dashboard reconnects to the server and when its window regains focus, so an account added with `kookr account add` shows up without reloading the page.
- `kookr account add <name> --label <text>` sets the same label from the terminal, and `kookr account list` shows it.

The dashboard changes the same registry file as the CLI, through the owner-only [`/api/claude-accounts`](./api.md#claude-accounts) routes.

## Limits and safety

- Removing an account (`kookr account remove`) does not touch running agents,
  but a task pinned to it will not launch again until it is switched. Kookr
  never falls back to the host login on its own, because that would spend a
  subscription you did not choose.
- A launch on a registered account blanks `ANTHROPIC_API_KEY` and
  `ANTHROPIC_AUTH_TOKEN` for that agent: Claude Code ranks both above the OAuth
  token, so an API key in the server's environment would otherwise be billed
  instead of the chosen subscription.
- Subagents of a task run inside its Claude Code process and use its account.
  A child task spawned with `kookr spawn` is a new task and gets the default
  account unless it passes `--account`.
- Tokens live in the registry file and in the environment of the agent process
  that uses them. They are not written to `tasks.json`, logs or API responses.
- Only Claude Code tasks have accounts. Codex, Grok Build and opencode are
  unaffected.

## What has been tested

Verified on Claude Code 2.1.330: the environment token overrides the stored
login, and a bogus one fails with a 401 rather than falling back to it; an
empty `ANTHROPIC_API_KEY` counts as unset. In a live run, a task launched on an
account whose token was invalid got past the host quota gate, failed with a
401, and was switched to `host`. It relaunched in place with
`claude --resume`, kept its conversation (it still knew a word given only in
its first prompt) and finished. Resuming a conversation that already has
assistant turns under a second real subscription has not been tested.
