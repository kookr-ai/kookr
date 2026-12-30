// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useVisibleInterval } from './useVisibleInterval.js';

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

function Probe({
  cb,
  intervalMs,
  immediate,
}: {
  cb: () => void;
  intervalMs: number;
  immediate?: boolean;
}) {
  useVisibleInterval(cb, intervalMs, immediate === undefined ? undefined : { immediate });
  return null;
}

describe('useVisibleInterval', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    setHidden(false);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setHidden(false);
    vi.useRealTimers();
  });

  test('runs immediately by default, skips ticks while hidden, and catches up once when visible', () => {
    const cb = vi.fn();
    act(() => {
      root.render(React.createElement(Probe, { cb, intervalMs: 30_000 }));
    });
    expect(cb).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(cb).toHaveBeenCalledTimes(2);

    setHidden(true);
    act(() => {
      vi.advanceTimersByTime(90_000);
    });
    expect(cb).toHaveBeenCalledTimes(2);

    act(() => {
      setHidden(false);
    });
    expect(cb).toHaveBeenCalledTimes(3);

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(cb).toHaveBeenCalledTimes(4);
  });

  test('does not fire an extra catch-up call when no tick was skipped while hidden', () => {
    const cb = vi.fn();
    act(() => {
      root.render(React.createElement(Probe, { cb, intervalMs: 30_000 }));
    });
    expect(cb).toHaveBeenCalledTimes(1);

    setHidden(true);
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    act(() => {
      setHidden(false);
    });
    expect(cb).toHaveBeenCalledTimes(1);
  });

  test('supports immediate: false and cleans up interval and listener on unmount', () => {
    const cb = vi.fn();
    act(() => {
      root.render(React.createElement(Probe, { cb, intervalMs: 1_000, immediate: false }));
    });
    expect(cb).toHaveBeenCalledTimes(0);

    setHidden(true);
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    act(() => root.unmount());
    setHidden(false);
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(cb).toHaveBeenCalledTimes(0);
    root = createRoot(container);
  });

  test('invokes the latest callback reference without resetting the interval', () => {
    const first = vi.fn();
    const second = vi.fn();
    act(() => {
      root.render(React.createElement(Probe, { cb: first, intervalMs: 1_000, immediate: false }));
    });
    act(() => {
      root.render(React.createElement(Probe, { cb: second, intervalMs: 1_000, immediate: false }));
    });
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
