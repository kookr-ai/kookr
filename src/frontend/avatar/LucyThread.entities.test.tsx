// @vitest-environment happy-dom

/** Tasks and pull requests named in Lucy's words as buttons, and the buttons the board suggests (issue #4369). */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const openLucyTask = vi.hoisted(() => vi.fn());
vi.mock('./LucyLaunchCard.js', () => ({ openLucyTask }));

import { LucyThread } from './LucyThread.js';
import { __resetLucyTypedForTests, sendLucyTypedText } from './LucyTypedInput.js';
import { __resetLucyConversationForTests, appendConversationEntry, getConversationEntries, type ConversationEntry } from '../store/lucy-conversation.js';
import { useKookrStore } from '../store/useStore.js';

const agent = (taskId: string, taskName: string, extra: Record<string, unknown> = {}) =>
  ({ agentId: `a-${taskId}`, taskId, taskName, taskStatus: 'inProgress', anomaly: null, events: [], ...extra }) as never;
const prState = (number: number, url: string) => ({ taskId: 't1', prs: [{ ref: { number, url }, status: 'open' }], issues: [], changes: [] }) as never;

describe('entity pills and follow-up chips in the thread', () => {
  let container: HTMLDivElement;
  let root: Root;
  const render = (entries: readonly ConversationEntry[]) => act(() => {
    root.render(
      <LucyThread entries={entries} clips={[]} nowMs={0} liveReady={false} connecting={false} replayUnavailable={null} replayReasonId="r" onReplay={() => {}} />,
    );
  });

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    __resetLucyConversationForTests();
    __resetLucyTypedForTests();
    openLucyTask.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useKookrStore.setState({ agents: [], githubState: {} });
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const lucy = (text: string, kind: 'typed-lucy' | 'talk-lucy' | 'lucy' = 'typed-lucy'): ConversationEntry => (
    kind === 'typed-lucy'
      ? { id: 'e1', at: 1, kind, text, status: 'done' }
      : { id: 'e1', at: 1, kind, text }
  );

  test('an unambiguous task name opens that task; a PR mention links to its page, in every kind of reply', () => {
    useKookrStore.setState({ agents: [agent('t1', 'Fix login'), agent('t3', 'Add search')], githubState: { t1: prState(42, 'https://github.com/o/r/pull/42') } });
    for (const kind of ['typed-lucy', 'talk-lucy', 'lucy'] as const) {
      render([lucy('Fix login is waiting on PR #42, then Add search.', kind)]);
      const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="avatar-entity-task"]')];
      expect(buttons.map((b) => b.textContent)).toEqual(['Fix login', 'Add search']);
      act(() => { buttons[1].click(); });
      expect(openLucyTask).toHaveBeenLastCalledWith('t3');
      const link = container.querySelector<HTMLAnchorElement>('[data-testid="avatar-entity-pr"]')!;
      expect(link.getAttribute('href')).toBe('https://github.com/o/r/pull/42');
      expect(link.rel).toContain('noopener');
    }
  });

  test('a spoken clip of hers gets the same pills', () => {
    useKookrStore.setState({ agents: [agent('t1', 'Fix login')], githubState: {} });
    render([{ id: 'c1', at: 1, kind: 'clip', clipId: 'clip-1', text: 'Fix login is done.' }]);
    const pill = container.querySelector<HTMLButtonElement>('[data-testid="avatar-entity-task"]')!;
    expect(pill.textContent).toBe('Fix login');
    act(() => { pill.click(); });
    expect(openLucyTask).toHaveBeenLastCalledWith('t1');
  });

  test('two tasks with one name stay plain text, and markup in a reply stays text', () => {
    useKookrStore.setState({ agents: [agent('t1', 'Fix login'), agent('t2', 'Fix login')] });
    render([lucy('Fix login <b>now</b>')]);
    expect(container.querySelector('[data-testid="avatar-entity-task"]')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
    expect(container.textContent).toContain('Fix login <b>now</b>');
  });

  test('the empty thread offers buttons from the board, with no request made', () => {
    const fetcher = vi.fn();
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetcher as never;
    useKookrStore.setState({ agents: [agent('t1', 'Fix login', { anomaly: { type: 'stuck' } })], githubState: {} });
    render([]);
    const chips = [...container.querySelectorAll('[data-testid="avatar-chip"]')].map((c) => c.textContent);
    expect(chips).toEqual(['What needs me right now?', 'Brief me', 'What can you do?']);
    expect(fetcher).not.toHaveBeenCalled();
    globalThis.fetch = realFetch;
  });

  test('a finished typed reply gets board and tool aware buttons, and none on an empty board', async () => {
    const stream = (name: string) => new Response(
      [{ type: 'tool_call', name }, { type: 'tool_result', name, ok: true }, { type: 'text', delta: 'Done.' }, { type: 'done', end: 'answered' }]
        .map((e) => JSON.stringify(e)).join('\n') + '\n', { status: 200 });
    useKookrStore.setState({ agents: [agent('t1', 'Fix login')], githubState: {} });
    await act(async () => { sendLucyTypedText('look', { fetcher: async () => stream('read_task') }); await new Promise((r) => setTimeout(r, 20)); });
    const reply = getConversationEntries().find((e) => e.kind === 'typed-lucy')!;
    expect(reply).toMatchObject({ tools: ['read_task'], chips: ['What is running right now?', 'Is anything stuck?', 'Brief me'] });

    __resetLucyConversationForTests();
    __resetLucyTypedForTests();
    useKookrStore.setState({ agents: [], githubState: {} });
    await act(async () => { sendLucyTypedText('look', { fetcher: async () => stream('read_board') }); await new Promise((r) => setTimeout(r, 20)); });
    const bare = getConversationEntries().find((e) => e.kind === 'typed-lucy') as { chips?: string[] };
    expect(bare.chips).toBeUndefined();
  });
});
