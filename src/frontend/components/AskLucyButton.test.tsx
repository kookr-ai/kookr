// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { AskLucyButton } from './AskLucyButton.js';
import { __resetLucyAskForTests, getLucyAskState } from '../store/lucy-ask-context.js';

describe('AskLucyButton onAsked', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    __resetLucyAskForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  test('runs after the request is made, so a panel that closes itself there has already attached the task', () => {
    let attachedWhenCalled: unknown = null;
    const onAsked = vi.fn(() => { attachedWhenCalled = getLucyAskState().context; });
    act(() => { root.render(<AskLucyButton request={{ taskId: 't1', taskName: 'Fix login' }} onAsked={onAsked} />); });
    act(() => { container.querySelector<HTMLButtonElement>('[data-testid="ask-lucy"]')!.click(); });
    expect(onAsked).toHaveBeenCalledOnce();
    expect(attachedWhenCalled).toMatchObject({ taskId: 't1' });
  });
});
