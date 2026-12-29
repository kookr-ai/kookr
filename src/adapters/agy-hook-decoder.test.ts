import { describe, test, expect } from 'vitest';
import {
  extractAgyHookHeader,
  parseAgyHookEvent,
  AGY_KNOWN_HOOK_EVENTS,
  AGY_TOOL_ALIASES,
} from './agy-hook-decoder.js';
import { HookParseError } from '../core/hook-parser.js';

const BASE = {
  conversationId: 'conv-root-1',
  rootConversationId: 'conv-root-1',
  cwd: '/workspace/app',
  workspacePaths: ['/workspace/app', '/tmp/~kookr-agy-sess'],
  transcriptPath: '/home/dev/.gemini/antigravity-cli/brain/conv-root-1/.system_generated/logs/transcript_full.jsonl',
  artifactDirectoryPath: '/home/dev/.gemini/antigravity-cli/brain/conv-root-1',
  modelName: 'gemini-4-carbon-low',
  lastUserInput: 'Fix the flaky test',
};

describe('agy-hook-decoder', () => {
  test('extractAgyHookHeader extracts conversationId, hookEventName, transcriptPath, and subagent flag', () => {
    const parent = extractAgyHookHeader(JSON.stringify({ ...BASE, hookEventName: 'SessionStart' }));
    expect(parent).toEqual({
      rawSessionId: 'conv-root-1',
      rawRootConversationId: 'conv-root-1',
      rawHookEventName: 'SessionStart',
      rawTranscriptPath: BASE.transcriptPath,
      isSubagent: false,
    });

    const child = extractAgyHookHeader(
      JSON.stringify({ ...BASE, conversationId: 'conv-child-99', hookEventName: 'PreToolUse' }),
    );
    expect(child.isSubagent).toBe(true);
    expect(child.rawSessionId).toBe('conv-child-99');
    expect(child.rawRootConversationId).toBe('conv-root-1');

    const preInv = extractAgyHookHeader(
      JSON.stringify({ ...BASE, hookEventName: 'PreInvocation', initialNumSteps: 117 }),
    );
    expect(preInv.rawInitialNumSteps).toBe(117);

    const badSteps = extractAgyHookHeader(
      JSON.stringify({ ...BASE, hookEventName: 'PreInvocation', initialNumSteps: -1 }),
    );
    expect(badSteps.rawInitialNumSteps).toBeUndefined();
  });

  test('throws HookParseError on malformed JSON', () => {
    expect(() => extractAgyHookHeader('{bad json')).toThrow(HookParseError);
    expect(() => parseAgyHookEvent('{bad json')).toThrow(HookParseError);
  });

  test('decodes SessionStart into session_start', () => {
    const ev = parseAgyHookEvent(JSON.stringify({ ...BASE, hookEventName: 'SessionStart' }));
    expect(ev).toEqual({
      type: 'session_start',
      sessionId: 'conv-root-1',
      transcriptPath: BASE.transcriptPath,
      model: 'gemini-4-carbon-low',
      cwd: '/workspace/app',
    });
  });

  test('decodes PreInvocation with invocationNum=0 into user_prompt and drops invocationNum>0', () => {
    const turnStart = parseAgyHookEvent(
      JSON.stringify({ ...BASE, hookEventName: 'PreInvocation', invocationNum: 0, initialNumSteps: 1 }),
    );
    expect(turnStart).toEqual({
      type: 'user_prompt',
      sessionId: 'conv-root-1',
      prompt: 'Fix the flaky test',
      cwd: '/workspace/app',
    });

    const midTurn = parseAgyHookEvent(
      JSON.stringify({ ...BASE, hookEventName: 'PreInvocation', invocationNum: 1, initialNumSteps: 3 }),
    );
    expect(midTurn).toBeNull();
  });

  test('decodes PreToolUse into tool_use preserving native tool name and args', () => {
    const ev = parseAgyHookEvent(
      JSON.stringify({
        ...BASE,
        hookEventName: 'PreToolUse',
        stepIdx: 2,
        toolCall: {
          id: 'call_42',
          name: 'run_command',
          args: { CommandLine: 'pnpm test', WaitMsBeforeAsync: 5000 },
        },
      }),
    );
    expect(ev).toEqual({
      type: 'tool_use',
      sessionId: 'conv-root-1',
      toolName: 'run_command',
      toolInput: { CommandLine: 'pnpm test', command: 'pnpm test', WaitMsBeforeAsync: 5000 },
      toolUseId: 'call_42',
      cwd: '/workspace/app',
    });
  });

  test('decodes PostToolUse into tool_result on success and tool_error when error is non-empty', () => {
    const ok = parseAgyHookEvent(
      JSON.stringify({
        ...BASE,
        hookEventName: 'PostToolUse',
        stepIdx: 2,
        error: '',
        result: 'Command exited with code 0.\nOK\n',
        toolCall: { id: 'call_42', name: 'run_command', args: { CommandLine: 'echo OK' } },
      }),
    );
    expect(ok).toEqual({
      type: 'tool_result',
      sessionId: 'conv-root-1',
      toolName: 'run_command',
      toolResponse: 'Command exited with code 0.\nOK\n',
      toolUseId: 'call_42',
      cwd: '/workspace/app',
    });

    const err = parseAgyHookEvent(
      JSON.stringify({
        ...BASE,
        hookEventName: 'PostToolUse',
        stepIdx: 2,
        error: 'exit status 1',
        toolCall: { id: 'call_43', name: 'run_command', args: { CommandLine: 'false' } },
      }),
    );
    expect(err).toEqual({
      type: 'tool_error',
      sessionId: 'conv-root-1',
      toolName: 'run_command',
      toolInput: { CommandLine: 'false', command: 'false' },
      toolUseId: 'call_43',
      error: 'exit status 1',
      isInterrupt: false,
      cwd: '/workspace/app',
    });
  });

  test('decodes Stop into stop (normal) and stop_failure (ERROR / error text)', () => {
    const clean = parseAgyHookEvent(
      JSON.stringify({
        ...BASE,
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        error: '',
        fullyIdle: true,
        continuationActive: false,
      }),
    );
    expect(clean).toEqual({
      type: 'stop',
      sessionId: 'conv-root-1',
      lastMessage: '',
      cwd: '/workspace/app',
      transcriptPath: BASE.transcriptPath,
      stopReason: 'NO_TOOL_CALL',
      noSubordinateWork: true,
    });

    const bgRunning = parseAgyHookEvent(
      JSON.stringify({
        ...BASE,
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: false,
      }),
    );
    expect(bgRunning).toMatchObject({ type: 'stop', activeBackgroundTaskCount: 1 });

    const withTs = parseAgyHookEvent(
      JSON.stringify({
        ...BASE,
        hookEventName: 'Stop',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: false,
        kookr_hook_written_at_ms: 1_798_088_278_555,
      }),
    );
    expect(withTs).toMatchObject({
      type: 'stop',
      activeBackgroundTaskCount: 1,
      writtenAtMs: 1_798_088_278_555,
    });
    expect(
      extractAgyHookHeader(
        JSON.stringify({
          ...BASE,
          hookEventName: 'Stop',
          kookr_hook_written_at_ms: 1_798_088_278_555,
        }),
      ).rawWrittenAtMs,
    ).toBe(1_798_088_278_555);
    for (const bad of ['soon', 0, -5, 12.34, Number.MAX_SAFE_INTEGER + 1, null]) {
      expect(
        parseAgyHookEvent(
          JSON.stringify({
            ...BASE,
            hookEventName: 'Stop',
            kookr_hook_written_at_ms: bad,
          }),
        ),
        String(bad),
      ).not.toHaveProperty('writtenAtMs');
    }

    const failed = parseAgyHookEvent(
      JSON.stringify({
        ...BASE,
        hookEventName: 'Stop',
        terminationReason: 'ERROR',
        error: 'quota exceeded',
      }),
    );
    expect(failed).toEqual({
      type: 'stop_failure',
      sessionId: 'conv-root-1',
      error: 'quota exceeded',
      lastMessage: '',
      cwd: '/workspace/app',
      transcriptPath: BASE.transcriptPath,
    });
  });

  test('drops PostInvocation and unknown hook events cleanly without throwing', () => {
    expect(parseAgyHookEvent(JSON.stringify({ ...BASE, hookEventName: 'PostInvocation' }))).toBeNull();
    expect(parseAgyHookEvent(JSON.stringify({ ...BASE, hookEventName: 'FutureEvent' }))).toBeNull();
    expect(parseAgyHookEvent(JSON.stringify({ hookEventName: 'SessionStart' }))).toBeNull();
    expect(AGY_KNOWN_HOOK_EVENTS.has('Stop')).toBe(true);
    expect(AGY_TOOL_ALIASES.Bash).toBe('run_command');
  });
});
