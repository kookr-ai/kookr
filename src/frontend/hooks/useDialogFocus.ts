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
  /**
   * Optional background element(s) to hold `inert` while the focus trap is
   * active. Owned inside the same effect so cleanup always releases `inert`
   * before calling `restoreFocus.focus()` (Chromium silently drops focus calls
   * into an `inert` subtree).
   */
  inertTarget?: InertTarget;
  inertActive?: boolean;
}

export const DEFAULT_BACKGROUND_INERT_SELECTOR = '[data-testid="app-dashboard"]';

export type InertTarget = string | HTMLElement | null | undefined;

interface InertEntry {
  count: number;
  originalInert: boolean;
}

const inertEntries = new WeakMap<HTMLElement, InertEntry>();
const activeInertElements = new Set<HTMLElement>();
const backgroundInertListeners = new Set<() => void>();

function notifyBackgroundInertListeners(): void {
  for (const listener of backgroundInertListeners) {
    listener();
  }
}

function resolveInertTargets(target: InertTarget): HTMLElement[] {
  if (!target || typeof document === 'undefined') return [];
  if (typeof target === 'string') {
    return Array.from(document.querySelectorAll<HTMLElement>(target));
  }
  return [target];
}

/**
 * Subscribe to transitions in active ref-counted background `inert` locks.
 * Intended for `useSyncExternalStore` in `App.tsx` when composing modal `inert`
 * state with `dashboardInert`.
 */
export function subscribeBackgroundInert(listener: () => void): () => void {
  backgroundInertListeners.add(listener);
  return () => {
    backgroundInertListeners.delete(listener);
  };
}

/** Returns true while at least one background target is held `inert`. */
export function hasBackgroundInert(): boolean {
  return activeInertElements.size > 0;
}

/**
 * Returns true while at least one element matching `selector` is held `inert`
 * via `setBackgroundInert`, preventing unrelated subtrees from flipping
 * `dashboardInert` in `App.tsx`.
 */
export function hasBackgroundInertFor(selector: string): boolean {
  for (const el of activeInertElements) {
    if (el.matches(selector)) return true;
  }
  return false;
}

/**
 * Ref-counted helper that marks background target(s) `inert` while a modal is
 * open, restoring each target's prior `inert` state when the final lock is
 * released. Targets that contain `excludeElement` (such as an ancestor of a
 * non-portalled dialog) are skipped so a dialog never traps itself inert.
 *
 * Returns an idempotent release function. Calling with `active = false` is a
 * no-op returning a no-op release.
 */
export function setBackgroundInert(
  target: InertTarget,
  active: boolean,
  excludeElement?: HTMLElement | null,
): () => void {
  if (!active) return () => {};
  const acquired = resolveInertTargets(target).filter(
    (el) => !(excludeElement && el.contains(excludeElement)),
  );
  if (acquired.length === 0) return () => {};

  let elementTransitioned = false;
  for (const el of acquired) {
    const existing = inertEntries.get(el);
    if (existing) {
      existing.count += 1;
    } else {
      inertEntries.set(el, { count: 1, originalInert: el.inert });
      activeInertElements.add(el);
      elementTransitioned = true;
    }
    el.inert = true;
  }
  if (elementTransitioned) notifyBackgroundInertListeners();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    let releasedElement = false;
    for (const el of acquired) {
      const entry = inertEntries.get(el);
      if (!entry) continue;
      entry.count -= 1;
      if (entry.count <= 0) {
        el.inert = entry.originalInert;
        inertEntries.delete(el);
        activeInertElements.delete(el);
        releasedElement = true;
      }
    }
    if (releasedElement) notifyBackgroundInertListeners();
  };
}

/**
 * React hook wrapper around {@link setBackgroundInert}. When `excludeRef` is
 * supplied, any target containing that element is skipped so non-portalled
 * dialogs never inert their own ancestor.
 */
export function useBackgroundInert(
  target: InertTarget,
  active = true,
  excludeRef?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!active) return undefined;
    return setBackgroundInert(target, true, excludeRef?.current ?? null);
  }, [target, active, excludeRef]);
}

export function useDialogFocus({
  dialogRef,
  initialFocusRef,
  inertTarget,
  inertActive = true,
}: UseDialogFocusOptions) {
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
    const releaseInert = setBackgroundInert(inertTarget, inertActive, dialog);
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
      releaseInert();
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
  }, [dialogRef, initialFocusRef, inertTarget, inertActive, order]);
}
