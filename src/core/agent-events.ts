import type { CodexHookCapabilities } from './hook-events.js';

// Normalized agent events (from architecture.md, adapted from aegiscore)
export type AgentEvent = (
  | {
      type: 'session_start';
      sessionId: string;
      transcriptPath?: string;
      model?: string;
      cwd?: string;
      codexHookCapabilities?: CodexHookCapabilities;
    }
  | {
      type: 'tool_use';
      sessionId: string;
      toolName: string;
      toolInput?: unknown;
      toolUseId?: string;
      cwd?: string;
    }
  | {
      type: 'tool_result';
      sessionId: string;
      toolName: string;
      toolResponse?: unknown;
      toolUseId?: string;
      cwd?: string;
    }
  | {
      type: 'tool_error';
      sessionId: string;
      toolName: string;
      toolInput?: unknown;
      toolUseId?: string;
      error: string;
      isInterrupt: boolean;
      cwd?: string;
    }
  | {
      type: 'subagent_start';
      sessionId: string;
      agentId: string;
      agentType: string;
      cwd?: string;
      /** Transcript of the session that started the subagent (not the subagent's own). */
      transcriptPath?: string;
    }
  | {
      type: 'subagent_stop';
      sessionId: string;
      agentId: string;
      agentType: string;
      lastMessage: string;
      agentTranscriptPath?: string;
      cwd?: string;
    }
  | {
      type: 'stop';
      sessionId: string;
      lastMessage: string;
      cwd?: string;
      transcriptPath?: string;
      /** Stable per-turn identifier injected by the Stop hook. When present, used for dedup fingerprinting. */
      turnId?: string;
      /** Sequential line number within the hook file. Used to distinguish multiple Stops in one long turn. */
      hookLineId?: string;
      /** Active Claude Code background tasks reported by the Stop hook, when available. */
      activeBackgroundTaskCount?: number;
      /** Active Claude Code session crons reported by the Stop hook, when available. */
      activeSessionCronCount?: number;
      /**
       * Provider-neutral tristate signaling whether subordinate work (child
       * streams) remains after this parent Stop. Set by adapters such as
       * `agy-cli` to `true` when `fullyIdle === true && continuationActive !== true`
       * (clearing `child_stream` entries and allowing quiet-stop backoff decay)
       * and `false` when `fullyIdle === true && continuationActive === true`
       * (keeping `child_stream` entries and blocking quiet-stop decay); omitted
       * otherwise. Does not touch Claude's background/cron waits.
       */
      noSubordinateWork?: boolean;
      /**
       * Epoch ms at which the hook writer recorded this Stop, when it did. Unlike
       * the ingestion clock it survives a replay, so a wait on background work can
       * be restored after a restart with its real start (`watchdog.ts`).
       */
      writtenAtMs?: number;
      /**
       * Grok Build turn-stop reason (`end_turn` | `error` | `cancelled` |
       * `shutdown`), carried verbatim from the Grok `stop` hook's `reason`
       * field. Absent for Claude Code / Codex CLI, whose Stop hooks do not
       * emit a reason. Load-bearing for the RFC outcome truth table: only
       * `end_turn` + a clean process exit is a `completed` session; every
       * other reason is non-success. See docs/poc/009-grok-build-basic-supervision.md
       * "Outcome truth table (observed)".
       */
      stopReason?: string;
    }
  | {
      type: 'permission_request';
      sessionId: string;
      toolName: string;
      toolInput?: unknown;
      suggestions?: unknown[];
      cwd?: string;
    }
  | {
      type: 'notification';
      sessionId: string;
      notificationType: string;
      message: string;
      /** Provider observation time, only meaningful for provider_progress. */
      observedAtMs?: number;
      cwd?: string;
    }
  | {
      type: 'user_prompt';
      sessionId: string;
      prompt: string;
      cwd?: string;
      hookLineId?: string;
    }
  | {
      type: 'stop_failure';
      sessionId: string;
      error: string;
      lastMessage: string;
      cwd?: string;
      transcriptPath?: string;
      turnId?: string;
      hookLineId?: string;
    }
  | {
      type: 'session_end';
      sessionId: string;
      reason: string;
    }
  | {
      type: 'error';
      sessionId: string;
      message: string;
    }
  | {
      type: 'input_received';
      sessionId: string;
      /**
       * `'keystroke'` when recorded for a raw dashboard-terminal key at a
       * permission prompt. Such a key (an arrow, say) may leave the prompt on
       * screen, so `Monitor.isAwaitingChoice` ignores these overlays
       * (issue #3516). Absent for deliberate answers (approve/deny buttons,
       * remote and Telegram approval, a submitted reply).
       */
      source?: 'keystroke';
    }
) & {
  /** Provider turn identity, retained for progress attribution. */
  turnId?: string;
  /**
   * Monotonic sequence assigned by Monitor per supervised session. Used by the
   * browser to merge overlapping windowed snapshots without collapsing
   * repeated identical hook events.
   */
  eventSeq?: number;
};

// Type guards for AgentEvent discriminated union
export function isSessionStartEvent(
  event: AgentEvent,
): event is Extract<AgentEvent, { type: 'session_start' }> {
  return event.type === 'session_start';
}

export function isToolUseEvent(
  event: AgentEvent,
): event is Extract<AgentEvent, { type: 'tool_use' }> {
  return event.type === 'tool_use';
}

export function isToolResultEvent(
  event: AgentEvent,
): event is Extract<AgentEvent, { type: 'tool_result' }> {
  return event.type === 'tool_result';
}

export function isStopEvent(
  event: AgentEvent,
): event is Extract<AgentEvent, { type: 'stop' }> {
  return event.type === 'stop';
}

export function isPermissionRequestEvent(
  event: AgentEvent,
): event is Extract<AgentEvent, { type: 'permission_request' }> {
  return event.type === 'permission_request';
}

export function isErrorEvent(
  event: AgentEvent,
): event is Extract<AgentEvent, { type: 'error' }> {
  return event.type === 'error';
}
