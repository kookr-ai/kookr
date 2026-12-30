// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DestructiveUndoToasts } from './DestructiveUndoToasts.js';

describe('DestructiveUndoToasts', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 30, 12, 0, 0));
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  test('remains backward-compatible with default Undo label and triggers onUndo', () => {
    const onUndo = vi.fn();
    act(() => {
      root.render(
        <DestructiveUndoToasts
          actions={[{ id: 'a1', summary: 'Deleting task "demo"', expiresAt: Date.now() + 5_000 }]}
          onUndo={onUndo}
        />,
      );
    });

    const btn = container.querySelector<HTMLButtonElement>('.toast-action')!;
    expect(btn.textContent).toBe('Undo');
    expect(btn.getAttribute('aria-label')).toBe('Undo deleting task "demo"');
    act(() => {
      btn.click();
    });
    expect(onUndo).toHaveBeenCalledWith('a1');
  });

  test('supports custom cancelLabel and shortcutHint', () => {
    act(() => {
      root.render(
        <DestructiveUndoToasts
          actions={[{ id: 'g1', summary: 'Closing PR #1510', expiresAt: Date.now() + 5_000 }]}
          onUndo={() => {}}
          cancelLabel="Cancel"
          shortcutHint="Cmd+Z"
        />,
      );
    });

    const btn = container.querySelector<HTMLButtonElement>('.toast-action')!;
    expect(btn.textContent).toContain('Cancel');
    expect(btn.textContent).toContain('Cmd+Z');
    expect(btn.getAttribute('aria-label')).toBe('Cancel closing pr #1510');
  });

  test('pauses visual countdown and notifies onPauseChange while hovered or focused (WCAG 2.2.1)', () => {
    const onPauseChange = vi.fn();
    act(() => {
      root.render(
        <DestructiveUndoToasts
          actions={[{ id: 'p1', summary: 'Snoozing 2 items', expiresAt: Date.now() + 10_000 }]}
          onUndo={() => {}}
          onPauseChange={onPauseChange}
        />,
      );
    });

    const card = container.querySelector<HTMLElement>('.toast-undo')!;
    const btn = container.querySelector<HTMLButtonElement>('.toast-action')!;

    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(card.textContent).toContain('Will run in 7s.');

    // Hover pauses countdown
    act(() => {
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(card.getAttribute('data-paused')).toBe('true');
    expect(card.textContent).toContain('Paused (7s left).');
    expect(onPauseChange).toHaveBeenLastCalledWith('p1', true);

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(card.textContent).toContain('Paused (7s left).');

    // Focus keeps it paused after pointer leaves
    act(() => {
      btn.focus();
      card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    expect(card.getAttribute('data-paused')).toBe('true');
    expect(onPauseChange).toHaveBeenCalledTimes(1);

    // Blur resumes countdown smoothly from frozen 7s
    act(() => {
      btn.blur();
    });
    expect(card.getAttribute('data-paused')).toBe('false');
    expect(card.textContent).toContain('Will run in 7s.');
    expect(onPauseChange).toHaveBeenLastCalledWith('p1', false);

    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(card.textContent).toContain('Will run in 5s.');
  });

  test('can opt out of hover/focus pausing via pauseOnHoverFocus={false}', () => {
    const onPauseChange = vi.fn();
    act(() => {
      root.render(
        <DestructiveUndoToasts
          actions={[{ id: 'np1', summary: 'No pause', expiresAt: Date.now() + 10_000 }]}
          onUndo={() => {}}
          pauseOnHoverFocus={false}
          onPauseChange={onPauseChange}
        />,
      );
    });

    const card = container.querySelector<HTMLElement>('.toast-undo')!;
    act(() => {
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(card.getAttribute('data-paused')).toBe('false');
    expect(onPauseChange).not.toHaveBeenCalled();
  });
});
