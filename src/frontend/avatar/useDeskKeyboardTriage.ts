/**
 * Keyboard triage inside the desk (Lucy's room): a cursor through what waits on the operator and what runs, and
 * one key for each decision, so the loop the dashboard has (App.tsx) works here too.
 *
 *   J / K or Down / Up   move the cursor through Decisions, then Fleet
 *   Alt+1, Alt+2         cursor to the first Decision, to the first Fleet row
 *   Alt+3 or /           focus the text box to Lucy
 *   1 to 9               answer the question under the cursor with its Nth button
 *   R                    focus that question's text field
 *   Y / N                approve once / deny the permission prompt under the cursor
 *   Enter                open the task of the item under the cursor
 *
 * Safety: a decision key acts only on an item the operator moved the cursor to, and not within
 * {@link ASK_PRESS_GUARD_MS} of the list changing (a card arriving or being replaced), so a key aimed at one card
 * cannot answer another. Nothing runs while the operator types (text box, select, editable text), while a dialog
 * or the command palette is open, or with Ctrl, Meta or (apart from Alt+1 to 3) Alt held.
 *
 * The cursor is a class on the item's own element (`avatar-desk-cursor`), found again by a stable key after the
 * list changes, so it needs no change to the cards. An answer is a click on the card's own button, which keeps the
 * card's own rules (a locked button, the card's press guard).
 */
import { useEffect } from 'react';
import type { RefObject } from 'react';
import { isAnyGChordArmed, isEditableTarget } from '../design-system/keyboard-chords.js';
import { ASK_PRESS_GUARD_MS } from './WaitingTray.js';

/** Decision keys are ignored for this long after the list of items changes: the cards' own press guard. */
export const DESK_KEY_GUARD_MS = ASK_PRESS_GUARD_MS;
/** The one line under the Fleet column that says which keys work. */
export const DESK_HINT_TEXT = '\u2191\u2193 select \u00b7 \u21b5 open \u00b7 1\u20139 answer \u00b7 R reply \u00b7 Y/N permit \u00b7 / ask Lucy';
export const DESK_CURSOR_CLASS = 'avatar-desk-cursor';

const DECISION_SELECTOR = [
  '.avatar-tray-rail [data-testid="avatar-ask"][data-ask-state="pending"]',
  '.avatar-tray-rail [data-prompt-id]',
  '.avatar-tray-rail [data-desk-finding]',
].join(', ');
const FLEET_SELECTOR = '.avatar-desk-fleet [data-testid="avatar-desk-row"]';
const OPEN_SELECTOR = [
  '[data-testid="avatar-desk-finding-open"]',
  '[data-testid="avatar-ask-open-task"]',
  '[data-testid="avatar-permission-open-task"]',
].join(', ');
const DIALOG_SELECTOR = '.dialog-overlay, [aria-modal="true"]';

/** Whether the keyboard is typing into something: a bare key there is a character, not a command. */
export function isTypingTarget(target: EventTarget | null): boolean {
  return isEditableTarget(target);
}

/** The items the cursor visits, in page order: the Decisions, then the Fleet rows. */
export function deskItems(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(`${DECISION_SELECTOR}, ${FLEET_SELECTOR}`)];
}

/** A key for an item that survives a redraw: its id, or for a Fleet row its name and place among rows of that name. */
export function deskItemKeys(items: readonly HTMLElement[]): string[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    if (item.dataset.askId) return `ask:${item.dataset.askId}`;
    if (item.dataset.promptId) return `perm:${item.dataset.promptId}`;
    if (item.dataset.deskFinding) return `finding:${item.dataset.deskFinding}`;
    const name = item.querySelector('.avatar-desk-row-name')?.textContent ?? '';
    const nth = (seen.get(name) ?? 0) + 1;
    seen.set(name, nth);
    return `row:${name}:${nth}`;
  });
}

function click(element: Element | null | undefined): void {
  if (element instanceof HTMLElement && element.getAttribute('aria-disabled') !== 'true') element.click();
}

export function useDeskKeyboardTriage(enabled: boolean, dockRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const dock = dockRef.current;
    if (!enabled || !dock) return undefined;
    let cursorKey: string | null = null;
    let signature = '';
    let guardUntil = Date.now() + DESK_KEY_GUARD_MS;

    const current = (): { items: HTMLElement[]; keys: string[]; index: number } => {
      const items = deskItems(dock);
      const keys = deskItemKeys(items);
      return { items, keys, index: cursorKey === null ? -1 : keys.indexOf(cursorKey) };
    };
    const paint = (scroll: boolean): void => {
      const { items, index } = current();
      items.forEach((item, i) => {
        const on = i === index;
        if (item.classList.contains(DESK_CURSOR_CLASS) !== on) item.classList.toggle(DESK_CURSOR_CLASS, on);
        if (on) item.setAttribute('aria-current', 'true');
        else item.removeAttribute('aria-current');
      });
      if (scroll && index >= 0) items[index].scrollIntoView?.({ block: 'nearest' });
    };
    /** The list changed (a card arrived, closed or was replaced): start the guard, drop a cursor whose item is gone. */
    const onChange = (): void => {
      const { keys, index } = current();
      const next = keys.join('\n');
      if (next !== signature) {
        signature = next;
        guardUntil = Date.now() + DESK_KEY_GUARD_MS;
      }
      if (cursorKey !== null && index < 0) cursorKey = null;
      paint(false);
    };
    const moveTo = (index: number): void => {
      const { keys } = current();
      if (keys.length === 0) return;
      cursorKey = keys[Math.min(Math.max(index, 0), keys.length - 1)];
      paint(true);
    };
    onChange();
    const observer = typeof MutationObserver === 'undefined' ? null : new MutationObserver(onChange);
    observer?.observe(dock, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-ask-state'] });

    const onKey = (event: KeyboardEvent): void => {
      // The observer has normally seen a change already; this makes the guard hold even when it is late.
      onChange();
      if (event.defaultPrevented || event.repeat || event.isComposing) return;
      if (isTypingTarget(event.target) || document.querySelector(DIALOG_SELECTOR)) return;
      // Document bubble runs before window bubble; yield while a `g` leader is armed
      // so chords like `g r` reach App's window listener instead of desk `r`.
      if (isAnyGChordArmed(Date.now())) return;
      if (event.ctrlKey || event.metaKey) return;
      const focusComposer = (): void => {
        event.preventDefault();
        dock.querySelector<HTMLTextAreaElement>('.avatar-typed textarea')?.focus();
      };
      if (event.altKey) {
        if (event.shiftKey) return;
        if (event.code === 'Digit3') { focusComposer(); return; }
        if (event.code !== 'Digit1' && event.code !== 'Digit2') return;
        const { items } = current();
        const first = items.findIndex((item) => item.matches(event.code === 'Digit1' ? DECISION_SELECTOR : FLEET_SELECTOR));
        if (first < 0) return;
        event.preventDefault();
        moveTo(first);
        return;
      }
      if (event.shiftKey && event.key !== '/' && event.key !== '?') return;
      const key = event.key;
      const target = event.target as HTMLElement | null;
      const inConversation = target?.closest?.('.avatar-desk-conversation') != null;

      if (key === '/') { focusComposer(); return; }
      const down = key === 'j' || key === 'J' || (key === 'ArrowDown' && !inConversation);
      const up = key === 'k' || key === 'K' || (key === 'ArrowUp' && !inConversation);
      if (down || up) {
        const { items, index } = current();
        if (items.length === 0) return;
        event.preventDefault();
        moveTo(index < 0 ? (down ? 0 : items.length - 1) : index + (down ? 1 : -1));
        return;
      }

      // Everything below acts on the item the operator put the cursor on, and only once the list has settled
      // (a key aimed at one item must not reach another that just took its place).
      const { items, index } = current();
      if (index < 0) return;
      const item = items[index];
      if (Date.now() < guardUntil) return;
      if (key === 'Enter') {
        if (target?.closest('button, a, [role="button"]')) return;
        const open = item.matches(FLEET_SELECTOR) ? item : item.querySelector(OPEN_SELECTOR);
        if (!open) return;
        event.preventDefault();
        click(open);
        return;
      }
      if (/^[1-9]$/.test(key)) {
        const option = item.querySelectorAll('[data-testid="avatar-ask-option"]')[Number(key) - 1];
        if (!option) return;
        event.preventDefault();
        click(option);
      } else if (key === 'r' || key === 'R') {
        const field = item.querySelector<HTMLInputElement>('[data-testid="avatar-ask-input"]');
        if (!field) return;
        event.preventDefault();
        field.focus();
      } else if (key === 'y' || key === 'Y' || key === 'n' || key === 'N') {
        const button = item.querySelector(`[data-testid="avatar-permission-${key.toLowerCase() === 'y' ? 'approve' : 'deny'}"]`);
        if (!button) return;
        event.preventDefault();
        click(button);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      observer?.disconnect();
      for (const item of deskItems(dock)) {
        item.classList.remove(DESK_CURSOR_CLASS);
        item.removeAttribute('aria-current');
      }
    };
  }, [enabled, dockRef]);
}
