import { useEffect, useRef } from 'react';

// Module-level LIFO stack so nested modals (e.g. ConfirmDialog inside
// SchedulesDialog, or CommandPalette over SettingsDialog) close one layer at
// a time on Escape instead of every mounted window listener firing together.
const escapeStack: Array<() => void> = [];

function handleWindowEscape(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || escapeStack.length === 0) return;
  const top = escapeStack[escapeStack.length - 1];
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
  top();
}

/**
 * Registers a LIFO window-level capture-phase keydown handler for Escape.
 * Only the topmost mounted modal closes on Escape, and propagation is halted
 * so the global App.tsx Escape handler never fires while a dialog is open.
 */
export function useEscapeToClose(onClose: () => void): void {
  const ref = useRef(onClose);
  ref.current = onClose;

  useEffect(() => {
    const entry = () => ref.current();
    if (escapeStack.length === 0) {
      window.addEventListener('keydown', handleWindowEscape, true);
    }
    escapeStack.push(entry);
    return () => {
      const idx = escapeStack.lastIndexOf(entry);
      if (idx !== -1) {
        escapeStack.splice(idx, 1);
      }
      if (escapeStack.length === 0) {
        window.removeEventListener('keydown', handleWindowEscape, true);
      }
    };
  }, []);
}
