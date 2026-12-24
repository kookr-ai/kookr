# Auto-Close on Completion Signal

`autoCloseOnSignal` is a per-task policy that makes a task **complete itself**
after its agent's `completion_ready` signal has been pending for a configurable
delay (**default 30 minutes**) — instead of staying open indefinitely until a
human clicks **Complete**.

The delay is the **Auto-close delay** setting (Settings → General,
`autoCloseCompletionReadyDelayMin`, range 1–1440 minutes). The liveness sweeper
reads it live, so a change takes effect on the next tick without a restart. It
governs only the auto-close grace window; the manual-review banner for
non-opted-in tasks is unaffected.

## Every wait before a finished task frees its slot

A task holds a worker slot while it is in progress, finished or not. These are
all the automatic releases, shortest first. "Said finished" means the agent ran
`kookr signal completion-ready`. Defaults are Kookr's; a host can override each
setting in `settings.json`.

| Situation | Released after (default) | Setting | Section |
|---|---|---|---|
| Said finished and own pull request merged, in either order (launched with auto-close) | 2 minutes after the later of the signal and the merge | `mergedFinishedSettleMinutes` (1–60) | [Finished and merged](#finished-and-merged-issues-3930-3983) |
| Said finished, signal still pending, slots are short | 5 minutes, unless the ack reaper's warning (next row) is counting down | none (capacity-pressure soft TTL) | finishedAwaitingAck reclaim (#2355) |
| Said finished, signal still pending (any task) | 6 minutes: 5, then a 60-second warning the operator can veto | `finishedAwaitingAckAckReapMinutes`, `finishedAwaitingAckAckReapGraceSeconds` | finishedAwaitingAck ack reaper (#2170) |
| Said finished, signal still pending (any task, open-PR fail-safe) | 15 minutes | `finishedAwaitingAckTtlMinutes` | finishedAwaitingAck TTL reclaim (#1884) |
| Own pull request merged, no "finished" on record or merge time unknown (launched with auto-close) | 10 minutes after the merge is first seen, or after the agent's last activity if it is still working (at most 2 hours after the merge) | `postMergeCleanupBudgetMinutes` (1–120) | [Delivery-aware auto-completion](#delivery-aware-auto-completion-issue-1560) |
| Said finished, signal still pending (launched with auto-close) | 30 minutes | `autoCloseCompletionReadyDelayMin` (1–1440) | this page, top |
| Said finished, signal still pending (not launched with auto-close) | 120 minutes | `completionReadyTtlMinutes` (5–10080) | [TTL escalation](#ttl-escalation-for-non-opted-in-tasks-issue-1526) |

Once the ack reaper has warned "close in 60s unless kept", it alone closes the
task: the capacity-pressure soft TTL, the 15-minute TTL reclaim and the
meta-task auto-complete wait until that countdown ends, including any time
**Keep it alive** added (issue #4266). A countdown that has already run out
holds nothing back.

Each path has its own protections, described in its section. The settle
path, the auto-close delay and the TTL escalation share one live-work veto:
they defer while a turn is running, the pane shows a human prompt, a viewer has
the task open, or the task holds a confirmed-open PR. The post-merge cleanup
budget path keeps its age-only policy for a silent or hung agent (no live-turn,
pane, or viewer veto), but also defers while the task holds another
confirmed-open delivery PR.

Every row above also defers while the operator has unsent text for the task,
typed in its terminal or in the dashboard reply box, so a task is never closed
under someone writing its next prompt. A draft stops protecting the task after
an hour with no keystroke. If a task is closed anyway (manually, or after that
hour), the dashboard terminal offers the unsent text back when the task is
reopened.

**What clears a pending signal (issue #3954).** The agent raises the signal
from inside a Bash call (`kookr signal completion-ready`), so the hook events
of that same call arrive around the signal and look like a live turn. For
claude-code and opencode tasks they no longer clear it
(`src/server/event-pipeline.ts`):

- claude-code: the signal is cleared by a new user prompt, or by a tool call
  that starts after the signal (a PreToolUse other than the `kookr signal` call
  itself). The closing PostToolUse, tool errors, permission requests and the
  Stop leave it pending, so the rows above act on claude-code tasks too. An
  agent that keeps working after signalling loses the signal at its next tool
  call.
- opencode: only a new user prompt clears it.
- Other agent types: any live turn event clears it, as before.

The settle path does not depend on the pending signal: it reads
`finishedSignalAt`, which records the latest "finished" raise and is kept until
a new user prompt.

## TTL escalation for non-opted-in tasks (issue #1526)

Tasks that did **not** opt in (`autoCloseOnSignal` unset/false — including
`ask-first` delivery) used to hold their concurrency slot indefinitely once
`completion_ready` was pending: the sweep's close policy required
`autoCloseOnSignal === true`, so nothing ever released them without a human.
The 2026-07-24 incident wedged all 12 slots exactly this way.

They now have a bounded lifetime too: when a pending `completion_ready` signal
is older than the **Completion-ready TTL** setting
(`completionReadyTtlMinutes`, default 120, range 5–10080), the sweep completes
the task anyway — regardless of delivery authorization — with
`closeReason: 'ttl_escalation'`. Each TTL escalation (unlike an opted-in close)
writes an `audit.jsonl` row (actor `system:completion-ready-ttl`) and
broadcasts an info alert.

The two thresholds are gated independently: opted-in tasks close after the
Auto-close delay only, and a TTL set below that delay does not accelerate them.

The sweep drains gently: at most 2 auto-closes per batch, at most one batch per
60 seconds — so a backlog of finished tasks releases its slots over minutes
rather than tearing down every session at once.

## Delivery-aware auto-completion (issue #1560)

Autonomous implement-tasks routinely **deliver** — open and merge their PR —
and then hang for hours in the post-merge tail: the branch-delete push triggers
the heavy pre-push gate, CI-rerun loops run unbounded, or the agent waits on
input nobody will give. These tasks had `autoCloseOnSignal` but never raised a
`completion_ready` signal, so nothing closed them until the hung-task reaper
eventually recorded `terminated` — which masked a successful delivery as failure
(umbrella #1545; prod tasks faf7902b / 3a7039c5). The reaper no longer masks
delivery: when it does fire on a delivered-but-hung task it now records the
disposition outcome `delivered_then_hung` instead of a plain `terminated`
(issue #1559). This liveness-tick path is the primary fix; the reaper stays the
hours-later backstop.

The liveness tick now closes that gap. For a running task that **opted into
`autoCloseOnSignal`**, whose **own PR is merged**, and which has **not** raised a
completion signal, once the **post-merge cleanup budget** is exceeded Kookr:

1. raises a `completion_ready` signal through the #1541 signal outbox (durable
   spool write, applied as `source: 'outbox'`), and
2. runs the normal completion lifecycle (`completeTask`) — stamping
   `completionPath: 'outbox_drained'` and generating a digest that **names the
   merged PR number**.

There is no parallel completion surface: the signal rides the existing outbox /
`autoCloseOnSignal` machinery and completion goes through the same `completeTask`
the auto-close sweep uses. Because a merged PR is definitive delivery evidence,
the raise is applied directly rather than through the lesson-decision-gated
outbox drain (#1608), which would otherwise drop a hung agent's signal.

**Attribution is the task's own PR.** Delivery counts only a merged PR
**discovered from the agent's own activity** — a PR the task opened during its
run. A merged PR merely **referenced in the task prompt** (e.g. a prompt "port
the fix from PR #1500") is excluded (`detectedFrom === 'prompt'`), so a live task
that mentions an already-merged PR is never force-completed. A merged PR is also
excluded when it merged **before the task was created**, or when its merge time
(GitHub `mergedAt`) is unknown (issue #3746): the agent sees old PR numbers in
docs, test fixtures and `gh` output, and none of them is its delivery. A merged
PR is excluded as well when it was **opened before the task was created**, or
when its opening time (GitHub `createdAt`) is unknown (issue #3678): a chain
successor that mentions its predecessor's PR, still waiting on auto-merge, is
not completed when that PR merges. A task started to finish an existing PR is
therefore not completed by this path; it completes through its own
`completion_ready` signal. A merged PR is excluded too when **another task
pushed or opened it** and this task did neither (issue #3678): the GitHub scanner
records, per task, the branches its own `git push` reported updating and the PRs
its own `gh pr create` printed. A task that only reviewed, commented on or merged
another task's PR is therefore not completed when that PR merges. This evidence
is saved on each task record (`githubAuthorship`), so it survives a server
restart (issue #4077); when no task left any (for example on records written
before #4077), the PR is judged by the other rules alone. Finally, a merged PR is excluded when
it merged into a branch that is **neither the repository's default branch nor
its integration branch** (`.kookr/delivery-gate.json`, issue #3983), such as a
PR stacked on another feature branch. The server reads both branches per
repository from a local checkout (the default branch from `origin/HEAD`, or once
from `git ls-remote --symref origin HEAD` when the clone has no `origin/HEAD`);
while it does not know the default branch, the base branch is not checked. The
hung-task, hung-suspect and provider-paused reapers share this attribution for
their "delivered" label. The hung-suspect and provider-paused sweeps also have a
label-only fallback that asks GitHub for a merged PR by the task's session branch
(#3578); that fallback applies the same base-branch rule (#4077). When the
tracker has not seen the repository yet (after a restart, or with no tracked
PR), the fallback reads the default branch from the task's checkout itself
(`origin/HEAD`, else `git ls-remote`; #4093), and skips the check only when
that read fails too.

**Only opted-in tasks.** This path fires only for tasks with
`autoCloseOnSignal` — the same population the signal path serves. An ask-first /
human-review task (no `autoCloseOnSignal`) is left to the existing
completion-ready TTL escalation instead, preserving its human-review gate.

The budget is the **Post-merge cleanup budget** setting
(`postMergeCleanupBudgetMinutes`, default **10 minutes**, range 1–120), read live
each tick. Its clock starts when the sweep first observes the merge, so a
just-delivered task always gets one full budget window of cleanup.

An agent that is still working keeps its task. Once the budget has passed, the
task closes only when the agent has reported nothing for a full budget and is not
waiting for its own background commands (such as a push or a review). A wait counts
for up to 45 minutes after the turn that started it, and is forgotten when the server
restarts. Two hours after the merge the
task closes whatever the agent is doing, so an endless check-rerun loop cannot hold
a slot.

While the task
holds another confirmed-open delivery PR (`isHoldingOpenPr === true`), the
budget path defers completion (without using one of the per-tick completion
slots) and resets the budget clock so the later PR gets its own cleanup window
once it merges; a single-PR task (or an unfetched PR reference, where the hold
is unknown) still auto-completes on the normal 10-minute budget once its agent is idle. A simulated
post-merge hang self-completes within ~15 minutes (10 min budget + polling
slack) — well before the hung-task reaper's hours-long threshold, which stays
the backstop. The sweep drains gently (≤2 completions per batch, ≥60 s between
batches), matching the completion-ready auto-close sweep.

## Chain ended without a handoff (issue #3678)

A self-continuation chain task (playbook parameter `selfContinuation=true`, or
the prompt markers the `chain-handoff-stop` hook reads) should end its unit by
spawning its successor or by recording why the chain stops. When such a task is
completed while it is still running and has neither, by this sweep, by an
operator or by any other completion path, the server records it (completing a
task that already ended, for example one the reaper terminated, is not marked): the task gets
`chainEndedWithoutHandoff: true`, its completion digest starts with the bullet
"Chain ended without successor or stop reason", and `audit.jsonl` gets a
`task.chainEndedWithoutHandoff` row naming the actor. A child task, or any
signal the task itself recorded, counts as a handoff, as in the hook. The sweep
checks the task as it was before it raised its own `completion_ready`.
Playbook-chain iterations and active Ralph loops are never marked.

## Finished and merged (issues #3930, #3983)

When a task launched with `autoCloseOnSignal` says it is finished and its own
pull request has merged, the merged pull request is the proof of delivery and
nobody needs to look first. The delivered-completion sweep completes such a task
once the **settle time** has passed since the later of the "finished" signal
and the merge (`mergedFinishedSettleMinutes`, default **2 minutes**, range 1–60, read live
each tick), instead of waiting the 10-minute cleanup budget.

- **The pull request.** The same attribution as the cleanup budget: a PR from the
  task's own activity, opened and merged after the task was created, into the
  repository's default branch or its integration branch: a PR merged into
  `staging` counts like one merged into `main`.
- **The signal.** It can come before or after the PR's GitHub `mergedAt`. A
  "finished" raised before the merge (for example when GitHub auto-merge merges
  the PR later) starts the settle time at the merge. A new user prompt ends the
  record, because the task is working again (see [New work after
  delivery](#new-work-after-delivery)). Without a known `mergedAt` the
  task stays on the cleanup budget.
- **Protections.** Before completing, the sweep re-reads the task and defers
  while a turn is running, the pane shows a human prompt or permission dialog,
  a viewer has the task open, or the task holds a confirmed-open PR (the
  completion-ready sweep's live-work veto). An active Ralph loop or a paused
  provider blocks it too. The two-per-minute cap is shared with the cleanup
  budget path, and a deferred task does not use one of the two places.
- **Trail.** The `task.deliveredAutoComplete` audit row carries
  `reason: 'finished_after_merge'`, the PR number and URL, `settleMs`, and
  `elapsedSinceFinishedMs` (counted from the later of the signal and the
  merge). Budget-path rows carry
  `reason: 'post_merge_budget_exceeded'`, `budgetMs` and `elapsedSinceMergeMs`.
  The completion digest and the info alert name the PR and the settle time.

### New work after delivery

A delivered task can be put back to work: the operator reopens it, or sends it
a new message after it said it was finished. Its merged pull request still
belongs to it, but it describes the work already done. So both actions record
when new work was asked for (`newWorkRequestedAt` on the task), and the
cleanup-budget path no longer completes the task over a pull request merged at
or before that time (classifier reason `new_work_after_delivery`). Before this,
such a task was closed seconds after the operator's message, or about
10 minutes after every reopen, while still in use.

The task still completes normally when it says it is finished again (the settle
path above, or the signal paths), or when a pull request it opens later
merges and the cleanup budget runs out. If it goes idle without saying so,
only the hung-task reaper ends it. Only the operator's reopen (`kookr reopen`,
the dashboard) records new work; crash recovery, the interrupted-tasks resume
after a restart and account switches, which reopen a task internally, do not.

A "finished" signal with no merged PR is unchanged: it goes through the
signal-based paths in the table above. Tasks launched without auto-close are
unchanged too.

## Dirty-worktree visibility (issue #1580)

Completion runs the worktree-cleanup guard cascade
(`inspectWorktreeCleanup` → `WorktreeCleanupVerdict`) and **preserves** a
worktree it finds dirty (blocker `uncommitted-changes`) rather than discarding
uncommitted work. The two completion modes differ only in **who sees that
verdict**:

- **Interactive completion.** A human clicking **Complete** sees the dirty
  summary in the completion dialog before deciding (post-#1436:
  `CleanupWorktreeOption`, `WorktreeDirtySummary`). The signal is surfaced.
- **Headless completion.** The auto-close sweep
  (`autoCloseStaleCompletionReadyTasks`) and the delivery-aware paths above run
  with **nobody at the dialog**, so the same dirty preservation used to happen
  silently — a task could reach `completed` with a heavily-dirty worktree and no
  one would notice (the #1548 retro observed a task completed with 213 dirty
  files and 0 unpushed commits).

> **Silent-failure guard (issue #1712).** Before completing, `completeTask`
> inspects the terminal turn: a run that made **zero tool calls** and whose final
> message is a provider/transport error (`529` / `API Error` / 429 / 5xx / rate
> limit) is reclassified to `terminated` / `provider_transient` rather than
> `completed`, so a headless auto-close can no longer stamp a silent provider
> failure as success. Schedule-provenance failures are auto-retried up to twice
> (bounded backoff, `retryOf`/`retryAttempt` lineage) and, once the budget is
> spent, raise a critical operator alert plus a durable `task.retryExhausted`
> audit row.

The headless completion paths now **surface, rather than block** — both the
completion-ready auto-close sweep and the delivery-aware auto-complete. Before
completing a task, each reuses the exact `inspectTaskWorktrees` verdict the
dialog reads; if any worktree holds uncommitted changes it emits a finding a
human sees without opening the dialog:

- an `audit.jsonl` row, `type: task.completedWithDirtyWorktree`, actor
  `system:dirty-worktree-guard`, carrying the total dirty count and a
  per-worktree breakdown, and
- a broadcast `alert` (severity `warning`) on the existing alert channel naming
  the task and the dirty summary.

**Why surface and not block:** the auto-close sweep exists to free the slot a
finished task holds, and the operator who enabled `autoCloseOnSignal` asked for
exactly that teardown. Blocking the close would wedge the slot indefinitely.
Surfacing keeps the work (the worktree is still preserved, not discarded) *and*
makes the leftover state visible. Surfacing the finding never fails the
completion it reports on — an inspection or broadcast error is logged and
swallowed. There is no second dirty-detection path: the finding reads the same
verdict machinery the dialog does.

## Why it exists

Kookr caps the number of concurrently running tasks (`MAX_ACTIVE_TASKS`, default
`10`). A task counts against that cap while its launch is in flight (a short-lived reservation) and for as long as it is `inProgress` — which
includes the window *after* the agent has finished its work but before anyone has
manually completed it. In automated, long-running workflows (self-continuation
chains, batch issue implementation), finished-but-unreviewed tasks accumulate and
eventually fill every slot, so newly launched tasks are queued (`pending`) and
the chain stalls.

`autoCloseOnSignal` bounds that human-review window: the agent declares "done,"
Kookr keeps the signal visible for the configured Auto-close delay (default 30
minutes), then completes the task and promotes the next queued one if nobody
acted first.

**Dense self-continuation chains need an immediate complete.** The auto-close
grace is a backup for interactive/human-review workflows. Chains that spawn a
successor every few minutes must free the parent slot **as soon as the child is
confirmed** — typically `POST /api/tasks/:id/complete` after
`completion-ready` — or several finished parents stay `inProgress` at once and
the active-task cap fills. See the `self-continuation-task` skill section
"Releasing the Task Slot (immediate close; auto-close is backup only)".

## The completion signal

The signal itself is the existing agent → user channel (see
[CLI: `kookr signal`](./cli.md)):

```bash
kookr signal completion-ready --note "PR #123 merged"
```

- **Without** `autoCloseOnSignal`: the signal only *surfaces* — the dashboard
  shows a banner and emphasizes the **Complete** button. The task stays open; the
  user decides. This is the default, unchanged behavior.
- **With** `autoCloseOnSignal`: the same signal starts the **auto-close grace
  period** (the configured Auto-close delay, default 30 minutes). If the task is
  still in progress after the delay, Kookr runs the normal completion lifecycle
  (stops sessions, applies the saved worktree-cleanup setting, generates the
  completion digest), and promotes the next pending task.

> **Signal only when work is truly finished.** Under `autoCloseOnSignal` the
> signal starts the close timer, so signalling mid-work can still close the task
> later if nobody intervenes. The Stop nudge hook already reminds agents to
> signal only when the task is fully complete.

## Enabling it

There are three ways to set the policy at launch. All set the same per-task
boolean, stored on the task record.

### 1. Playbook frontmatter

```yaml
---
name: Implement GitHub Issue
autoCloseOnSignal: true
---
```

Every task launched from the playbook gets the policy. This is how the bundled
**Implement GitHub Issue** playbook (`plugin/playbooks/implement-github-issue.md`)
ships it. See [Playbooks Reference](./playbooks.md).

### 2. `kookr spawn` flag

```bash
kookr spawn --auto-close-on-signal "implement issue #42, then signal completion-ready"
```

### 3. HTTP API

`POST /api/tasks` accepts an `autoCloseOnSignal` boolean in the request body. See
[API Reference](./api.md).

## Inheritance (the important part)

A task launched with `autoCloseOnSignal` **propagates the policy to autonomous
successors spawned with its task id as `parentTaskId`** — automatically, on the
server.

This matters because self-continuation chains are deliberately *memory-free*: task
N+1 starts cold and cannot read task N's transcript or arguments. Relying on the
agent to remember and re-pass a flag in every successor launch would be fragile.
Instead, inheritance reads the parent's policy from durable task state, so the
whole chain keeps the behavior with **no per-successor configuration**.

An attended user relaunch is the exception: it retains `parentTaskId` for
history and relation projections, but does not inherit `autoCloseOnSignal` or
`unattended`. An explicit value supplied by the relaunched playbook still wins.

### Resolution rules

When a task is created, its effective policy is resolved as follows:

1. **Explicit value wins.** If the launch sets `autoCloseOnSignal` (to `true`
   *or* `false`), that value is used verbatim.
2. **Otherwise inherit for autonomous children.** If `autoCloseOnSignal` is
   unset, the task has a `parentTaskId`, and it is not an attended user
   relaunch, it inherits the parent's policy.
3. **Otherwise off.** No explicit value and no (auto-close) parent ⇒ the policy is
   off.

Inheritance follows the **parent pointer**, which is one hop. Because each task in
a chain spawns the next with itself as parent, and each successor inherits, the
policy effectively flows down the entire chain — every link copies the resolved
value onto its own record, so a grandchild inherits from its (already-inheriting)
parent.

### Opting a successor out

To stop the policy at a specific successor, set it explicitly to `false`:

```bash
kookr spawn --no-auto-close-on-signal "..."
```

An explicit `false` is honored over the inherited `true` (rule 1). It does **not**
re-enable downstream: a successor of that opted-out task inherits `false`.

### Inheritance examples

```
A (--auto-close-on-signal)        → autoCloseOnSignal = true   (explicit)
└─ B (spawned by A, no flag)      → true                       (inherited from A)
   └─ C (spawned by B, no flag)   → true                       (inherited from B)
      └─ D (--no-auto-close...)   → false                      (explicit override)
         └─ E (spawned by D)      → false                      (inherited from D)
```

```
P (no flag, no parent)            → false
└─ Q (--auto-close-on-signal)     → true                       (explicit; parent off)
```

## Behavior details

- **Ralph loops.** A `completion_ready` signal on a task with an active Ralph loop
  is not swept by delayed auto-close; the signal stays visible for the
  Ralph-aware lifecycle path. Ralph playbooks should write a Phase 9 verdict,
  not rely on the signal.
- **Not yet in progress.** If a task somehow signals before it is `inProgress`,
  auto-close is skipped; the signal is still recorded so the manual-review banner
  appears as a fallback.
- **Failures are non-fatal.** If completion fails for any reason, the agent's
  `kookr signal` call still succeeds (the signal is recorded). The agent is never
  blamed for a server-side completion error.
- **Terminal tasks.** Signalling a task that is already terminal is rejected
  (HTTP 409), exactly as before.

## Related

- [CLI Reference](./cli.md) — `kookr spawn`, `kookr signal`
- [Playbooks Reference](./playbooks.md) — frontmatter fields
- [API Reference](./api.md) — `POST /api/tasks`, `POST /api/tasks/:id/signal`
- `plugin/skills/self-continuation-task/SKILL.md` — chain authoring guidance
