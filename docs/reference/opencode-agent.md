# opencode agent

Kookr can run [opencode](https://opencode.ai) as an agent type (`opencode`)
next to Claude Code, Codex CLI and Grok Build. It drives the interactive
opencode TUI in a managed terminal session and is aimed at cheap, scoped
worker tasks on an OpenAI-compatible provider (DeepInfra by default). Design
background: [RFC opencode agent integration](../rfc/rfc-opencode-agent-integration.md).

## Enabling it

opencode is opt-in and never blocks server startup. Set
`KOOKR_OPENCODE_ENABLED=1` where the server runs; without it the adapter is not
even constructed (no preflight probe, one debug line) and default Kookr
behaviour is unchanged. When enabled, the adapter registers only when the
pinned binary is present; otherwise `opencode` is simply absent from the agent
picker and round-robin.

1. Install the pinned release (1.19.5; the 1.x and 2.x plugin APIs are
   incompatible) under `~/.kookr/tools`:

   ```sh
   npm install --prefix ~/.kookr/tools/opencode-1.19.5 opencode-ai@1.19.5
   ```

   Kookr finds `~/.kookr/tools/opencode-1.19.5/node_modules/.bin/opencode`
   automatically, or you can point `KOOKR_OPENCODE_BIN` at another binary.
2. Export the provider key where the Kookr server runs. The adapter reads
   `OPENAI_API_KEY` (the DeepInfra key) from its own environment and only ever
   writes an `{env:OPENAI_API_KEY}` reference into the per-session config,
   never the key itself.
3. Restart the server. A startup warning explains why `opencode` was skipped
   if the binary is missing or on the wrong version.

Defaults: provider `deepinfra`, model `deepseek-ai/DeepSeek-V4.1-Flash-1017`,
permissions `allow` (unattended workers must not stall on prompts).

A per-task model pin is routed to this single configured provider: use `<model id>` or `deepinfra/<model id>`. A pin that names a different provider (for example `openrouter/...`) passes validation but fails on the first turn with a model-not-found error, because the adapter composes exactly one provider.

| Variable | Purpose |
| --- | --- |
| `KOOKR_OPENCODE_ENABLED` | `1` to enable the agent (default off). |
| `KOOKR_OPENCODE_SEED`, `KOOKR_OPENCODE_SEED_DIR` | Config seed switch (`0` = off) and template location; see [Boot time](#boot-time-and-memory). |
| `KOOKR_OPENCODE_RAM_LIMIT_MB` | TUI heap cap (`BUN_JSC_forceRAMSize`); see [Boot time](#boot-time-and-memory). |
| `KOOKR_OPENCODE_BIN` | Binary path/command override. |
| `KOOKR_OPENCODE_ALLOW_ANY_VERSION` | Skip the pinned-version check (unsupported). |
| `KOOKR_OPENCODE_PROFILES_DIR` | Directory of profile files (default `plugin/opencode-profiles`). |
| `KOOKR_OPENCODE_HOOKS_DIR`, `KOOKR_OPENCODE_BIN_DIR` | Override where the nb hook scripts / bin scripts are found. |
| `KOOKR_OPENCODE_ISSUE` | Issue number `N`; the `scoped-fix` gate then requires `Closes #N` in the commit message. |
| `KOOKR_PR_LINT_CMD` | PR-body lint command run by the gate; `{pr_body}` is replaced by the quoted `PR_BODY.md` path. |
| `KOOKR_OPENCODE_DATA_DIR`, `KOOKR_OPENCODE_DATA_MAX_AGE_DAYS`, `KOOKR_OPENCODE_DATA_MAX_MB`, `KOOKR_OPENCODE_DATA_DONE_TTL_HOURS` | Persistent per-task data root and its retention caps; see [Resume](#resume). |
| `KOOKR_OPENCODE_PLUGIN_DEBUG` | File to append one JSON line per emitted hook. |

## Launching a worker

```sh
kookr spawn --agent opencode "Fix #123: ..."
kookr spawn --agent opencode --profile scoped-fix "Fix #123: ..."
kookr spawn --agent opencode --model deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017 "..."
```

`--profile` requires `--agent opencode`. The same field is `profile` on
`POST /api/tasks`; an unknown id or a non-opencode agent is a `400` with code
`invalid_profile`. The chosen id is stored on the task as
`metadata.opencodeProfile`, so queued promotion and relaunch paths launch with
the same profile.

`POST /api/tasks` also takes `issue` (a positive safe integer, 1 to 9007199254740991; `400 invalid_issue`
otherwise, so a value such as `1e21` that would stringify as `1e+21` is refused, and `400 invalid_profile` for a non-opencode agent). It is stored as `metadata.opencodeIssue` and
exported to the worker's hooks as `KOOKR_OPENCODE_ISSUE`, so the deliverable
gate requires `Closes #<issue>` per task (it wins over a server-wide
`KOOKR_OPENCODE_ISSUE`). Profile and issue are part of the launch identity: the
same prompt with a different profile or issue is a different task, not a
duplicate. A replay of a persisted launch (a provider-transient retry, or
a resume after a provider rate-limit pause) carries the stored `profile` and
`issue` forward, so the replayed worker keeps its profile and gate.

A launch with a `profile` does not get the generic Kookr worktree/delivery
preamble ("create a fresh worktree, push, open and merge a PR"): the caller
prepares the checkout, and the profile plus its deliverable gate define
delivery (a local commit, never a push).

## Profiles

A profile is a Markdown file in `plugin/opencode-profiles/`: a small
frontmatter block, then the worker instructions (written to the session's
`AGENTS.md`).

```markdown
---
id: scoped-fix
description: One-line summary.
permission: allow            # allow | ask
deliverable: commit-and-pr-body   # none | commit-and-pr-body | file:<NAME>
shelves: [patch-author]      # Agent Notebook shelves the worker should open
model: provider/model        # optional pin (a per-task --model wins)
---
Instructions...
```

Only single-line `key: value` entries and one-line `[a, b]` lists are
supported; unknown keys, a bad id, or an empty body fail loudly with the file
name in the message.

| Profile | Deliverable | Use |
| --- | --- | --- |
| `scoped-fix` | one commit + `PR_BODY.md` | Implement one small, well-specified fix with a regression test. |
| `reviewer` | `REVIEW.md` | Read-only review of a diff or merged PR. |
| `test-auditor` | `AUDIT.md` | Find the most valuable untested behaviours in one module and add passing tests. |

Without a profile the worker still gets the default hook set (below) but no
deliverable gate and no extra instructions.

## Hooks, gates and memory

The generated opencode plugin runs Claude-shaped hooks with Claude semantics
(`SessionStart` stdout becomes context; `Stop` exit 2 re-prompts the worker,
at most 4 times):

1. `SessionStart`: `nb-inject.sh` injects the Agent Notebook index.
2. `PreToolUse` on `Bash`, only when the profile declares a deliverable:
   **push guard** (`bin/kookr-opencode-push-guard.js`). A profiled worker
   delivers a local commit or file; the operator pushes after review. The
   guard fails the tool call (exit 2, with an explanation the worker sees) for
   `git push` / `git send-pack` / `git subtree push`, `gh pr merge|create|ready|
   close|reopen|review|comment|edit|lock|unlock|update-branch`, `gh release
   create|delete|edit|upload` and mutating `gh api` calls (`-X` other than GET, request fields, GraphQL
   `mutation`). It sees through `env`/`sudo`/`time`/`xargs`, `bash -c`, `eval`,
   `$(...)`, backticks, heredocs fed to a shell and `&&`/`;`/`|` chains. It is a
   guardrail against a compliant-but-careless model, not a sandbox (it looks for `git` / `gh` at any word position, so the odd harmless command such as `echo git push` is blocked too and the worker has to rephrase): a worker
   that deliberately builds a command from variables, or publishes with `curl`,
   is not stopped. Unprofiled workers are not guarded (they keep Kookr's generic
   worktree/PR guidance). A missing script is skipped with a warning and fails
   open, like the other hooks.
3. `Stop`, in this order:
   1. **Deliverable gate** (`bin/kookr-opencode-gate.js`, only when the profile
      declares a deliverable). `file:X` requires `X` to exist and be non-empty.
      `commit-and-pr-body` requires no uncommitted tracked changes, at least
      one commit ahead of the launch HEAD (`KOOKR_OPENCODE_GATE_BASE`, injected
      by the adapter; if that commit no longer resolves in the repo the gate falls
      back to the merge-base with `origin/main`/`main`, and says so when none is
      found), `Closes #N` when `KOOKR_OPENCODE_ISSUE` is set,
      `PR_BODY.md` that the branch has **not committed** (it is a hand-off file;
      a net diff against the base that adds or modifies it blocks with `git rm --cached PR_BODY.md` + amend/new
      commit, keeping the file on disk), and a passing PR lint when one is
      configured. A failure
      exits 2 and tells the worker exactly what is missing. After 3 blocks per
      session the gate lets the worker stop, so it can never trap it.
   2. `nb-retro.sh`: the one-time notebook retrospective (vote, prune, add at
      most one lesson).
   3. `kookr-stop-nudge.js`: the once-per-task completion-ready reminder (its
      45 s task-age gate is disabled for opencode workers, which routinely
      finish faster than that).

The order is deliberate: the worker finishes the work, then reflects, then
signals completion. A `completion_ready` signal is cleared when the turn
resumes, so the signal must come after the retrospective re-prompt, never
before it. A block by one of these Kookr hooks does not mark the next Stop as a
stop-hook re-entry, so the later hooks still run.

When the session is stopped, Kookr sums the tokens and cost from the task's
opencode database into the task's token usage (best effort; a missing database
leaves usage unset). After a resume the database holds the whole conversation,
so the usage is the cumulative total, not just the resumed part. A fresh
relaunch wipes the database, so the usage spent before it is kept as a baseline
in the task's data dir and added to the new database's total; this holds for
both the TUI and the container mode. A session that survived a Kookr restart is
stopped and accounted the same way as one launched by the running server.

## Resume

Reopening a task, or crash recovery relaunching it, passes the previous session
to `launch(..., resume)`. For opencode that now continues the same opencode
conversation instead of starting over.

- **Persistent data per task.** opencode keeps its conversation in a sqlite
  database under `XDG_DATA_HOME`. The adapter points `XDG_DATA_HOME` at
  `<data dir>/opencode-data/<taskId>/data` instead of the throwaway session
  directory, so the database survives `stop`. Everything else (config, plugin,
  `AGENTS.md`, hook files) stays in the per-session directory and is deleted
  on stop as before. `KOOKR_OPENCODE_DATA_DIR` moves the root.
- **Which session.** On stop the adapter reads the newest root session
  (`ses_...`) from that database and stores it as `metadata.opencodeSessionId`
  on the task (visible in the task JSON). Kookr's own `claudeSessionId` for an
  opencode task is the terminal session name, not opencode's id, so resume
  looks the real id up in the database (preferring `metadata.opencodeSessionId`
  while that row exists).
- **Relaunch.** A resumed launch runs `opencode --session <ses_id> <cwd>`
  with a freshly composed session directory (plugin, hooks env, profile
  `AGENTS.md`, shelf lessons) pointing at the same data. Like the Claude
  adapter, it delivers no initial prompt: the conversation already contains it.
  Send the next instruction with `POST /api/agents/:id/message`. The
  deliverable gate keeps counting commits from the HEAD recorded at the first
  launch (stored beside the database), not the current HEAD. The same base is kept
  for a non-resume relaunch of the same task (for example crash recovery after
  the worker already committed) while it still exists in the repo; a new base
  is recorded only when none is stored or the stored one is gone.
- **Fallback.** If the task's database or session cannot be found (for example
  the data was already cleaned up, or a non-resume relaunch) the adapter logs a
  warning and launches fresh with the prompt, discarding stale data of that
  task id. A fresh launch always starts from an empty data dir.
- **Unreadable database.** Absent, zero-byte or session-less databases mean
  "nothing to resume" and fall back as above. A database that exists but
  cannot be read (locked, schema drift, native addon failure) is not treated
  as empty: the resume launch fails with `OpenCodeSessionUnreadableError`
  (code `opencode_session_unreadable`, which also leads the error message),
  the data is kept untouched, and the operator can retry once the database is
  readable. A database without a `session` table (for example a header-only
  WAL file) is classified the same way; resume is only requested after a hook
  recorded a session id, so this is not expected in practice.
  When the resume is a reopen, the queued relaunch fails, the task is
  cancelled with a terminal receipt of reason `launch_failure` whose `detail`
  starts with `opencode_session_unreadable:` (visible in `GET /api/tasks`),
  and the reopen command reports the failure (`reopen_launch_failed`) instead
  of succeeding silently. Reopen always asks for a resume, so to start over
  launch a new task; the old data is reclaimed by the retention sweep.
- **Aborted and timed-out launches.** A launch aborted at any point (including
  before the session is created) releases its session directory and
  bookkeeping. The task-data directory carries a per-launch token in its
  ownership marker; a failed launch's late cleanup only removes a directory
  carrying its own token, so a retry of the same task that recreated the
  directory keeps it. That token and the fresh-launch record are dropped as
  soon as the launch succeeds, so a session that ends without `stop` leaves no
  per-launch bookkeeping behind. Sweeps and fresh-launch resets match on the
  task id only.
- **Cleanup and caps.** Disk use is bounded by a retention sweep that runs
  at the first launch after boot, on every launch (at most once a minute) and
  after every stop (immediately and again 5 s later, which catches a delete
  or complete that caused the stop). It removes a task's data when the task no
  longer exists, `KOOKR_OPENCODE_DATA_DONE_TTL_HOURS` (24) after the task was
  completed or cancelled (so a reopen can still resume), when it has been
  unused for `KOOKR_OPENCODE_DATA_MAX_AGE_DAYS` (14), and least-recently-used
  first while the total exceeds `KOOKR_OPENCODE_DATA_MAX_MB` (1024). A
  `terminated` task (crash, abort the operator may reopen) is kept until
  those caps. Dirs of live sessions are never swept: a session of this process, a launch in flight, any task that is still `open`/`pending`/`inProgress` in the task store, and any task with a session still alive in the terminal backend (a terminal session can outlive a Kookr restart) are exempt from every cap. "Unused" counts from the last launch or stop of the task's session, and in the TUI mode also from its last hook event (refreshed at most every 5 minutes), so a long-running session that dies without a stop keeps its data for the full age cap. There is no task-status
  event to hook, so cleanup is lazy: deleting an idle task with no live
  session leaves its data until the next sweep (any opencode launch or stop).
  To purge by hand, delete `<data dir>/opencode-data/<taskId>`.

## Boot time and memory

Every fresh `OPENCODE_CONFIG_DIR` and `XDG_CONFIG_HOME/opencode` makes opencode
run an in-process `npm install @opencode-ai/plugin@1.19.5` (64 MB, 6-7 s each;
with no network the TUI never becomes ready). Kookr builds a seed template once
(`prepareOpenCodeSeed`: runs the pinned opencode with a throwaway config dir,
under a lock, atomically, into `~/.kookr/tools/opencode-<ver>/seed` or
`KOOKR_OPENCODE_SEED_DIR`) and hardlinks it into both locations of every
session (copy fallback across devices, no extra disk). Seeded sessions also get
`OPENCODE_FAST_BOOT=1`; unseeded ones never do (it lost the first prompt
without the seed). If the seed cannot be built, a warning is logged and sessions
boot unseeded.

`FAST_BOOT`: `KOOKR_OPENCODE_FAST_BOOT=1` additionally sets `OPENCODE_FAST_BOOT=1`
on seeded sessions. It is off by default: with no terminal attached to the
session (the normal case) the TUI never painted the composer in live tests
(0/3 prompts delivered), so only enable it where a terminal is attached.
Measured live (3 runs each, launch to prompt acknowledged): unseeded median
10.8 s, seeded median 5.3 s.

RAM cap: `KOOKR_OPENCODE_RAM_LIMIT_MB` (default 512, `0` = off) sets
`BUN_JSC_forceRAMSize` for the TUI. On the fixture fix-a-failing-test task with
the `scoped-fix` profile, peak process-tree RSS was 556/599 MB with the cap vs
798/798 MB without it, with the task succeeding in all four runs. The task is
small (about 15 s); a long task that really needs a larger heap may want
`0` or a higher value.

## Profile memory

`shelves: [...]` in a profile's frontmatter scopes the notebook content: at
launch the adapter runs `nb show <shelf>` for each of the profile's shelves
(session `NB_DIR`, 4 s timeout each, fail-open, at most about 6 KB per shelf and
16 KB total) and appends the result as a `## Lessons from your shelves` section
to the session's `AGENTS.md`. A shelf over its cap keeps the highest-scored
lessons (about 65% of the cap) and reserves the rest for the most recently added
ones (the tail of the score-ordered listing, skipping non-positive scores), and
ends with a marker naming the omitted count and telling the worker to run
`nb show <shelf>` for the rest. The notebook index that
`nb-inject.sh` injects at SessionStart is layered when `KOOKR_REPO_SLUG` is set
(this repo's shelves, then domain shelves, then `fleet-global`, with other repos'
shelves hidden behind a count; see `docs/reference/agent-notebook.md`). It carries
shelf names and descriptions only, and `nb list` still shows every shelf, so a
worker can still discover other shelves, but only its own shelves' lesson text is
preloaded. The profiles also carry a short `kb`
usage block (one focused `kb search "<question>" --kb=<name>`, tolerate
failure: `kb search` needs an embedding provider and an initialised index).

## Reading the conversation (`kookr peek`, transcript API)

opencode has no JSONL transcript file; the whole conversation lives in the
task's per-task opencode DB (see [Resume](#resume)). `GET
/api/tasks/:id/transcript` (and therefore `kookr peek <task>`) reads the
conversation from that DB, read-only, for opencode sessions (`source:
"vendor"`), filtered by the session's opencode session id. It returns the user
and assistant text and, in the order they happened, each tool call
(`tool_call`, with its input as JSON) and, once the tool has finished, its
output or error (`tool_result`). Tool inputs and outputs are cut to 4 KB each
(a cut output is marked `truncated`), text messages to 20 KB, and secrets are
redacted as for the other providers. The read considers at most the newest
1000 messages and goes newest message first, stopping once about 2.5 MB of
transcript is built; the route then keeps the newest 2 MB. When older messages
are left out, the transcript starts with a truncation marker. `kookr peek` itself still prints only the last
assistant text, as for every provider. If the DB is missing, swept, locked or
of an unknown schema the route falls back to its previous behaviour (hook
ledger, then `unsupported_provider`).

The per-task DB is deleted by the retention sweep (24 h after the task ends by
default, see `KOOKR_OPENCODE_DATA_*`). So that the conversation outlives it, the
durable transcript capture (`KOOKR_TRANSCRIPT_CAPTURE`, on by default for your
own repos) also snapshots opencode tasks. The snapshot is taken from the DB,
redacted and with tool-result bodies omitted, like Claude snapshots. The server
runs it every 15 minutes for terminal opencode tasks (after the capture grace),
and the daily maintenance capture runs it too. The snapshot is fingerprinted on
the DB file and its `-wal` file. The route serves it first (`source: "stored"`),
so `kookr peek` and the transcript API keep working once the data dir is gone.
A task whose data dir is removed before the first capture tick, for example
with `KOOKR_OPENCODE_DATA_DONE_TTL_HOURS=0` or by the size cap, has no
snapshot.

## Container image and container launch mode (experimental)

`deploy/opencode-worker/` builds `opencode-worker`, the image for the container launch mode
([RFC](../rfc/rfc-opencode-worker-containers.md)). Kookr launches it only when `KOOKR_OPENCODE_CONTAINERS` and
`KOOKR_OPENCODE_CONTAINER_IMAGE` are set (see [environment variables](environment-variables.md)); otherwise nothing changes. The image runs `opencode serve` on loopback (password-protected) plus the pinned
`opencode-a2a` wrapper (A2A, bearer token) on port 8000, as a non-root user, and is repo-neutral: the config,
plugin, workspace and data are mounted at launch.

- Pins: base images by digest, opencode 1.19.5 from a lockfile with sha512 integrity, `opencode-a2a` with
  `--require-hashes`, plugin dependencies pre-seeded at build time (first message 1.7 s instead of 12.7 s).
- Secrets: read from 0600 files in `/run/secrets` (`opencode_password`, `a2a_token`), never from the container environment (`docker inspect` shows none); the entrypoint passes them to its two child processes through their process env. The files must be 0600: the entrypoint refuses group- or other-readable ones (exit 13), so the Kookr data dir must be
on a filesystem with POSIX modes (not, for example, a Windows drive under `/mnt/c` in WSL, which shows 0777).
Kookr's data and runtime paths are bind-mounted with `--mount`, so they may contain `:` but not `,` or `"` (the launch
is refused). The healthchecks pass the password to `curl` on stdin, not in its arguments. The `kookr.Dockerfile` toolchain layer installs pnpm from its registry tarball, checked against a pinned sha512.
- The entrypoint exits when either child dies, with a distinct code: 10 opencode never healthy, 11 opencode
  exited, 12 A2A wrapper exited, 13 missing, empty or group-readable secret, 14 hook self-test failed (a hook executable listed in
  `/kookr-hooks/MANIFEST` is missing or not executable), 15 workspace missing. A stop request (SIGTERM) exits 0,
  also during startup. Output is prefixed `[entrypoint]`, `[opencode]`, `[a2a]`.
- `deploy/opencode-worker/build.sh` builds it (`WITH_KOOKR_TOOLCHAIN=1` also builds the toolchain layer with
  node and pnpm); `deploy/opencode-worker/test-container.sh <image>` is the operator-run live check (needs docker).

## Limits

- While the model streams a long tool call (for example a large Write), opencode
  publishes no event and writes nothing to its database until the call is
  complete, so a healthy worker can go 40 s or more without a hook. To show that
  it is still working, the generated plugin reads the model's streamed replies as
  they arrive (it wraps `fetch` inside the opencode process and reads every POST
  reply streamed as `text/event-stream`, which in practice means the model's, plus
  any MCP tool that streams over HTTP). When one carries real output (a
  non-empty text, reasoning or tool-argument field), the plugin sends
  `Notification(provider_progress)`, at most once every 10 s. Kookr handles it as
  it does for Codex: it refreshes the session's freshness without adding activity
  entries. Pings, empty deltas, SSE comments and `[DONE]` do not count, so a
  provider that stops sending output still reads as `hung_suspect`: 30 s after
  the last report, which is 20 to 30 s after its last output (issue #3534).

- The Settings dialog shows the opencode rows (effort, blacklist checkbox) and the
  launch pickers offer it only when the server registered it, that is when
  `KOOKR_OPENCODE_ENABLED` is set (or it is blacklisted, so it can be un-ticked).
  Every other agent's Settings rows are always shown, installed or not.

- The TUI takes about 22 s to paint on first boot, so launches are slow and
  the ready timeout is 60 s.
- Expect roughly 0.6-0.8 GB resident memory per worker (about 1.2 GB on long tasks, uncapped); size concurrency
  accordingly.
- Resume needs the task's persistent data (see [Resume](#resume)); once it has been swept, a reopen starts fresh.
- One pinned opencode release (1.19.5); other versions are refused.
- Profile `permission: ask` stalls an unattended worker; the shipped profiles
  all use `allow`.

### Launch mode (internal seam)

`metadata.opencodeLaunchMode` (`tui` | `container`) records how an opencode task launches, decided once and honoured
by every relaunch. With `KOOKR_OPENCODE_CONTAINERS` on, a task that has never run launches as a `container`; a task that
already has opencode sessions and no recorded mode is a host-TUI task and stays one. A task persisted as `container` is refused
by the TUI adapter, and refused outright when the flag is off (no silent fallback either way).

Container mode (S2d of [RFC #3541](../rfc/rfc-opencode-worker-containers.md)) in short: one live container at a time
(a second concurrent launch is refused with `container_cap_reached`); launch refusals carry a stable reason
(`docker_down`, `image_missing`, `health_timeout`, `plugin_not_loaded`, `a2a_unauth`, `provider_key_missing`,
`hook_assets_missing`, `pr_lint_unresolvable`, `clone_failed`); the worker gets its own `git clone` (never a push
credential). When the worker stops, Kookr fetches the clone's `HEAD` into the repo the task ran against as
`refs/kookr/opencode/<taskId>` (host git never runs inside the clone; nothing is extracted when the container could not
be stopped or removed), reads the worker's `PR_BODY.md`, and records `ref`, `head` and `prBody` on the task as
`metadata.opencodeDeliverable`. `git fsck` of that repo then runs in the background (it can take a minute) and adds
`fsckClean`. A failed extraction leaves the task as it was; every stop overwrites the record. Opening the PR from that ref is the
caller's step; `sendInput` goes to the worker over A2A and
`sendKeystroke` is unsupported (container workers are non-interactive; the terminal view is `docker logs -f`). The A2A
task state is advisory and never reaches "completed" in this mode; hook records and the container state are the truth.
Runtime state lives under `<data dir>/opencode-containers/` (per-task `tasks/<id>/` with the clone, secrets and control
record; `spool/<id>/` with the hook ledgers). After each reconcile pass the server removes the secrets of a task with no
running, starting, restarting or paused container, the spool of a task that ended more than 24 h ago once none of its containers
remain, and both the spool and the whole task dir of a task that no longer exists once none of its containers remain
and its control record is more than 24 h old. The clone of an ended task is kept (a reopened task resumes in it). Operator-run checks: `scripts/opencode-containers-live.ts`.

### Worker container housekeeping (`kookr containers`)

Worker containers are labelled `kookr.instance=<this install's id>` (the id lives in `<data dir>/instance-id`,
created on first container launch and never regenerated), `kookr.task` and `kookr.launch`, and named `kookr-oc-*`.
While container mode is on (`KOOKR_OPENCODE_ENABLED`, `KOOKR_OPENCODE_CONTAINERS` and `KOOKR_OPENCODE_CONTAINER_IMAGE` set, and the opencode preflight passed), the server reconciles these containers every 60 s (adopt live ones, remove ended ones after retention, quarantine unknown ones); with the flag off nothing reconciles them, so use this command. It shows and prunes the same set.

```
kookr containers ls [--json] [--dir PATH]
kookr containers prune --instance [--yes] [--force] [--dir PATH]
```

`ls` is read-only and shows, per container, what the reconciler would do: `adopt` (task live), `grace` (younger than
120 s or its launch intent is open), `keep_terminal` / `stop_remove` (task finished; removed after 24 h),
`quarantine_stop` / `quarantine_keep` / `remove_quarantined` (no such task: stopped, kept 24 h, then removed), or
`hold` (the task store could not be read, so nothing is touched). `prune --instance` stops and removes every
container and network of this instance; it is a dry run unless `--yes`, and refuses while any container or network belongs to a live task, is younger than 120 s, has an open launch intent, or the task store cannot be read, unless `--force`, which kills those workers. A container stopped by quarantine is not restarted if its task later reappears; `ls` then shows it as `adopt` with state `exited` (reason "task live but container is exited"): it is not running, so remove it with `prune` if the task needs a new worker. Another Kookr instance's objects, and anything
not named `kookr-oc-*` with this instance's label, are never touched. Reconciler actions are appended to
`<data dir>/container-reconcile.jsonl`. Stops and removals target the Docker id from the listing, so an object
re-created under the same name in between is never touched.

The command reads the task store itself, read-only, and chooses `tasks.sqlite` or `tasks.json` from its OWN
`KOOKR_TASK_STORE`, exactly as the server would. Run it with the same `KOOKR_TASK_STORE` as the server: with a
different value it can read a stale store left from an earlier mode, and a live task then looks unknown (`ls` shows
`quarantine_stop`, and `prune` would not protect it).

## Pipeline playbook

`.kookr/playbooks/opencode-scoped-fix-pipeline.md` chains a `scoped-fix` worker, a fresh `reviewer`, at most two fix rounds and the Claude independent-merge-review gate (see `docs/rfc/rfc-opencode-scoped-fix-pipeline.md`). Operators create two labels first: `opencode-eligible` (issues the pipeline may take) and `opencode-pipeline-failed` (set by the pipeline on a failure exit; remove it to allow a retry). Merging is off unless the `mergeEnabled` parameter is `true`.

### Container hook ledger (internal)

A container worker's hook events are appended to `<spool>/<taskId>/<launchToken>/ledger.jsonl` (the dir is the
container's rw `/kookr-spool` mount, created 0700/0600 by the host before `docker run`). The host tails it with the same
`HookFileWatcher` that serves TUI sessions, under the event-session key `kookr-oc-<taskId first 8>-<launchToken>`, a pure
function of persisted values, so a container adopted after a Kookr restart keeps its event identity. The spool is
worker-writable, so the watcher is told the file is `untrusted`: it `lstat`s and opens with `O_NOFOLLOW` and refuses a
symlink or any non-regular file (including a rotated `.1`), recording a watcher health error instead. Untrusted reads open with
`O_NOFOLLOW|O_NONBLOCK`, `fstat` the handle (regular file, same inode as the `lstat`), and are read in 1 MiB passes (the window doubles to 16 MiB for one large record; a longer record is discarded up to its newline), framed on raw bytes at newlines,
so a swapped-in fifo or a sparse multi-GB file cannot hang or exhaust the host. Nothing writes the
ledger yet; the in-container hook command arrives with the launch slice.
