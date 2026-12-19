// Unit tests for the deterministic parts of the weekly wisdom distillation
// (issue #4316, slice M3): model families, verdict parsing, independence, the
// exclusion filters and the notebook usage-log parser. The full run is tested
// in run.test.ts.
import { describe, expect, it } from 'vitest';
import { blindPayload, independence, modelFamily, parseDraft, parseVerdict, type JudgmentDraft } from './gate.js';
import { exclusionReason, isDomainShelf, looksRepoSpecific, parseNotebookUsageLog, redactHomePaths } from './sources.js';

describe('modelFamily', () => {
  it('places the models the drafter and the checker can be', () => {
    expect(modelFamily('claude-opus-5-5')).toBe('anthropic');
    expect(modelFamily('anthropic/claude-sonnet-5-5')).toBe('anthropic');
    expect(modelFamily('gpt-5.6-luna-pro')).toBe('openai');
    expect(modelFamily('openai/gpt-5.6-luna-pro')).toBe('openai');
    expect(modelFamily('deepseek/deepseek-v4.1-flash-1214')).toBe('deepseek');
    expect(modelFamily('qwen/qwen3.8-flash')).toBe('qwen');
    expect(modelFamily('google/gemini-3.8-flash')).toBe('google');
    expect(modelFamily('x-ai/grok-4.6')).toBe('xai');
  });

  it('calls an id it cannot place unknown, so the gate fails closed', () => {
    expect(modelFamily('luna')).toBe('unknown');
    expect(modelFamily('')).toBe('unknown');
  });
});

describe('parseVerdict', () => {
  it('reads keep or reject with a reason, from bare or wrapped JSON', () => {
    expect(parseVerdict('{"verdict":"keep","reason":"general and true"}')).toEqual({ verdict: 'keep', reason: 'general and true' });
    expect(parseVerdict('Sure:\n```json\n{"verdict":"REJECT","reason":"a platitude"}\n```')).toEqual({ verdict: 'reject', reason: 'a platitude' });
  });

  it('treats anything else as no verdict', () => {
    expect(parseVerdict(null)).toMatchObject({ error: 'unparseable' });
    expect(parseVerdict('keep')).toMatchObject({ error: 'unparseable' });
    expect(parseVerdict('{"verdict":"maybe"}')).toMatchObject({ error: 'unparseable' });
    expect(parseVerdict('{"verdict":')).toMatchObject({ error: 'unparseable' });
  });
});

describe('independence (the package rule, DP-9)', () => {
  it('de-duplicates by kind, ref and task, and counts all wisdom-kb sources as one', () => {
    expect(independence([
      { kind: 'notebook', ref: 'a', task: 't1' },
      { kind: 'notebook', ref: 'a', task: 't1' },
      { kind: 'notebook', ref: 'b', task: 't2' },
      { kind: 'wisdom-kb', ref: 'w1' },
      { kind: 'wisdom-kb', ref: 'w2' },
    ])).toEqual({ sources: 3, tasks: 2, ok: true });
  });

  it('a source without a task adds no task', () => {
    expect(independence([
      { kind: 'lesson', ref: 'a' },
      { kind: 'lesson', ref: 'b' },
      { kind: 'notebook', ref: 'c', task: 't1' },
    ])).toEqual({ sources: 3, tasks: 1, ok: false });
  });
});

describe('parseDraft', () => {
  it('accepts a guard and a judgment, and refuses a bad shape with a reason', () => {
    expect(parseDraft({ outcome: 'guard', title: ' Block big files ' })).toEqual({ ok: true, draft: { outcome: 'guard', title: 'Block big files' } });
    expect(parseDraft({ outcome: 'judgment', kind: 'technique', claim: 'x', applies_when: 'y', fails_when: 'z', opposite: { text: 't' }, triggers: ['commit'], tags: [], sources: [] }))
      .toEqual({ ok: false, claim: 'x', reason: 'judgment needs "opposite" with a non-blank "text" and "cue"' });
    expect(parseDraft({ outcome: 'judgment', kind: 'technique', claim: 'x', applies_when: 'y', fails_when: 'z', opposite: { text: 't', cue: 'c' }, triggers: ['deploy'], tags: [], sources: [] }))
      .toMatchObject({ ok: false, reason: expect.stringContaining('"triggers"') });
    expect(parseDraft({ outcome: 'idea' })).toMatchObject({ ok: false, reason: '"outcome" must be "guard" or "judgment"' });
  });
});

describe('blindPayload', () => {
  it('copies exactly the four fields, whatever else the draft holds', () => {
    const draft: JudgmentDraft = {
      outcome: 'judgment', kind: 'technique', claim: 'c', applies_when: 'a', fails_when: 'f',
      opposite: { text: 't', cue: 'q' }, triggers: ['plan'], tags: ['secret-tag'], sources: ['N001'],
    };
    expect(blindPayload(draft)).toEqual({ claim: 'c', applies_when: 'a', fails_when: 'f', opposite: { text: 't', cue: 'q' } });
  });
});

describe('exclusion filters', () => {
  it('drops secrets, personal data and agent-to-agent messages', () => {
    expect(exclusionReason('export TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123')).toBe('secret'); // pragma: allowlist secret (fake)
    expect(exclusionReason('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345')).toBe('secret'); // pragma: allowlist secret (fake)
    expect(exclusionReason('password = hunter2hunter2')).toBe('secret'); // pragma: allowlist secret (fake)
    expect(exclusionReason('mail someone@example.org about it')).toBe('personal-data');
    expect(exclusionReason('call +33 6 12 34 56 78')).toBe('personal-data');
    expect(exclusionReason('<teammate-message from="x">do it</teammate-message>')).toBe('agent-message');
    expect(exclusionReason('Run the narrow test first; a 40-char sha like 0123456789abcdef0123456789abcdef01234567 is fine')).toBeNull();
  });

  it('drops vendor tokens that only the shared token list knows', () => {
    const fake = (...parts: string[]): string => parts.join('');
    for (const token of [
      fake('sk_', 'live_0123456789abcdefghij'),
      fake('glpat', '-0123456789abcdefghij'),
      fake('hf', '_0123456789abcdefghij'),
      fake('npm', '_0123456789abcdefghij'),
      fake('pypi', '-0123456789abcdefghij'),
      fake('dckr', '_pat_0123456789abcdefghij'),
      fake('AI', 'za0123456789abcdefghijklmn'),
    ]) {
      expect(exclusionReason(`set it with ${token} before the run`), token.slice(0, 6)).toBe('secret');
    }
    expect(exclusionReason('npm_config_registry and hf_hub are plain names')).toBeNull();
  });

  it('redacts home directories, keeps the rest of the path', () => {
    expect(redactHomePaths('see /home/someone/.cache/x and /Users/other/y')).toBe('see ~/.cache/x and ~/y');
  });

  it('spots repo-specific text', () => {
    expect(looksRepoSpecific('fixed in owner/repo#123')).toBe(true);
    expect(looksRepoSpecific('see #4316')).toBe(true);
    expect(looksRepoSpecific('edit src/core/run.ts')).toBe(true);
    expect(looksRepoSpecific('rerun the narrow test before the full suite')).toBe(false);
  });

  it('keeps domain shelves only', () => {
    expect(isDomainShelf('code-review')).toBe(true);
    expect(isDomainShelf('code-review@kookr-ai-kookr')).toBe(false);
    expect(isDomainShelf('fleet-global')).toBe(false);
  });
});

describe('parseNotebookUsageLog', () => {
  it('maps accepted adds to the task that wrote them; the first add wins', () => {
    const log = [
      '2026-11-27T21:53:51.259Z\tcode-review\tadd\tok\t29ms\ttask-a\t648270\taccepted',
      '2026-11-27T21:54:00.000Z\tcode-review\tadd\terr\t29ms\ttask-b\tdead00\ttoo-long',
      '2026-11-27T21:55:00.000Z\tcode-review\tshow\tok\t2ms\ttask-b\t\t',
      '2026-11-27T21:56:00.000Z\tcode-review\tadd\tok\t29ms\ttask-c\t648270\taccepted',
      '2026-11-27T21:57:00.000Z\tpatch-author\tadd\tok\t29ms\t-\t111111\taccepted',
      '',
    ].join('\n');
    expect([...parseNotebookUsageLog(log)]).toEqual([['code-review#648270', 'task-a']]);
  });
});
