// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { LucySaysMessage } from '../../shared/contracts/lucy-says.js';
import { __resetLucyConversationForTests, appendConversationEntry, getConversationEntries } from '../store/lucy-conversation.js';
import { __resetLucySaysForTests, handleLucySays } from '../store/lucy-says.js';
import { lucySaysEntryId, useLucySaysThreadSync } from './useLucySays.js';

const says = (over: Partial<LucySaysMessage> = {}): LucySaysMessage => ({
  type: 'lucy_says', id: 'says-1', kind: 'task_wants_review', text: 'Docs link audit says it is finished and wants your review.', taskIds: ['t1'], at: 1, ...over,
});

function Harness() {
  useLucySaysThreadSync();
  return null;
}

describe('useLucySaysThreadSync', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    __resetLucyConversationForTests();
    __resetLucySaysForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root!.render(<Harness />); });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container.remove();
  });

  test('each line becomes a finished message from Lucy that remembers its first task', () => {
    act(() => { handleLucySays(says()); });
    act(() => { handleLucySays(says({ id: 'says-2', kind: 'task_failed', text: 'Two more tasks failed: A and B.', taskIds: ['t2', 't3'] })); });
    expect(getConversationEntries()).toEqual([
      expect.objectContaining({ kind: 'typed-lucy', status: 'done', text: 'Docs link audit says it is finished and wants your review.', taskId: 't1' }),
      expect.objectContaining({ kind: 'typed-lucy', status: 'done', text: 'Two more tasks failed: A and B.', taskId: 't2' }),
    ]);
  });

  test('a line remembers which kinds it can be muted by; a grouped one lists each', () => {
    act(() => { handleLucySays(says({ id: 'a', kind: 'task_stalled' })); });
    act(() => { handleLucySays(says({ id: 'b', kind: 'several', kinds: ['task_failed', 'task_wants_review'] })); });
    act(() => { handleLucySays(says({ id: 'c', kind: 'several' })); });
    expect(getConversationEntries().map((entry) => (entry as { saysKinds?: string[] }).saysKinds)).toEqual([
      ['task_stalled'], ['task_failed', 'task_wants_review'], undefined,
    ]);
  });

  test('the server\'s follow-up chips are stored on the entry', () => {
    act(() => { handleLucySays(says({ id: 'a', kind: 'task_failed', chips: ['What went wrong with A?', "Read the terminal of A"] })); });
    act(() => { handleLucySays(says({ id: 'b', kind: 'task_failed', chips: [] })); });
    const entries = getConversationEntries() as Array<{ chips?: string[] }>;
    expect(entries[0]!.chips).toEqual(['What went wrong with A?', "Read the terminal of A"]);
    expect(entries[1]!.chips).toBeUndefined();
  });

  test('a line received twice is written once, and one about no task has no task on it', () => {
    act(() => { handleLucySays(says({ taskIds: [] })); });
    act(() => { handleLucySays(says({ taskIds: [] })); });
    expect(getConversationEntries()).toHaveLength(1);
    expect(getConversationEntries()[0]).not.toHaveProperty('taskId');
  });

  test('two tabs that share the thread and receive the same message leave one line', () => {
    // A second tab: its own listener on the same message, writing into the same thread.
    const second = document.createElement('div');
    document.body.appendChild(second);
    const secondRoot = createRoot(second);
    act(() => { secondRoot.render(<Harness />); });
    act(() => { handleLucySays(says()); });
    act(() => { handleLucySays(says({ id: 'says-2', text: 'Docs link audit failed.', kind: 'task_failed' })); });
    expect(getConversationEntries().map((entry) => [entry.id, entry.text])).toEqual([
      ['says:says-1', 'Docs link audit says it is finished and wants your review.'],
      ['says:says-2', 'Docs link audit failed.'],
    ]);
    act(() => secondRoot.unmount());
    second.remove();
  });

  test('a tab that receives a message whose line is already in the shared thread adds nothing', () => {
    // The other tab wrote it first; this tab's own store has not seen the message yet.
    appendConversationEntry({ id: lucySaysEntryId('says-1'), kind: 'typed-lucy', status: 'done', text: says().text, taskId: 't1' });
    act(() => { handleLucySays(says()); });
    expect(getConversationEntries()).toHaveLength(1);
  });

  test('once the panel is gone nothing is written', () => {
    act(() => root?.unmount());
    root = null;
    handleLucySays(says());
    expect(getConversationEntries()).toEqual([]);
  });
});
