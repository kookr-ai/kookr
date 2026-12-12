import { useEffect, useState, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/**
 * Open focus traps, oldest first. Each trap listens for Tab on window, so a
 * nested dialog portalled out of its host's DOM (e.g. ConfirmDialog over
 * SchedulesDialog) would otherwise be fought over: the host's trap pulls focus
 * back into the host, then the inner trap pulls it to its own first control,
 * and the inner dialog's later controls become unreachable. Only the newest
 * trap handles Tab, matching useEscapeToClose's one-layer-at-a-time Escape.
 *
 * "Newest" means first rendered, not first registered. React runs a child's
 * effects before its parent's, so a host dialog and a nested dialog that mount
 * in the same commit (a confirm already open on first render) register child
 * first. Ordering by render order keeps the nested dialog on top.
 */
interface FocusTrap {
  order: number;
  /** Where focus goes when this trap closes. */
  restoreFocus: HTMLElement | null;
}

const openTraps: FocusTrap[] = [];
let nextTrapOrder = 0;

/** Inserts the trap in render order and returns its index. */
function insertTrap(trap: FocusTrap): number {
  let index = openTraps.length;
  while (index > 0 && openTraps[index - 1].order > trap.order) index -= 1;
  openTraps.splice(index, 0, trap);
  return index;
}

interface UseDialogFocusOptions {
  dialogRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
}

export function useDialogFocus({ dialogRef, initialFocusRef }: UseDialogFocusOptions) {
  const [order] = useState(() => nextTrapOrder++);

  useEffect(() => {
    const dialog = dialogRef.current;
    const firstFocusable = dialog?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? null;
    const initialTarget = initialFocusRef?.current ?? firstFocusable ?? dialog ?? null;

    const trap: FocusTrap = {
      order,
      restoreFocus: document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null,
    };
    const index = insertTrap(trap);
    const above = openTraps[index + 1];
    if (above) {
      // A dialog nested in this one registered first in the same commit and
      // already took focus. Leave focus there; take over the focus it saved
      // from outside, and have it hand focus back into this dialog on close.
      trap.restoreFocus = above.restoreFocus;
      above.restoreFocus = initialTarget;
    } else {
      initialTarget?.focus();
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Tab') return;
      if (openTraps[openTraps.length - 1] !== trap) return;
      const currentDialog = dialogRef.current;
      if (!currentDialog) return;

      const focusable = Array.from(
        currentDialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      );
      const first = focusable[0] ?? currentDialog;
      const last = focusable[focusable.length - 1] ?? currentDialog;

      if (!currentDialog.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
        return;
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
        return;
      }
      if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      const index = openTraps.indexOf(trap);
      if (index !== -1) openTraps.splice(index, 1);
      const nowAbove = index === -1 ? undefined : openTraps[index];
      if (nowAbove) {
        // A dialog above this one is still open and owns focus. Do not pull
        // focus out of it; hand it this trap's saved focus to restore later.
        nowAbove.restoreFocus = trap.restoreFocus;
      } else {
        trap.restoreFocus?.focus();
      }
    };
  }, [dialogRef, initialFocusRef, order]);
}
