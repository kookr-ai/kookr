import { generateUuidV7 } from '../../../shared/contracts/guarded-event.js';

/**
 * Pure state machine for the safe, idempotent queued-send composer (I-05).
 *
 * Every queued instruction receives an RFC 9562 UUIDv7 `clientMsgId` so
 * WebSocket reconnect retries never duplicate text inside an agent session.
 * The state machine guarantees a hard safety invariant: it NEVER auto-flushes
 * into a permission prompt, a compaction boundary, or a disconnected socket.
 */

export type QueuedMessageState = 'queued' | 'held' | 'flushing' | 'sent';

export type HoldReason = 'permission' | 'compaction' | 'manual' | 'disconnected';

export type SafetyHoldReason = Exclude<HoldReason, 'manual'>;

export interface QueuedComposerItem {
  clientMsgId: string;
  text: string;
  state: QueuedMessageState;
  holdReason?: HoldReason;
  createdAtMs: number;
  /** Epoch ms when the 3s flush countdown completes while `state === 'flushing'`. */
  flushAtMs?: number;
  /** Epoch ms when `onSend` accepted the message. */
  sentAtMs?: number;
  /** Diagnostic text when `onSend` returned false and the item was held back. */
  lastError?: string;
}

export interface ComposerSafetyContext {
  permissionBlocked: boolean;
  compacting: boolean;
  connected: boolean;
}

export interface QueuedComposerState {
  items: QueuedComposerItem[];
  /** Bounded set of accepted `clientMsgId`s preventing duplicate sends. */
  sentIds: string[];
  /** Prompt history ordered oldest -> newest for Up/Down cycling. */
  history: string[];
}

export interface SlashMacro {
  command: string;
  label: string;
  description: string;
  /** Editable text inserted into the composer draft (never auto-sent). */
  insertText: string;
}

export const DEFAULT_FLUSH_COUNTDOWN_MS = 3_000;
export const MAX_SENT_IDS = 256;
export const MAX_HISTORY_ITEMS = 50;

export const SLASH_MACROS: readonly SlashMacro[] = [
  {
    command: '/status',
    label: 'Status',
    description: 'Ask for current progress, blockers, and next step.',
    insertText: '/status — report progress, active blockers, and next step.',
  },
  {
    command: '/diff',
    label: 'Diff',
    description: 'Summarize modified files and risk areas before continuing.',
    insertText: '/diff — summarize current changes and any risky edits.',
  },
  {
    command: '/verify',
    label: 'Verify',
    description: 'Run targeted checks and report exact command results.',
    insertText: '/verify — run relevant checks and report exact outcomes.',
  },
  {
    command: '/pause',
    label: 'Pause',
    description: 'Stop before the next edit and wait for operator review.',
    insertText: '/pause — pause after the current step and wait for review.',
  },
];

export type QueuedComposerAction =
  | { type: 'enqueue'; text: string; ctx: ComposerSafetyContext; nowMs?: number; clientMsgId?: string }
  | { type: 'syncSafety'; ctx: ComposerSafetyContext }
  | { type: 'beginFlush'; ctx: ComposerSafetyContext; nowMs?: number; countdownMs?: number }
  | { type: 'hold'; clientMsgId: string }
  | { type: 'resume'; clientMsgId: string; ctx: ComposerSafetyContext }
  | { type: 'remove'; clientMsgId: string }
  | {
    type: 'completeSend';
    clientMsgId: string;
    accepted: boolean;
    ctx: ComposerSafetyContext;
    nowMs?: number;
    error?: string;
  };

export function createInitialQueuedComposerState(
  initialHistory: readonly string[] = [],
): QueuedComposerState {
  return {
    items: [],
    sentIds: [],
    history: initialHistory.slice(-MAX_HISTORY_ITEMS),
  };
}

/**
 * Returns the highest-priority safety hold reason blocking automatic flush,
 * or `null` when it is safe to count down and send.
 */
export function blockingHoldReason(ctx: ComposerSafetyContext): SafetyHoldReason | null {
  if (ctx.permissionBlocked) return 'permission';
  if (ctx.compacting) return 'compaction';
  if (!ctx.connected) return 'disconnected';
  return null;
}

export function holdReasonLabel(reason: HoldReason): string {
  switch (reason) {
    case 'permission': return 'held (permission)';
    case 'compaction': return 'held (compaction)';
    case 'disconnected': return 'held (disconnected)';
    case 'manual': return 'held (manual)';
  }
}

function appendHistory(history: readonly string[], entry: string): string[] {
  if (history[history.length - 1] === entry) return [...history];
  const next = [...history, entry];
  return next.length > MAX_HISTORY_ITEMS ? next.slice(next.length - MAX_HISTORY_ITEMS) : next;
}

function appendSentId(sentIds: readonly string[], clientMsgId: string): string[] {
  if (sentIds.includes(clientMsgId)) return [...sentIds];
  const next = [...sentIds, clientMsgId];
  return next.length > MAX_SENT_IDS ? next.slice(next.length - MAX_SENT_IDS) : next;
}

/**
 * Reconcile all queued/flushing/held items with the current safety gates.
 * Safety blocks immediately pull `queued` and `flushing` back to `held`.
 * Clearing safety blocks releases safety holds back to `queued`, while leaving
 * `manual` holds untouched so the operator stays in control.
 */
export function syncSafetyContext(
  state: QueuedComposerState,
  ctx: ComposerSafetyContext,
): QueuedComposerState {
  const blocker = blockingHoldReason(ctx);
  let changed = false;

  const items = state.items.map((item): QueuedComposerItem => {
    if (blocker !== null) {
      if (item.state === 'queued' || item.state === 'flushing') {
        changed = true;
        return {
          ...item,
          state: 'held',
          holdReason: blocker,
          flushAtMs: undefined,
        };
      }
      if (item.state === 'held' && item.holdReason !== 'manual' && item.holdReason !== blocker) {
        changed = true;
        return { ...item, holdReason: blocker };
      }
      return item;
    }

    if (item.state === 'held' && item.holdReason !== 'manual') {
      changed = true;
      return {
        ...item,
        state: 'queued',
        holdReason: undefined,
        flushAtMs: undefined,
      };
    }
    return item;
  });

  return changed ? { ...state, items } : state;
}

export function enqueueMessage(
  state: QueuedComposerState,
  rawText: string,
  ctx: ComposerSafetyContext,
  nowMs = Date.now(),
  explicitClientMsgId?: string,
): QueuedComposerState {
  const text = rawText.trim();
  if (text.length === 0) return state;

  const clientMsgId = explicitClientMsgId ?? generateUuidV7(nowMs);
  if (
    state.sentIds.includes(clientMsgId)
    || state.items.some((item) => item.clientMsgId === clientMsgId)
  ) {
    return state;
  }

  const blocker = blockingHoldReason(ctx);
  const nextItem: QueuedComposerItem = blocker !== null
    ? {
      clientMsgId,
      text,
      state: 'held',
      holdReason: blocker,
      createdAtMs: nowMs,
    }
    : {
      clientMsgId,
      text,
      state: 'queued',
      createdAtMs: nowMs,
    };

  return {
    items: [...state.items, nextItem],
    sentIds: state.sentIds,
    history: appendHistory(state.history, text),
  };
}

/**
 * Promote the oldest `queued` item to `flushing` with a 3-second countdown
 * when no safety gate is blocking and no other item is already flushing.
 */
export function beginFlush(
  state: QueuedComposerState,
  ctx: ComposerSafetyContext,
  nowMs = Date.now(),
  countdownMs = DEFAULT_FLUSH_COUNTDOWN_MS,
): QueuedComposerState {
  const synced = syncSafetyContext(state, ctx);
  if (blockingHoldReason(ctx) !== null) return synced;
  if (synced.items.some((item) => item.state === 'flushing')) return synced;

  const nextIndex = synced.items.findIndex((item) => item.state === 'queued');
  if (nextIndex === -1) return synced;

  const items = synced.items.map((item, idx): QueuedComposerItem => (
    idx === nextIndex
      ? { ...item, state: 'flushing', holdReason: undefined, flushAtMs: nowMs + Math.max(0, countdownMs) }
      : item
  ));
  return { ...synced, items };
}

export function holdItem(state: QueuedComposerState, clientMsgId: string): QueuedComposerState {
  let changed = false;
  const items = state.items.map((item): QueuedComposerItem => {
    if (item.clientMsgId !== clientMsgId) return item;
    if (item.state !== 'queued' && item.state !== 'flushing') return item;
    changed = true;
    return {
      ...item,
      state: 'held',
      holdReason: 'manual',
      flushAtMs: undefined,
    };
  });
  return changed ? { ...state, items } : state;
}

export function resumeItem(
  state: QueuedComposerState,
  clientMsgId: string,
  ctx: ComposerSafetyContext,
): QueuedComposerState {
  const blocker = blockingHoldReason(ctx);
  let changed = false;
  const items = state.items.map((item): QueuedComposerItem => {
    if (item.clientMsgId !== clientMsgId || item.state !== 'held') return item;
    if (blocker !== null) {
      if (item.holdReason !== blocker) {
        changed = true;
        return { ...item, holdReason: blocker, flushAtMs: undefined };
      }
      return item;
    }
    changed = true;
    return {
      ...item,
      state: 'queued',
      holdReason: undefined,
      flushAtMs: undefined,
      lastError: undefined,
    };
  });
  return changed ? { ...state, items } : state;
}

export function removeItem(state: QueuedComposerState, clientMsgId: string): QueuedComposerState {
  const items = state.items.filter((item) => item.clientMsgId !== clientMsgId);
  return items.length === state.items.length ? state : { ...state, items };
}

export function completeSendAttempt(
  state: QueuedComposerState,
  clientMsgId: string,
  accepted: boolean,
  ctx: ComposerSafetyContext,
  nowMs = Date.now(),
  error?: string,
): QueuedComposerState {
  const target = state.items.find((item) => item.clientMsgId === clientMsgId);
  if (!target) return state;

  if (accepted) {
    const items = state.items.map((item): QueuedComposerItem => (
      item.clientMsgId === clientMsgId
        ? {
          ...item,
          state: 'sent',
          sentAtMs: nowMs,
          flushAtMs: undefined,
          holdReason: undefined,
          lastError: undefined,
        }
        : item
    ));
    return {
      ...state,
      items,
      sentIds: appendSentId(state.sentIds, clientMsgId),
    };
  }

  const blocker = blockingHoldReason(ctx);
  const items = state.items.map((item): QueuedComposerItem => (
    item.clientMsgId === clientMsgId
      ? {
        ...item,
        state: 'held',
        holdReason: blocker ?? 'manual',
        flushAtMs: undefined,
        lastError: error ?? 'Send not accepted — held for retry.',
      }
      : item
  ));
  return { ...state, items };
}

/**
 * Returns the flushing item ready to deliver right now, or `null` if any
 * safety gate is active, the countdown has not elapsed, or its `clientMsgId`
 * was already sent.
 */
export function getReadyToSendItem(
  state: QueuedComposerState,
  ctx: ComposerSafetyContext,
  nowMs = Date.now(),
): QueuedComposerItem | null {
  if (blockingHoldReason(ctx) !== null) return null;
  for (const item of state.items) {
    if (
      item.state === 'flushing'
      && item.flushAtMs !== undefined
      && nowMs >= item.flushAtMs
      && !state.sentIds.includes(item.clientMsgId)
    ) {
      return item;
    }
  }
  return null;
}

export function queuedComposerReducer(
  state: QueuedComposerState,
  action: QueuedComposerAction,
): QueuedComposerState {
  switch (action.type) {
    case 'enqueue':
      return enqueueMessage(state, action.text, action.ctx, action.nowMs, action.clientMsgId);
    case 'syncSafety':
      return syncSafetyContext(state, action.ctx);
    case 'beginFlush':
      return beginFlush(state, action.ctx, action.nowMs, action.countdownMs);
    case 'hold':
      return holdItem(state, action.clientMsgId);
    case 'resume':
      return resumeItem(state, action.clientMsgId, action.ctx);
    case 'remove':
      return removeItem(state, action.clientMsgId);
    case 'completeSend':
      return completeSendAttempt(
        state,
        action.clientMsgId,
        action.accepted,
        action.ctx,
        action.nowMs,
        action.error,
      );
  }
}
