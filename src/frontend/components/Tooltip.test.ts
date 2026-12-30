// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Tooltip, computeClampedTooltipPosition, formatTooltipPreview } from './Tooltip.js';

let container: HTMLElement;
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
  document.querySelectorAll('.tooltip-portal').forEach((el) => el.remove());
  vi.useRealTimers();
});

function renderTooltip(text: string, buttonProps: React.ComponentProps<'button'> = {}) {
  act(() => {
    root.render(
      React.createElement(
        Tooltip,
        { text },
        React.createElement('button', { type: 'button', ...buttonProps }, 'Target'),
      ),
    );
  });
}

describe('Tooltip', () => {
  test('uses a 450ms hover delay and hides immediately on leave', () => {
    renderTooltip('Long task prompt text');

    expect(document.querySelector('.tooltip-portal')).toBeNull();

    const button = container.querySelector('button')!;
    act(() => {
      button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(449);
    });
    expect(document.querySelector('.tooltip-portal')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(document.querySelector('.tooltip-portal')?.textContent).toBe('Long task prompt text');

    act(() => {
      button.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(document.querySelector('.tooltip-portal')).toBeNull();
  });

  test('hides immediately on pointerleave, scroll, window blur, and global Escape', () => {
    renderTooltip('Dismissible tooltip');
    const button = container.querySelector('button')!;

    // pointerleave
    act(() => {
      button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
    act(() => {
      button.dispatchEvent(new Event('pointerout', { bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // global Escape even when focus is outside the trigger
    act(() => {
      button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // scroll
    act(() => {
      button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    // window blur
    act(() => {
      button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  test('shows an associated tooltip on focus and preserves child handlers', () => {
    const onFocus = vi.fn();
    const onKeyDown = vi.fn();
    renderTooltip('Keyboard-accessible details', {
      'aria-describedby': 'existing-description',
      onFocus,
      onKeyDown,
    });

    const button = container.querySelector('button')!;
    act(() => {
      button.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(onFocus).toHaveBeenCalledOnce();

    act(() => {
      vi.advanceTimersByTime(450);
    });

    const tooltip = document.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toBe('Keyboard-accessible details');
    expect(button.getAttribute('aria-describedby')).toBe(`existing-description ${tooltip?.id}`);

    act(() => {
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onKeyDown).toHaveBeenCalledOnce();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    act(() => {
      button.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      button.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      vi.advanceTimersByTime(450);
    });
    expect(onKeyDown).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  test('stays visible until both overlapping hover and focus end', () => {
    renderTooltip('Mixed-input details');

    const button = container.querySelector('button')!;
    act(() => {
      button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    act(() => {
      button.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    act(() => {
      button.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Mixed-input details');

    act(() => {
      button.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });

    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    act(() => {
      button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      button.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      button.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Mixed-input details');

    act(() => {
      button.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  test('truncates tooltip text exceeding 600 chars', () => {
    const longText = 'a'.repeat(650);
    renderTooltip(longText);
    const button = container.querySelector('button')!;
    act(() => {
      button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe(`${'a'.repeat(600)}...`);
  });

  test('cancels a pending reveal when unmounted', () => {
    renderTooltip('Unmounting details');

    const button = container.querySelector('button')!;
    act(() => {
      button.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    });
    expect(vi.getTimerCount()).toBe(1);

    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    root = createRoot(container);
  });

  test('clamps tooltip inside <main> and viewport: flips below TopBar and shifts left', () => {
    const mainRect = { top: 48, left: 56, right: 1280, bottom: 690, width: 1224, height: 642 };
    const viewport = { width: 1280, height: 720 };

    // Trigger near TopBar and right edge of <main>
    const pos = computeClampedTooltipPosition(
      { top: 64, left: 1180, right: 1260, bottom: 96, width: 80, height: 32 },
      { width: 300, height: 120 },
      mainRect,
      viewport,
      8,
    );
    // Above would be 64 - 8 - 120 = -64 < 56 -> flips below: 96 + 8 = 104
    expect(pos.top).toBe(104);
    // Right of trigger would overflow 1272 -> shifts left of trigger: 1180 - 8 - 300 = 872
    expect(pos.left).toBe(872);
    expect(pos.left + 300).toBeLessThanOrEqual(1272);
    expect(pos.top).toBeGreaterThanOrEqual(56);

    // Wide tooltip exceeding space on both sides clamps strictly within <main>
    const widePos = computeClampedTooltipPosition(
      { top: 500, left: 200, right: 260, bottom: 530, width: 60, height: 30 },
      { width: 360, height: 200 },
      { top: 48, left: 56, right: 440, bottom: 600, width: 384, height: 552 },
      viewport,
      8,
    );
    // Space above = 500 - 56 = 444 >= 208 -> stays above: 500 - 8 - 200 = 292
    expect(widePos.top).toBe(292);
    // Available width inside <main> = (440 - 8) - (56 + 8) = 368 -> clamped left >= 64
    expect(widePos.left).toBeGreaterThanOrEqual(64);
    expect(widePos.left + 360).toBeLessThanOrEqual(432);
    expect(widePos.maxWidth).toBe(368);
  });

  test('suppresses automatic hover open on touch/coarse devices without (hover: hover) and (pointer: fine)', () => {
    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(hover: hover) and (pointer: fine)' ? false : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    }));
    try {
      renderTooltip('Hover-only tip');
      const button = container.querySelector('button')!;
      act(() => {
        button.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        vi.advanceTimersByTime(450);
      });
      expect(document.querySelector('[role="tooltip"]')).toBeNull();
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  test('suppresses focus open immediately after a touch pointerdown while preserving keyboard focus', () => {
    renderTooltip('Keyboard tip');
    const button = container.querySelector('button')!;

    act(() => {
      button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
      button.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();

    act(() => {
      button.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      button.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      vi.advanceTimersByTime(450);
    });
    expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Keyboard tip');
  });

  test('formatTooltipPreview strips markdown heading/inline markers, keeps #1234, and clamps length', () => {
    expect(formatTooltipPreview(undefined)).toBeUndefined();
    expect(formatTooltipPreview('##   ')).toBeUndefined();
    expect(
      formatTooltipPreview('## Objective\nFix **overlap** on `#1234`.\n- Check *mobile*\n> Quoted note'),
    ).toBe('Objective\nFix overlap on #1234.\nCheck mobile\nQuoted note');
    const long = `## Title\n${'x'.repeat(260)}`;
    const clamped = formatTooltipPreview(long, 50)!;
    expect(clamped.endsWith('...')).toBe(true);
    expect(clamped.length).toBeLessThanOrEqual(53);
  });
});
