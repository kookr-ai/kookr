/**
 * Post-task lesson decision gate + yield metric (issues #1538, #1608).
 *
 * The learning flywheel was offline because lesson authoring was voluntary
 * policy text — agents finished and signaled completion-ready without emitting
 * either a `kb remember` write or the explicit skip marker. This module:
 *
 *  1. Scans a task's shell hook logs for a lesson decision (reuses
 *     {@link classifyKbCommand} / {@link aggregateLessonDecision}). A
 *     `kb remember` write is confirmed from its PostToolUse *output*
 *     (`write_performed: true` / shim marker), not the bare invocation, so a
 *     similarity-suppressed attempt no longer counts (issue #1538).
 *  2. Declares whether a `completion_ready` signal may proceed.
 *  3. Aggregates a per-window "lesson yield" (decided / completed tasks) so
 *     reflections can audit the flywheel without grepping the KB shelf.
 *
 * Detection source of truth: `~/.kookr/hooks/<tmuxSession>.jsonl` pre-tool
 * shell commands (intent) plus post-tool output (write outcome) — same as
 * `scripts/kb-usage-report.ts` / issues #227, #1538.
 *
 * Dual agent schemas (issue #1608): Claude Code writes snake_case
 * (`hook_event_name: PreToolUse`, `tool_name: Bash`, `tool_input.command`);
 * Grok Build writes camelCase (`hookEventName: pre_tool_use`,
 * `toolName: run_terminal_command`, `toolInput.command`). Scanning only the
 * Claude shape made every Grok completion look like `noKbActivity` even when
 * the agent wrote a lesson or printed the skip marker — the silent-bypass
 * hole that reopened the flywheel gap.
 */

import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { isPrMergeCommand } from './pr-merge-command.js';
import {
  aggregateLessonDecision,
  classifyKbCommand,
  isGenuineKbWriteOutput,
  KB_LESSON_SKIP_MARKER,
  type LessonDecisionCounts,
  type LessonDecisionState,
} from './kb-lesson-classifier.js';

export { KB_LESSON_SKIP_MARKER };
export type { LessonDecisionCounts, LessonDecisionState };

/** Machine-readable 409 body code when completion-ready is refused (logs present). */
export const LESSON_DECISION_REQUIRED_CODE = 'lesson_decision_required' as const;

/**
 * Distinct 409 code when every session hook log is missing on disk
 * (pruned/rotated or never written) so operators can distinguish
 * maintenance prune from a missed lesson step (issue #1868). Still
 * fail-closed — same lifecycle block, different diagnosis.
 */
export const LESSON_DECISION_HOOKS_MISSING_CODE = 'lesson_decision_hooks_missing' as const;

export type LessonDecisionGateCode =
  | typeof LESSON_DECISION_REQUIRED_CODE
  | typeof LESSON_DECISION_HOOKS_MISSING_CODE;

/** v2 adds per-completion-path buckets + gateExempt accounting (issue #1608). */
export const LESSON_YIELD_SCHEMA_VERSION = 'lesson-yield.v2' as const;

/**
 * How a task reached terminal-complete. Stamped at completion time so yield
 * can join decision buckets onto the path that produced them (issue #1608).
 *
 * - `normal` — completion_ready via HTTP signal path (gated), then auto-close
 *   or manual ack.
 * - `outbox_drained` — completion_ready applied by the #1541 outbox drain
 *   (in-process, not HTTP), then auto-close/ack.
 * - `recovery` — system reaper / TTL / hung-task paths.
 * - `api_complete` — `POST /api/tasks/:id/complete` without a prior signal
 *   (self-complete / zombie reaps from orchestrating agents).
 * - `ui_complete` — dashboard/WS Complete.
 * - `other` / `unknown` — unstamped historical rows or unclassified actors.
 */
export const COMPLETION_PATHS = [
  'normal',
  'outbox_drained',
  'recovery',
  'api_complete',
  'ui_complete',
  'other',
  'unknown',
] as const;
export type CompletionPath = (typeof COMPLETION_PATHS)[number];

export function isCompletionPath(value: unknown): value is CompletionPath {
  return typeof value === 'string' && (COMPLETION_PATHS as readonly string[]).includes(value);
}

/**
 * Infer the completion path from actor + pending-signal provenance. Pure —
 * callers stamp the result onto the task at complete time.
 */
export function resolveCompletionPath(input: {
  explicit?: CompletionPath;
  hadPendingCompletionReady?: boolean;
  signalSource?: 'http' | 'outbox';
  actorSource?: string;
}): CompletionPath {
  if (input.explicit && isCompletionPath(input.explicit)) return input.explicit;
  if (input.hadPendingCompletionReady) {
    return input.signalSource === 'outbox' ? 'outbox_drained' : 'normal';
  }
  const src = (input.actorSource ?? '').toLowerCase();
  if (src === 'ui' || src === 'websocket' || src.startsWith('ws')) return 'ui_complete';
  if (src.startsWith('system:') || src === 'recovery' || src === 'reaper') return 'recovery';
  if (src === 'api' || src.startsWith('api:')) return 'api_complete';
  if (!src) return 'unknown';
  return 'other';
}

/** Default gateExempt reason when a non-signal completion has no lesson decision. */
export function defaultLessonGateExempt(path: CompletionPath): string {
  switch (path) {
    case 'ui_complete':
      return 'human_complete';
    case 'recovery':
      return 'recovery_reap';
    case 'api_complete':
      return 'api_complete_ungated';
    case 'outbox_drained':
      return 'outbox_drained_undecided';
    case 'normal':
      return 'signal_auto_close_undecided';
    case 'other':
      return 'other_ungated';
    case 'unknown':
    default:
      return 'unspecified';
  }
}

/**
 * Stamp completionPath (+ optional lessonGateExempt) onto a mutable task
 * immediately before it transitions to completed. Pure field writes.
 *
 * When the task still has a pending `completion_ready` signal, the path is
 * derived from that signal's provenance (http → normal, outbox →
 * outbox_drained) and no exempt is stamped (the signal path is gated).
 * Direct completes without a signal get a path from the actor and a
 * default exempt reason so yield contractRate can count them as explained
 * rather than silent bypasses (issue #1608).
 */
export function stampTaskCompletionProvenance(
  task: {
    pendingSignal?: { kind?: string; source?: 'http' | 'outbox' };
    completionPath?: CompletionPath | string;
    lessonGateExempt?: string;
  },
  input: {
    explicitPath?: CompletionPath;
    actorSource?: string;
    /**
     * When true, the caller already verified a lesson decision — never stamp
     * an exempt reason even if the path is non-signal.
     */
    decisionSatisfied?: boolean;
    /** Override the default exempt reason for non-signal completes. */
    gateExempt?: string;
  } = {},
): { completionPath: CompletionPath; lessonGateExempt?: string } {
  const hadReady = task.pendingSignal?.kind === 'completion_ready';
  const path = resolveCompletionPath({
    explicit: input.explicitPath,
    hadPendingCompletionReady: hadReady,
    signalSource: task.pendingSignal?.source,
    actorSource: input.actorSource,
  });
  task.completionPath = path;

  if (hadReady || input.decisionSatisfied === true) {
    delete task.lessonGateExempt;
    return { completionPath: path };
  }

  const exempt = (input.gateExempt?.trim() || defaultLessonGateExempt(path));
  task.lessonGateExempt = exempt;
  return { completionPath: path, lessonGateExempt: exempt };
}

/** Shell tools whose `command` / `CommandLine` field can carry a lesson decision. */
const SHELL_TOOL_NAMES = new Set([
  'Bash', // Claude Code
  'run_terminal_command', // Grok Build
  'run_command', // Antigravity CLI
  'shell',
]);

/** Pre-tool hook event names across agent runtimes. */
const PRE_TOOL_EVENTS = new Set([
  'PreToolUse', // Claude Code (PascalCase)
  'pre_tool_use', // Grok Build (snake_case value)
]);

/**
 * Post-tool hook event names across agent runtimes (issue #1538). The failure
 * variants (issue #4134) fire when the shell call exits non-zero — e.g. a
 * `kb remember` chained with a command that failed. The write may still have
 * landed, so its output is checked like any other post-tool line. Codex reuses
 * Claude Code's `PostToolUseFailure` name.
 */
const POST_TOOL_EVENTS = new Set([
  'PostToolUse', // Claude Code / Codex (PascalCase)
  'post_tool_use', // Grok Build (snake_case value)
  'PostToolUseFailure', // Claude Code / Codex, non-zero exit
  'post_tool_use_failure', // Grok Build, non-zero exit
]);

function extractToolAndCommand(evt: {
  tool_name?: unknown;
  toolName?: unknown;
  tool_input?: unknown;
  toolInput?: unknown;
  toolCall?: unknown;
}): { toolName: string; command: string } | null {
  const toolCall =
    evt.toolCall && typeof evt.toolCall === 'object' && !Array.isArray(evt.toolCall)
      ? (evt.toolCall as { name?: unknown; args?: unknown })
      : undefined;
  const toolName = evt.tool_name ?? evt.toolName ?? toolCall?.name;
  if (typeof toolName !== 'string' || !SHELL_TOOL_NAMES.has(toolName)) return null;
  const toolInput = evt.tool_input ?? evt.toolInput ?? toolCall?.args;
  if (!toolInput || typeof toolInput !== 'object' || Array.isArray(toolInput)) return null;
  const inputObj = toolInput as { command?: unknown; CommandLine?: unknown };
  const command = inputObj.command ?? inputObj.CommandLine;
  if (typeof command !== 'string') return null;
  return { toolName, command };
}

/**
 * Extract a shell command from one hook JSONL line, accepting Claude Code
 * (snake_case), Grok Build (camelCase), and Antigravity CLI (`toolCall`) shapes.
 * Returns null when the line is not a pre-tool shell invocation.
 */
export function extractShellCommandFromHookLine(evt: {
  hook_event_name?: unknown;
  hookEventName?: unknown;
  tool_name?: unknown;
  toolName?: unknown;
  tool_input?: unknown;
  toolInput?: unknown;
  toolCall?: unknown;
}): string | null {
  const hookEvent = evt.hook_event_name ?? evt.hookEventName;
  if (typeof hookEvent !== 'string' || !PRE_TOOL_EVENTS.has(hookEvent)) return null;
  return extractToolAndCommand(evt)?.command ?? null;
}

/** A shell hook line resolved to its phase, command, and (post) output text. */
export interface ShellHookLine {
  phase: 'pre' | 'post';
  command: string;
  /**
   * Captured command output on a post-tool line (stdout+stderr, plus the
   * failure event's `error` text); '' otherwise.
   */
  output: string;
}

/** Bound the recursive string-leaf walk so a pathological payload can't blow up. */
const MAX_TOOL_RESPONSE_STRINGS = 64;
const MAX_TOOL_RESPONSE_DEPTH = 6;

/**
 * Flatten a tool_response into searchable output text. The captured command
 * output lives in different shapes per runtime — Claude Code Bash is
 * `{ stdout, stderr, … }`; Grok Build nests it (e.g. `toolResult.Content.content`).
 * Rather than guess field names, collect every string leaf (bounded) and join
 * them. Raw string leaves are returned un-escaped so the `kb` envelope
 * (`"write_performed": true`) and the shim marker survive intact for
 * {@link isGenuineKbWriteOutput} — a blind `JSON.stringify` would escape the
 * quotes and defeat the match.
 */
function extractToolResponseText(toolResponse: unknown): string {
  if (typeof toolResponse === 'string') return toolResponse;
  const parts: string[] = [];
  const walk = (value: unknown, depth: number): void => {
    if (parts.length >= MAX_TOOL_RESPONSE_STRINGS || depth > MAX_TOOL_RESPONSE_DEPTH) return;
    if (typeof value === 'string') {
      parts.push(value);
    } else if (Array.isArray(value)) {
      for (const v of value) walk(v, depth + 1);
    } else if (value && typeof value === 'object') {
      for (const v of Object.values(value)) walk(v, depth + 1);
    }
  };
  walk(toolResponse, 0);
  return parts.join('\n');
}

/**
 * Extract a shell command (and, for post-tool lines, its output) from one hook
 * JSONL line, accepting both Claude Code (snake_case) and Grok Build
 * (camelCase) payload shapes. Returns null when the line is not a pre- or
 * post-tool shell invocation. The pre/post split lets the #1538 gate confirm a
 * lesson write from its *outcome* rather than the bare invocation.
 *
 * The hook writer logs the RAW runtime payload, so the post-tool output field
 * is `tool_response` for Claude Code and `toolResult` for Grok Build (the
 * decoder's rename to `toolResponse` happens downstream and never reaches the
 * on-disk log). Reading only `toolResponse` here would silently never confirm
 * a Grok lesson write — a #1608 regression. Both raw field names are accepted.
 *
 * A failure event (`PostToolUseFailure` / `post_tool_use_failure`, issue
 * #4134) has no tool response: both runtimes put the captured output in a
 * top-level `error` string (`"Exit code N\n<stdout+stderr>"`). It is appended
 * to the output so a write marker printed before the shell call failed still
 * confirms the write.
 */
export function extractShellHookLine(evt: {
  hook_event_name?: unknown;
  hookEventName?: unknown;
  tool_name?: unknown;
  toolName?: unknown;
  tool_input?: unknown;
  toolInput?: unknown;
  toolCall?: unknown;
  tool_response?: unknown;
  toolResponse?: unknown;
  toolResult?: unknown;
  tool_result?: unknown;
  result?: unknown;
  error?: unknown;
}): ShellHookLine | null {
  const hookEvent = evt.hook_event_name ?? evt.hookEventName;
  if (typeof hookEvent !== 'string') return null;
  const isPre = PRE_TOOL_EVENTS.has(hookEvent);
  const isPost = POST_TOOL_EVENTS.has(hookEvent);
  if (!isPre && !isPost) return null;
  const extracted = extractToolAndCommand(evt);
  if (!extracted) return null;
  const { command } = extracted;
  if (isPre) return { phase: 'pre', command, output: '' };
  const rawResponse =
    evt.tool_response ?? evt.toolResponse ?? evt.toolResult ?? evt.tool_result ?? evt.result;
  const responseText = rawResponse === undefined ? '' : extractToolResponseText(rawResponse);
  const errorText = typeof evt.error === 'string' ? evt.error : '';
  const output = responseText && errorText ? `${responseText}\n${errorText}` : responseText || errorText;
  return { phase: 'post', command, output };
}

/** Env escape hatch for hermetic tests / emergency ops. Values: `0`/`false`/`off`. */
export const LESSON_DECISION_GATE_ENV = 'KOOKR_LESSON_DECISION_GATE';

export interface HookLogLessonStats extends LessonDecisionCounts {
  kbCalls: number;
  bashCalls: number;
  /**
   * `kb remember` commands seen (pre-tool), confirmed or not. With
   * `lessonWrites === 0` every one of them stored nothing the scanner could
   * confirm; the 409 reason names this count (issue #4134).
   */
  lessonWriteAttempts: number;
  exists: boolean;
  /**
   * Hook-write time (ms) of the latest PR merge command seen before the scan
   * stopped (`gh pr merge`, `pnpm merge`, `kookr-merge.sh`). Feeds the
   * merge-to-finished metric (issue #3695). Absent when no merge was seen.
   */
  lastMergeAtMs?: number;
}

/**
 * What the hook-trail scan saw, beyond the decision counts. Feeds the 409
 * reason so an agent can tell which of its commands the gate did not count
 * (issue #4134).
 */
export interface LessonDecisionObservation {
  kbCalls: number;
  lessonWriteAttempts: number;
  lessonSkips: number;
}

export interface TaskLessonDecisionResult {
  decision: LessonDecisionState;
  counts: LessonDecisionCounts;
  /**
   * Totals across sessions. Partial when a session's scan stopped early at a
   * confirmed write, which only happens when the gate allows anyway.
   */
  observed: LessonDecisionObservation;
  /** Sessions that listed a tmuxSession but had no hook log on disk. */
  missingLogs: number;
  /** Sessions considered (with a non-empty tmuxSession). */
  sessionsScanned: number;
  satisfied: boolean;
  /** Latest merge-command time across sessions (issue #3695). */
  lastMergeAtMs?: number;
}

export interface LessonDecisionGateInput {
  /** When false, the gate is bypassed (env kill-switch or test seam). */
  enabled?: boolean;
  /**
   * Number of sessions with a tmuxSession name. Tasks that never launched
   * (no sessions) cannot have logged a decision — fail-open so unit fixtures
   * and pre-launch edge cases are not blocked. Real completion-ready signals
   * always have at least one session.
   */
  sessionsScanned: number;
  decision: LessonDecisionState;
  /**
   * Sessions whose hook log was missing or unsafe (from
   * {@link resolveTaskLessonDecision}). When every scanned session is missing
   * (`missingLogs === sessionsScanned > 0`), the 409 uses
   * {@link LESSON_DECISION_HOOKS_MISSING_CODE} instead of
   * {@link LESSON_DECISION_REQUIRED_CODE} so operators can tell pruned/rotated
   * logs from a missed lesson step (issue #1868). Default 0.
   */
  missingLogs?: number;
  /**
   * What the scan saw ({@link TaskLessonDecisionResult.observed}). When set,
   * a refusal's reason names these counts (issue #4134); when absent the
   * reason falls back to wording without counts.
   */
  observed?: LessonDecisionObservation;
}

export interface LessonDecisionGateVerdict {
  allow: boolean;
  code?: LessonDecisionGateCode;
  reason: string;
  decision: LessonDecisionState;
  hint?: string;
  /** Echoed when set so 409 bodies can surface coverage diagnostics. */
  missingLogs?: number;
  sessionsScanned?: number;
}

/**
 * The one lesson-write command that succeeds on the first try (issue #3695).
 *
 * Session logs showed about one first `kb remember` in five storing nothing:
 * `--lesson` with plain `Mistake:` lines (it requires level-2 headings), the
 * body passed as an argument instead of on stdin, and similarity-guard
 * refusals followed by rephrase-and-retry loops. Every agent-facing surface
 * (stop nudge, 409 hint, playbooks, CLAUDE.md) shows this exact text so the
 * first write is valid in both `--lesson` and `--kb=agent-task-lessons` modes.
 * The blank lines matter: without them a `<…>` line parses as a Markdown HTML
 * block that swallows the next headings, and `--lesson` validation fails.
 */
export const LESSON_WRITE_TEMPLATE = [
  `cat <<'EOF' | kb remember --lesson --title="<short headline>" --stdin --yes`,
  '## Mistake',
  '',
  '<what action led to the unwanted outcome>',
  '',
  '## Why it happened',
  '',
  '<root cause, not the symptom>',
  '',
  '## Better next time',
  '',
  '<a generic rule: no PR numbers, branch names, file paths or proper nouns>',
  'EOF',
].join('\n');

/** The explicit no-lesson decision. The gate accepts it exactly like a write. */
export const LESSON_SKIP_COMMAND = `printf '${KB_LESSON_SKIP_MARKER} %s\\n' '<one-line reason>'`;

/**
 * What to do when `kb remember` exits 3 (similarity guard): the lesson is
 * already in the KB, so record the skip naming it instead of rephrasing.
 */
export const LESSON_SIMILAR_GUIDANCE =
  `If kb exits 3 (similarity guard), a similar lesson already exists: do not rephrase and retry. `
  + `Record the decision with printf '${KB_LESSON_SKIP_MARKER} %s\\n' 'covered by <path kb printed>', `
  + `or re-run the same command with --force only when your lesson is genuinely new.`;

/**
 * Ready-to-run lesson decision block shared by the stop nudge and the 409
 * hint. One call records the decision; the skip counts exactly like a write.
 */
export const LESSON_DECISION_TEMPLATE = [
  'Record the post-task lesson decision in ONE Bash call. The gate accepts either form equally:',
  '(a) a generic lesson. The body goes on stdin, never as an argument; keep the three "## " headings and the blank lines:',
  LESSON_WRITE_TEMPLATE,
  `(b) no generic lesson: ${LESSON_SKIP_COMMAND}`,
  LESSON_SIMILAR_GUIDANCE,
].join('\n');

export const LESSON_DECISION_HINT =
  `Emit a post-task lesson decision in the Bash hook trail, then re-signal.\n`
  + LESSON_DECISION_TEMPLATE;

/**
 * Hint when all session hook logs are absent — points at prune/rotation
 * rather than telling the agent to re-emit a decision into a missing trail.
 */
export const LESSON_DECISION_HOOKS_MISSING_HINT =
  `All session hook logs are missing on disk (pruned, rotated, or never written). `
  + `Check hook retention/rotation under ~/.kookr/hooks and whether maintenance `
  + `swept live <session>.jsonl files. Fail-closed: re-emit a lesson decision `
  + `into a fresh shell so a live log exists, then re-signal completion-ready.\n`
  + LESSON_DECISION_TEMPLATE;

export function isLessonDecisionSatisfied(decision: LessonDecisionState): boolean {
  return decision === 'wrote-lesson' || decision === 'explicit-skip';
}

/**
 * Pure gate. Fail-open when disabled or when the task has no sessions
 * (cannot have produced hook evidence). Fail-closed when sessions exist but
 * neither a lesson write nor an explicit skip is visible in the hook trail.
 *
 * When every scanned session has a missing log (`missingLogs ===
 * sessionsScanned > 0`), still fail-closed but with
 * {@link LESSON_DECISION_HOOKS_MISSING_CODE} so operators can distinguish
 * maintenance prune from a missed lesson step (issue #1868).
 */
export function evaluateLessonDecisionGate(
  input: LessonDecisionGateInput,
): LessonDecisionGateVerdict {
  if (input.enabled === false) {
    return {
      allow: true,
      reason: 'Lesson-decision gate disabled.',
      decision: input.decision,
    };
  }
  if (input.sessionsScanned === 0) {
    return {
      allow: true,
      reason: 'No agent sessions — lesson decision not required (fail-open).',
      decision: input.decision,
    };
  }
  if (isLessonDecisionSatisfied(input.decision)) {
    return {
      allow: true,
      reason:
        input.decision === 'wrote-lesson'
          ? 'Lesson write observed in hook trail.'
          : 'Explicit no-lesson skip observed in hook trail.',
      decision: input.decision,
    };
  }

  const missingLogs = input.missingLogs ?? 0;
  // All logs gone → distinct diagnosis (still 409 / fail-closed).
  if (missingLogs === input.sessionsScanned && missingLogs > 0) {
    return {
      allow: false,
      code: LESSON_DECISION_HOOKS_MISSING_CODE,
      reason:
        `All ${missingLogs} session hook log(s) are missing on disk `
        + `(pruned, rotated, or never written) — cannot verify a post-task lesson decision.`,
      decision: input.decision,
      hint: LESSON_DECISION_HOOKS_MISSING_HINT,
      missingLogs,
      sessionsScanned: input.sessionsScanned,
    };
  }

  const observed = input.observed;
  const attempts = observed?.lessonWriteAttempts ?? 0;
  return {
    allow: false,
    code: LESSON_DECISION_REQUIRED_CODE,
    reason: lessonDecisionRequiredReason(input.decision, observed),
    decision: input.decision,
    hint: attempts > 0
      ? `${LESSON_UNCONFIRMED_WRITE_HINT}\n${LESSON_DECISION_HINT}`
      : LESSON_DECISION_HINT,
    missingLogs,
    sessionsScanned: input.sessionsScanned,
  };
}

/**
 * One-line hint when the trail holds `kb remember` attempts but no confirmed
 * write (issue #4134). A write counts only once its output shows the write
 * landed; a pipe such as `| tail` can drop that line, and a write chained with
 * the signal is scanned before its own output is logged.
 */
export const LESSON_UNCONFIRMED_WRITE_HINT =
  `A \`kb remember\` ran but no output confirming the write was seen. Run the write alone, `
  + `with no pipe after it and nothing chained to it, and signal in a separate call; `
  + `or print the skip line.`;

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** 409 reason for logs present but no decision; names the counts when known. */
function lessonDecisionRequiredReason(
  decision: LessonDecisionState,
  observed: LessonDecisionObservation | undefined,
): string {
  if (!observed) {
    return decision === 'search-only'
      ? 'Task used kb search but never recorded a post-task lesson decision.'
      : 'Task completed without a post-task lesson decision (no kb activity).';
  }
  const head = decision === 'search-only'
    ? 'Task used kb search but never recorded a post-task lesson decision.'
    : observed.kbCalls > 0
      ? 'Task completed without a post-task lesson decision.'
      : 'Task completed without a post-task lesson decision (no kb activity).';
  return `${head} Hook trail: `
    + `${plural(observed.kbCalls, 'kb call', 'kb calls')}; `
    + `${plural(observed.lessonWriteAttempts, '`kb remember` attempt', '`kb remember` attempts')} `
    + `with no confirmed write; `
    + `${plural(observed.lessonSkips, 'skip line', 'skip lines')}.`;
}

/** Whether the env kill-switch disables the gate. Default: enabled. */
export function isLessonDecisionGateEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[LESSON_DECISION_GATE_ENV];
  if (raw === undefined || raw === '') return true;
  const normalized = raw.trim().toLowerCase();
  return !(normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no');
}

export function emptyHookLogLessonStats(): HookLogLessonStats {
  return {
    kbCalls: 0,
    bashCalls: 0,
    lessonWriteAttempts: 0,
    lessonWrites: 0,
    lessonSkips: 0,
    kbSearches: 0,
    exists: false,
  };
}

/** Options accepted by the hook-log scanners (issue #1553). */
export interface HookLogScanOptions {
  /**
   * Aborts the scan (rejecting with `signal.reason`, e.g. a TimeoutError from
   * `AbortSignal.timeout`). The scan result is incomplete on abort, so callers
   * must treat the rejection as "unknown", never as "no decision".
   */
  signal?: AbortSignal;
}

/**
 * Scan one hook JSONL file for lesson-decision signals.
 * Shell lines are considered from both runtimes (Claude `Bash` and Grok
 * `run_terminal_command` — issue #1608). An explicit skip marker and `kb
 * search` activity are read from the pre-tool command; a genuine `kb remember`
 * write is confirmed from the command's *post-tool output* (issue #1538), so a
 * similarity-suppressed attempt that stored nothing no longer counts.
 * `kookr lesson remember` never suppresses, so it counts from the command
 * alone. Early-exits after the first confirmed write (strongest signal) to
 * bound latency on large rotated-era live files.
 *
 * The underlying read stream is always destroyed, including on the
 * early-break path — `rl.close()` alone leaves the file descriptor pinned
 * open, which leaked fds on every health-poll scan (issue #1553 / prod OOM
 * of 2026-07-26).
 */
export async function scanHookLogForLessonDecision(
  path: string,
  opts: HookLogScanOptions = {},
): Promise<HookLogLessonStats> {
  opts.signal?.throwIfAborted();
  if (!existsSync(path)) return emptyHookLogLessonStats();

  let kbCalls = 0;
  let bashCalls = 0;
  let lessonWriteAttempts = 0;
  let lessonWrites = 0;
  let lessonSkips = 0;
  let kbSearches = 0;
  let lastMergeAtMs: number | undefined;

  // The signal is wired into the stream itself, not only the per-line check:
  // readline buffers a whole line before yielding, so one pathological line
  // (corrupt log, giant tool_input) would otherwise be read in full — and
  // blow the scan bound — before the loop ever sees the abort.
  const stream = createReadStream(path, { encoding: 'utf8', signal: opts.signal });
  const rl = createInterface({ input: stream });
  try {
    for await (const line of rl) {
      opts.signal?.throwIfAborted();
      if (!line) continue;
      let evt: {
        hook_event_name?: unknown;
        hookEventName?: unknown;
        tool_name?: unknown;
        toolName?: unknown;
        tool_input?: unknown;
        toolInput?: unknown;
        kookr_hook_written_at_ms?: unknown;
      };
      try {
        evt = JSON.parse(line) as typeof evt;
      } catch {
        continue;
      }
      const shell = extractShellHookLine(evt);
      if (shell === null) continue;
      const kind = classifyKbCommand(shell.command);
      if (shell.phase === 'pre') {
        // Pre-tool lines carry intent. Count bash/kb activity and the signals
        // whose outcome equals their intent (an explicit skip is a decision by
        // being printed; `kookr lesson remember` never suppresses).
        bashCalls++;
        if (shell.command.includes('kb ')) kbCalls++;
        const writtenAt = evt.kookr_hook_written_at_ms;
        if (
          typeof writtenAt === 'number'
          && Number.isFinite(writtenAt)
          && isPrMergeCommand(shell.command)
          && (lastMergeAtMs === undefined || writtenAt > lastMergeAtMs)
        ) {
          lastMergeAtMs = writtenAt;
        }
        switch (kind) {
          case 'lesson-write':
            lessonWrites++;
            break;
          case 'lesson-skip':
            lessonSkips++;
            break;
          case 'kb-search':
            kbSearches++;
            break;
          case 'lesson-write-attempt': // confirmed below from the post-tool output
            lessonWriteAttempts++;
            break;
          case 'none':
            break;
        }
      } else if (kind === 'lesson-write-attempt' && isGenuineKbWriteOutput(shell.output)) {
        // Post-tool line (success OR failure event, issue #4134): a `kb
        // remember` whose output confirms a real write (shim marker or
        // `write_performed: true`), whatever the exit code of the rest of the
        // shell call. A similarity-suppressed or validation-failed attempt
        // (`write_performed: false`, no marker) does NOT reach here — the
        // #1538 loophole fix.
        lessonWrites++;
      }
      // Strongest signal already present — further lines cannot change the
      // aggregate decision for this file (wrote-lesson wins over skip).
      if (lessonWrites > 0) break;
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return {
    kbCalls,
    bashCalls,
    lessonWriteAttempts,
    lessonWrites,
    lessonSkips,
    kbSearches,
    exists: true,
    ...(lastMergeAtMs !== undefined ? { lastMergeAtMs } : {}),
  };
}

export interface TaskSessionLike {
  tmuxSession?: string;
}

export interface TaskLikeForLessonDecision {
  id: string;
  sessions?: TaskSessionLike[];
  status?: string;
  updatedAt?: string | Date;
  createdAt?: string | Date;
  /** First terminal transition time; end point of merge-to-finished (issue #3695). */
  finishedAt?: string | Date;
  playbookId?: string;
  prompt?: string;
  /** Stamped at complete time (issue #1608). Absent → counted under `unknown`. */
  completionPath?: CompletionPath | string;
  /**
   * Why an undecided completion was allowed to reach terminal-complete
   * (issue #1608). Empty when the task decided (wrote/skip) or was never
   * stamped. Used for the contract-rate denominator alternative.
   */
  lessonGateExempt?: string;
}

export function hooksDirFromKookrDir(kookrDir: string): string {
  return join(kookrDir, 'hooks');
}

/**
 * Same shape as other session-id guards in the codebase (activity-ledger,
 * effective-hook-settings, LocalDtachBackend). Rejects path traversal and
 * other characters that must never reach `join(hooksDir, …)`.
 */
export const SAFE_HOOK_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isSafeHookSessionId(tmuxSession: string): boolean {
  return SAFE_HOOK_SESSION_ID_RE.test(tmuxSession);
}

/**
 * Resolve the hook log path for a session, or `null` when the session name
 * is unsafe (would escape hooksDir or open an unexpected path).
 */
export function hookLogPath(hooksDir: string, tmuxSession: string): string | null {
  if (!isSafeHookSessionId(tmuxSession)) return null;
  return join(hooksDir, `${tmuxSession}.jsonl`);
}

/** Aggregate lesson-decision state across every session of a task. */
export async function resolveTaskLessonDecision(
  task: TaskLikeForLessonDecision,
  hooksDir: string,
  opts: HookLogScanOptions = {},
): Promise<TaskLessonDecisionResult> {
  let lessonWrites = 0;
  let lessonSkips = 0;
  let kbSearches = 0;
  let kbCalls = 0;
  let lessonWriteAttempts = 0;
  let missingLogs = 0;
  let sessionsScanned = 0;
  let lastMergeAtMs: number | undefined;

  for (const session of task.sessions ?? []) {
    opts.signal?.throwIfAborted();
    const name = session.tmuxSession?.trim();
    if (!name) continue;
    sessionsScanned++;
    const path = hookLogPath(hooksDir, name);
    if (!path) {
      // Unsafe name: treat as missing log so a crafted session id cannot
      // open arbitrary files or inject a fake decision from outside hooksDir.
      missingLogs++;
      continue;
    }
    const stats = await scanHookLogForLessonDecision(path, opts);
    if (!stats.exists) missingLogs++;
    lessonWrites += stats.lessonWrites;
    lessonSkips += stats.lessonSkips;
    kbSearches += stats.kbSearches;
    kbCalls += stats.kbCalls;
    lessonWriteAttempts += stats.lessonWriteAttempts;
    if (
      stats.lastMergeAtMs !== undefined
      && (lastMergeAtMs === undefined || stats.lastMergeAtMs > lastMergeAtMs)
    ) {
      lastMergeAtMs = stats.lastMergeAtMs;
    }
  }

  const counts: LessonDecisionCounts = { lessonWrites, lessonSkips, kbSearches };
  const decision = aggregateLessonDecision(counts);
  return {
    decision,
    counts,
    observed: { kbCalls, lessonWriteAttempts, lessonSkips },
    missingLogs,
    sessionsScanned,
    satisfied: isLessonDecisionSatisfied(decision),
    ...(lastMergeAtMs !== undefined ? { lastMergeAtMs } : {}),
  };
}

export interface LessonYieldBucket {
  wroteLesson: number;
  explicitSkip: number;
  searchOnly: number;
  noKbActivity: number;
}

export function emptyLessonYieldBucket(): LessonYieldBucket {
  return {
    wroteLesson: 0,
    explicitSkip: 0,
    searchOnly: 0,
    noKbActivity: 0,
  };
}

/** Per-path rollup: decision buckets + counts (issue #1608). */
export interface LessonYieldPathBucket extends LessonYieldBucket {
  completed: number;
  decided: number;
  /** Undecided completions that carry an explicit `lessonGateExempt` reason. */
  gateExempt: number;
}

export function emptyLessonYieldPathBucket(): LessonYieldPathBucket {
  return {
    ...emptyLessonYieldBucket(),
    completed: 0,
    decided: 0,
    gateExempt: 0,
  };
}

export interface LessonYieldSnapshot {
  schemaVersion: typeof LESSON_YIELD_SCHEMA_VERSION;
  /** ISO timestamp when the snapshot was computed. */
  generatedAt: string;
  /** Window length in days (as requested). */
  windowDays: number;
  /** Inclusive lower bound (ms since epoch). */
  windowStartMs: number;
  /** Tasks whose updatedAt falls inside the window. */
  tasksInWindow: number;
  /**
   * Subset of tasksInWindow with terminal status completed (or completed_with_errors).
   * Yield denominator — "per completed task".
   */
  completedInWindow: number;
  /**
   * Completed tasks that had at least one session hook log we could open
   * (partial coverage still counts). Used as a softer denominator when many
   * tasks have zero sessions.
   */
  completedWithLogs: number;
  buckets: LessonYieldBucket;
  /**
   * lessons + no-lesson declarations among completed tasks.
   * Primary flywheel metric from issue #1538.
   */
  decided: number;
  /**
   * decided / completedInWindow (0 when denominator is 0).
   * Target: ≥ 1.0 (every completed task either wrote a lesson or declared skip).
   */
  yieldRate: number;
  /**
   * decided / completedWithLogs when > 0, else 0.
   * Useful when many completed tasks never launched a session.
   */
  yieldRateAmongLogged: number;
  /**
   * Per-completion-path decision buckets (issue #1608). Keys are
   * {@link CompletionPath} values; only paths observed in the window appear.
   */
  byCompletionPath: Record<string, LessonYieldPathBucket>;
  /**
   * Counts of undecided completions keyed by `lessonGateExempt` reason code.
   * Empty object when every undecided row lacks a stamp.
   */
  gateExemptReasons: Record<string, number>;
  /**
   * Undecided completions that carry any non-empty `lessonGateExempt`.
   * Together with `decided`, this is the numerator of {@link contractRate}.
   */
  explainedExceptions: number;
  /**
   * (decided + explainedExceptions) / completedInWindow.
   * Target after #1608: ≥ 0.9 — every completion either decided or named an
   * exemption reason rather than silently skipping the gate.
   */
  contractRate: number;
  /**
   * Time from the task's last PR merge command to the task finishing, over
   * completed tasks in the window that merged (issue #3695). This is how long
   * a task holds its concurrency slot after its PR merged.
   */
  mergeToFinished: MergeToFinishedStats;
}

/**
 * Merge-to-finished distribution (issue #3695). Merge time is the hook-write
 * time of the latest `gh pr merge` / `pnpm merge` / `kookr-merge.sh` command
 * seen before the lesson scan's early exit; finish time is `task.finishedAt`.
 * Tasks without either, or whose finish precedes the merge, are left out.
 * Known limit: the scan stops at the first confirmed lesson write, so a merge
 * run after that write is not seen (the delivery playbooks merge first).
 */
export interface MergeToFinishedStats {
  /** Completed tasks in the window with both a merge command and a finish time. */
  count: number;
  p50Ms: number | null;
  p90Ms: number | null;
  maxMs: number | null;
}

/** Nearest-rank percentile over an ascending array (non-empty). */
function nearestRankPercentile(sortedAsc: readonly number[], p: number): number {
  const index = Math.ceil(sortedAsc.length * p) - 1;
  return sortedAsc[Math.max(0, Math.min(sortedAsc.length - 1, index))]!;
}

export function summarizeMergeToFinished(samplesMs: readonly number[]): MergeToFinishedStats {
  if (samplesMs.length === 0) return { count: 0, p50Ms: null, p90Ms: null, maxMs: null };
  const sorted = [...samplesMs].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50Ms: nearestRankPercentile(sorted, 0.5),
    p90Ms: nearestRankPercentile(sorted, 0.9),
    maxMs: sorted[sorted.length - 1]!,
  };
}

function toMs(raw: string | Date | undefined): number {
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === 'string') {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : NaN;
  }
  return NaN;
}

export interface ComputeLessonYieldOptions {
  /** Window length in whole days (default 1). */
  days?: number;
  nowMs?: number;
  /**
   * Which statuses count as "completed" for the yield denominator.
   * Default: completed + completed_with_errors.
   */
  completedStatuses?: ReadonlySet<string>;
  /**
   * Aborts the aggregation (rejecting with `signal.reason`). Callers on
   * request paths MUST bound the scan — e.g. `AbortSignal.timeout(...)` —
   * because the corpus under `hooksDir` can be gigabytes (issue #1553).
   */
  signal?: AbortSignal;
}

const DEFAULT_COMPLETED = new Set(['completed', 'completed_with_errors']);

function taskTimestampMs(task: TaskLikeForLessonDecision): number {
  return toMs(task.updatedAt ?? task.createdAt);
}

/**
 * Compute lesson yield over tasks in a recent window by scanning their hook logs.
 * Pure aggregation — no network. Safe for diagnostics endpoints (bound by
 * task count × log size; callers should cache if polling frequently).
 */
export async function computeLessonYield(
  tasks: readonly TaskLikeForLessonDecision[],
  hooksDir: string,
  opts: ComputeLessonYieldOptions = {},
): Promise<LessonYieldSnapshot> {
  opts.signal?.throwIfAborted();
  const days = Math.max(1, Math.floor(opts.days ?? 1));
  const nowMs = opts.nowMs ?? Date.now();
  const windowStartMs = nowMs - days * 86_400_000;
  const completedStatuses = opts.completedStatuses ?? DEFAULT_COMPLETED;

  const buckets = emptyLessonYieldBucket();
  const byCompletionPath: Record<string, LessonYieldPathBucket> = {};
  const gateExemptReasons: Record<string, number> = {};

  let tasksInWindow = 0;
  let completedInWindow = 0;
  let completedWithLogs = 0;
  let decided = 0;
  let explainedExceptions = 0;
  const mergeToFinishedSamples: number[] = [];

  for (const task of tasks) {
    opts.signal?.throwIfAborted();
    const ts = taskTimestampMs(task);
    if (!Number.isFinite(ts) || ts < windowStartMs) continue;
    tasksInWindow++;

    const status = task.status ?? '';
    if (!completedStatuses.has(status)) continue;
    completedInWindow++;

    const resolved = await resolveTaskLessonDecision(task, hooksDir, { signal: opts.signal });
    // Count "has log" when any session log existed, or when sessionsScanned==0
    // we still attribute the decision (no-kb-activity) but do not inflate
    // completedWithLogs.
    if (resolved.sessionsScanned > 0 && resolved.missingLogs < resolved.sessionsScanned) {
      completedWithLogs++;
    }
    const finishedMs = toMs(task.finishedAt);
    if (resolved.lastMergeAtMs !== undefined && Number.isFinite(finishedMs)
      && finishedMs >= resolved.lastMergeAtMs) {
      mergeToFinishedSamples.push(finishedMs - resolved.lastMergeAtMs);
    }

    const pathKey = isCompletionPath(task.completionPath) ? task.completionPath : 'unknown';
    const pathBucket = byCompletionPath[pathKey] ?? emptyLessonYieldPathBucket();
    pathBucket.completed++;

    let taskDecided = false;
    switch (resolved.decision) {
      case 'wrote-lesson':
        buckets.wroteLesson++;
        pathBucket.wroteLesson++;
        decided++;
        pathBucket.decided++;
        taskDecided = true;
        break;
      case 'explicit-skip':
        buckets.explicitSkip++;
        pathBucket.explicitSkip++;
        decided++;
        pathBucket.decided++;
        taskDecided = true;
        break;
      case 'search-only':
        buckets.searchOnly++;
        pathBucket.searchOnly++;
        break;
      case 'no-kb-activity':
        buckets.noKbActivity++;
        pathBucket.noKbActivity++;
        break;
    }

    if (!taskDecided) {
      const exempt = typeof task.lessonGateExempt === 'string' ? task.lessonGateExempt.trim() : '';
      if (exempt) {
        explainedExceptions++;
        pathBucket.gateExempt++;
        gateExemptReasons[exempt] = (gateExemptReasons[exempt] ?? 0) + 1;
      }
    }

    byCompletionPath[pathKey] = pathBucket;
  }

  const yieldRate = completedInWindow > 0 ? decided / completedInWindow : 0;
  const yieldRateAmongLogged = completedWithLogs > 0 ? decided / completedWithLogs : 0;
  const contractRate =
    completedInWindow > 0 ? (decided + explainedExceptions) / completedInWindow : 0;

  return {
    schemaVersion: LESSON_YIELD_SCHEMA_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    windowDays: days,
    windowStartMs,
    tasksInWindow,
    completedInWindow,
    completedWithLogs,
    buckets,
    decided,
    yieldRate,
    yieldRateAmongLogged,
    byCompletionPath,
    gateExemptReasons,
    explainedExceptions,
    contractRate,
    mergeToFinished: summarizeMergeToFinished(mergeToFinishedSamples),
  };
}
