// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AgentEvent } from '../../shared/protocol.js';
import { ACTIVITY_INITIAL_RENDER_LIMIT, ActivityPanel } from './ActivityPanel.js';

function makeAlternatingEvents(pairCount: number): AgentEvent[] {
  const events: AgentEvent[] = [];
  for (let i = 0; i < pairCount; i++) {
    events.push({ type: 'user_prompt', sessionId: 's1', prompt: `user-msg-${i}` });
    events.push({ type: 'stop', sessionId: 's1', lastMessage: `agent-msg-${i}` });
  }
  return events;
}

function renderActivity(
  container: HTMLElement,
  events: AgentEvent[],
  props: Partial<React.ComponentProps<typeof ActivityPanel>> = {},
): Root {
  const root = createRoot(container);
  act(() => {
    root.render(React.createElement(ActivityPanel, { events, ...props }));
  });
  return root;
}

describe('ActivityPanel density', () => {
  let container: HTMLDivElement;
  let root: Root | null;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = null;
  });

  afterEach(() => {
    act(() => root?.unmount());
    container.remove();
    document.body.innerHTML = '';
  });

  test('collapses oversized launch prompts behind an explicit expander', () => {
    const prompt = Array.from({ length: 80 }, (_, i) => `Step ${i + 1}: perform one bounded action.`).join('\n');
    root = renderActivity(container, [{ type: 'user_prompt', sessionId: 's1', prompt }]);

    const message = container.querySelector('.act-msg-user')!;
    expect(message.classList.contains('act-msg-collapsed')).toBe(true);
    expect(message.querySelector('.act-msg-full')).not.toBeNull();
    expect(message.querySelector('summary')?.textContent).toContain('Show full prompt');
    expect(message.textContent).toContain('Step 1: perform one bounded action.');
  });

  test('renders a display-only launch placeholder when raw events are windowed', () => {
    root = renderActivity(container, [
      { type: 'tool_use', sessionId: 's1', toolName: 'Bash', toolInput: { command: 'npm test' }, eventSeq: 51 },
    ], {
      agentId: 'kookr-test',
      description: 'Launch prompt',
      cwd: '/repo',
      taskId: 'task-1',
    });

    const messages = [...container.querySelectorAll('.act-msg-user')].map((el) => el.textContent ?? '');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('Launch prompt');
  });

  test('does not render duplicate launch prompt when provider launch is visible', () => {
    root = renderActivity(container, [
      { type: 'session_start', sessionId: 's1', eventSeq: 1 },
      { type: 'user_prompt', sessionId: 's1', prompt: 'Launch prompt', eventSeq: 2 },
    ], {
      agentId: 'kookr-test',
      description: 'Launch prompt',
      cwd: '/repo',
      taskId: 'task-1',
    });

    const messages = [...container.querySelectorAll('.act-msg-user')].map((el) => el.textContent ?? '');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('Launch prompt');
  });

  test('stays pinned to the latest activity while auto-scroll is locked', () => {
    let scrollHeight = 120;
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 100 });

    root = renderActivity(container, [{ type: 'user_prompt', sessionId: 's1', prompt: 'Start' }]);
    const panel = container.querySelector<HTMLDivElement>('.activity-panel')!;
    Object.defineProperty(panel, 'scrollHeight', { configurable: true, get: () => scrollHeight });

    scrollHeight = 520;
    act(() => {
      root!.render(React.createElement(ActivityPanel, {
        events: [
          { type: 'user_prompt', sessionId: 's1', prompt: 'Start' },
          { type: 'stop', sessionId: 's1', lastMessage: 'Latest message' },
        ],
      }));
    });

    expect(panel.scrollTop).toBe(520);
    expect(container.querySelector('.act-jump-bottom')).toBeNull();
  });

  test('unlocks auto-scroll when the user scrolls up and relocks via jump to latest', () => {
    let scrollHeight = 300;
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 100 });

    root = renderActivity(container, [
      { type: 'user_prompt', sessionId: 's1', prompt: 'Start' },
      { type: 'stop', sessionId: 's1', lastMessage: 'One' },
    ]);
    const panel = container.querySelector<HTMLDivElement>('.activity-panel')!;
    Object.defineProperty(panel, 'scrollHeight', { configurable: true, get: () => scrollHeight });

    act(() => {
      panel.scrollTop = 20;
      panel.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    scrollHeight = 620;
    act(() => {
      root!.render(React.createElement(ActivityPanel, {
        events: [
          { type: 'user_prompt', sessionId: 's1', prompt: 'Start' },
          { type: 'stop', sessionId: 's1', lastMessage: 'One' },
          { type: 'stop', sessionId: 's1', lastMessage: 'Two' },
        ],
      }));
    });

    expect(panel.scrollTop).toBe(20);
    const jumpButton = container.querySelector<HTMLButtonElement>('.act-jump-bottom')!;
    expect(jumpButton).not.toBeNull();

    act(() => {
      jumpButton.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(panel.scrollTop).toBe(620);
    expect(container.querySelector('.act-jump-bottom')).toBeNull();
  });

  test('caps initial DOM rows to the newest 120 items and expands in chunks via Show earlier', () => {
    // 130 pairs => 260 alternating items (user + agent).
    const events = makeAlternatingEvents(130);
    root = renderActivity(container, events, { agentId: 'a1', taskId: 't1' });

    expect(container.querySelectorAll('.act-msg')).toHaveLength(ACTIVITY_INITIAL_RENDER_LIMIT);
    expect(container.textContent).not.toContain('user-msg-0');
    expect(container.textContent).toContain('agent-msg-129');

    let showEarlier = container.querySelector<HTMLButtonElement>('[data-testid="act-show-earlier"]')!;
    expect(showEarlier).not.toBeNull();
    expect(showEarlier.textContent).toBe('Show earlier (140 more)');

    act(() => {
      showEarlier.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelectorAll('.act-msg')).toHaveLength(ACTIVITY_INITIAL_RENDER_LIMIT * 2);
    showEarlier = container.querySelector<HTMLButtonElement>('[data-testid="act-show-earlier"]')!;
    expect(showEarlier.textContent).toBe('Show earlier (20 more)');

    act(() => {
      showEarlier.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelectorAll('.act-msg')).toHaveLength(260);
    expect(container.textContent).toContain('user-msg-0');
    expect(container.querySelector('[data-testid="act-show-earlier"]')).toBeNull();
  });

  test('filters across all items including older rows outside the render cap', () => {
    const events: AgentEvent[] = [
      { type: 'tool_use', sessionId: 's1', toolName: 'Bash', toolInput: { command: 'echo older-tool' }, toolUseId: 'old-1' },
      { type: 'tool_result', sessionId: 's1', toolName: 'Bash', toolUseId: 'old-1' },
      ...makeAlternatingEvents(130),
    ];
    root = renderActivity(container, events, { agentId: 'a1', taskId: 't1' });

    expect(container.querySelector('.act-tool-group')).toBeNull();
    expect(container.querySelector('[data-testid="act-show-earlier"]')?.textContent).toBe('Show earlier (141 more)');

    const toolsChip = container.querySelector<HTMLButtonElement>('[data-testid="activity-role-chip-tools"]')!;
    act(() => {
      toolsChip.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(container.querySelectorAll('.act-tool-group')).toHaveLength(1);
    expect(container.querySelector('[data-testid="act-show-earlier"]')).toBeNull();
  });

  test('resets expanded render limit when switching to another task', () => {
    const events = makeAlternatingEvents(100);
    root = renderActivity(container, events, { agentId: 'a1', taskId: 't1' });

    const showEarlier = container.querySelector<HTMLButtonElement>('[data-testid="act-show-earlier"]')!;
    act(() => {
      showEarlier.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelectorAll('.act-msg')).toHaveLength(200);

    act(() => {
      root!.render(React.createElement(ActivityPanel, { events, agentId: 'a2', taskId: 't2' }));
    });
    expect(container.querySelectorAll('.act-msg')).toHaveLength(ACTIVITY_INITIAL_RENDER_LIMIT);
    expect(container.querySelector('[data-testid="act-show-earlier"]')?.textContent).toBe('Show earlier (80 more)');
  });

  test('anchors scrollTop and unlocks auto-scroll when clicking Show earlier', () => {
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 200 });

    const events = makeAlternatingEvents(100);
    root = renderActivity(container, events, { agentId: 'a1', taskId: 't1' });
    const panel = container.querySelector<HTMLDivElement>('.activity-panel')!;
    // Mirror real DOM layout growth: scrollHeight increases only after the extra rows mount.
    Object.defineProperty(panel, 'scrollHeight', {
      configurable: true,
      get: () => (panel.querySelectorAll('.act-msg').length > ACTIVITY_INITIAL_RENDER_LIMIT ? 1600 : 1000),
    });

    act(() => {
      panel.scrollTop = 10;
      panel.dispatchEvent(new Event('scroll', { bubbles: true }));
    });

    const showEarlier = container.querySelector<HTMLButtonElement>('[data-testid="act-show-earlier"]')!;
    act(() => {
      showEarlier.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(panel.scrollTop).toBe(610);
    expect(container.querySelector('.act-jump-bottom')).not.toBeNull();
  });
});
