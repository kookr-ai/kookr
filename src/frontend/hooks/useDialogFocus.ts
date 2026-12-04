import { useEffect, type RefObject } from 'react';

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
 */
const openTraps: symbol[] = [];

interface UseDialogFocusOptions {
  dialogRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
}

export function useDialogFocus({ dialogRef, initialFocusRef }: UseDialogFocusOptions) {
  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const dialog = dialogRef.current;
    const firstFocusable = dialog?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ?? null;
    (initialFocusRef?.current ?? firstFocusable ?? dialog)?.focus();

    const trap = Symbol('dialog-focus-trap');
    openTraps.push(trap);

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
      previousFocus?.focus();
    };
  }, [dialogRef, initialFocusRef]);
}
