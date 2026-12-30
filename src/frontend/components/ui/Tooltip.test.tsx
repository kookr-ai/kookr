// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Tooltip } from './Tooltip.js';

describe('ui/Tooltip touch guard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.querySelectorAll('.ui-tooltip').forEach((el) => el.remove());
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test('does not open on hover when (hover: hover) and (pointer: fine) does not match', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    }));

    act(() => {
      root.render(
        <Tooltip content="Hint text" delayMs={100}>
          <button type="button">Action</button>
        </Tooltip>,
      );
    });

    const trigger = container.querySelector<HTMLElement>('.ui-tooltip-trigger')!;
    act(() => {
      trigger.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(150);
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  test('suppresses focus open after touch pointerdown and opens on keyboard focus', () => {
    act(() => {
      root.render(
        <Tooltip content="Focus hint" delayMs={0}>
          <button type="button">Action</button>
        </Tooltip>,
      );
    });

    const trigger = container.querySelector<HTMLElement>('.ui-tooltip-trigger')!;
    act(() => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
      trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    act(() => {
      trigger.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      trigger.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Focus hint');
  });
});
