# Agent Adapter — Summary

## Purpose

The agent adapter bridges Kookr to the supported coding-agent CLIs — **Claude Code** and **Codex CLI** (updated 2026-04-10), **Grok Build** (`grok-build-adapter.ts`, issue #1339), **Google Antigravity CLI** (`agy-cli-adapter.ts`), and opt-in **opencode** (`opencode-adapter.ts`). `GrokBuildAdapter` and `AgyCliAdapter` are registered by default when their CLI binaries pass preflight and appear in the frontend picker / round-robin (new Grok launches can be halted via `KOOKR_GROK_BUILD_DISABLE_NEW_LAUNCHES`). Operators can also blacklist any coding agent in Settings (`blacklistedAgentTypes`, issue #3025) so the launch service and schedule runner never spawn it until the blacklist is cleared. It manages terminal sessions through the `TerminalBackend` abstraction; production is dtach-only through `LocalDtachBackend` per ADR-014 and V8. It consumes structured data from hooks and transcript files, and delivers developer input as bytes to the child PTY. A thin `RoutingAgentAdapter` dispatches calls to the per-agent-type adapter (`claude-code-adapter.ts`, `codex-cli-adapter.ts`, `grok-build-adapter.ts`, `agy-cli-adapter.ts`, `opencode-adapter.ts`) behind the common `AgentAdapter` interface. The layer exposes a uniform `AgentEvent` stream for the supervisor to consume. A further `AgentType`, `hermes-fleet` (jeanibarz/hermes-fleet#15), is an identity-only provider for activity-ledger / review-verdict interop and has **no adapter** — it is absent from `AVAILABLE_AGENT_TYPES` and not launchable (`isIdentityOnlyAgentType`). Separately, and **outside this adapter layer**, a flag- and token-gated observed-activity lane (`KOOKR_HERMES_FLEET` + `KOOKR_HERMES_OBSERVER_TOKEN`; `observed-activity-routes.ts`, `/api/observed-activity/hermes-fleet`) ingests pulses from the external Hermes loop into an in-memory store with a dedicated durable last-state file — it never writes the activity ledger and never binds a `Task` (see `rfc-hermes-observed-activity-bridge.md`).

> Updated 2026-05-09: Removed stale tmux escape-hatch, `SessionMonitor`, and `capture-pane` descriptions. `src/server/start.ts` rejects non-dtach backends; the ring buffer lives inside `LocalDtachBackend`.

## Scope

- Create managed terminal sessions and launch the configured agent binary in interactive mode (ADR-007 interactive rationale, ADR-014 dtach persistence)
- Tail transcript JSONL (`~/.claude/projects/<project>/<session_id>.jsonl` for Claude Code; Codex CLI equivalent) for structured agent events
- Receive real-time hook events via per-session JSONL files. Claude Code hooks include `SessionStart`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop`, `StopFailure`, `PermissionRequest`, `Notification`, `UserPromptSubmit`, `SubagentStart`, `SubagentStop`, `SessionEnd` — see `HookEventName` in `src/core/hook-events.ts`. Codex CLI advertises its supported subset via `codexHookCapabilities` on `session_start`
- Stream agent output through retained bytes and live output. Protocol v2 checks source continuity before resuming a retained view and reports unavailable recovery explicitly. The optional terminal host moves this I/O into a child without changing the dtach persistence technology.
- Map structured data into normalized `AgentEvent` objects — no ANSI terminal parsing needed
- Send developer input as bytes to the child PTY
- Terminate agent processes (SIGTERM -> SIGKILL) and clean up terminal sessions + dtach sockets
- Surface quota state via `quota-adapter.ts` and wrap GitHub fetches with `circuit-breaker-github-fetcher.ts`; there is no terminal-backend circuit-breaker wrapper on the dtach path

## Owned Responsibilities

- Terminal session lifecycle (create, monitor, destroy)
- Transcript JSONL tailing and hook event reception — normalization into `AgentEvent` stream
- Per-agent-type dispatch through `RoutingAgentAdapter`
- Input delivery via terminal backend byte writes
- Process exit detection within terminal sessions

## Key Dependencies

- **Claude Code CLI** — external binary, must be installed on PATH
- **Codex CLI** — optional external binary (`KOOKR_CODEX_BIN`, defaults to `codex` on PATH). Sourced from `~/git/codex` fork in dev; see project `CLAUDE.md`

## Non-Goals

- Does NOT interpret events (supervisor does that)
- Does NOT decide agent status (supervisor owns the state machine)
- Does NOT store task metadata (core tasks.ts does that)
- Does NOT own session persistence — calls into core's `tasks.ts` to register/update session metadata (ADR-008)
- Does NOT discover external agents (removed from V1 scope — see `01-system-context.md`)
- Does NOT manage `--resume` lifecycle (superseded by ADR-007)

## Evidence

- `docs/architecture.md:130-140` — adapter layer description and reuse strategy
- `docs/adr/004-agent-communication-protocol.md` — mechanisms research (superseded by ADR-007 for interaction model)
- `docs/adr/007-managed-terminal-sessions.md` — managed terminal sessions (ADR-007); interactive-mode rationale still holds under ADR-014
- `docs/adr/008-tmux-session-management.md` — session persistence inline in tasks.json; adapter calls tasks.ts to register/update sessions (ADR-008)
- `docs/adr/014-local-dtach-backend.md` — dtach persistence layer (ADR-014, default from 2026-04-22)

## Observed Smells

None. Clean separation between raw I/O (adapter) and interpretation (supervisor).
