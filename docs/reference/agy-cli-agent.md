# Antigravity CLI (`agy`) Agent Integration

Kookr can launch, supervise, and resume Google Antigravity CLI (`agy`) coding sessions alongside Claude Code, Codex CLI, Grok Build, and opencode. When the `agy` binary is installed on `PATH` (or configured via `KOOKR_AGY_BIN`), Kookr registers the `agy-cli` adapter automatically at startup so it appears in the dashboard launch picker, CLI (`kookr spawn --agent agy-cli`), schedules, and round-robin rotation. Every managed `agy` session receives Kookr's monitoring hooks, the bundled `kookr-toolkit` skills, review subagents, and safety hooks, plus any repository-local `.claude/{skills,agents}` definitions — all without modifying the target repository or `~/.gemini/config/`.

## How It Works

### Registration and Preflight

- `createAgentRuntime()` (`src/server/bootstrap/create-agent-runtime.ts`) constructs `AgyCliAdapter` and probes `KOOKR_AGY_BIN` (default: `agy`) via `--version`.
- If the probe fails, startup logs a warning and does not register `agy-cli` yet, so it is out of the picker and round-robin. The probe allows 15 s for `--version` and 10 s for `--help`; `agy` is a ~345 MB binary and can exceed that on a loaded host.
- A failed probe is not final. `AgentAvailabilityService` (`src/server/agent-availability.ts`) re-probes `agy` in the background, with 3× wider timeouts and a backoff of 15 s, 30 s, 1 min, 2 min, 5 min, then every 10 min. When a re-probe passes it registers `agy-cli` and pushes a fresh snapshot, so the agent appears in the dashboard and `kookr spawn` without a restart. If `agy` is not on `PATH` at all, the service checks the filesystem once a minute and never spawns it.
- `kookr spawn --agent agy-cli` while the agent is unavailable re-checks it on the spot. If the binary still does not respond, the launch gets `503 agent_unavailable` with the reason and the next automatic re-check.
- While it is unavailable, `GET /api/health.agentAvailability` shows the reason, and the dashboard System indicator shows an "agy-cli unavailable" pill.
- If `KOOKR_AGY_BIN` is explicitly set but the binary is missing or not executable, startup fails loud, matching `codex-cli` and `grok-build`. A configured binary that only times out or exits with an error is re-probed like the default one instead.

### Per-Session Isolation (`--add-dir` + `--settings`)

Antigravity discovers hooks, skills, plugins, and subagents from `.agents/` in every workspace directory attached to the session. Rather than writing into the user's checkout or global `~/.gemini/config/`, `agy-session-composer.ts` creates an ephemeral directory `<tmpdir>/~kookr-agy-<session>-<rand>` and passes it to `agy` via `--add-dir`:

- **Lexicographic cwd safety:** Antigravity sorts `workspacePaths` alphabetically and uses the first entry as the default `run_command` working directory. The leading `~` (ASCII 126) sorts after standard paths under `/home/...`, `/Users/...`, `/opt/...`, and `/tmp/<name>`, keeping `cwd` pinned to the user's workspace (note: paths whose top-level segment sorts after `/tmp`, such as `/var/...` or `/workspace/...`, sort after `/tmp/~kookr-agy-...` and log a startup warning).
- **Ephemeral `--settings`:** `settings.json` sets `altScreenMode: "never"` (preserving linear scrollback for `LocalDtachBackend` ring capture and pane semantics) and translates Kookr's permission allowlist (`Bash(git *)`, `Read(...)`, `Write(...)`) into Antigravity's `action(target)` rule syntax (`command(git)`, `read_file(...)`, `write_file(...)`).
- **Monitoring and lifecycle hooks (`.agents/hooks.json`):**
  - `kookr-monitoring`: pipes `SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, and `Stop` into `bin/kookr-hook-writer.js`. The hook writer emits empty stdout so `PreToolUse` remains strictly passive (Antigravity interprets `{}` on `PreToolUse` as an unspecified/deny decision).
  - `kookr-stop-nudge`: runs `bin/kookr-stop-nudge.js` through `bin/kookr-agy-hook-bridge.js` on `Stop`.
  - `kookr-unattended-deny`: when `task.unattended` is true, injects a `PreToolUse` deny hook matching `ask_question` so unattended runs fail fast and raise `operatorNeeded` instead of hanging.
- **Plugin, skill, and subagent compatibility (`.agents/plugins.json`):**
  - Stages `kookr-toolkit` (from `plugin/`) with symlinked `skills/`, `hooks/`, `hooks.json`, and `.antigravity-plugin/plugin.json`, and translates `agents/*.md` frontmatter from Claude model tiers (`sonnet` → `inherit`, `opus` → `pro`, `haiku` → `flash_lite`) and scalar `skills:` lines into Antigravity's strict YAML list format.
  - Bridges project-local `<cwd>/.claude/skills` and `<cwd>/.claude/agents` into a synthetic `workspace-claude-compat` plugin when present.

### Hook Normalization and Subagent Parentage

`src/adapters/agy-hook-decoder.ts` normalizes Antigravity's camelCase protojson hook payloads into Kookr's `AgentEvent` union:

| Antigravity Hook Event | Kookr `AgentEvent` | Notes |
| --- | --- | --- |
| `SessionStart` | `session_start` | Records `conversationId`, `transcriptPath`, `modelName`, `cwd` |
| `PreInvocation` (`invocationNum === 0`) | `user_prompt` | Turn-start prompt acknowledgement; `invocationNum > 0` dropped |
| `PreToolUse` | `tool_use` | Preserves native `toolCall.name`, `toolCall.args`, `toolCall.id` |
| `PostToolUse` (no error) | `tool_result` | Carries `result` and `toolCall.id` |
| `PostToolUse` (non-empty `error`) | `tool_error` | Carries `error` and `toolCall.args` |
| `Stop` (`NO_TOOL_CALL` / normal) | `stop` | Enriches `lastMessage` from `transcriptPath`; maps `fullyIdle === false` to `activeBackgroundTaskCount: 1` |
| `Stop` (`ERROR` or non-empty `error`) | `stop_failure` | Carries `error` and enriched `lastMessage` |

Subagent hooks carry `conversationId !== rootConversationId` and are classified as `parentage: 'child'`.

### Toolkit Hook Bridge

`plugin/hooks/agy-hook-bridge.mjs` (and `bin/kookr-agy-hook-bridge.js`) translates Antigravity hook payloads into the snake_case Claude hook schema (`run_command` → `Bash`, `write_file` → `Write`, `edit_file` → `Edit`, `read_file` → `Read`, `continuationActive` → `stop_hook_active`), sets `CLAUDE_PLUGIN_ROOT`, runs the underlying toolkit script, and translates its decision back into Antigravity's stdout contract (`PreToolUse`: `{"decision":"deny","reason":...}` or empty stdout; `Stop`: `{"decision":"continue","reason":...}` or empty stdout; `SessionStart`: `injectSteps`).

### Token Metering and Resume

- On the Kookr server, `TokenAccountingProcessor` and `collectBootTranscriptRegistrations` register Antigravity parent and subagent (`childSessionIds`) `transcript_full.jsonl` files with `TokenTracker` using `format: 'agy'`. `TokenTracker` reads newly appended `PLANNER_RESPONSE` lines incrementally (stat-first, offset-based), deduplicates by `step_index`, sums uncached `input_tokens`, `output_tokens`, and `cache_read_tokens` across parent and child transcripts, and updates `TaskStore.tokenUsage` every 5 s (plus immediately on `Stop`/`StopFailure`) so live fleet token rates (`FleetVitals`), watchdog freshness, and task totals stay current mid-turn.
- Pricing uses exact model lookup (with trailing effort suffixes `-low`/`-medium`/`-high`/`-xhigh`/`-max` stripped) via `lookupPricingWithEffortFallback`; models without published API rates (such as Gemini Helium / Neon / Carbon / Hydrogen) record honest-zero `costUsd: 0` instead of falling back to Claude Sonnet pricing.
- `AgyCliAdapter` sets `externalTokenTracking: true` under the server so its standalone `Stop`/`stop()` helper (`src/adapters/agy-transcript-scanner.ts`) never overwrites `TokenTracker`'s parent+child totals with parent-only counts. Standalone adapter callers without `TokenTracker` keep the stop-time fallback.
- `agy-cli` supports native resume (`--resume <conversationId>`) via `ResumeContext` on reopen and crash recovery.

## Configuration

- `KOOKR_AGY_BIN` — path or command name for the `agy` binary (default: `agy`).
- `KOOKR_AGY_MODEL` — optional default model ID override (default: `gemini-helium-xhigh`; when a per-task `--effort` or configured `agentEffort['agy-cli']` default is set without a model pin, adapts to the matching `gemini-helium-<effort>` variant, clamping `max` to `xhigh`; any suffixed `gemini-helium-<level>` model aligns a disagreeing effort flag to its suffix so `agy` never rejects the launch).
- `KOOKR_AGY_REVIEW_MODEL`, `KOOKR_AGY_REVIEW_PREFLIGHT_TIMEOUT` (default `60`), `KOOKR_AGY_REVIEW_TIMEOUT` (default `540`) — settings for the headless Antigravity independent-review lane (`plugin/skills/independent-merge-review/scripts/agy-review-lane.mjs`), which is the primary reviewer for Claude Kookr tasks (`KOOKR_AGENT_TYPE=claude-code`) and same-harness fallback for Antigravity tasks when Claude (`claude-review-lane.mjs`) is unavailable/quota-exhausted (enforced by `kookr merge`, `pnpm deliver`, and `delivery-step-stop.mjs`).
- Per-task flags: `--agent agy-cli` (or aliases `agy`, `antigravity`), `--effort low|medium|high|xhigh|max`, `--model <id>`, `--model-tier small` (maps to `gemini-helium-low`).

## Verification

- Unit & contract tests: `pnpm exec vitest run src/adapters/agy-*.test.ts src/adapters/adapter-launch-options-contract.test.ts`
- Hook bridge tests: `pnpm exec vitest run plugin/hooks/agy-hook-bridge.test.mjs`
- Live end-to-end smoke test (real Kookr server + real `agy` CLI): `node --import tsx scripts/smoke-agy-harness.ts`
