import React, { useEffect, useRef, useState } from 'react';

export interface DestructiveUndoToastAction {
  id: string;
  summary: string;
  expiresAt: number;
}

export interface DestructiveUndoToastsProps {
  actions: DestructiveUndoToastAction[];
  onUndo: (id: string) => void;
  /**
   * WCAG 2.2.1: pause the countdown display and notify the caller while pointer
   * hovers or keyboard focus sits inside a toast card. Defaults to `true`.
   */
  pauseOnHoverFocus?: boolean;
  /** Optional callback so `App.tsx` can pause/resume its commit timer in lockstep. */
  onPauseChange?: (id: string, paused: boolean) => void;
  /** Button label override (defaults to `"Undo"`). */
  cancelLabel?: string;
  /** Optional keyboard shortcut badge (e.g. `"Cmd+Z"`). */
  shortcutHint?: string;
}

interface PauseEntry {
  hovered: boolean;
  focused: boolean;
  paused: boolean;
  /** Frozen remaining ms captured when entering paused state. */
  frozenRemainingMs: number;
  /** Accumulated ms spent paused before the current resume. */
  pausedOffsetMs: number;
  /** Timestamp when the current pause began. */
  pausedAtMs: number | null;
}

function getRemainingMs(action: DestructiveUndoToastAction, entry?: PauseEntry): number {
  if (entry?.paused) return entry.frozenRemainingMs;
  const offset = entry?.pausedOffsetMs ?? 0;
  return action.expiresAt + offset - Date.now();
}

function formatPendingActionDetails(
  action: DestructiveUndoToastAction,
  entry?: PauseEntry,
): string {
  const remainingSeconds = Math.max(1, Math.ceil(getRemainingMs(action, entry) / 1000));
  if (entry?.paused) {
    return `Paused (${remainingSeconds}s left).`;
  }
  return `Will run in ${remainingSeconds}s.`;
}

/**
 * Persistent polite live region for undo toasts.
 *
 * Same announcement-timing fix as `Toasts`: the region must already be mounted
 * before its contents change, or screen readers drop the announcement.
 * Visible toast cards omit role/aria-live to avoid double-reads.
 */
export function DestructiveUndoToasts({
  actions,
  onUndo,
  pauseOnHoverFocus = true,
  onPauseChange,
  cancelLabel = 'Undo',
  shortcutHint,
}: DestructiveUndoToastsProps) {
  const [, setTick] = useState(0);
  const pauseMapRef = useRef<Map<string, PauseEntry>>(new Map());
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  // Prune pause tracking for actions that have already completed or been undone.
  useEffect(() => {
    const activeIds = new Set(actions.map((action) => action.id));
    for (const id of pauseMapRef.current.keys()) {
      if (!activeIds.has(id)) {
        pauseMapRef.current.delete(id);
        cardRefs.current.delete(id);
      }
    }
  }, [actions]);

  useEffect(() => {
    if (actions.length === 0) return;
    const interval = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(interval);
  }, [actions.length]);

  const updateInteraction = (
    action: DestructiveUndoToastAction,
    patch: Partial<Pick<PauseEntry, 'hovered' | 'focused'>>,
  ) => {
    if (!pauseOnHoverFocus) return;
    const existing: PauseEntry = pauseMapRef.current.get(action.id) ?? {
      hovered: false,
      focused: false,
      paused: false,
      frozenRemainingMs: Math.max(0, action.expiresAt - Date.now()),
      pausedOffsetMs: 0,
      pausedAtMs: null,
    };

    const nextHovered = patch.hovered ?? existing.hovered;
    const nextFocused = patch.focused ?? existing.focused;
    const nextPaused = nextHovered || nextFocused;

    let { frozenRemainingMs, pausedOffsetMs, pausedAtMs } = existing;
    const changedPauseState = nextPaused !== existing.paused;

    if (changedPauseState) {
      const now = Date.now();
      if (nextPaused) {
        frozenRemainingMs = Math.max(0, action.expiresAt + pausedOffsetMs - now);
        pausedAtMs = now;
      } else if (pausedAtMs !== null) {
        pausedOffsetMs += Math.max(0, now - pausedAtMs);
        pausedAtMs = null;
      }
    }

    const updated: PauseEntry = {
      hovered: nextHovered,
      focused: nextFocused,
      paused: nextPaused,
      frozenRemainingMs,
      pausedOffsetMs,
      pausedAtMs,
    };
    pauseMapRef.current.set(action.id, updated);

    if (changedPauseState) {
      onPauseChange?.(action.id, nextPaused);
      setTick((value) => value + 1);
    }
  };

  const politeText = actions.map((action) => action.summary).join(' ');

  return (
    <>
      <div
        className="sr-only"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="destructive-undo-live-polite"
      >
        {politeText}
      </div>
      {actions.length > 0 && (
        <div className="toasts destructive-undo-toasts">
          {actions.map((action) => {
            const entry = pauseMapRef.current.get(action.id);
            const isPaused = Boolean(pauseOnHoverFocus && entry?.paused);
            const buttonLabel = `${cancelLabel} ${action.summary.toLowerCase()}`;

            return (
              <div
                key={action.id}
                ref={(node) => {
                  if (node) {
                    cardRefs.current.set(action.id, node);
                  } else {
                    cardRefs.current.delete(action.id);
                  }
                }}
                className={`toast toast-info toast-undo${isPaused ? ' toast-undo--paused' : ''}`}
                data-paused={isPaused ? 'true' : 'false'}
                onMouseEnter={() => updateInteraction(action, { hovered: true })}
                onMouseLeave={() => updateInteraction(action, { hovered: false })}
                onFocus={() => updateInteraction(action, { focused: true })}
                onBlur={(event) => {
                  const cardEl = cardRefs.current.get(action.id);
                  if (!cardEl?.contains(event.relatedTarget as Node | null)) {
                    updateInteraction(action, { focused: false });
                  }
                }}
              >
                <span className="toast-message">
                  <span>{action.summary}</span>
                  <span
                    className={`toast-details tnum${isPaused ? ' toast-details--paused' : ''}`}
                    aria-hidden="true"
                  >
                    {formatPendingActionDetails(action, pauseOnHoverFocus ? entry : undefined)}
                  </span>
                </span>
                <button
                  type="button"
                  className="toast-action"
                  aria-label={buttonLabel}
                  onClick={() => onUndo(action.id)}
                >
                  <span>{cancelLabel}</span>
                  {shortcutHint && (
                    <kbd className="toast-shortcut" aria-hidden="true">
                      {shortcutHint}
                    </kbd>
                  )}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
