---
name: playbook-authoring
group: claude-code
description: Create or revise Kookr playbooks and scheduled orchestration, including parameters, project identity, idempotency, model policy, and launch integration
keywords: playbook, playbooks, write playbook, author playbook, orchestration, schedule, scheduled task, recurring task, task template, kookr, launch, model tier, small model, tracked-projects, project, source
related: self-continuation-task, automation-design
---

# Kookr Playbooks

A **playbook** is a reusable task template stored as a Markdown file in `.kookr/playbooks/`. It defines a repeatable agent task that users can launch from the Kookr dashboard UI with one click (optionally filling in parameters).

For recurring or autonomous workflows, use [[automation-design]] to define the
outcome, evidence, recovery action, and follow-up before packaging the playbook.
Include its learning step in incident/correction closeout so failed approaches
and verified improvements refine the shared guidance across projects.

## What a playbook IS

- A Markdown file with YAML frontmatter in `.kookr/playbooks/*.md`
- A task template: when launched, the Markdown body becomes the agent prompt, prefixed by a Kookr-generated context header
- Reusable: can be launched many times with different parameter values
- Visible in the Kookr dashboard under Launch > Playbooks tab

## What a playbook is NOT

- Not a Claude Code Agent tool invocation — it's a Kookr-native concept
- Not a skill — skills guide Claude's behavior; playbooks define agent tasks
- Not a one-off task — use the manual Launch tab or `curl POST /api/tasks` for that

## File location

```
.kookr/playbooks/
├── my-playbook.md
├── another-playbook.md
└── ...
```

The directory is scanned by `src/core/playbook-discovery.ts` which reads `.kookr/playbooks/*.md` from the project CWD.

## Frontmatter schema

```yaml
---
name: Human-Readable Playbook Name        # REQUIRED — displayed in UI
description: One-line description          # Optional — shown on playbook card
cwd: /absolute/path/to/working/directory   # Optional — overrides dialog CWD
parameters:                                # Optional — user fills these in before launch
  - name: repoFullName
    description: "Target repository (owner/repo)"
    required: false
    defaultFrom: git-remote                 # Optional — server resolves blank value from launch CWD remote
    type: select                           # Optional — 'text' (default) or 'select'
    source: tracked-projects               # Optional — dynamic data source
    options:                               # Optional — static fallback options (merged with source)
      - label: "grafana/grafana"
        value: "grafana/grafana"
checklist:                                 # Optional — becomes task completion criteria
  - First thing to verify
  - Second thing to verify
---
```

### Field details

| Field | Required | Type | Purpose |
|-------|----------|------|---------|
| `name` | Yes | string | Display name in UI |
| `description` | No | string | Subtitle on playbook card |
| `cwd` | No | string | Target working directory (absolute path). If omitted, uses the CWD from the launch dialog. Use this when the playbook targets a specific repo. |
| `parameters` | No | array | Parameters with `name`, `description`, `required`, `default`, `defaultFrom`, `type`, `source`, `options`. |
| `checklist` | No | array of strings | Completion criteria shown in UI and tracked by the supervisor. |
| `account` | No | string | Claude account to launch on (`host` or a name from `kookr account list`), the same values as `kookr spawn --account`. A launch-time account wins. Use it when the work needs that account's claude.ai connectors (Gmail, for example) or its browser. |
| `chrome` | No | boolean | `true` launches Claude Code with `--chrome` (Claude in Chrome tools). Claude Code only: a launch on another agent fails. The flag does not guarantee the browser is connected, so the body must still check for the `mcp__claude-in-chrome__*` tools at preflight and stop with a clear message if they are missing. |

### Parameter fields

| Field | Required | Type | Purpose |
|-------|----------|------|---------|
| `name` | Yes | string | Parameter name, used in `{{name}}` interpolation |
| `description` | No | string | Placeholder hint shown in the form |
| `required` | No | boolean | If true, the Launch button is disabled until filled |
| `default` | No | string | Pre-filled value when no history exists |
| `defaultFrom` | No | `'git-remote'` | Server fills a blank launch value from the launch CWD's `origin` remote. Use for repo params that should follow the current project instead of reusing stale history. |
| `type` | No | `'text'` or `'select'` | `select` renders a dropdown. Default: `text` |
| `source` | No | string | Dynamic data source ID (see below). Merged with static `options`. |
| `options` | No | array of `{label, value}` | Static dropdown options for `type: select` |

### Dynamic sources (`source` field)

When a parameter has a `source`, the UI resolves it at render time to populate the dropdown dynamically.

| Source ID | Resolves to | Value format |
|-----------|------------|--------------|
| `tracked-projects` | All hosted `ProjectSummary` entries from the sidebar (local projects excluded) | `owner/repo` (e.g., `grafana/grafana`) |
| `agent-types` | Every agent type this Kookr server can launch right now (registered and not blacklisted) | Agent type ID accepted by `kookr spawn --agent` (e.g., `claude-code`) |

**Key behaviors:**
- Source options are merged with static `options` (deduped by value, static labels win). Static options come after `tracked-projects` options and before `agent-types` options.
- When option count > 5, the dropdown becomes a filterable search input
- **Project identity:** When `source: tracked-projects` is present, the selected value is automatically converted to a project ID (`github.com/owner/repo`) and assigned to the task. This makes the task appear under the correct project in the sidebar — not under the Kookr project.
- **Project drawer launch:** When the user clicks "Run playbook..." from a project's detail drawer, parameters with `source: tracked-projects` are auto-filled with that project's `displayName`.
- **Git remote defaults:** When a parameter has `defaultFrom: git-remote`, leave it optional in the form. Kookr resolves blank values from the launch CWD's git remote on the server and does not reuse the last manually entered value on future launches.

### Why `source: tracked-projects` matters for OSS playbooks

Without it, all playbook tasks run in the Kookr repo's CWD, so they get assigned to `kookr-ai/kookr` in the sidebar. With `source: tracked-projects`:

1. The repo dropdown is populated automatically from tracked projects (no hardcoded YAML edits)
2. The task gets the correct `projectId` (e.g., `github.com/grafana/grafana`)
3. The task appears under the target project in the sidebar, not under Kookr
4. Users can launch directly from the project drawer with one click

**Every OSS playbook that takes a repo parameter should use `source: tracked-projects`.**

### Letting the operator pick an agent: `source: agent-types`

When a playbook spawns child tasks and lets the operator choose their agent, never list agent types in `options`. A static list offers only the agents that existed when the playbook was written, so every agent type added to Kookr later is missing from the dropdown until someone edits the playbook. Use the `agent-types` source instead, and keep only choices that are not agents (such as "Server default") as static options:

```yaml
  - name: childAgent
    description: "Agent type for child tasks"
    required: true
    default: "default"
    type: select
    source: agent-types
    options:
      - label: "Server default"
        value: "default"
```

In the playbook body, do not check the value against a list of agent names either. Validate its shape (`default`, or an ID matching `^[a-z0-9]+(-[a-z0-9]+)*$`) before it reaches a shell command, pass it to `kookr spawn --agent`, and let Kookr refuse an ID it does not know. `scripts/validate-playbooks.ts` fails a bundled playbook whose parameter lists agent types in its static options, with or without the source: an agent listed next to `source: agent-types` would stay offered on a server that cannot launch it.

## Derived values pattern

For parameters that are mechanically derivable from `repoFullName` (like `repoSlug`, `forkName`, `defaultBranch`), do NOT add them as user-facing parameters. Instead, add a "Derived values" section at the top of the prompt body:

```markdown
## Derived values

Compute these from `{{repoFullName}}`:
- **repoSlug**: replace `/` with `-` (e.g., `microsoft/vscode` → `microsoft-vscode`)
- **githubLogin**: resolve with `gh api user --jq .login`
- **forkName**: `<githubLogin>/<repo>` where `<repo>` is the part after `/`
- **defaultBranch**: look up from recon report at `~/.claude/<repoSlug>-recon/recon-report.md`, or default to `main`

Use these derived values wherever they appear below.
```

Use `<angleBrackets>` for derived values in the body (not `{{mustache}}`) to distinguish them from engine-interpolated parameters.

## Body

Everything after the frontmatter closing `---` is the agent prompt body. At launch Kookr prepends a one-line context header naming the playbook, its scope, and its definition path — so don't open the body with your own "you are running X" preamble; it is redundant and competes with the header's framing. Structure the body as a comprehensive brief for a fresh agent that has no prior context:

1. **Derived values** — how to compute repoSlug, forkName, etc. from the primary parameter
2. **Objective** — what the task achieves
3. **Context** — repos, labels, tools, conventions the agent needs to know
4. **Phases** — numbered steps with concrete commands and examples
5. **Idempotency Rules** — how to safely re-run (critical for recurring tasks)
6. **Anti-Patterns** — mistakes to avoid

### Parameter interpolation

Use `{{paramName}}` in the body. When the user launches the playbook, values are substituted before the prompt is sent to the agent.

```markdown
Deploy version {{version}} to {{environment}}.
```

## Model policy for recurring orchestration

Model policy belongs to the task or schedule launch, not to playbook
frontmatter. When a playbook runs frequently and its work is routine, bounded,
or supervisory, request Kookr's portable small tier and let Kookr choose the
provider from its live default:

- Set `modelTier: "small"` on the task or schedule.
- Omit `agentType`; do not hardcode `claude-code`, `codex-cli`, or `grok-build`
  in the playbook body or its launcher unless the work truly depends on one
  provider.
- Do not combine `modelTier` with raw `model` or `effort` pins.
- For a continuation or watchdog that launches more routine work, propagate
  `--model-tier small` and omit `--agent`. Preserve an explicit operator agent
  override when the surrounding orchestration exposes one.
- When migrating an existing schedule, PATCH `agentType: null` as well as
  `modelTier: "small"`; omitting `agentType` from a PATCH would retain a legacy
  provider pin. This works only when the existing schedule has no raw `model`
  or `effort` pin. The current PATCH contract cannot clear those pins, so
  recreate a pinned schedule without them before applying a model tier.

The current `small` mapping is Claude Code Haiku 4.5, Codex CLI Luna with high
reasoning, and Grok Build 4.6. Kookr resolves this mapping after default-agent,
round-robin, and provider-fallback selection, so the orchestration follows
changes to the configured default without being rewritten.

CLI prompt-wrapper launch example:

`kookr spawn --playbook` launches a playbook in one of two ways. With a prompt,
it wraps that prompt: the playbook must declare a required `prompt` parameter
and interpolate `{{prompt}}` in its body. With no prompt, it launches a playbook
from its `--param key=value` values, for example
`kookr spawn --playbook implement-github-issue.md --playbook-scope plugin --param issueSelector=123 --auto-idempotency </dev/null`.
Kookr rejects a parameter name the playbook does not declare.

```bash
kookr spawn --model-tier small --playbook my-wrapper.md --auto-idempotency \
  --cwd /path/to/repo "Run the routine scan."
```

Schedule policy fragment:

```json
{
  "modelTier": "small",
  "agentType": null
}
```

Use an explicit provider or larger model only when task evidence justifies it,
not merely because an older launcher happened to pin one.

## How playbooks are launched

### From the UI — standard path

1. User clicks "+ Launch" button in the Kookr dashboard
2. Switches to the "Playbooks" tab
3. Searches and selects a playbook card
4. Fills in parameters (selects from dropdown for `tracked-projects` fields)
5. Clicks "Launch Playbook"

### From the UI — project drawer path

1. User clicks a project in the sidebar (e.g., grafana)
2. The project detail drawer opens
3. Clicks "Run playbook..." button in the drawer header
4. The launch dialog opens on the Playbooks tab
5. Selects a playbook — `repoFullName` is auto-filled with the project's name
6. Clicks "Launch Playbook"

Both paths produce identical tasks (same CWD, same prompt, same projectId).

### From the API (programmatic)

`POST /api/tasks` takes a raw prompt — it does **not** go through playbook launch
preparation, so no playbook context header is prepended and `playbookId` is not
recorded. The resulting task is **not** identical to a UI-launched one: the agent
won't know it is running a playbook or where the definition lives. Prefer the UI
or the `launchPlaybook` WS message when you want real playbook semantics.

```bash
curl -s -X POST http://localhost:4800/api/tasks \
  -H 'Content-Type: application/json' \
  -d '{
    "prompt": "<paste the playbook body with params filled in>",
    "cwd": "/path/to/working/dir",
    "criteria": "checklist item 1. checklist item 2."
  }'
```

## When to create a playbook vs a one-off task

| Scenario | Use |
|----------|-----|
| Repeatable process (triage, audit, analysis) | Playbook |
| One-time investigation or fix | Manual launch or `curl POST /api/tasks` |
| Process that will run on a schedule | Playbook (idempotency rules required) |
| Quick delegation from within an agent session | `spawn-child-task` skill |

## Good playbook design

1. **Self-contained prompt**: The agent starts fresh — include ALL context it needs
2. **Concrete commands**: Show exact `gh`, `curl`, `git` commands, not vague instructions
3. **Minimal parameters**: Only ask for what can't be derived. Use `defaultFrom: git-remote` for repo fields that should follow the launch project, `source: tracked-projects` when project-drawer launch should pre-fill the selected project, and derive slug/fork/branch in the prompt body.
4. **Checklist items map to phases**: Each checklist item should correspond to a verifiable phase outcome
5. **Idempotency section**: If the playbook will run repeatedly, document how to avoid duplicate work
6. **Anti-patterns section**: Capture past mistakes so the agent doesn't repeat them
7. **CWD field**: Set it when the playbook targets a specific repo different from the Kookr project (e.g., `cwd: $HOME/git/codex` for Codex-specific playbooks)

## Template for a new OSS playbook

```yaml
---
name: OSS <Task Name>
description: <One-line description>
parameters:
  - name: repoFullName
    description: "Target repository (owner/repo)"
    required: true
    type: select
    source: tracked-projects
checklist:
  - <First verifiable outcome>
  - <Second verifiable outcome>
---

## Derived values

Compute these from `{{repoFullName}}`:
- **repoSlug**: replace `/` with `-`
- **githubLogin**: resolve with `gh api user --jq .login`
- **forkName**: `<githubLogin>/<repo>` where `<repo>` is the part after `/`

## Objective

<What this task achieves for {{repoFullName}}>

## Context

- **Upstream**: `{{repoFullName}}`
- **Fork**: `<forkName>`
- **State**: `~/.claude/<repoSlug>-<task-slug>/`

## Phases

### Phase 1: ...

## Idempotency Rules

1. ...

## Anti-Patterns

- ...
```

## Examples in this project

- `oss-pr-lessons.md` — Analyzes closed PRs to learn contribution patterns (1 param: repoFullName)
- `oss-bug-triage.md` — Scores upstream bugs, maintains ranked triage issues (1 param: repoFullName)
- `oss-contribution-pipeline.md` — End-to-end contribution workflow (2 params: repoFullName, phase)
- `codex-bug-triage.md` — Codex-specific triage (hardcoded cwd, no tracked-projects source)

## Implementation files

- `src/core/playbook.ts` — Type definitions (`Playbook`, `PlaybookParameter`, `source` field)
- `src/core/playbook-parser.ts` — Parses frontmatter + body, interpolates `{{params}}`
- `src/core/playbook-discovery.ts` — Scans `.kookr/playbooks/*.md`
- `src/server/use-cases/playbook-launch.ts` — Prepares launch options, derives `projectId` from `tracked-projects` param
- `src/server/launch-service.ts` — Creates task, sets `projectId` if provided
- `src/server/schedule-validator.ts` — Same projectId derivation for scheduled launches
- `src/frontend/store/playbook-source-resolver.ts` — Resolves `tracked-projects` source to dropdown options
- `src/frontend/components/FilterableSelect.tsx` — Searchable dropdown for large option lists
- `src/frontend/components/PlaybookBrowser.tsx` — UI for browsing, project-context pre-fill
- `src/frontend/components/LaunchTaskDialog.tsx` — Tabbed dialog (Manual | Playbooks)
