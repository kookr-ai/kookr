#!/usr/bin/env node
/**
 * Antigravity CLI (`agy`) <-> Claude-compatible hook bridge.
 *
 * Antigravity lifecycle hooks use camelCase protojson payloads (`conversationId`,
 * `toolCall: { id, name, args }`, `continuationActive`, `lastUserInput`) and
 * expect specific stdout JSON contracts:
 *   - PreToolUse: `{"decision":"deny","reason":"..."}` to block, or EMPTY
 *     stdout to pass through (returning `{}` denies the tool!).
 *   - Stop: `{"decision":"continue","reason":"..."}` to keep the agent going,
 *     or EMPTY stdout to let it stop.
 *   - SessionStart: `{"injectSteps":[{"systemMessage":{"systemMessage":"..."}}]}`
 *     to inject startup context, or EMPTY stdout.
 *   - PostToolUse: EMPTY stdout (advisory hooks run for side effects only).
 *
 * This bridge translates an inbound Antigravity hook payload into the
 * snake_case Claude Code hook shape expected by Kookr's toolkit and internal
 * hook scripts, executes the target command, and translates its exit code +
 * stdout/stderr back into Antigravity's exact stdout contract.
 *
 * Usage:
 *   node agy-hook-bridge.mjs -- <command> [args...]
 *
 * Hard fail-open: internal bridge errors exit 0 with empty stdout so a bug in
 * the bridge can never wedge tool execution or agent turns.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const AGY_TO_CLAUDE_TOOL = {
  run_command: 'Bash',
  write_file: 'Write',
  edit_file: 'Edit',
  read_file: 'Read',
  ask_question: 'AskUserQuestion',
};

function str(value) {
  return typeof value === 'string' ? value : '';
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * Translate an Antigravity `toolCall` object into Claude Code's `tool_name`,
 * `tool_input`, and `tool_use_id` fields.
 */
export function translateAgyToolCall(toolCall) {
  const tc = asObject(toolCall);
  const rawName = str(tc.name);
  const rawArgs = asObject(tc.args);
  const toolName = AGY_TO_CLAUDE_TOOL[rawName] ?? rawName;

  let toolInput = rawArgs;
  if (rawName === 'run_command') {
    toolInput = {
      ...rawArgs,
      command: str(rawArgs.CommandLine) || str(rawArgs.command),
    };
  } else if (rawName === 'write_file') {
    toolInput = {
      ...rawArgs,
      file_path: str(rawArgs.Path) || str(rawArgs.file_path),
      content: str(rawArgs.Content) || str(rawArgs.content),
    };
  } else if (rawName === 'edit_file') {
    const firstEdit = Array.isArray(rawArgs.Edits) && rawArgs.Edits.length > 0 ? asObject(rawArgs.Edits[0]) : undefined;
    toolInput = {
      ...rawArgs,
      file_path: str(rawArgs.Path) || str(rawArgs.file_path),
      old_string: str(rawArgs.Target) || str(firstEdit?.Target) || str(rawArgs.old_string),
      new_string: str(rawArgs.Replacement) || str(firstEdit?.Replacement) || str(rawArgs.new_string),
    };
  } else if (rawName === 'read_file') {
    toolInput = {
      ...rawArgs,
      file_path: str(rawArgs.Path) || str(rawArgs.file_path),
    };
  }

  return {
    tool_name: toolName,
    tool_input: toolInput,
    ...(str(tc.id) ? { tool_use_id: str(tc.id) } : {}),
  };
}

function resolveAgyCwd(src) {
  const direct = str(src.cwd);
  if (direct) return direct;
  if (Array.isArray(src.workspacePaths)) {
    for (const p of src.workspacePaths) {
      if (typeof p === 'string' && p.length > 0) return p;
    }
  }
  return '';
}

/**
 * Translate an Antigravity camelCase hook stdin object into the snake_case
 * payload shape expected by Claude-compatible Kookr hooks.
 */
export function translateAgyPayloadToClaude(agyPayload) {
  const src = asObject(agyPayload);
  const eventName = str(src.hookEventName);
  const out = {
    session_id: str(src.conversationId) || str(src.session_id),
    cwd: resolveAgyCwd(src),
    transcript_path: str(src.transcriptPath) || null,
    hook_event_name: eventName,
  };

  if (str(src.modelName)) out.model = str(src.modelName);
  if (str(src.lastUserInput)) out.prompt = str(src.lastUserInput);
  if (typeof src.continuationActive === 'boolean') {
    out.stop_hook_active = src.continuationActive;
  }
  if (src.toolCall) {
    Object.assign(out, translateAgyToolCall(src.toolCall));
  }
  if (src.result !== undefined) out.tool_response = src.result;
  if (str(src.error)) out.error = str(src.error);
  return out;
}

function tryParseJson(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Some hooks print log lines followed by a final JSON line.
    const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
        try {
          return JSON.parse(lines[i]);
        } catch {
          // keep trying
        }
      }
    }
    return null;
  }
}

/**
 * Translate a Claude-style hook result (`exitCode`, `stdout`, `stderr`) into
 * the stdout JSON string Antigravity expects for `eventName`, or `''` for
 * passthrough/no-op.
 */
export function translateClaudeResultToAgy(eventName, result) {
  const exitCode = typeof result.exitCode === 'number' ? result.exitCode : 0;
  const stdout = str(result.stdout);
  const stderr = str(result.stderr);
  const parsed = tryParseJson(stdout);
  const parsedObj = asObject(parsed);
  const hookSpecific = asObject(parsedObj.hookSpecificOutput);

  if (eventName === 'PreToolUse') {
    const deniedByJson =
      parsedObj.decision === 'block' ||
      parsedObj.decision === 'deny' ||
      hookSpecific.permissionDecision === 'deny';
    if (exitCode === 2 || deniedByJson) {
      const reason =
        str(hookSpecific.permissionDecisionReason) ||
        str(parsedObj.reason) ||
        stderr.trim() ||
        stdout.trim() ||
        'Blocked by hook';
      return JSON.stringify({ decision: 'deny', reason });
    }
    // CRITICAL: Antigravity treats `{}` on PreToolUse as an unspecified/deny decision.
    // Passthrough MUST emit empty stdout.
    return '';
  }

  if (eventName === 'Stop') {
    const blockedByJson = parsedObj.decision === 'block' || parsedObj.decision === 'continue';
    if (exitCode === 2 || blockedByJson) {
      const reason =
        str(parsedObj.reason) ||
        stderr.trim() ||
        stdout.trim() ||
        'Continue working before stopping.';
      return JSON.stringify({ decision: 'continue', reason });
    }
    return '';
  }

  if (eventName === 'SessionStart') {
    const context =
      str(hookSpecific.additionalContext) ||
      str(parsedObj.systemMessage) ||
      (parsed === null ? stdout.trim() : '');
    if (context) {
      return JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: context } }],
      });
    }
    return '';
  }

  // PostToolUse / PreInvocation / PostInvocation: do not overwrite tool results
  // or inject unexpected steps from Claude advisory hooks.
  return '';
}

function readAllStdin() {
  return new Promise((resolveStdin) => {
    let data = '';
    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        data += chunk;
      });
      process.stdin.on('end', () => resolveStdin(data));
      process.stdin.on('error', () => resolveStdin(data));
    } catch {
      resolveStdin(data);
    }
  });
}

function parseTargetCommand(argv) {
  const sepIdx = argv.indexOf('--');
  const cmdArgs = sepIdx >= 0 ? argv.slice(sepIdx + 1) : argv;
  if (cmdArgs.length === 0) return null;
  return { command: cmdArgs[0], args: cmdArgs.slice(1) };
}

async function main() {
  const target = parseTargetCommand(process.argv.slice(2));
  if (!target) process.exit(0);

  const rawStdin = await readAllStdin();
  let agyPayload = {};
  try {
    if (rawStdin.trim()) agyPayload = JSON.parse(rawStdin);
  } catch {
    // Non-JSON stdin: proceed with empty payload, fail-open.
  }

  const eventName = str(agyPayload.hookEventName);
  const claudePayload = translateAgyPayloadToClaude(agyPayload);
  const scriptDir = dirname(fileURLToPath(import.meta.url));
  const defaultPluginRoot = resolve(scriptDir, '..');
  const env = {
    ...process.env,
    CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT || process.env.PLUGIN_ROOT || defaultPluginRoot,
  };

  const targetCommand =
    target.command.startsWith('./') || target.command.startsWith('../')
      ? resolve(process.cwd(), target.command)
      : target.command;

  const child = spawnSync(targetCommand, target.args, {
    input: JSON.stringify(claudePayload),
    encoding: 'utf8',
    env,
    cwd: resolveAgyCwd(agyPayload) || process.cwd(),
    timeout: 25_000,
    maxBuffer: 2 * 1024 * 1024,
  });

  if (child.error) {
    process.exit(0);
  }

  const agyOutput = translateClaudeResultToAgy(eventName, {
    exitCode: child.status ?? 0,
    stdout: child.stdout ?? '',
    stderr: child.stderr ?? '',
  });
  if (agyOutput) {
    process.stdout.write(`${agyOutput}\n`);
  }
  process.exit(0);
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    const selfReal = realpathSync(fileURLToPath(import.meta.url));
    const entryReal = realpathSync(resolve(process.argv[1]));
    return selfReal === entryReal;
  } catch {
    return resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);
  }
}

if (isExecutedDirectly()) {
  main().catch(() => process.exit(0));
}
