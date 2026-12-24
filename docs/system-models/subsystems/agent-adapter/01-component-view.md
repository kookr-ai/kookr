# Agent Adapter — Component View

## Purpose

Show the internal structure of the adapter layer.

## Component Diagram

```mermaid
flowchart TD
  Router[RoutingAgentAdapter]
  CCAdapter[ClaudeCodeAdapter]
  CodexAdapter[CodexCliAdapter]
  GrokAdapter[GrokBuildAdapter<br/>experimental, flag-gated]
  Backend[Terminal Backend<br/>terminal-backend.ts]
  Dtach[LocalDtachBackend<br/>local-dtach-backend.ts<br/>persistent master + ring buffer]
  Host[TerminalHostBackend<br/>optional bounded IPC facade]
  Fake[FakeTerminalBackend<br/>fake-terminal-backend.ts<br/>tests only]
  EventSource[Event Source<br/>hook-watcher + transcript tail]
  InputSender[Input Sender<br/>PTY bytes via SessionHandle.write]
  EventStream[AgentEvent Stream]

  Router -->|"by agentType"| CCAdapter
  Router -->|"by agentType"| CodexAdapter
  CCAdapter --> Backend
  CodexAdapter --> Backend
  Backend --> Dtach
  Backend -. isolated mode .-> Host
  Host -. child owns .-> Dtach
  Backend -. test-only .-> Fake
  Dtach -->|"per-session hook JSONL (file-watch)"| EventSource
  Dtach -->|"transcript JSONL (file-watch)"| EventSource
  EventSource -->|"AgentEvent"| EventStream
  InputSender -->|"byte-transparent stdin"| Backend
```

> Updated 2026-04-10: Added `RoutingAgentAdapter` dispatch to per-agent-type adapters and expanded the hook list to match `HookEventName` in `src/core/types.ts`.
> Updated 2026-04-22: Split `SessionMgr` into the `TerminalBackend` abstraction (`terminal-backend.ts`) with `LocalDtachBackend` as the default per ADR-014 (Main B.b flip).
> Updated 2026-04-24: Removed the `TmuxTerminalManager` / `SessionMonitor` nodes. V8 deleted the tmux backend (`src/server/start.ts` hard-rejects `KOOKR_BACKEND=tmux`); no `tmux-terminal-manager.ts` or `session-monitor.ts` files exist. The persistent-`dtach -a` client and ring buffer live inside `LocalDtachBackend` itself (see `src/adapters/local-dtach-backend.ts`). `FakeTerminalBackend` is included as the in-memory test double.
> Updated 2026-05-19: `TerminalBackend` is now the broader session I/O hub, not a 5-method interface. It includes byte writes, atomic write sequences, ring-buffer capture, data/error subscriptions, resize, and health stats.

## Component Responsibility Table

| Component | Responsibility |
|---|---|
| **RoutingAgentAdapter** (`routing-agent-adapter.ts`) | Selects the concrete adapter per `agentType` (`claude-code`, `codex-cli`, `grok-build`, `agy-cli`, or `opencode`) and forwards `AgentAdapter` calls. Lets the rest of the server treat agents uniformly |
| **ClaudeCodeAdapter / CodexCliAdapter** | Concrete implementations. Own the per-agent `--settings`/config file, hook command wiring, and transcript path discovery |
| **GrokBuildAdapter** (`grok-build-adapter.ts`) | Concrete implementation for xAI's official Grok Build CLI (issue #1339). Coordinator over pure helpers: per-session `GROK_HOME` composition (monitoring hooks + seeded auth + linked toolkit plugins), a Grok-specific camelCase hook decoder normalizing into `AgentEvent`, advisory build qualification derived from the reviewed `grok-build-compatibility.v1` manifest, and an allowlisted child environment. Registered by default and included in the frontend picker / round-robin; new launches can be halted via the `KOOKR_GROK_BUILD_DISABLE_NEW_LAUNCHES` kill switch |
| **AgyCliAdapter** (`agy-cli-adapter.ts`) | Concrete implementation for Google Antigravity CLI (`agy`). Coordinator over pure helpers: ephemeral `--add-dir` + `--settings` session composition (`agy-session-composer.ts`, `agy-launch-args.ts`) injecting monitoring hooks, bridged `kookr-toolkit` safety hooks/skills/translated subagents, and workspace `.claude/{skills,agents}` compat; camelCase protojson hook decoding with `conversationId !== rootConversationId` subagent parentage (`agy-hook-decoder.ts`); workspace-trust/readiness handling (`agy-readiness.ts`); `PLANNER_RESPONSE` transcript token/message scanning (`agy-transcript-scanner.ts`); and native `--resume` continuation. Registered by default when `agy` preflight passes (or fatal on unreachable explicit `KOOKR_AGY_BIN`) |
| **Terminal Backend** (`terminal-backend.ts`) | Session I/O abstraction over the dtach persistence layer. It owns lifecycle (`createSession` / `listSessions` / `isAlive` / `killSession`), input (`write` / `writeSequence`), output (`captureBytes` / `onData` / optional `captureCurrentFrame` — temporary secondary `dtach -a` for a non-destructive current-screen snapshot used when skipping dense absolute-TUI ring replay), transport errors (`onBackendError`), resize, health stats, safe transport reconnect (`reconnectTransport` — rebuilds only the internal `dtach -a` child, preserving the master/agent pids and subscribers without writing input; #1347), bounded post-restart recovery (`verifyRecoveredSession` — after a Kookr restart, classifies each recovered session as recovered-live/idle/unverified by measuring ring-head progress and self-heals only the attach child for wedged sessions expected to be working, again never touching the master/agent; #1345), and boot-only launch-abandonment handoff (`recoverLaunchAbandonedSessions` — compare prior-process `unadopted` markers with exact live task-session ids, preserve matches, boundedly reap the rest; #2762). `LocalDtachBackend` is the sole production implementation (ADR-014); `FakeTerminalBackend` is used by tests. Selected in `src/server/start.ts`. Launches the agent binary in interactive mode, monitors process exit, cleans up sessions on shutdown. No circuit-breaker wrapper on the dtach path at present |
| **Persistent dtach attach + ring buffer** (inside `local-dtach-backend.ts`) | One persistent attach per session, shared by all viewers. Retains source-positioned bytes for initial display and recovery. Protocol v2 resumes a retained parser only when its epoch, geometry and missing byte range match. Unverified continuity is never repaired in place: the client opens an explicit new view (`acceptGap`). Display-only seeds (absolute-TUI reconstruct, no resume cursor) do that automatically on reconnect instead of blocking on a continuity-unavailable overlay. Reconstructed screens remain approximate and can be unavailable |
| **Terminal host** (`terminal-host.ts`) | Optional server-layer facade implementing the terminal contract through bounded inter-process requests. Its child owns the real `LocalDtachBackend`; it is not a second persistence technology or a second owner of the same sessions |
| **Event Source** | Consumes four structured data channels: (1) **Hooks** — per-session JSONL files (`~/.kookr/hooks/<session>.jsonl`) covering the full `HookEventName` set (SessionStart, PreToolUse, PostToolUse, PostToolUseFailure, Stop, StopFailure, PermissionRequest, Notification, UserPromptSubmit, SubagentStart, SubagentStop, SessionEnd); (2) **Transcript JSONL** — file-watched transcript for full structured history; (3) **GitHub state** — PR/issue status, review comments, CI checks via periodic `gh` CLI polling ([ADR-012](../../../adr/012-github-pr-awareness.md)); (4) **Interaction log** — developer actions (inputs, skips, snoozes) for reflection ([ADR-010](../../../adr/010-session-reflection-workflow.md)). Maps to `AgentEvent` union. No ANSI terminal parsing needed |
| **Input Sender** | Delivers developer input to the agent. Bytes are written verbatim to the child PTY's stdin via `SessionHandle.write()` — byte-transparent, no terminal multiplexer command layer. No queuing needed — input goes directly to the running interactive process. `keystroke.ts` provides encoding helpers for agent-specific control sequences |
| **AgentEvent Stream** | The normalized event interface consumed by the supervisor. Codex CLI signals its supported subset via `codexHookCapabilities` on `session_start` so the monitor can downgrade missing-hook expectations |

## Interaction And Ownership Notes

- Each managed agent runs in its own terminal session with exactly one active process. The agent runs continuously in interactive mode — no exit/resume cycle.
- The Event Source consumes structured data from hooks and transcript JSONL — no ANSI terminal parsing or pattern recognition needed. PoC validated that Claude Code provides structured JSON via the hooks listed above and transcript JSONL in interactive mode.
- Codex CLI is supported via a separate adapter (`codex-cli-adapter.ts`) that writes its own settings file and advertises its hook subset through `codexHookCapabilities` on the `session_start` event, so the monitor's hook-missing detection can adapt at runtime.
- Input delivery is immediate via terminal-backend byte writes — no subprocess spawning, no serialization needed (ADR-007 resolves issue #9).
- Optional agents (`codex-cli`, `grok-build`, `agy-cli`, `opencode`) enter the `AdapterRegistry` only after a binary preflight passes. A failed startup preflight is not final: `AgentAvailabilityService` (`src/server/agent-availability.ts`) re-probes the binary in the background (filesystem checks only while it is missing from PATH) and on a launch pinned to that agent, and registers the adapter as soon as a probe passes. The registry has no remove path, so a registered agent never disappears while the server runs; operators see unavailable agents on `GET /api/health.agentAvailability` and the dashboard System pill.

## Evidence

- `docs/adr/004-agent-communication-protocol.md:122-188` — spawn and resume code patterns (superseded by ADR-007)
- `docs/adr/007-managed-terminal-sessions.md` — managed terminal sessions (ADR-007)
- `docs/architecture.md:434-442` — reuse map from aegiscore

## Observed Smells

None.
