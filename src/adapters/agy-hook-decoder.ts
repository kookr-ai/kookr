/**
 * Antigravity CLI (`agy`) hook decoder.
 *
 * Pure helper (mirrors `grok-hook-decoder.ts`) that decodes Antigravity's
 * camelCase protojson hook payloads and normalizes them into Kookr's existing
 * {@link AgentEvent} union.
 *
 * Verified empirically against `agy 1.5.23`:
 * - Common fields on every payload: `conversationId`, `rootConversationId`,
 *   `workspacePaths`, `transcriptPath`, `artifactDirectoryPath`, `modelName`,
 *   `lastUserInput`, `hookEventName`, `cwd`.
 * - `hookEventName` is PascalCase: `SessionStart`, `PreInvocation`,
 *   `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`.
 * - Tool calls arrive nested inside `toolCall: { id, name, args }` rather than
 *   flat `tool_name` / `tool_input` keys. `PostToolUse` carries `result` and
 *   optional `error` (non-empty string on tool failure).
 * - Antigravity has no separate `UserPromptSubmit` event: `PreInvocation` with
 *   `invocationNum === 0` fires at the start of every invocation loop — both
 *   real user turns and background/subagent `SYSTEM_MESSAGE` wakeups — carrying
 *   `lastUserInput` (which stays stuck on the previous prompt across wakeups).
 *   This pure decoder maps `invocationNum === 0` into `user_prompt` (and drops
 *   subsequent `invocationNum > 0` tool-loop invocations); `AgyCliAdapter`
 *   validates `rawInitialNumSteps` against the transcript step so synthetic
 *   wakeups are dropped before entering the activity stream.
 * - Subagent hooks carry `conversationId !== rootConversationId`, allowing the
 *   adapter to classify child-session activity cleanly without guessing.
 */
import { HookParseError } from '../core/hook-parser.js';
import { parseHookWrittenAtMs } from '../core/hook-events.js';
import type { AgentEvent } from '../core/agent-events.js';
import { unwrapProviderUserPrompt } from '../shared/contracts/user-prompt-text.js';

/** Claude -> Antigravity native tool-name mapping for reference and matchers. */
export const AGY_TOOL_ALIASES: Readonly<Record<string, string>> = {
  Bash: 'run_command',
  Read: 'read_file',
  Write: 'write_file',
  Edit: 'edit_file',
  AskUserQuestion: 'ask_question',
};

/** Antigravity `hookEventName` values recognized by the decoder. */
export const AGY_KNOWN_HOOK_EVENTS: ReadonlySet<string> = new Set([
  'SessionStart',
  'PreInvocation',
  'PostInvocation',
  'PreToolUse',
  'PostToolUse',
  'Stop',
]);

interface RawAgyToolCall {
  id?: unknown;
  name?: unknown;
  args?: unknown;
}

interface RawAgyHookPayload {
  hookEventName?: unknown;
  conversationId?: unknown;
  rootConversationId?: unknown;
  cwd?: unknown;
  workspacePaths?: unknown;
  transcriptPath?: unknown;
  artifactDirectoryPath?: unknown;
  modelName?: unknown;
  lastUserInput?: unknown;
  // PreToolUse / PostToolUse
  toolCall?: unknown;
  stepIdx?: unknown;
  result?: unknown;
  error?: unknown;
  // PreInvocation / PostInvocation
  invocationNum?: unknown;
  initialNumSteps?: unknown;
  // Stop
  executionNum?: unknown;
  terminationReason?: unknown;
  fullyIdle?: unknown;
  continuationActive?: unknown;
  /** Stamped on every payload by bin/kookr-hook-writer.js. */
  kookr_hook_written_at_ms?: unknown;
}

/**
 * Header-only inspector mirroring {@link extractRawHookHeader}. Pulls Kookr's
 * correlation keys without requiring the event to be one the decoder maps.
 * Throws {@link HookParseError} on malformed JSON.
 */
export interface RawAgyHookHeader {
  rawSessionId?: string;
  rawRootConversationId?: string;
  rawTurnId?: string;
  rawHookEventName?: string;
  rawTranscriptPath?: string;
  rawInitialNumSteps?: number;
  rawWrittenAtMs?: number;
  isSubagent: boolean;
}

export function extractAgyHookHeader(raw: string): RawAgyHookHeader {
  let parsed: RawAgyHookPayload;
  try {
    parsed = JSON.parse(raw) as RawAgyHookPayload;
  } catch {
    throw new HookParseError(`Malformed JSON: ${raw.slice(0, 100)}`);
  }
  const conversationId = str(parsed.conversationId);
  const rootConversationId = str(parsed.rootConversationId);
  const isSubagent =
    Boolean(conversationId && rootConversationId && conversationId !== rootConversationId);
  const rawInitialNumSteps =
    typeof parsed.initialNumSteps === 'number' &&
    Number.isSafeInteger(parsed.initialNumSteps) &&
    parsed.initialNumSteps >= 0
      ? parsed.initialNumSteps
      : undefined;
  const rawWrittenAtMs = parseHookWrittenAtMs(parsed.kookr_hook_written_at_ms);
  return {
    rawSessionId: conversationId,
    rawRootConversationId: rootConversationId,
    rawHookEventName: str(parsed.hookEventName),
    rawTranscriptPath: str(parsed.transcriptPath),
    ...(rawInitialNumSteps !== undefined ? { rawInitialNumSteps } : {}),
    ...(rawWrittenAtMs !== undefined ? { rawWrittenAtMs } : {}),
    isSubagent,
  };
}

/**
 * Decode a raw Antigravity hook JSON line into an {@link AgentEvent}, or `null`
 * when the event is recognized but not normalized (e.g., `PostInvocation` or
 * mid-turn `PreInvocation` with `invocationNum > 0`). Throws
 * {@link HookParseError} only on malformed JSON.
 */
export function parseAgyHookEvent(raw: string): AgentEvent | null {
  let parsed: RawAgyHookPayload;
  try {
    parsed = JSON.parse(raw) as RawAgyHookPayload;
  } catch {
    throw new HookParseError(`Malformed JSON: ${raw.slice(0, 100)}`);
  }

  const hookName = str(parsed.hookEventName);
  if (!hookName || !AGY_KNOWN_HOOK_EVENTS.has(hookName)) {
    return null;
  }

  const sessionId = str(parsed.conversationId);
  if (!sessionId) return null;

  const cwd = resolveAgyHookCwd(parsed);
  const transcriptPath = str(parsed.transcriptPath);

  switch (hookName) {
    case 'SessionStart':
      return {
        type: 'session_start',
        sessionId,
        ...(transcriptPath ? { transcriptPath } : {}),
        ...(str(parsed.modelName) ? { model: str(parsed.modelName) } : {}),
        ...(cwd ? { cwd } : {}),
      };

    case 'PreInvocation': {
      // Only invocationNum === 0 starts a new user turn; subsequent invocations
      // in the same turn are tool-loop continuations and must not look like
      // fresh user prompts.
      if (parsed.invocationNum !== 0) return null;
      const rawPrompt = str(parsed.lastUserInput);
      if (!rawPrompt) return null;
      const prompt = unwrapProviderUserPrompt(rawPrompt);
      if (prompt === null) return null;
      return {
        type: 'user_prompt',
        sessionId,
        prompt,
        ...(cwd ? { cwd } : {}),
      };
    }

    case 'PreToolUse': {
      const tc = asToolCall(parsed.toolCall);
      return {
        type: 'tool_use',
        sessionId,
        toolName: str(tc?.name) ?? '',
        toolInput: normalizeAgyToolInput(tc?.args),
        ...(str(tc?.id) ? { toolUseId: str(tc?.id) } : {}),
        ...(cwd ? { cwd } : {}),
      };
    }

    case 'PostToolUse': {
      const tc = asToolCall(parsed.toolCall);
      const errorText = str(parsed.error);
      if (errorText) {
        return {
          type: 'tool_error',
          sessionId,
          toolName: str(tc?.name) ?? '',
          toolInput: normalizeAgyToolInput(tc?.args),
          ...(str(tc?.id) ? { toolUseId: str(tc?.id) } : {}),
          error: errorText,
          isInterrupt: false,
          ...(cwd ? { cwd } : {}),
        };
      }
      return {
        type: 'tool_result',
        sessionId,
        toolName: str(tc?.name) ?? '',
        toolResponse: parsed.result,
        ...(str(tc?.id) ? { toolUseId: str(tc?.id) } : {}),
        ...(cwd ? { cwd } : {}),
      };
    }

    case 'Stop': {
      const terminationReason = str(parsed.terminationReason);
      const errorText = str(parsed.error);
      if (terminationReason === 'ERROR' || errorText) {
        return {
          type: 'stop_failure',
          sessionId,
          error: errorText ?? terminationReason ?? 'unknown',
          lastMessage: '',
          ...(cwd ? { cwd } : {}),
          ...(transcriptPath ? { transcriptPath } : {}),
        };
      }
      const activeBackgroundTaskCount = parsed.fullyIdle === false ? 1 : undefined;
      const noSubordinateWork =
        parsed.fullyIdle === true
          ? parsed.continuationActive !== true
          : undefined;
      const writtenAtMs = parseHookWrittenAtMs(parsed.kookr_hook_written_at_ms);
      return {
        type: 'stop',
        sessionId,
        // Enriched from `transcriptPath` by AgyCliAdapter since Stop payloads do
        // not embed final assistant text directly.
        lastMessage: '',
        ...(cwd ? { cwd } : {}),
        ...(transcriptPath ? { transcriptPath } : {}),
        ...(terminationReason ? { stopReason: terminationReason } : {}),
        ...(activeBackgroundTaskCount !== undefined ? { activeBackgroundTaskCount } : {}),
        ...(noSubordinateWork !== undefined ? { noSubordinateWork } : {}),
        ...(writtenAtMs !== undefined ? { writtenAtMs } : {}),
      };
    }

    case 'PostInvocation':
    default:
      return null;
  }
}

function resolveAgyHookCwd(parsed: RawAgyHookPayload): string | undefined {
  const direct = str(parsed.cwd);
  if (direct) return direct;
  if (Array.isArray(parsed.workspacePaths)) {
    const first = parsed.workspacePaths.find((p): p is string => typeof p === 'string' && p.length > 0);
    if (first) return first;
  }
  return undefined;
}

function normalizeAgyToolInput(args: unknown): unknown {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const raw = args as Record<string, unknown>;
  const out: Record<string, unknown> = { ...raw };
  if (typeof raw.Path === 'string' && out.file_path === undefined) {
    out.file_path = raw.Path;
  }
  if (typeof raw.CommandLine === 'string' && out.command === undefined) {
    out.command = raw.CommandLine;
  }
  if (typeof raw.Query === 'string' && out.pattern === undefined) {
    out.pattern = raw.Query;
  } else if (typeof raw.Pattern === 'string' && out.pattern === undefined) {
    out.pattern = raw.Pattern;
  }
  if (typeof raw.Prompt === 'string' && out.prompt === undefined) {
    out.prompt = raw.Prompt;
  }
  return out;
}

function asToolCall(value: unknown): RawAgyToolCall | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as RawAgyToolCall;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
