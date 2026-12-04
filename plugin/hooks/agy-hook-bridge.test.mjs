import { describe, expect, test } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  translateAgyPayloadToClaude,
  translateAgyToolCall,
  translateClaudeResultToAgy,
} from './agy-hook-bridge.mjs';

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HOOKS_DIR, 'agy-hook-bridge.mjs');

describe('agy-hook-bridge', () => {
  test('translates Antigravity toolCall shapes into Claude Code equivalents', () => {
    expect(
      translateAgyToolCall({ id: 'c1', name: 'run_command', args: { CommandLine: 'git status' } }),
    ).toEqual({
      tool_name: 'Bash',
      tool_input: { CommandLine: 'git status', command: 'git status' },
      tool_use_id: 'c1',
    });

    expect(
      translateAgyToolCall({ id: 'c2', name: 'write_file', args: { Path: '/tmp/a.ts', Content: 'x' } }),
    ).toEqual({
      tool_name: 'Write',
      tool_input: { Path: '/tmp/a.ts', Content: 'x', file_path: '/tmp/a.ts', content: 'x' },
      tool_use_id: 'c2',
    });

    expect(
      translateAgyToolCall({
        id: 'c3',
        name: 'edit_file',
        args: { Path: '/tmp/a.ts', Target: 'old', Replacement: 'new' },
      }),
    ).toEqual({
      tool_name: 'Edit',
      tool_input: {
        Path: '/tmp/a.ts',
        Target: 'old',
        Replacement: 'new',
        file_path: '/tmp/a.ts',
        old_string: 'old',
        new_string: 'new',
      },
      tool_use_id: 'c3',
    });
  });

  test('translates full Antigravity stdin payload including continuationActive -> stop_hook_active', () => {
    const out = translateAgyPayloadToClaude({
      conversationId: 'conv-1',
      cwd: '/repo',
      transcriptPath: '/logs/transcript_full.jsonl',
      hookEventName: 'Stop',
      continuationActive: true,
      lastUserInput: 'Finish PR',
    });
    expect(out).toEqual({
      session_id: 'conv-1',
      cwd: '/repo',
      transcript_path: '/logs/transcript_full.jsonl',
      hook_event_name: 'Stop',
      prompt: 'Finish PR',
      stop_hook_active: true,
    });
  });

  test('PreToolUse emits empty stdout on allow (never {}) and decision:deny on block', () => {
    expect(translateClaudeResultToAgy('PreToolUse', { exitCode: 0, stdout: '', stderr: '' })).toBe('');
    expect(translateClaudeResultToAgy('PreToolUse', { exitCode: 0, stdout: '{}', stderr: '' })).toBe('');

    const denied = JSON.parse(
      translateClaudeResultToAgy('PreToolUse', {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            permissionDecision: 'deny',
            permissionDecisionReason: 'Do not run git add -A',
          },
        }),
        stderr: '',
      }),
    );
    expect(denied).toEqual({ decision: 'deny', reason: 'Do not run git add -A' });

    const deniedExit2 = JSON.parse(
      translateClaudeResultToAgy('PreToolUse', { exitCode: 2, stdout: '', stderr: 'hard stop' }),
    );
    expect(deniedExit2).toEqual({ decision: 'deny', reason: 'hard stop' });
  });

  test('Stop translates Claude decision:block into Antigravity decision:continue', () => {
    expect(translateClaudeResultToAgy('Stop', { exitCode: 0, stdout: '', stderr: '' })).toBe('');
    const cont = JSON.parse(
      translateClaudeResultToAgy('Stop', {
        exitCode: 0,
        stdout: JSON.stringify({ decision: 'block', reason: 'Run kookr signal completion-ready' }),
        stderr: '',
      }),
    );
    expect(cont).toEqual({ decision: 'continue', reason: 'Run kookr signal completion-ready' });
  });

  test('SessionStart wraps plain stdout or additionalContext into injectSteps', () => {
    const injected = JSON.parse(
      translateClaudeResultToAgy('SessionStart', {
        exitCode: 0,
        stdout: 'Notebook index:\n- engineering',
        stderr: '',
      }),
    );
    expect(injected).toEqual({
      injectSteps: [{ systemMessage: { systemMessage: 'Notebook index:\n- engineering' } }],
    });
  });

  test('end-to-end: bridges real git-add-all-guard.sh on run_command', () => {
    const guard = join(HOOKS_DIR, 'git-add-all-guard.sh');
    const taskEnv = { ...process.env, KOOKR_TASK_ID: 'task-agy-bridge-test' };
    // Dangerous `git add -A` should be denied inside a Kookr task
    const blocked = spawnSync(process.execPath, [BRIDGE, '--', guard], {
      input: JSON.stringify({
        conversationId: 'conv-1',
        cwd: process.cwd(),
        hookEventName: 'PreToolUse',
        toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'git add -A' } },
      }),
      env: taskEnv,
      encoding: 'utf8',
    });
    expect(blocked.status).toBe(0);
    const parsed = JSON.parse(blocked.stdout.trim());
    expect(parsed.decision).toBe('deny');
    expect(parsed.reason).toMatch(/git add/i);

    // Safe `git status` must emit EMPTY stdout (passthrough)
    const allowed = spawnSync(process.execPath, [BRIDGE, '--', guard], {
      input: JSON.stringify({
        conversationId: 'conv-1',
        cwd: process.cwd(),
        hookEventName: 'PreToolUse',
        toolCall: { id: 't2', name: 'run_command', args: { CommandLine: 'git status' } },
      }),
      env: taskEnv,
      encoding: 'utf8',
    });
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toBe('');
  });

  test('executes main() when invoked through a symlinked hooks directory (staged plugin layout)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-bridge-symlink-'));
    try {
      const linkedHooks = join(tmp, 'hooks');
      symlinkSync(HOOKS_DIR, linkedHooks);
      const linkedBridge = join(linkedHooks, 'agy-hook-bridge.mjs');
      const linkedGuard = join(linkedHooks, 'git-add-all-guard.sh');
      const blocked = spawnSync(process.execPath, [linkedBridge, '--', linkedGuard], {
        input: JSON.stringify({
          conversationId: 'conv-sym',
          workspacePaths: [process.cwd()],
          hookEventName: 'PreToolUse',
          toolCall: { id: 't-sym', name: 'run_command', args: { CommandLine: 'git add -A' } },
        }),
        env: { ...process.env, KOOKR_TASK_ID: 'task-agy-symlink-test' },
        encoding: 'utf8',
      });
      expect(blocked.status).toBe(0);
      expect(blocked.stdout.trim()).not.toBe('');
      const parsed = JSON.parse(blocked.stdout.trim());
      expect(parsed.decision).toBe('deny');
      expect(parsed.reason).toMatch(/git add/i);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
