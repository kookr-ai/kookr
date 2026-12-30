import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { Button } from '../ui/index.js';
import {
  DEFAULT_FLUSH_COUNTDOWN_MS,
  SLASH_MACROS,
  blockingHoldReason,
  createInitialQueuedComposerState,
  getReadyToSendItem,
  holdReasonLabel,
  queuedComposerReducer,
  type ComposerSafetyContext,
  type QueuedComposerItem,
  type SlashMacro,
} from './queued-composer-machine.js';

export { SLASH_MACROS, type SlashMacro } from './queued-composer-machine.js';

/**
 * Idempotent queued-send composer with a 3-second hold window, slash-command
 * insertion macros, and Up/Down prompt history cycling (I-05).
 *
 * `onSend(clientMsgId, text)` returns `true` when accepted / in-flight, or
 * `false` to hold the message cleanly for retry without dropping it.
 */

export interface QueuedComposerProps {
  /** Whether an agent permission prompt is currently blocking input. */
  permissionBlocked: boolean;
  /** Whether the agent is compacting conversation context. */
  compacting: boolean;
  /** Whether the dashboard WebSocket transport is connected. */
  connected: boolean;
  /** Deliver one message with its RFC 9562 UUIDv7 `clientMsgId`. */
  onSend: (clientMsgId: string, text: string) => boolean;
  /** Countdown window before an unheld queued message sends (default: 3000ms). */
  flushCountdownMs?: number;
  /** Optional initial prompt history entries (oldest -> newest). */
  initialHistory?: readonly string[];
  placeholder?: string;
  className?: string;
}

function isOnFirstLine(value: string, selectionStart: number): boolean {
  if (value.length === 0) return true;
  return !value.slice(0, Math.max(0, selectionStart)).includes('\n');
}

function safetyBannerText(ctx: ComposerSafetyContext): string | null {
  const blocker = blockingHoldReason(ctx);
  switch (blocker) {
    case 'permission': return 'Permission prompt active — queued instructions are held.';
    case 'compaction': return 'Waiting for compaction boundary — queued instructions are held.';
    case 'disconnected': return 'Disconnected — queued instructions are held until reconnect.';
    case null: return null;
  }
}

export function QueuedComposer({
  permissionBlocked,
  compacting,
  connected,
  onSend,
  flushCountdownMs = DEFAULT_FLUSH_COUNTDOWN_MS,
  initialHistory,
  placeholder = 'Queue next instruction…',
  className,
}: QueuedComposerProps) {
  const safetyCtx: ComposerSafetyContext = { permissionBlocked, compacting, connected };
  const [state, dispatch] = useReducer(
    queuedComposerReducer,
    initialHistory,
    createInitialQueuedComposerState,
  );
  const [draft, setDraft] = useState('');
  const [slashOpen, setSlashOpen] = useState(false);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const [stashedDraft, setStashedDraft] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const inFlightIdsRef = useRef(new Set<string>());
  const stateRef = useRef(state);
  const safetyRef = useRef(safetyCtx);
  const onSendRef = useRef(onSend);

  stateRef.current = state;
  safetyRef.current = safetyCtx;
  onSendRef.current = onSend;

  // Immediately pull queued/flushing items into `held` whenever a safety gate engages.
  useEffect(() => {
    dispatch({ type: 'syncSafety', ctx: { permissionBlocked, compacting, connected } });
  }, [permissionBlocked, compacting, connected]);

  const hasActiveQueue = state.items.some((item) => item.state === 'queued' || item.state === 'flushing');

  useEffect(() => {
    if (!hasActiveQueue) return;

    const tick = (): void => {
      const currentNow = Date.now();
      setNowMs(currentNow);
      const ctx = safetyRef.current;
      const latest = stateRef.current;

      if (blockingHoldReason(ctx) !== null) {
        dispatch({ type: 'syncSafety', ctx });
        return;
      }

      const ready = getReadyToSendItem(latest, ctx, currentNow);
      if (ready && !inFlightIdsRef.current.has(ready.clientMsgId)) {
        inFlightIdsRef.current.add(ready.clientMsgId);
        let accepted = false;
        let error: string | undefined;
        try {
          accepted = onSendRef.current(ready.clientMsgId, ready.text) === true;
        } catch (err) {
          accepted = false;
          error = err instanceof Error ? err.message : String(err);
        }
        const action = {
          type: 'completeSend' as const,
          clientMsgId: ready.clientMsgId,
          accepted,
          ctx: safetyRef.current,
          nowMs: currentNow,
          ...(error ? { error } : {}),
        };
        // Mirror synchronously into stateRef so consecutive fake/batched ticks
        // within one React act() flush cannot dispatch onSend twice for the same ID.
        stateRef.current = queuedComposerReducer(stateRef.current, action);
        if (!accepted) {
          inFlightIdsRef.current.delete(ready.clientMsgId);
        }
        dispatch(action);
        return;
      }

      const hasFlushing = latest.items.some((item) => item.state === 'flushing');
      const hasQueued = latest.items.some((item) => item.state === 'queued');
      if (!hasFlushing && hasQueued) {
        const action = {
          type: 'beginFlush' as const,
          ctx,
          nowMs: currentNow,
          countdownMs: flushCountdownMs,
        };
        stateRef.current = queuedComposerReducer(stateRef.current, action);
        dispatch(action);
      }
    };

    tick();
    const timer = window.setInterval(tick, 200);
    return () => window.clearInterval(timer);
  }, [hasActiveQueue, permissionBlocked, compacting, connected, flushCountdownMs]);

  const submitDraft = useCallback((): void => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    const currentNow = Date.now();
    setNowMs(currentNow);
    dispatch({ type: 'enqueue', text: trimmed, ctx: safetyRef.current, nowMs: currentNow });
    setDraft('');
    setHistoryIndex(null);
    setStashedDraft('');
    setSlashOpen(false);
  }, [draft]);

  const applyMacro = useCallback((macro: SlashMacro): void => {
    setDraft(macro.insertText);
    setSlashOpen(false);
    setHistoryIndex(null);
    textareaRef.current?.focus();
  }, []);

  const handleEditQueued = useCallback((item: QueuedComposerItem): void => {
    dispatch({ type: 'remove', clientMsgId: item.clientMsgId });
    setDraft(item.text);
    setHistoryIndex(null);
    setSlashOpen(false);
    textareaRef.current?.focus();
  }, []);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Escape' && slashOpen) {
      event.preventDefault();
      setSlashOpen(false);
      return;
    }

    if (event.key === 'Enter' && !event.shiftKey && !slashOpen) {
      event.preventDefault();
      submitDraft();
      return;
    }

    const target = event.currentTarget;
    if (event.key === 'ArrowUp' && isOnFirstLine(draft, target.selectionStart ?? 0)) {
      if (state.history.length === 0) return;
      event.preventDefault();
      if (historyIndex === null) {
        setStashedDraft(draft);
        const nextIdx = state.history.length - 1;
        setHistoryIndex(nextIdx);
        setDraft(state.history[nextIdx]!);
      } else if (historyIndex > 0) {
        const nextIdx = historyIndex - 1;
        setHistoryIndex(nextIdx);
        setDraft(state.history[nextIdx]!);
      }
      return;
    }

    if (event.key === 'ArrowDown' && historyIndex !== null && isOnFirstLine(draft, target.selectionStart ?? 0)) {
      event.preventDefault();
      if (historyIndex < state.history.length - 1) {
        const nextIdx = historyIndex + 1;
        setHistoryIndex(nextIdx);
        setDraft(state.history[nextIdx]!);
      } else {
        setHistoryIndex(null);
        setDraft(stashedDraft);
      }
    }
  };

  const blocker = blockingHoldReason(safetyCtx);
  const banner = safetyBannerText(safetyCtx);
  const flushingItem = state.items.find((item) => item.state === 'flushing');
  const heldItems = state.items.filter((item) => item.state === 'held');
  const queuedItems = state.items.filter((item) => item.state === 'queued');
  const lastSent = [...state.items].reverse().find((item) => item.state === 'sent');

  const stageActive = {
    queued: queuedItems.length > 0,
    held: heldItems.length > 0 || blocker !== null,
    flushing: Boolean(flushingItem),
    sent: Boolean(lastSent) && !flushingItem && heldItems.length === 0 && queuedItems.length === 0,
  };

  const flushSecondsLeft = flushingItem?.flushAtMs !== undefined
    ? Math.max(0, Math.ceil((flushingItem.flushAtMs - nowMs) / 1000))
    : Math.ceil(flushCountdownMs / 1000);

  return (
    <section
      className={['queued-composer', className].filter(Boolean).join(' ')}
      aria-label="Queued instruction composer"
      data-testid="queued-composer"
    >
      <div className="queued-composer__machine" aria-label="Safe queued-send state machine">
        <span className={['qc-state', stageActive.queued ? 'qc-state--queued' : ''].filter(Boolean).join(' ')}>
          queued
        </span>
        <span className="qc-arrow" aria-hidden="true">→</span>
        <span className={['qc-state', stageActive.held ? 'qc-state--held' : ''].filter(Boolean).join(' ')}>
          {blocker ? holdReasonLabel(blocker) : 'held'}
        </span>
        <span className="qc-arrow" aria-hidden="true">|</span>
        <span className={['qc-state', 'tnum', stageActive.flushing ? 'qc-state--flushing' : ''].filter(Boolean).join(' ')}>
          {flushingItem ? `flushing ${flushSecondsLeft}s` : `flushing ${Math.ceil(flushCountdownMs / 1000)}s`}
        </span>
        <span className="qc-arrow" aria-hidden="true">→</span>
        <span className={['qc-state', stageActive.sent ? 'qc-state--sent' : ''].filter(Boolean).join(' ')}>
          sent
        </span>
      </div>

      {banner && (
        <div className="queued-composer__banner" role="status" data-testid="queued-composer-safety-banner">
          {banner}
        </div>
      )}

      {flushingItem && (
        <div className="queued-composer__row queued-composer__row--flushing" data-testid="queued-composer-flushing">
          <span className="qc-badge qc-badge--flushing tnum">Flushing {flushSecondsLeft}s</span>
          <span className="queued-composer__row-text" title={flushingItem.text}>
            {flushingItem.text}
          </span>
          <div className="queued-composer__row-actions">
            <Button
              variant="secondary"
              size="sm"
              data-testid="queued-composer-hold"
              onClick={() => dispatch({ type: 'hold', clientMsgId: flushingItem.clientMsgId })}
            >
              Hold
            </Button>
            <Button
              variant="ghost"
              size="sm"
              data-testid="queued-composer-edit"
              onClick={() => handleEditQueued(flushingItem)}
            >
              Edit
            </Button>
          </div>
        </div>
      )}

      {heldItems.map((item) => (
        <div
          key={item.clientMsgId}
          className="queued-composer__row queued-composer__row--held"
          data-testid={`queued-composer-item-${item.clientMsgId}`}
        >
          <span className="qc-badge qc-badge--held">
            {holdReasonLabel(item.holdReason ?? 'manual')}
          </span>
          <span className="queued-composer__row-text" title={item.lastError ?? item.text}>
            {item.text}
          </span>
          <div className="queued-composer__row-actions">
            <Button
              variant="secondary"
              size="sm"
              disabled={blocker !== null}
              onClick={() => dispatch({ type: 'resume', clientMsgId: item.clientMsgId, ctx: safetyRef.current })}
            >
              Resume
            </Button>
            <Button variant="ghost" size="sm" onClick={() => handleEditQueued(item)}>
              Edit
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => dispatch({ type: 'remove', clientMsgId: item.clientMsgId })}
            >
              Drop
            </Button>
          </div>
        </div>
      ))}

      {queuedItems.map((item) => (
        <div
          key={item.clientMsgId}
          className="queued-composer__row"
          data-testid={`queued-composer-item-${item.clientMsgId}`}
        >
          <span className="qc-badge qc-badge--queued">queued</span>
          <span className="queued-composer__row-text" title={item.text}>
            {item.text}
          </span>
          <div className="queued-composer__row-actions">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => dispatch({ type: 'hold', clientMsgId: item.clientMsgId })}
            >
              Hold
            </Button>
            <Button variant="ghost" size="sm" onClick={() => handleEditQueued(item)}>
              Edit
            </Button>
          </div>
        </div>
      ))}

      {lastSent && !flushingItem && heldItems.length === 0 && queuedItems.length === 0 && (
        <div className="queued-composer__sent-note tnum" data-testid="queued-composer-last-sent">
          Sent · idempotency {lastSent.clientMsgId.slice(-8)}
        </div>
      )}

      <div className="queued-composer__input-shell">
        {slashOpen && (
          <div className="queued-composer__slash-popover" role="listbox" aria-label="Slash macros" data-testid="queued-composer-slash-popover">
            {SLASH_MACROS.map((macro) => (
              <button
                key={macro.command}
                type="button"
                role="option"
                aria-selected={false}
                className="queued-composer__slash-option"
                data-testid={`slash-macro-${macro.command.slice(1)}`}
                onClick={() => applyMacro(macro)}
              >
                <span className="queued-composer__slash-cmd">{macro.command}</span>
                <span className="queued-composer__slash-desc">{macro.description}</span>
              </button>
            ))}
          </div>
        )}

        <div className="queued-composer__bar">
          <textarea
            ref={textareaRef}
            className="queued-composer__textarea"
            rows={1}
            value={draft}
            placeholder={placeholder}
            aria-label="Queue next instruction"
            data-testid="queued-composer-input"
            onChange={(event) => {
              const nextValue = event.target.value;
              setDraft(nextValue);
              setHistoryIndex(null);
              if (nextValue === '/') setSlashOpen(true);
              else if (!nextValue.startsWith('/')) setSlashOpen(false);
            }}
            onKeyDown={handleKeyDown}
          />
          <Button
            variant="ghost"
            size="icon"
            aria-label="Insert slash macro"
            aria-expanded={slashOpen}
            data-testid="queued-composer-slash-toggle"
            onClick={() => setSlashOpen((open) => !open)}
          >
            /
          </Button>
          <Button
            variant="primary"
            disabled={draft.trim().length === 0}
            data-testid="queued-composer-submit"
            onClick={submitDraft}
          >
            Queue
          </Button>
        </div>
      </div>
    </section>
  );
}
