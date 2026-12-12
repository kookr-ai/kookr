/**
 * "Ask Lucy" from somewhere else in the dashboard (issue #4368): a finding, a task's header, a terminal selection.
 *
 * What the operator was looking at is held here until the next typed request to Lucy takes it: the task, and
 * text they selected in a terminal. The composer shows it as a small removable note above the text box, and
 * the turn that follows sends it as `context` (`shared/contracts/lucy-turn.ts`). It is used for that one turn:
 * once a request has taken it, or the operator removed it, it is gone. It is never written to the saved
 * conversation, so a terminal selection does not outlive the turn it was asked about.
 *
 * A request that should go out at once (`prompt`) is held here too, so the sender needs no import of the panel:
 * the composer sends it as soon as it is on screen and free. Opening the panel (it may be minimised or off)
 * is done here, through its own preferences.
 */
import { useSyncExternalStore } from 'react';
import { MAX_LUCY_CONTEXT_REQUEST_CHARS, type LucyTurnContext } from '../../shared/contracts/lucy-turn.js';
import { updateAvatarPanelPrefs } from './avatar-panel-prefs.js';

export interface LucyAskState {
  /** The task and the selection to attach to the next request, or null. */
  context: { taskId?: string; taskName?: string; selectionExcerpt?: string } | null;
  /** A sentence to send as soon as the composer can. */
  send: string | null;
  /** Counts requests to move keyboard focus to the composer. */
  focusSeq: number;
}

const IDLE: LucyAskState = Object.freeze({ context: null, send: null, focusSeq: 0 });
let state: LucyAskState = IDLE;
const listeners = new Set<() => void>();

function set(next: Partial<LucyAskState>): void {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

export function getLucyAskState(): LucyAskState {
  return state;
}

export function useLucyAskState(): LucyAskState {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getLucyAskState,
    getLucyAskState,
  );
}

export interface AskLucyRequest {
  taskId?: string;
  /** Shown in the note above the text box; never sent. */
  taskName?: string;
  /** Text selected in a terminal. */
  selectionExcerpt?: string;
  /** The sentence to send. With `autoSend` it is sent at once; without it nothing is sent and the operator types. */
  prompt?: string;
  autoSend?: boolean;
}

/** Open Lucy's panel, attach what the operator was looking at to their next request, and send or focus. */
export function askLucyWithContext(request: AskLucyRequest): void {
  const taskId = request.taskId || undefined;
  // Cut only to what the route accepts: the server hides secrets first and cuts to what she reads after, so a key
  // that straddles her limit is never sent as a partial head.
  const excerpt = request.selectionExcerpt?.trim().slice(0, MAX_LUCY_CONTEXT_REQUEST_CHARS);
  const context = taskId || excerpt
    ? { ...(taskId ? { taskId } : {}), ...(request.taskName ? { taskName: request.taskName } : {}), ...(excerpt ? { selectionExcerpt: excerpt } : {}) }
    : null;
  updateAvatarPanelPrefs({ enabled: true, minimized: false });
  set({
    context,
    send: request.autoSend && request.prompt?.trim() ? request.prompt.trim() : null,
    focusSeq: state.focusSeq + 1,
  });
}

/** The operator removed the note, or the request that carried it was sent. */
export function clearLucyAskContext(): void {
  if (state.context !== null) set({ context: null });
}

/** The sentence waiting to be sent has been taken. */
export function clearLucyAskSend(): void {
  if (state.send !== null) set({ send: null });
}

/** What the next request carries on the wire; the note is spent when it is taken. */
export function takeLucyAskContext(): LucyTurnContext | undefined {
  const held = state.context;
  if (held === null) return undefined;
  set({ context: null });
  return {
    ...(held.taskId ? { taskId: held.taskId } : {}),
    ...(held.selectionExcerpt ? { selectionExcerpt: held.selectionExcerpt } : {}),
  };
}

export function __resetLucyAskForTests(): void {
  state = IDLE;
  listeners.clear();
}
