import { useEffect, useRef } from 'react';

export interface UseVisibleIntervalOptions {
  /** Whether to invoke `callback` immediately when mounted or when `intervalMs` changes. Defaults to true. */
  immediate?: boolean;
}

/**
 * Run `callback` on an interval while the browser tab is visible.
 *
 * Scheduled ticks are skipped while `document.hidden` is true so background
 * tabs do not keep polling or ticking timers. When the tab returns to visible
 * after at least one skipped tick, `callback` runs once immediately to catch
 * up without adding redundant requests on brief tab switches.
 */
export function useVisibleInterval(
  callback: () => void,
  intervalMs: number,
  options: UseVisibleIntervalOptions = {},
): void {
  const { immediate = true } = options;
  const callbackRef = useRef(callback);
  callbackRef.current = callback;

  useEffect(() => {
    let skippedWhileHidden = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    if (immediate) {
      callbackRef.current();
    }

    if (intervalMs > 0) {
      timer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) {
          skippedWhileHidden = true;
          return;
        }
        callbackRef.current();
      }, intervalMs);
    }

    function onVisibilityChange(): void {
      if (typeof document === 'undefined' || document.hidden || !skippedWhileHidden) {
        return;
      }
      skippedWhileHidden = false;
      callbackRef.current();
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      if (timer !== null) clearInterval(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [intervalMs, immediate]);
}
