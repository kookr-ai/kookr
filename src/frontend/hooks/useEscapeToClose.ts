import { useEffect, useRef, useState } from 'react';

// Module-level layer stack so nested modals (e.g. ConfirmDialog inside
// SchedulesDialog, or CommandPalette over SettingsDialog) close one layer at
// a time on Escape instead of every mounted window listener firing together.
//
// The stack is ordered by first-render order, not by effect order. React runs
// a child's effects before its parent's, so when a host dialog and a nested
// dialog mount in the same commit, effect order would put the host on top.
// Render order puts the parent first and a later-opened layer after every
// layer that was already open, which is the stacking we want.
interface EscapeLayer {
  order: number;
  close: () => void;
}

const escapeStack: EscapeLayer[] = [];
let nextLayerOrder = 0;

function insertLayer(layer: EscapeLayer): void {
  let index = escapeStack.length;
  while (index > 0 && escapeStack[index - 1].order > layer.order) index -= 1;
  escapeStack.splice(index, 0, layer);
}

function handleWindowEscape(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || escapeStack.length === 0) return;
  const top = escapeStack[escapeStack.length - 1].close;
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
  top();
}

/** True while any dialog or panel holds a layer of the Escape stack. */
export function hasOpenEscapeLayer(): boolean {
  return escapeStack.length > 0;
}

/**
 * Registers a layered window-level capture-phase keydown handler for Escape.
 * Only the topmost mounted modal closes on Escape, and propagation is halted
 * so the global App.tsx Escape handler never fires while a dialog is open.
 */
export function useEscapeToClose(onClose: () => void): void {
  const ref = useRef(onClose);
  ref.current = onClose;
  const [order] = useState(() => nextLayerOrder++);

  useEffect(() => {
    const entry: EscapeLayer = { order, close: () => ref.current() };
    if (escapeStack.length === 0) {
      window.addEventListener('keydown', handleWindowEscape, true);
    }
    insertLayer(entry);
    return () => {
      const idx = escapeStack.indexOf(entry);
      if (idx !== -1) {
        escapeStack.splice(idx, 1);
      }
      if (escapeStack.length === 0) {
        window.removeEventListener('keydown', handleWindowEscape, true);
      }
    };
  }, [order]);
}
