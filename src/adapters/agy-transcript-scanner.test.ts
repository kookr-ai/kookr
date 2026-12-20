import { describe, test, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  mapAgyUsageToTokenUsage,
  readAgyTranscriptStepType,
  readAgyTranscriptUsage,
  readLastAgyAssistantMessage,
} from './agy-transcript-scanner.js';
import { normalizeVendorLines } from '../core/transcript-normalizer.js';
import { extractShellHookLine } from '../core/lesson-decision.js';
import { categorizeTool, toolLabel } from '../shared/contracts/activity-summary.js';

describe('agy-transcript-scanner', () => {
  const dirs: string[] = [];

  function makeTmpFile(lines: string[]): string {
    const dir = mkdtempSync(join(tmpdir(), 'agy-transcript-test-'));
    dirs.push(dir);
    const file = join(dir, 'transcript_full.jsonl');
    writeFileSync(file, lines.join('\n') + '\n', 'utf8');
    return file;
  }

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test('sums uncached input, output, and cache_read tokens across PLANNER_RESPONSE steps and dedupes step_index', async () => {
    const file = makeTmpFile([
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hello' }),
      // Partial and final emission for step_index 1 -> final overwrites partial
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-low',
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 10,
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-low',
        input_tokens: 9207,
        cache_read_tokens: 0,
        output_tokens: 46,
      }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'tool result' }),
      JSON.stringify({
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-carbon-low',
        input_tokens: 2129,
        cache_read_tokens: 7158,
        output_tokens: 108,
        content: 'Done!',
      }),
      '{malformed line',
    ]);

    const usage = await readAgyTranscriptUsage(file);
    expect(usage).toEqual({
      inputTokens: 9207 + 2129,
      outputTokens: 46 + 108,
      cacheReadTokens: 7158,
      model: 'gemini-4-carbon-low',
      stepCount: 2,
    });

    const mapped = mapAgyUsageToTokenUsage(usage!);
    expect(mapped).toEqual({
      inputTokens: 11336,
      outputTokens: 154,
      cacheReadTokens: 7158,
      cacheWriteTokens: 0,
      costUsd: 0,
      model: 'gemini-4-carbon-low',
    });
  });

  test('prices published Anthropic models routed through agy while keeping Gemini at 0', () => {
    const claudeMapped = mapAgyUsageToTokenUsage({
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      cacheReadTokens: 0,
      model: 'claude-sonnet-5-5-high',
      stepCount: 1,
    });
    expect(claudeMapped.costUsd).toBeGreaterThan(0);
    expect(claudeMapped.model).toBe('claude-sonnet-5-5-high');
  });

  test('returns null for missing or usage-free transcripts', async () => {
    expect(await readAgyTranscriptUsage('/nonexistent/agy/transcript.jsonl')).toBeNull();
    const emptyFile = makeTmpFile([JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'hi' })]);
    expect(await readAgyTranscriptUsage(emptyFile)).toBeNull();
  });

  test('readLastAgyAssistantMessage extracts the final non-empty PLANNER_RESPONSE content', () => {
    const file = makeTmpFile([
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', content: 'Earlier thought' }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', content: 'Tool stdout should be ignored' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', content: 'Final answer with summary.' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command' }] }),
    ]);

    expect(readLastAgyAssistantMessage(file)).toBe('Final answer with summary.');
    expect(readLastAgyAssistantMessage(file, { maxChars: 12 })).toBe('Final answer');
    expect(readLastAgyAssistantMessage('/nonexistent/file.jsonl')).toBeNull();
  });

  test('readAgyTranscriptStepType returns latest step type within the tail window', () => {
    const file = makeTmpFile([
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'x'.repeat(200) }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'RUNNING' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done.' }),
      JSON.stringify({ step_index: 2, type: 'SYSTEM_MESSAGE', content: 'background finished' }),
      '{malformed line',
    ]);

    expect(readAgyTranscriptStepType(file, 0)).toBe('USER_INPUT');
    expect(readAgyTranscriptStepType(file, 1)).toBe('PLANNER_RESPONSE');
    expect(readAgyTranscriptStepType(file, 2)).toBe('SYSTEM_MESSAGE');
    expect(readAgyTranscriptStepType(file, 99)).toBeNull();
    expect(readAgyTranscriptStepType(file, -1)).toBeNull();
    expect(readAgyTranscriptStepType(file, Number.NaN)).toBeNull();
    // Window too small to reach step 0 skips the truncated leading line safely.
    expect(readAgyTranscriptStepType(file, 0, { maxBytes: 120 })).toBeNull();
    expect(readAgyTranscriptStepType('/nonexistent/file.jsonl', 0)).toBeNull();
  });

  test('normalizeVendorLines normalizes Antigravity USER_INPUT and PLANNER_RESPONSE records', () => {
    const msgs = normalizeVendorLines([
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-04T00:00:00Z', content: 'Fix tests' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T00:00:02Z',
        content: 'Running vitest now.',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'pnpm test' } }],
      }),
    ]);
    expect(msgs).toHaveLength(3);
    expect(msgs[0]).toMatchObject({ kind: 'text', role: 'user', text: 'Fix tests' });
    expect(msgs[1]).toMatchObject({ kind: 'text', role: 'assistant', text: 'Running vitest now.' });
    expect(msgs[2]).toMatchObject({ kind: 'tool_call', name: 'run_command' });
  });

  test('lesson-decision and activity-summary handle Antigravity run_command / read_file / edit_file shapes', () => {
    expect(
      extractShellHookLine({
        hookEventName: 'PostToolUse',
        toolCall: { name: 'run_command', args: { CommandLine: "printf 'No generic KB lesson: repo-only\\n'" } },
        result: 'No generic KB lesson: repo-only',
      }),
    ).toEqual({
      phase: 'post',
      command: "printf 'No generic KB lesson: repo-only\\n'",
      output: 'No generic KB lesson: repo-only',
    });

    expect(categorizeTool('run_command', { CommandLine: 'git status' })).toBe('git');
    expect(categorizeTool('run_command', { CommandLine: 'pnpm test' })).toBe('bash');
    expect(categorizeTool('read_file', { Path: '/repo/a.ts' })).toBe('read');
    expect(categorizeTool('edit_file', { Path: '/repo/a.ts' })).toBe('edit');
    expect(categorizeTool('invoke_subagent', {})).toBe('agent');
    expect(toolLabel('read_file', { Path: '/repo/a.ts' })).toBe('read_file a.ts');
    expect(toolLabel('run_command', { CommandLine: 'pnpm test' })).toBe('pnpm test');
  });
});
