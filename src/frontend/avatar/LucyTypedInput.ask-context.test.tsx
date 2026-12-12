// @vitest-environment happy-dom

/** "Ask Lucy" context (issue #4368): the note above the box, one turn only, never in the saved conversation. */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MAX_LUCY_CONTEXT_REQUEST_CHARS } from '../../shared/contracts/lucy-turn.js';
import { CAPABILITY_QUESTION, CAPABILITY_TEXT, LucyTypedInput, NOT_SET_UP_TEXT, __resetLucyTypedForTests, sendLucyTypedText } from './LucyTypedInput.js';
import { __resetLucyConversationForTests, getConversationEntries } from '../store/lucy-conversation.js';
import { __resetLucyAskForTests, askLucyWithContext, getLucyAskState } from '../store/lucy-ask-context.js';

const ANSWER = [{ type: 'text', delta: 'Done.' }, { type: 'done', end: 'answered' }].map((e) => JSON.stringify(e)).join('\n') + '\n';
const bodies = (fetcher: ReturnType<typeof vi.fn>) => fetcher.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>);

describe('Ask Lucy context in the composer', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  const fetcher = vi.fn(async () => new Response(ANSWER, { status: 200 }));
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    __resetLucyConversationForTests();
    __resetLucyTypedForTests();
    __resetLucyAskForTests();
    fetcher.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
  });
  afterEach(() => { act(() => root?.unmount()); root = null; container.remove(); });
  const mount = () => act(() => { root = createRoot(container); root.render(<LucyTypedInput fetcher={fetcher as never} />); });

  test('shows a removable note, and the next request carries the context once', async () => {
    mount();
    act(() => { askLucyWithContext({ taskId: 'task-1', taskName: 'Fix login', selectionExcerpt: 'boom' }); });
    expect(container.querySelector('[data-testid="avatar-ask-attached"]')!.textContent).toContain('About Fix login');
    expect(container.querySelector('[data-testid="avatar-ask-attached"]')!.textContent).toContain('4 selected characters');
    expect(fetcher).not.toHaveBeenCalled();

    sendLucyTypedText('why?', { fetcher: fetcher as never });
    await settle();
    expect(bodies(fetcher)[0]).toMatchObject({ text: 'why?', input: 'typed', context: { taskId: 'task-1', selectionExcerpt: 'boom' } });
    expect(bodies(fetcher)[0].context).not.toHaveProperty('taskName');
    expect(container.querySelector('[data-testid="avatar-ask-attached"]')).toBeNull();

    sendLucyTypedText('and now?', { fetcher: fetcher as never });
    await settle();
    expect(bodies(fetcher)[1]).not.toHaveProperty('context');
    // The selection is not in what was saved of the conversation.
    expect(JSON.stringify(getConversationEntries())).not.toContain('boom');
  });

  test('the note can be removed before sending', async () => {
    mount();
    act(() => { askLucyWithContext({ taskId: 'task-1', taskName: 'Fix login' }); });
    act(() => { container.querySelector<HTMLButtonElement>('[data-testid="avatar-ask-attached-remove"]')!.click(); });
    expect(getLucyAskState().context).toBeNull();
    sendLucyTypedText('hi', { fetcher: fetcher as never });
    await settle();
    expect(bodies(fetcher)[0]).not.toHaveProperty('context');
  });

  test('a prompt with autoSend is sent by the composer, with the context, and focus moves to the box', async () => {
    mount();
    act(() => { askLucyWithContext({ taskId: 'task-1', taskName: 'Fix login', prompt: 'What is wrong?', autoSend: true }); });
    await settle();
    expect(bodies(fetcher)).toHaveLength(1);
    expect(bodies(fetcher)[0]).toMatchObject({ text: 'What is wrong?', context: { taskId: 'task-1' } });
    expect(getLucyAskState().send).toBeNull();
    expect(document.activeElement).toBe(container.querySelector('[data-testid="avatar-typed-input"]'));
  });

  test('without autoSend nothing is sent; a long selection is kept whole up to what the route accepts, so the server redacts before it cuts', () => {
    mount();
    act(() => { askLucyWithContext({ selectionExcerpt: 'x '.repeat(MAX_LUCY_CONTEXT_REQUEST_CHARS), prompt: 'unused' }); });
    expect(fetcher).not.toHaveBeenCalled();
    const kept = getLucyAskState().context!.selectionExcerpt!;
    expect(kept.length).toBeGreaterThan(1500);
    expect(kept.length).toBeLessThanOrEqual(MAX_LUCY_CONTEXT_REQUEST_CHARS);
    expect(getLucyAskState().send).toBeNull();
  });

  test('Lucy switched off: the attached context is dropped, but the waiting sentence stays in the thread with a line saying it was not sent', async () => {
    fetcher.mockImplementationOnce(async () => new Response('{}', { status: 404 }));
    mount();
    sendLucyTypedText('first', { fetcher: fetcher as never });
    await settle();
    act(() => { askLucyWithContext({ taskId: 'task-1', taskName: 'Fix login', prompt: 'unused', autoSend: true }); });
    await settle();
    expect(getLucyAskState()).toMatchObject({ context: null, send: null });
    const texts = getConversationEntries().map((entry) => `${entry.kind}:${entry.text}`);
    expect(texts.slice(-2)).toEqual(['typed-you:unused', `typed-lucy:${NOT_SET_UP_TEXT}`]);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  test('Lucy switched off: "What can you do?" asked this way gets the built-in answer, not "not set up"', async () => {
    fetcher.mockImplementationOnce(async () => new Response('{}', { status: 404 }));
    mount();
    sendLucyTypedText('first', { fetcher: fetcher as never });
    await settle();
    act(() => { askLucyWithContext({ prompt: CAPABILITY_QUESTION, autoSend: true }); });
    await settle();
    const entries = getConversationEntries();
    expect(entries.at(-2)!.text).toBe(CAPABILITY_QUESTION);
    expect(entries.at(-1)!.text).toBe(CAPABILITY_TEXT);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
