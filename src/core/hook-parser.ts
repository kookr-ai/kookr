import { performance } from 'node:perf_hooks';
import { parseHookWrittenAtMs } from './hook-events.js';
import type { AgentEvent, CodexHookCapabilities, HookEventName } from './types.js';
import { unwrapProviderUserPrompt } from '../shared/contracts/user-prompt-text.js';
import { recordHotPath } from './hot-path-sampler.js';

export class HookParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HookParseError';
  }
}

interface RawHookPayload {
  session_id: string;
  turn_id?: string;
  transcript_path: string | null;
  cwd: string;
  hook_event_name: string;
  // SessionStart fields
  model?: string;
  source?: string;
  codex_hook_capabilities?: RawCodexHookCapabilities;
  // Tool fields (PreToolUse, PostToolUse, PostToolUseFailure, PermissionRequest)
  tool_name?: string;
  tool_input?: unknown;
  tool_use_id?: string;
  // PostToolUse fields
  tool_response?: unknown;
  // PostToolUseFailure fields
  error?: string;
  is_interrupt?: boolean;
  // Stop fields
  stop_hook_active?: boolean;
  last_assistant_message?: string;
  background_tasks?: unknown;
  session_crons?: unknown;
  /** Stamped on every payload by bin/kookr-hook-writer.js. */
  kookr_hook_written_at_ms?: unknown;
  // PermissionRequest fields
  permission_suggestions?: unknown[];
  permission_mode?: string;
  // Notification fields
  notification_type?: string;
  observed_at_ms?: number;
  message?: string;
  // UserPromptSubmit fields
  prompt?: string;
  // SessionEnd fields
  reason?: string;
  // Subagent fields
  agent_id?: string;
  agent_type?: string;
  agent_transcript_path?: string;
}

interface RawCodexHookCapabilities {
  surface_version?: number;
  supported_events?: string[];
  handler_features?: {
    command_if?: boolean;
  };
}

const KNOWN_HOOK_EVENTS: Set<string> = new Set([
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'StopFailure',
  'PermissionRequest',
  'Notification',
  'UserPromptSubmit',
  'SubagentStart',
  'SubagentStop',
  'SessionEnd',
]);

/**
 * The artifact live-update listener Claude Code arms automatically whenever
 * the agent publishes an Artifact ("live updates for artifact <url>
 * (auto-armed on publish)" / "(re-armed on session resume)"). It is passive
 * bookkeeping, not work the agent is waiting on: it may never fire, and an
 * agent whose ONLY remaining background item is this listener is genuinely
 * idle. Counting it made such turns read as background-parked, which both
 * mislabeled the turn state as `running` and (since the park predicate
 * gates `needs_input`) hid a real waiting-for-input agent. Over 14 days of
 * production hook logs, every `type: "monitor"` background item was this
 * listener — explicit Monitor-tool waits report as `type: "shell"` and keep
 * counting as real background work.
 */
function isPassiveArtifactListener(item: object): boolean {
  if ((item as { type?: unknown }).type !== 'monitor') return false;
  const description = (item as { description?: unknown }).description;
  return typeof description === 'string' && description.startsWith('live updates for artifact');
}

/**
 * Count the collection's items that represent still-running background work
 * the agent is waiting on: not finished, and not the passive artifact
 * live-update listener (see {@link isPassiveArtifactListener}).
 */
function activeCollectionCount(value: unknown): number | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item) => {
    if (!item || typeof item !== 'object') return true;
    if (isPassiveArtifactListener(item)) return false;
    const status = (item as { status?: unknown }).status;
    return status !== 'completed' && status !== 'stopped';
  }).length;
}

/**
 * Header-only inspector for activity-ledger envelopes. Pulls `session_id`,
 * `turn_id`, `hook_event_name`, and `transcript_path` without enforcing them
 * to be a known event type. Throws {@link HookParseError} on malformed JSON. Used by
 * HookIngestion to populate {@link HookEnvelopeV1} fields even when the
 * payload's hook_event_name is unknown to Kookr.
 */
export interface RawHookHeader {
  rawSessionId?: string;
  rawTurnId?: string;
  rawHookEventName?: string;
  rawTranscriptPath?: string;
}

export function extractRawHookHeader(raw: string): RawHookHeader {
  let parsed: { session_id?: unknown; turn_id?: unknown; hook_event_name?: unknown; transcript_path?: unknown };
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HookParseError(`Malformed JSON: ${raw.slice(0, 100)}`);
  }
  return {
    rawSessionId: typeof parsed.session_id === 'string' ? parsed.session_id : undefined,
    rawTurnId: typeof parsed.turn_id === 'string' ? parsed.turn_id : undefined,
    rawHookEventName: typeof parsed.hook_event_name === 'string' ? parsed.hook_event_name : undefined,
    rawTranscriptPath: typeof parsed.transcript_path === 'string' ? parsed.transcript_path : undefined,
  };
}

/**
 * Parse a raw hook record, timing it into the hot-path sampler (issue #1781).
 * Hook parse is a high-frequency contributor — JSON.parse of large payloads can
 * be heavy. The timing (including a throw) is recorded via the `finally`, then
 * the result/error propagates unchanged.
 */
export function parseHookEvent(raw: string): AgentEvent | null {
  const startedAt = performance.now();
  try {
    return parseHookEventInner(raw);
  } finally {
    recordHotPath('hook_parse', performance.now() - startedAt);
  }
}

function parseHookEventInner(raw: string): AgentEvent | null {
  let parsed: RawHookPayload;
  try {
    parsed = JSON.parse(raw) as RawHookPayload;
  } catch {
    throw new HookParseError(`Malformed JSON: ${raw.slice(0, 100)}`);
  }

  const event = normalizeHookPayload(parsed);
  if (event && typeof parsed.turn_id === 'string' && parsed.turn_id.length > 0 && parsed.turn_id.length <= 256) {
    event.turnId = parsed.turn_id;
  }
  return event;
}

function normalizeHookPayload(parsed: RawHookPayload): AgentEvent | null {
  const hookName = parsed.hook_event_name;
  if (!KNOWN_HOOK_EVENTS.has(hookName)) {
    // Unknown hooks arrive when user's ~/.claude/settings.json has additional
    // hook types configured (--settings is additive). Silently skip them
    // instead of throwing — they are not errors, just events we don't use yet.
    return null;
  }

  const sessionId = parsed.session_id;
  const codexHookCapabilities = normalizeCodexHookCapabilities(parsed.codex_hook_capabilities);

  switch (hookName as HookEventName) {
    case 'SessionStart':
      return {
        type: 'session_start',
        sessionId,
        ...(parsed.transcript_path ? { transcriptPath: parsed.transcript_path } : {}),
        model: parsed.model,
        cwd: parsed.cwd,
        ...(codexHookCapabilities ? { codexHookCapabilities } : {}),
      };

    case 'PreToolUse':
      return {
        type: 'tool_use',
        sessionId,
        toolName: parsed.tool_name!,
        toolInput: parsed.tool_input,
        toolUseId: parsed.tool_use_id,
        cwd: parsed.cwd,
      };

    case 'PostToolUse':
      return {
        type: 'tool_result',
        sessionId,
        toolName: parsed.tool_name!,
        toolResponse: parsed.tool_response,
        toolUseId: parsed.tool_use_id,
        cwd: parsed.cwd,
      };

    case 'PostToolUseFailure':
      return {
        type: 'tool_error',
        sessionId,
        toolName: parsed.tool_name!,
        toolInput: parsed.tool_input,
        toolUseId: parsed.tool_use_id,
        error: parsed.error ?? '',
        isInterrupt: parsed.is_interrupt ?? false,
        cwd: parsed.cwd,
      };

    case 'Stop': {
      const activeBackgroundTaskCount = activeCollectionCount(parsed.background_tasks);
      const activeSessionCronCount = activeCollectionCount(parsed.session_crons);
      const writtenAtMs = parseHookWrittenAtMs(parsed.kookr_hook_written_at_ms);
      return {
        type: 'stop',
        sessionId,
        lastMessage: parsed.last_assistant_message ?? '',
        cwd: parsed.cwd,
        ...(parsed.transcript_path ? { transcriptPath: parsed.transcript_path } : {}),
        ...(activeBackgroundTaskCount !== undefined ? { activeBackgroundTaskCount } : {}),
        ...(activeSessionCronCount !== undefined ? { activeSessionCronCount } : {}),
        ...(writtenAtMs !== undefined ? { writtenAtMs } : {}),
      };
    }

    case 'StopFailure':
      return {
        type: 'stop_failure',
        sessionId,
        error: parsed.error ?? 'unknown',
        lastMessage: parsed.last_assistant_message ?? '',
        cwd: parsed.cwd,
        ...(parsed.transcript_path ? { transcriptPath: parsed.transcript_path } : {}),
      };

    case 'PermissionRequest':
      return {
        type: 'permission_request',
        sessionId,
        toolName: parsed.tool_name!,
        toolInput: parsed.tool_input,
        suggestions: parsed.permission_suggestions,
        cwd: parsed.cwd,
      };

    case 'Notification':
      if (parsed.notification_type === 'provider_progress') {
        // Invalid progress must never fall back to a generic notification,
        // whose arrival would otherwise refresh the watchdog clock.
        if (
          typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256
          || typeof parsed.turn_id !== 'string' || parsed.turn_id.length === 0 || parsed.turn_id.length > 256
          || typeof parsed.observed_at_ms !== 'number' || !Number.isSafeInteger(parsed.observed_at_ms)
          || parsed.observed_at_ms <= 0 || parsed.observed_at_ms > 8_640_000_000_000_000
        ) return null;
        return {
          type: 'notification', sessionId, notificationType: 'provider_progress',
          message: 'Provider output is advancing', observedAtMs: parsed.observed_at_ms,
        };
      }
      return {
        type: 'notification',
        sessionId,
        notificationType: parsed.notification_type ?? '',
        message: parsed.message ?? '',
        cwd: parsed.cwd,
      };

    case 'UserPromptSubmit': {
      // Providers wrap/pad the typed prompt with in-band envelopes
      // (<user_query>, <task-notification>, <system-reminder>). Unwrap to the
      // human-typed text so activity "You" messages and delivery matching see
      // the real content; pure synthetic scaffolding returns null (drop).
      // See unwrapProviderUserPrompt / Grok Build activity-panel pollution.
      const prompt = unwrapProviderUserPrompt(parsed.prompt ?? '');
      if (prompt === null) {
        return null;
      }
      return {
        type: 'user_prompt',
        sessionId,
        prompt,
        cwd: parsed.cwd,
      };
    }

    case 'SubagentStart':
      return {
        type: 'subagent_start',
        sessionId,
        agentId: parsed.agent_id ?? '',
        agentType: parsed.agent_type ?? '',
        cwd: parsed.cwd,
        ...(parsed.transcript_path ? { transcriptPath: parsed.transcript_path } : {}),
      };

    case 'SubagentStop':
      return {
        type: 'subagent_stop',
        sessionId,
        agentId: parsed.agent_id ?? '',
        agentType: parsed.agent_type ?? '',
        lastMessage: parsed.last_assistant_message ?? '',
        agentTranscriptPath: parsed.agent_transcript_path,
        cwd: parsed.cwd,
      };

    case 'SessionEnd':
      return {
        type: 'session_end',
        sessionId,
        reason: parsed.reason ?? 'other',
      };
  }
}

function normalizeCodexHookCapabilities(
  raw: RawCodexHookCapabilities | undefined,
): CodexHookCapabilities | undefined {
  if (!raw) return undefined;
  const surfaceVersion = raw.surface_version;
  const supportedEvents = raw.supported_events?.filter(isKnownHookEventName) ?? [];
  if (typeof surfaceVersion !== 'number' || !Number.isInteger(surfaceVersion) || supportedEvents.length === 0) {
    return undefined;
  }

  return {
    surfaceVersion,
    supportedEvents,
    handlerFeatures: raw.handler_features
      ? { commandIf: raw.handler_features.command_if === true }
      : undefined,
  };
}

function isKnownHookEventName(value: string): value is HookEventName {
  return KNOWN_HOOK_EVENTS.has(value);
}
