import { describe, expect, test } from 'vitest';
import { MAX_LUCY_CONTEXT_EXCERPT_CHARS } from '../../shared/contracts/lucy-turn.js';
import { boardTask } from './__fixtures__/scripted.js';
import { buildFocusNote } from './focus.js';

const TASKS = [boardTask({ id: 'aaaa1111-0000', name: 'Bake-off report' }), boardTask({ id: 'bbbb2222-0000', name: 'Research agent' })];

describe('buildFocusNote', () => {
  test('is empty without a context, with an empty one, and when the task is not on the board', () => {
    expect(buildFocusNote(undefined, TASKS)).toBe('');
    expect(buildFocusNote({}, TASKS)).toBe('');
    expect(buildFocusNote({ taskId: 'not-a-task' }, TASKS)).toBe('');
    expect(buildFocusNote({ selectionExcerpt: '   ' }, TASKS)).toBe('');
  });

  test('names the task by its board code', () => {
    const note = buildFocusNote({ taskId: 'aaaa1111-0000' }, TASKS);
    expect(note).toContain('[aaaa] "Bake-off report"');
    expect(note).not.toContain('aaaa1111-0000');
  });

  test('puts the selection inside the untrusted block, with secrets hidden before it is cut', () => {
    const key = 'sk-' + 'a'.repeat(40);
    // The key straddles the cut: it must be hidden before the text is shortened, not left as a tail.
    const filler = 'ok '.repeat(Math.floor((MAX_LUCY_CONTEXT_EXCERPT_CHARS - 10) / 3));
    const text = `${filler}${key} and more`;
    const note = buildFocusNote({ selectionExcerpt: text }, TASKS);
    expect(note).toContain('<untrusted_task_text>');
    expect(note).toContain('(the rest was cut)');
    expect(note).not.toContain('a'.repeat(10));
    expect(note).not.toContain(key.slice(0, 12));
  });

  test('a selection with no task still gets the block', () => {
    const note = buildFocusNote({ selectionExcerpt: 'npm ERR! missing script' }, TASKS);
    expect(note).toContain('npm ERR! missing script');
    expect(note).not.toContain('[aaaa]');
  });
});
