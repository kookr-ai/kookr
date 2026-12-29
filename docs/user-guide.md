# User Guide

Kookr is a supervision surface for many AI coding agents. The main workflow is: launch or discover work, watch findings, respond to the highest-priority agent, then move on.

## Dashboard Concepts

**Findings** are the main queue. A finding means Kookr believes a human response may unblock an agent or prevent wasted work.

**Tasks** are the unit of work. A task has a prompt, working directory, agent session, lifecycle state, and optional completion criteria.

**Terminal panel** is the live attach surface for the selected agent's managed `dtach` session. It replays recent output and streams live bytes. To show the agent a picture, drag an image onto the terminal, or copy a screenshot and choose **Paste** from the terminal's right-click menu: it appears in the agent's prompt as an attachment, and you press Enter when your message is ready. (Plain Ctrl+V goes to the agent itself, which reads the clipboard of the machine Kookr runs on.) (`dtach` is a small Unix tool, in the family of `screen` and `tmux`, that keeps a process running after whatever started it goes away — which is why an agent survives a browser refresh or a Kookr restart.)

**Ralph loops** are tasks that repeat. Instead of running a playbook once, a Ralph loop relaunches it in a fresh agent iteration over and over until its completion criteria are met or it escalates for a human. Each pass is one iteration, recorded in the loop's iteration log.

**Healthy agents** are still visible, but they are not the focus. Kookr keeps them out of the urgent queue until something changes.

**State colours** mean the same thing everywhere, and each one also has its own marker shape, so you can tell states apart without relying on colour:

| Colour | Shape | Meaning |
|---|---|---|
| Amber | filled dot | Waiting on you: a permission request, a question, a budget warning, or a finished turn waiting for your review. |
| Red | diamond | Failed or stuck: an error (repeated tool errors, an API error, a hook or backend failure), a stalled or suspected-hung agent, a merge conflict, a terminated task. |
| Teal | ring | Working, or the item you have selected. |
| Grey | dash | Everything else: a completed, cancelled or queued task. |

## Launching Agents

Use the dashboard **Launch** button for an interactive start:

1. Pick the project directory.
2. Choose the agent provider when available.
3. Optionally pin reasoning effort and model. Leave them on "Agent default"
   to keep the server / CLI default. Codex offers `gpt-6-astra`; Grok Build hides both.
   After a successful launch, the next open restores those pins when the
   current agent still accepts them.
4. Enter the task prompt, or click a sample on the Manual tab to fill one
   (working directory and Launch stay yours).
5. Add optional completion criteria.
6. Launch.

Kookr starts the agent in a persistent dtach session. If the server restarts, the dtach master keeps the child process alive and Kookr reconciles state on startup.

Claude Code, Codex CLI, and Grok Build all appear as Launch providers when their CLI is installed and ready. A provider you have blacklisted under **Settings → Task Management → Blacklisted agents** stays hidden from Launch, Quick Launch, and other pickers until you uncheck it. Running sessions are left alone. Grok is the one that needs an extra install and login step.

When Claude Code is selected — or would be next in round-robin — and the 5-hour or 7-day Claude plan window is already at or above the headroom threshold, the Launch dialog and Quick Launch bar show the same warning before submit. Enter still launches; the banner is not a hard stop. To change that threshold, click the 5-hour / 7-day quota rows in the navigation footer (or in System → Usage): Settings opens on **General → Claude quota headroom**, a percentage from 0 to 100. The default is 90; 0 turns the check off.

### Reusing A Recent Prompt

To repeat a prompt you have run before — without writing a playbook — open the Launch dialog's **Manual** tab or **Quick Launch** (the compact prompt bar) and expand **Recent prompts**. It lists your recent manual-launch prompts, most recent first, with prompts you previously launched against the current working directory floated to the top so "the prompt I use for repo X" is one click away. Type in the filter box to narrow the list. Selecting an entry fills the prompt with that exact text (it does not submit, and does not change the working directory, agent, effort, model, or completion criteria — adjust those yourself, then Launch). Recall reads from the server (the live task list plus the durable archive), so it works on a fresh browser and includes prompts sent from other sessions; it is not affected by clearing your browser data. It shows nothing when you have no recent manual launches, and is not offered when you are relaunching an existing task (that flow already prefills from the original task).

### Pinning Model And Effort

The Launch dialog's effort and model controls (step 3 above) set these per task from the dashboard. The last pins you launched with are remembered locally and shown in those menus the next time you open Launch or **Quick Launch** (the compact launch bar for starting a task without the full dialog). From the terminal, `kookr spawn --effort <level>` and `--model <id>` pin them for a single launch, overriding the server / CLI default for that one task. Support varies by agent: `claude-code` accepts a Claude model id and effort levels `low` through `max`; `codex-cli` accepts the `gpt-6-astra` model pin with `low`, `medium`, `high`, `xhigh`, `max`, or `ultra`; `grok-build` rejects `--model` (set `KOOKR_GROK_MODEL` instead). See the [CLI reference](reference/cli.md#kookr-spawn) flag table for the exact per-agent values.

To set a lasting default instead of pinning each launch, use **Settings → Task Management**, where each agent type has a reasoning-effort default that new tasks start at. A per-task `--effort` always wins over that default.

### Grok Build

Grok Build is xAI's coding agent. Kookr can launch it the same way it launches Claude Code and Codex CLI. Install the official `grok` CLI (`npm install -g @xai-official/grok`) so it appears in Launch, then sign in once on the machine that runs Kookr:

```bash
grok login --device-code
```

Prefer `--device-code` on the Kookr host; `grok login --oauth` also works on a machine with a browser. If `grok` is not on PATH, point `KOOKR_GROK_BIN` at the binary. Kookr omits Grok from Launch when the binary is missing, and refuses a launch when credentials are missing or expired.

For Ralph loops that look stopped after a crash or show a **Replace with new** recovery dialog, see [Ralph Loop Stopped Or Shows "Replace With New"](troubleshooting.md#ralph-loop-stopped-or-shows-replace-with-new).

## Protecting A Worktree From Automatic Cleanup

When a task completes, Kookr normally removes its managed git worktree. The **Settings → Task Management → Clean worktrees on completion** toggle controls the default cleanup choice. The **Complete task** dialog shows that choice for each task, so you can uncheck it to keep a worktree for one completion or check it when the saved default is disabled.

Before you confirm, the dialog names the worktree and reports whether it can actually be removed, using the same inspection the cleanup itself runs — so a checked box means it really will go, and a disabled one means it really won't. A dirty worktree, a branch with unique commits, a worktree shared with another active task, a protected worktree, or one still driven by a running Ralph loop is reported as kept, and the checkbox is disabled with the reason. A worktree whose directory no longer exists — because the task removed it itself, or you did — is reported as already removed rather than kept: that is the state cleanup was after, so nothing is blocking the completion. A patch-equivalent branch, including one whose commits were squash-merged with new SHAs, can be removed even when its raw commits are still ahead of the cleanup baseline. Expand **why?** for the evidence (changed-file counts, commits ahead of the cleanup baseline, and the full path). Because the verdict is a snapshot, use the re-check control (**↻**) after committing or merging elsewhere to refresh it without closing the dialog; it is hidden for reasons that can never change, such as the repository's primary checkout.

Cleanup has unconditional backstops: it refuses the repository's primary checkout, any path that is not a currently registered linked worktree, and automatic removal of worktrees on `main`, `master`, `develop`, or `dev`. Every Git worktree removal is revalidated against Git immediately before Kookr runs `git worktree remove`; if repository context or current identity cannot be established, Kookr leaves the path in place for manual recovery. The workspace cleanup dialog shows a second confirmation checkbox before it will remove a protected-branch worktree. The default protected-branch list can be replaced for a server process with `KOOKR_PROTECTED_BRANCHES=branch-a,branch-b`.

The cleanup choice removes the managed worktree and its task branch when Git reports the worktree is safe to remove. Dirty or unique-commit worktrees remain available for manual recovery; patch-equivalent worktrees are safe to remove even when their original commit SHAs are not reachable from the cleanup baseline. To keep a long-lived worktree regardless of the cleanup choice, create a `.kookr-protected` file at the worktree root before the task completes:

```text
production runtime
parentRepo: /path/to/project
```

For managed task worktree cleanup, the file's presence makes Kookr skip removal with reason `protected`. The first non-empty line is an optional human-readable reason. The optional `parentRepo:` field identifies the parent repository when Kookr needs to resolve it; replace the example path with the real absolute path. A production checkout such as `kookr-prod` should use this marker when it must remain long-lived.

This marker does not preserve Kookr's ephemeral reflection worktrees. Those carry a separate `.kookr-reflect.json` identity marker, live directly under Kookr's reflection-worktree root, and are intentionally force-removed through Git when their reflection task ends. Legacy plain reflection directories without that marker are removable during the startup or scheduled lifecycle-timer sweep when their UUID basename and direct-child root checks pass; Git-looking directories are left untouched.

Remove `.kookr-protected` only when the worktree may be cleaned up normally again. The filename must be exact and the file must be at the worktree root.

## Responding To Findings

When a finding appears:

1. Read the finding explanation.
2. Inspect the terminal context if needed.
3. Send a reply or hint.
4. Kookr advances to the next queued finding.

Quick actions and AI suggestions may appear when Kookr can infer likely responses. AI suggestions require an LLM provider key — see [Configuration](configuration.md#ai-suggestions).

When you reply with the same text often, save it as a **reply snippet** so you do not retype it. Create and edit snippets under **Settings → Reply Snippets**: each snippet has a short label and its reusable text, and Kookr keeps up to 20 of them. Once at least one snippet exists, the reply box shows a chip for each snippet (up to eight). If you have more than eight, an **Insert snippet…** dropdown lists the rest. Choosing a chip or dropdown entry inserts the snippet text at the cursor. Selecting a snippet never sends it automatically — you still send the reply yourself — so you can edit a snippet or combine it with free-text first.

When grouped findings contain identical pending prompts, Kookr may show **Reply to matching** for that subset. For policy-covered low-risk prompts, it may show **Approve matching**, which sends the shown approval only to the matching agents. Merge, scope, destructive, permission, credential, and secret-related prompts remain manual.

## Dense Supervision Workflow

When several agents are running, the useful screen area is usually split between the project rail, the findings list, project context, activity, dependency controls, GitHub state, and the terminal. Use this workflow when the terminal needs to stay readable while you still route attention quickly:

1. Press `Alt+N` to jump to the next highest-severity finding.
2. Inspect the explanation and recent activity first, on the **Conversation** tab. If you need raw context, switch to the **Terminal** tab (or turn on **Split view** on a wide window to keep both on screen).
3. Press `Alt+T` on desktop to enter terminal focus mode. This keeps the selected task visible while hiding secondary project and dependency chrome.
4. Press `Alt+R` to focus the reply input, type the answer, then press `Enter` to send the reply and continue.
5. Press `Alt+T` again when you need project context, dependency controls, the conversation, or GitHub details back.

Terminal focus mode is a desktop-only space-saving mode. On mobile, use the **Findings** and **Task** tabs instead; the task tab keeps the selected task and terminal surfaces in the foreground without adding a separate focus toggle.

### Reclaiming Workspace

Use these controls together before resizing the browser or abandoning the dashboard:

- `Alt+P` toggles the project sidebar.
- `Alt+T` toggles terminal focus mode on desktop.
- `Alt+0` returns to all projects.
- `Alt+4` through `Alt+9` select projects in unfiltered sidebar order.
- `Alt+J` and `Alt+K` move through all tasks, including healthy tasks.
- `Alt+1` through `Alt+3` sends that digit to the terminal and moves to the next task, useful for simple agent menus.
- `?` opens the shortcuts dialog.

The detail panel uses **Conversation**, **Terminal**, and **GitHub** tabs at every width. The tab you pick stays picked as you move between tasks (GitHub resets to Conversation, since it belongs to one task). On windows wider than 1200 px, **Split view** at the right of the tab bar shows the conversation and the terminal side by side and is remembered across reloads.

### Command Palette

When you would rather jump straight to a command or a specific record than hunt for it on screen, open the command palette with `Ctrl+K` (Windows/Linux) or `Cmd+K` (macOS). Clicking the top-bar **Search actions & tasks** field opens the same palette.

The palette has two modes:

- **Browse.** With the query empty, it lists every action that Kookr can run — the same commands that live behind the top-bar controls — grouped into labelled sections so you can discover what is available without knowing its name.
- **Search.** As you type, it filters and ranks results across four kinds at once: **actions**, **tasks**, active **findings**, and **projects**. Actions show their keyboard shortcut and any status badge; tasks, findings, and projects show summarizing context such as lifecycle state, severity, or active-agent counts.

Use `↑` and `↓` to move through results, `↵` to run the highlighted action or open the highlighted task, finding, or project, and `Esc` to close the palette. The palette is a fast entry point, not a replacement for the shortcuts dialog — `?` still opens the full list of keyboard shortcuts.

### Project-Scoped Triage

For dense multi-repository sessions, start broad and narrow only when the queue is noisy.

On a window 1280 px or wider, the left navigation lists queues first: **Needs you**, **Working** and **Finished** jump to that section of the task list, and **Scheduled** opens Schedules. Below the queues are projects by name, with counts. Projects with no running, queued or snoozed task and no finding sit behind **All N projects** unless they are pinned or selected. On narrower windows, and while a project's detail drawer is open, the navigation shrinks back to one icon per project.

The navigation's width is adjustable. Drag its right edge (the pointer turns into a resize cursor and a teal line appears), or focus the edge with `Tab` and press `←` / `→` (hold `Shift` for larger steps; `Home` and `End` jump to the narrowest and widest setting). The width stays between 180 and 480 px, so neither the navigation nor the panes beside it can be dragged to an unusable size, and your browser remembers it across reloads and restarts. To go back to the default 212 px, double-click the edge, or run **Reset navigation width** from the command palette (`Ctrl+K` / `Cmd+K`). The one-icon-per-project column is not resizable; your chosen width applies again as soon as the full navigation returns. While the **Coordinator findings** pane is open, the edge cannot be dragged and a navigation you made wider is drawn at the default width, to leave room for that extra column; your width returns when you close the pane.

The bottom of the navigation shows spend and quota: spend over the last 24 hours and all time, tasks launched and completed in the last 24 hours, and the 5-hour and 7-day Claude plan quota with a bar each. In the icon column only the quota percentages fit. The same figures are always in the **Usage** section of the top-bar **System** detail, which is where to look on a phone. The task list header shows how many tasks and findings are in view, and the **Needs you** header shows how long the oldest finding has waited; click it to open that finding.

To triage:

1. Use **All projects** or `Alt+0` to catch global blockers.
2. When the project rail is long, type in the compact filter under **All projects** to narrow rows by display name or local path. **All projects** stays visible; `Alt+4` through `Alt+9` still follow the unfiltered sidebar order.
3. Select a busy project from the sidebar or with `Alt+4` through `Alt+9`.
4. Clear its urgent findings with `Alt+N`, `Alt+R`, and `Enter`.
5. Return to **All projects** so lower-volume projects are not hidden for the rest of the session.

Project filters are workspace controls, not task ownership changes. Agents continue running in their original working directories.

## Do Not Disturb And Quiet Hours

When you need to step away, use **Do Not Disturb (DND)** to silence alerts without stopping supervision. While DND is on, Kookr mutes toasts, desktop notifications, and the audible chime, but anomaly detection keeps running and findings still accumulate in the dashboard. Nothing is lost — only the interruptions are muted.

### The DND Pill

The top-bar **DND** pill is the manual control:

- Click the pill to turn Do Not Disturb on until you turn it off again. Click it again to turn it off.
- Use the caret (`▾`) next to the pill to silence alerts for a fixed duration instead — **15 minutes**, **30 minutes**, **1 hour**, **2 hours**, or **Until I turn it off** (the same indefinite state as clicking the pill directly). When a duration is set, the pill tracks the time remaining and re-enables alerts automatically when it elapses.
- When you enable DND manually, findings that arrive while it is on are counted on the pill, so you can see how many new findings are waiting the moment you return.
- You can also toggle Do Not Disturb from the command palette (`Ctrl/Cmd+K`) — search **Do Not Disturb**. The palette entry drives the same manual toggle as the pill, and its label reflects whether a click will turn DND on or off, so the two controls always agree.

The manual toggle is per-browser and persists across reloads, and it stays in sync across open tabs so enabling DND in one tab silences the others too.

### Quiet Hours

Quiet hours put DND on a recurring schedule. Open **Settings → Notifications & Alerts → Quiet hours** and add one or more time-of-day windows:

- Each window has a **From** and **To** time and a set of weekdays it applies to.
- Times are local wall-clock time (`HH:MM`, 24-hour), so windows follow your clock — including daylight-saving changes — rather than a fixed UTC offset.
- A **To** time earlier than the **From** time wraps past midnight (for example, `22:00`→`08:00` covers overnight), with the weekday selection referring to the day the window starts.

While a quiet-hours window is active, the DND pill shows an **Auto** badge to indicate that the schedule — not a manual toggle — is silencing alerts. Clicking the pill during a quiet-hours window pins DND on manually so it stays on after the window ends; edit or remove the windows from Settings at any time.

## Finding Types

Kookr prioritizes findings by urgency. Common V1 cases include:

- Permission blocks
- Repeated errors
- Idle or stopped agents that likely need input
- GitHub PR or CI events tied to an agent-created branch
- Budget or cost warnings

For the full catalog — every anomaly type, what triggers it, the recommended response, and how to suppress or tune it — see the [Findings Reference](reference/findings.md).

LLM-powered trajectory analysis is a later direction. The current system favors reliable signals before speculative interpretation.

## Task Coordinator

The task coordinator is a lightweight layer for supervising relationships between tasks. It is separate from the main findings queue: findings answer "which agent needs attention now?", while the coordinator answers "which tasks are related, duplicated, stale, or ready to clear?" Coordinator state is derived from live task records, hook activity, and declared task relationships.

### Coordinator Chips

Coordinator chips appear on task rows when Kookr has a recommendation for that task. The chip text is the action; the icon and number summarize the evidence.

| Chip action | When it appears | What it does |
| --- | --- | --- |
| `Nudge` with a clock | An in-progress task has no recent `PostToolUse` activity and no newer active session start for about 30 minutes. | Sends "Please provide a concise status update and the next concrete step." to that agent. |
| `Compare` with a match icon | Another active task has the same effective prompt, canonical working directory, and agent type. | Opens a peer task so you can compare or close the duplicate. |
| `Acknowledge` with a check | A completed task has a completion digest and no follow-up signal or active anomaly. | Hides that task-level recommendation for 30 days. |
| `Nudge` or `Snooze` with a chain icon | The task has declared `blocks` or `blocked_by` edges, or an edge points at a missing task. | `Nudge` is used for downstream-only edges. `Snooze` is used when the selected task is blocked by upstream work. |

The small dismiss button on a chip suppresses that detector class for that agent type, not just the selected task. The first two dismissals last 7 days; the third and later dismissals last 30 days. Suppressions persist in the Kookr data directory as `coordinator-suppressions.json`, and widened suppressions are also recorded in `coordinator-feedback.jsonl`.

### Chain Strips

When a selected task has related tasks, Kookr shows a chain strip with compact members such as `parent`, `child`, `blocks`, and `blocked by`. Parent and child entries come from task launch linkage. `blocks` and `blocked by` entries come from manually declared task edges. Clicking a member opens that task, when the dashboard still lists it.

A terminated task counts as failed unless it was stopped on purpose, by an operator or by a supervisor. A failed member has a red border and shows why it ended, for example `terminated (oom)`.

When a task has more than 6 related tasks, the strip starts collapsed so it never takes the terminal's space. It shows one summary line, for example `55 children · 3 in progress · 2 failed · 47 completed · 3 cancelled or terminated`, and only the chips of tasks that still need attention, on at most two rows: tasks that are not finished, and failed tasks. Completed and cancelled tasks, and tasks that were stopped on purpose, are hidden. **Show all** expands the full list, active tasks first, inside a box of at most 240 px that scrolls. The browser remembers per task whether you expanded it. Whatever sits above the Conversation and Terminal tabs, the area below them keeps at least 45% of the detail column's height.

The strip's `Mark prior N done` action applies only to prior tasks: parent tasks and tasks listed as `blocked_by`. Before changing anything, Kookr refreshes GitHub state for those prior tasks and verifies that the chain has not changed. It only marks prior tasks done when each prior task is already terminal, has a freshly verified merged PR, has passing or neutral post-merge checks, and has no dirty worktree health.

### Declaring And Removing Edges

Use the **Relationships** control in the task detail panel to declare task dependencies:

1. Open the relationships control.
2. Choose **Add blocker** when the selected task is waiting on another task, or **Add downstream** when the selected task blocks another task.
3. Search for a non-terminal task by name or ID, or type a milestone name.
4. Select the task result or use **Add milestone**.

Task edges are stored as `task:<task-id>`. Milestone edges are stored as `milestone:<name>`. Removing an edge from the relationships menu updates the task immediately. Task edges can appear in chain strips and coordinator chips; milestone edges stay visible in the relationships control but do not appear in chain strips because they have no task status to display.

### Duplicate Launch Interrupts

`kookr spawn` checks for active duplicate prompts before launching. A duplicate means the same effective prompt, working directory, and agent type already has an active task.

- `--dedupe=warn` is the default. In an interactive terminal it warns, lets you view a prompt diff, and asks whether to continue. In non-interactive mode and JSON mode it blocks with exit code `5`.
- `--dedupe=block` always blocks a duplicate active prompt with exit code `5`.
- `--dedupe=skip` bypasses the interrupt and marks the new task as an intentional duplicate so the coordinator does not group it as accidental duplication.

The Launch dialog and Quick Launch bar show the same warning before submit. You can open the existing task or launch anyway; launch-anyway marks the new task as an intentional duplicate so the coordinator does not group it as accidental. CLI defaults are unchanged.

The Launch dialog also warns when the chosen working directory already has live agents with *different* prompts. That banner shows the live count and task names, plus Open existing and Launch anyway. It is a warning only — Launch stays enabled — and it does not change `kookr spawn` defaults.

The dashboard duplicate chip is the follow-up surface for active duplicates that already exist. The CLI interrupt and the launch-form warning prevent many duplicates before they start.

## Multi-Project Tracking

Kookr can track several project directories. Registered projects appear in the workspace UI and are used for project-scoped configuration, playbooks, contribution summaries, and task launch defaults.

## Playbooks

Playbooks are reusable task templates. Kookr discovers them from three tiers:

- Bundled playbooks in the `kookr-toolkit` plugin
- User playbooks under `~/.kookr/playbooks/`
- Project playbooks under `<repo>/.kookr/playbooks/`

Project playbooks can define parameters and completion criteria. See [Playbook Scoping](playbook-scoping.md) for the exact discovery and precedence rules, and the [Playbooks Reference](reference/playbooks.md) for the authoring schema.

## Schedules

Scheduled tasks use cron-style triggers for recurring work such as nightly scans, periodic supervision, and housekeeping. The schedules UI can preview next-run timestamps before you save.

## Outcome Scoreboard

Use the Outcome Scoreboard to review task results and check whether enough data exists to interpret them. Open **Diagnostics** in the top bar and find **Outcome Scoreboard**. You can also open Diagnostics from the command palette (`Ctrl+K` / `Cmd+K`).

Choose **All projects**, **Unassigned** (tasks with no project), or a tracked project from the project menu. Choose **24h**, **7d**, **30d**, or **all** (All time) from the window menu. Bounded windows cover the most recent period and select tasks by **creation time**, using their current status and recorded evidence. A task created earlier is excluded even if it finished during that period. Both menus scope the entire scoreboard, including comparisons and export.

The initial scope is All projects over 7d. Your browser remembers subsequent choices across reopening and refresh; if a saved project is no longer tracked, the panel shows All projects.

### Reading The Metrics

Each rate has its own denominator: the tasks that count toward it. **Terminal tasks** are completed, cancelled, or terminated; all other task states count as active here.

| Metric | What counts |
|---|---|
| **completed** | Completed tasks divided by terminal tasks. Active tasks are excluded. |
| **feedback** | Thumbs-up ratings divided by all thumbs-up and thumbs-down ratings. Its **coverage** is rated tasks divided by all tasks in scope. Unrated tasks are not negative votes. |
| **known cost** | Sum of recorded costs in USD. Its **coverage** is tasks with a known cost divided by all tasks in scope, including active tasks and recorded zero costs. |
| **verified** | Completed tasks with verification evidence divided by completed tasks. Evidence means a test summary or at least one verification command in the completion digest (the task's completion summary); this measures recorded evidence, not whether tests passed. |
| **digests** | Completed tasks with a completion digest divided by completed tasks. A digest can exist without verification evidence. |
| **PRs** | Number of tasks with at least one PR URL recorded in their completion digest, not the number of PRs or merged PRs. The fraction beneath it uses all tasks in scope. |

For example, suppose a window contains four tasks: two completed, one cancelled, and one active. Only one task has a rating: a completed task with a thumbs-up. That task also has a digest and verification evidence; the other completed task has neither. Completion is **2/3 (67%)**, feedback is **100% with 25% coverage**, and verification and digest coverage are each **1/2 (50%)**. If only two tasks have recorded costs, $2 and $0, known cost is **$2 with 50% coverage**. The other two costs are missing, not free.

A rate with no eligible tasks is **unknown**: no terminal tasks means unknown completion, no ratings means unknown feedback, and no completed tasks means unknown verification and digest coverage. By contrast, completed tasks with no verification evidence give **0% verified**. Known cost can show $0 even when no costs are known, so read its coverage before drawing spending conclusions. Check the missing-cost, zero-cost, and review flags; a session reporting exactly $0 may need an accounting check.

### Comparing Windows And Agents

Completion, feedback approval, verification coverage, and cost coverage show changes against the immediately preceding period of the same length and project scope. Changes are in **percentage points (pp)**: 50% to 75% is +25pp. The change beside known cost compares coverage, not dollars. All time has no bounded preceding period, and a previous window with no tasks has no baseline; both make comparisons unavailable. If an individual rate is unknown in either period, its change is a dash, not zero. Digest coverage has no comparison badge.

In **By agent**, fewer than five terminal tasks produces a **low sample** label and a completed/terminal count instead of a completion percentage; the thumbs-up percentage is also withheld. Treat small samples and sparse feedback cautiously when comparing agents. A rate change alone does not establish its cause.

### Exporting CSV

Once data has loaded, **Export CSV** downloads the loaded window and project scope. The file identifies the window, scope, generation time, and data readiness, followed by **Summary**, **By agent**, and **Task audit** sections. Task audit includes every task with a flag in that scope, beyond the five rows previewed on screen; unflagged tasks are omitted. It is not a complete task-history export.

Unknown rates, durations, and task costs are empty CSV cells; recorded zeros stay numeric. Rates are fractions from 0 to 1 (0.5000 means 50%), and durations use milliseconds. Per-agent rates are exported even for low samples, so apply the same caution outside the dashboard. Comparison changes are not exported.

## Cost Comparison

Use Cost Comparison to estimate Claude vs Codex spend by playbook, agent, and task, and to see whether enough usage data exists to trust those estimates. Dollar figures are estimates from recorded token counts and a pricing table, not invoices. Only Claude Code and Codex CLI appear here.

Open the panel from the command palette (`Ctrl+K` / `Cmd+K`, search **Cost comparison**); by clicking either spend figure (rolling 24 hours, or all time) in the navigation footer or in the **Usage** section of the **System** detail; or by clicking the metered spend on the overview (the right-hand panel when no task is selected) when that chip is visible. Close it with Escape.

Choose **24h**, **7d**, **30d**, or **all** (All time) from the time-window menu. Bounded windows cover the most recent period and select tasks by **creation time**. A task created earlier is excluded even if it finished during that period. Choose **All** (Claude and Codex), **Claude**, or **Codex** from the agent filter chips. Type in **Search task names** to narrow the tables by task name or prompt text — the box is labeled for names, but prompt text matches too. Window, agent, and search all apply to the tables, the priced/excluded counts, and CSV export. Parse-error notes and unbound Codex figures follow the time window (the Claude agent filter also hides unbound Codex); they do not shrink with search.

The initial scope is All (Claude and Codex) over 7d. Your browser remembers the window and agent filter across reopening and refresh. Search is a one-off query and is not remembered.

### Reading The Panel

The coverage strip reports how many tasks match the current filters (**in scope**), how many of those have a computed dollar estimate (**priced**), and how many do not (**excluded** — the same rows the Tasks table shows as unpriced, with a dash in Cost). Only priced rows feed dollar averages and totals; excluded rows still appear in the task list so you can see why they dropped out. Live tasks are included in the counts and show as running in the task table.

**Unbound Codex** is Codex usage on disk that is not attached to a current Kookr task — for example a session Kookr did not launch, or one whose Kookr task record is no longer kept. Those dollar amounts appear under **Coverage caveats**, not in the playbook table, so playbook averages stay comparable. Switching the agent filter to Claude hides unbound Codex, because that filter is asking for Claude data only.

Notes above the tables warn about coverage problems such as parse errors, unknown model prices, stale prices, abandoned Codex sessions (a Kookr task whose Codex session never finished), and unbound Codex. Abandoned sessions are excluded Kookr tasks; unbound Codex is extra usage with no current Kookr task. The first three notes show immediately; any further notes hide behind a count until you expand them. Read the notes and coverage caveats before treating totals as complete.

The panel has three sections:

| Section | What it shows |
|---|---|
| **Per playbook** | One row per playbook that has at least one matching run in the window (tasks with no playbook are grouped as `<no-playbook>`). Each side shows Claude's and Codex's average estimated cost among priced tasks only — `n` is that priced count, not all runs. A cost ratio names the more expensive side. Thumbs-up rates use rated tasks only, with their own sample size. |
| **Aggregate** | Totals across every matching task in the window — playbook runs and one-off work (grouped as `<no-playbook>`) together. The heading labels this a **weak signal** because mixing those into one average is not a fair Claude-vs-Codex comparison. Cards show task count, total estimated dollars, token volume, duration percentiles, and thumbs-up rate. |
| **Tasks** | One row per matching Kookr task, newest first: name, start time, agent, model, playbook, duration, estimated cost, feedback, and a quality badge. If that task is still on the dashboard, the name is a button that opens it and closes Cost Comparison. Historical rows stay plain text. |

A playbook cell with `n=0` has no priced runs for that agent in the window — the average is a dash, not $0. Cost ratio `Claude 2.50×` means Claude's average is two and a half times Codex's among priced tasks. Thumbs-up rates use only rated tasks; unrated tasks are not negative votes. A 100% rate with `n=1` is one vote, not a strong comparison.

### Reading Quality And Coverage

Only **priced** rows enter dollar averages and totals. Each task row has a **quality badge**. Hover it for that row's reason. **Zero tokens** is still priced ($0.00): usage data exists and is empty, which is not the same as missing usage. A dash in Cost means the badge is telling you the row is unpriced, not that the task was free.

### Exporting CSV

Once data has loaded, **Export CSV** downloads the currently displayed playbook and task rows. The file names the window, agent filter, and search that produced those rows, then **Per playbook** and **Per task** sections. Task rows include the stable task ID. Unpriced costs are empty cells; recorded zeros stay numeric. Dollar amounts are bare numbers so a spreadsheet can sum them; timestamps are ISO 8601.

The export is the filtered view, not a complete billing history. Unbound Codex totals and raw token counts are omitted so the file does not imply a completeness the panel itself caveats.

## GitHub Awareness

When an agent references GitHub PRs or issues, Kookr associates those references with the task. It can then poll PR state, CI status, review decisions, and unresolved review threads, routing actionable changes back into the findings queue.

### Where A Task's Change Is

In a repository that merges through an integration branch (`staging`) and the [integration train](reference/integration-train.md), "merged" does not mean the change is on `main`. The PR chip on the task card, on the completed row and in the detail pane therefore says where the change is:

| Chip | Meaning |
|---|---|
| `○ #N · PR open` | The PR is open (it targets `main`); it will be merged into `staging`. |
| `◐ #N · in staging` | Merged into `staging`. The train has not run the full suite on it yet, so `main` does not have it. |
| `● #N · on main` | The train verified it and moved `main` to it. |
| `↺ #N · reverted · fix k/3` | The full suite failed on it and the train reverted it. Automatic fix attempt k of 3 is running. |
| `↺ #N · reverted · needs you` | Reverted, and no fix task is running: the three automatic fixes are used up, or the fix task could not start. |
| `! #N · on main · skipped train` | Merged straight into `main` after the train was turned on, so the train never verified it. |

A PR merged into `main` before the train was turned on shows `● #N · on main`, and its sentence says it was merged straight into `main`, not that the train verified it.

Each state has its own colour and glyph. Hover the chip for a sentence with the time the state was reached. On an open PR, a failed CI, a conflict or a review asking for changes still colours the chip and is listed after the state. In the detail pane, **Delivery** lists each step with its time: PR opened, merged into `staging`, on `main` or reverted. For a revert it also shows the failing tests from the train's verify log, the fix task (`train-fix-…`) and the revert commit.

The state comes from what the server already has. The PR's base branch, merge time and merge commit come from the PR state Kookr already fetches. Whether `main` contains that commit comes from the local `origin/main`, which the train keeps current. The revert, the fix attempt and the failing tests come from the train's commits, `events.jsonl` and verify logs. Nothing extra is asked of GitHub per card. The server rechecks PRs that are still in `staging` once a minute. The time a change reached `main` is when this machine saw `origin/main` move to it, so it is missing for a change older than the reference's history.

Kookr keeps GitHub state in memory. After a restart, it reloads the PRs of tasks that finished in the last seven days, from their completion summary, so a delivered task's chip comes back. That reload only stores the PRs' state: it raises no alert for old review threads or checks. A PR that was still open when its task finished is polled for one more day, because the worker often merges it just before finishing.

The chip keeps its plain form (`#N · merged`) when the repository has no integration branch, when the PR was closed without merging, or while the server cannot tell yet (for example, the merge commit has not been fetched locally). The same state is in the API: each PR in `GET /api/github/<taskId>` has a `delivery` field, and each agent in `GET /api/snapshot` has `prDelivery` (one entry per PR that has a state).

## Using Lucy

Lucy is Kookr's built-in supervision assistant. She can watch what needs your attention, inspect tasks, changes, and pull requests on demand, and propose launches, answers, replies, or closes for you to confirm. She adapts across three layouts:

- **Side column.** Docked beside the dashboard with her 3D avatar, waiting strip, conversation thread, and composer (`Enter` sends, `Shift+Enter` adds a newline). Minimise it to a 58 px bubble when you want the full dashboard back.
- **Bubble decision cards.** While Lucy is minimised, the bubble grows into one compact decision card when something is waiting for you — live permission prompts first, then the `kookr ask` question closing soonest. Opinion requests for finished tasks never pop the bubble. Each item pops once per browser tab, waits while you are typing (2 s quiet), hidden, or in Do Not Disturb, and holds answer buttons inactive for 600 ms after appearing or changing so an accidental click cannot answer it. Use **Open Lucy** to expand the column or **Later** (`Escape`) to dismiss the card while keeping the badge.
- **3-column Desk (`Alt+Shift+L` or `/?lucy=room`).** Gives Lucy the full window, arranged into **Decisions**, **Fleet**, and **Conversation** columns at 1500 px and wider (two columns from 1100 px; one column below 1100 px without Fleet). Clicking a Fleet row or **Inspect** on a finding opens a task slide-over inspector inside the Desk (Activity, Changes, Pull request) without mounting a terminal; **Open in dashboard** jumps back out to the full terminal view. Press `Alt+Shift+L` again to return to your previous dashboard or bubble view.

### Desk Keyboard Triage

In the two- and three-column Desk (1100 px and wider, outside text inputs, dialogs, and the command palette):

| Keys | Action |
| --- | --- |
| `J` / `K` or `↓` / `↑` | Move the cursor through Decisions, then Fleet |
| `Alt+1`, `Alt+2` | Jump to the first Decision or first Fleet row |
| `Alt+3` or `/` | Focus the composer to ask Lucy |
| `1`–`9` | Answer the focused question with its Nth option |
| `R` | Focus that question's free-text reply box |
| `Y` / `N` | Approve once / deny the focused permission prompt |
| `Enter` | Open the selected item's task |

### Proactive Workflows and Setup

When Lucy's conversation is enabled, she writes short opening briefings and task-event notices (failures, stalls, lost contact, budget warnings, review waits) into her thread without calling a language model (`$0/month`). She also surfaces permission cards with **Approve once**, **Deny**, and **Open task** buttons (live for five minutes).

For setup, DeepSeek Flash provider choices, reasoning-level tuning, and the monthly cost guide (`~$0.07–$3.60/month` from light to heavy use, well under `$20/month`), see [Lucy and DeepSeek Flash](configuration.md#lucy-and-deepseek-flash), [Lucy operator](reference/lucy-operator.md), and [Lucy live](reference/lucy-live.md).

## Voice And Remote Chat

Speech and Telegram integrations are optional. They are disabled unless configured in `.env`.

- Speech-to-text and text-to-speech can run as bundled Docker Compose stacks or point at external services.
- Telegram remote chat requires a bot token plus explicit user and project allowlists.
- Type or say a question to the bot and Lucy answers from the live board of your allowed projects (she looks, she does not start tasks from there). `/spawn <request>` makes a task you confirm; set `KOOKR_TELEGRAM_LUCY=0` to go back to the old behaviour where every free-text message is rephrased into a task.
- You can also answer a task from Telegram: reply to a notification to send the text to the running agent, or tap **Approve** on a permission block / **Continue** on a finished task — no need to open the dashboard. Approve only acts on the exact prompt the message was about.

See [Configuration](configuration.md) for setup notes.

## Sharing A View

Kookr stays local-first, but you can hand a collaborator a view of your work — either a read-only viewer link or, with the hosted relay, a streamed session. Two paths exist:

- **Read-only viewer links (preview).** Use **Share read-only view** (from the command palette, `Ctrl+K` / `Cmd+K`, or the **Share read-only view** button in the Help & Shortcuts dialog, `?`) to mint, list, and revoke scoped, optionally expiring links to the whole dashboard or a single project. This build ships the owner side — link management plus every server-side guard — but **live viewer admission is still a preview**: a collaborator who opens a link reaches the app in a browser (no install) yet is not admitted to live data until that wiring lands. Set links up now and they start carrying data the moment admission is enabled. See [Read-Only Shared View Setup](reference/shared-view-setup.md) for the current status and setup.
- **Hosted relay.** Pair your instance with the hosted relay under **Settings → Sharing**, then use a task's **Share** control to stream selected terminal sessions to a remote collaborator. Remote input is permissioned separately from viewing and **fails closed**: when the remote-input grant is missing or relay connectivity drops, the shared session stays view-only.

Terminal sharing requires `KOOKR_RELAY_TRUSTED=true` in the running Kookr process, and public browser access requires HTTPS/WSS. See [Session Sharing](reference/session-sharing.md) for owner and collaborator setup, and [Hosted Relay Operations](reference/hosted-relay-operations.md) for the hosted relay.

## Privacy

Kookr runs locally and collects no telemetry. State lives in `~/.kookr/` for port `4800` or `~/.kookr-<port>/` for other ports.

Networked integrations are opt-in and named explicitly in configuration.
