import {
  parseTerminalServerControl, TERMINAL_CLOSE, TERMINAL_CREDIT_BYTES, TERMINAL_FRAME_BYTES,
  TERMINAL_V2_PROTOCOL, type TerminalClientControl, type TerminalResumeCursor, type TerminalServerControl,
} from '../shared/terminal-protocol.js';
import type { TerminalSourceRange } from '../shared/terminal-stream.js';
import { createTerminalAttachMetrics } from './terminal-attach-metrics.js';
import type { createTerminalWriter, TerminalWriteSession } from './terminal-writer.js';

// Transport setup can include browser throttling, DNS, TLS, and proxy work.
// Give it ten seconds; the two-second protocol deadline starts after open.
const CONNECT_TIMEOUT_MS = 10_000;
const HELLO_TIMEOUT_MS = 2000;

export interface TerminalContinuity {
  cursor: TerminalResumeCursor | null;
  hadView: boolean;
  /**
   * Last seed could not certify a resume cursor (reconstructed screen or
   * truncated ring, even when older history is available). Reconnect as a new view
   * instead of blocking on "parser continuity unavailable".
   */
  resumeUnavailable?: boolean;
  /**
   * What the last full seed told the pane about older output. A resume brings
   * the retained view up to date and replaces nothing, so it repeats this: the
   * notice and the "Load earlier output" action survive hiding a tab. Kept
   * here, with the cursor, because the retained view outlives the client.
   */
  seedNotice?: { approximate: boolean; historyAvailable: boolean };
}
export interface TerminalStreamState {
  kind: 'negotiating' | 'seeding' | 'live' | 'suspended' | 'lagged' | 'incompatible'
    | 'access-denied' | 'ended' | 'unavailable' | 'continuity-unavailable';
  reason?: string;
  approximate?: boolean;
  /**
   * The seed left older ring output on the server (a screen snapshot or byte
   * tail). `requestHistory()` replaces the view with the full ring. Cleared
   * once requested, so one click sends one request.
   */
  historyAvailable?: boolean;
  inputDeliveryUncertain?: boolean;
}
export interface TerminalRetryBudget { attempts: number[]; }
/** Retained by the pane so replacing a connection does not dismiss uncertain input. */
export interface TerminalInputDeliveryState { uncertain: boolean; }
interface TerminalSocket extends Pick<WebSocket, 'readyState' | 'close' | 'onopen' | 'onmessage' | 'onclose' | 'onerror'> {
  readonly protocol: string;
  binaryType: string;
  send(data: string): void;
}
interface StreamClientOptions {
  writer: ReturnType<typeof createTerminalWriter>;
  continuity: TerminalContinuity;
  retryBudget?: TerminalRetryBudget;
  inputDelivery?: TerminalInputDeliveryState;
  createSocket(): TerminalSocket;
  getSize(): { cols: number; rows: number };
  onState(state: TerminalStreamState): void;
  onOutput?(bytes: Uint8Array): void;
  getMetadata(): Record<string, unknown>;
  onTelemetry(event: { type: 'terminal_switch_latency'; [key: string]: unknown }): void;
  requestFrame?: (callback: () => void) => number;
  cancelFrame?: (id: number) => void;
  document?: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>;
}
interface Attempt {
  startedAt: number;
  socket: TerminalSocket;
  writer: TerminalWriteSession;
  metrics: ReturnType<typeof createTerminalAttachMetrics>;
  metadata: Record<string, unknown>;
  generation: string | null;
  attachId: string;
  wireState: 'waiting' | 'seed' | 'live' | 'gap';
  transaction: string | null;
  source: TerminalSourceRange | null;
  expectedSource: { epoch: string; position: number } | null;
  requestedCursor: TerminalResumeCursor | null;
  /** The mode of the seed in progress: a resume repeats the last notice, a replacement states its own. */
  seedMode: 'resume' | 'replace' | null;
  /** Geometry sent in the attach, so a resize during seeding can be reconciled once ready. */
  attachedSize: { cols: number; rows: number } | null;
  /** Monotonic per-attempt seed fence so superseded seed-end barriers cannot clobber newer state. */
  seedSeq: number;
  ready: boolean;
  retiring: boolean;
  sentInput: boolean;
  processed: number;
  received: number;
  acknowledged: number;
  connectTimer: ReturnType<typeof setTimeout> | null;
  helloTimer: ReturnType<typeof setTimeout> | null;
  seedTimer: ReturnType<typeof setTimeout> | null;
  ackTimer: ReturnType<typeof setTimeout> | null;
  metricsTimer: ReturnType<typeof setTimeout> | null;
  healthySince: number | null;
  lastProgress: number | null;
}

/**
 * Browser `binaryType=arraybuffer` yields ArrayBuffer. Node `ws` and some
 * host wrappers yield Uint8Array/Buffer. Reject Blob/string here so the
 * ordered receive path stays synchronous.
 */
function asTerminalOutputBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

/** A connection owns credit; the retained xterm instance owns source continuity. */
export function createTerminalStreamClient(options: StreamClientOptions) {
  const budget = options.retryBudget ?? { attempts: [] };
  const doc = options.document ?? (typeof document === 'undefined' ? undefined : document);
  let active: Attempt | null = null;
  let stopped = true;
  let suspended = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let previousState = '';
  let currentState: TerminalStreamState | null = null;
  const inputDelivery = options.inputDelivery ?? { uncertain: false };

  function state(next: TerminalStreamState) {
    currentState = next;
    if (inputDelivery.uncertain) next = { ...next, inputDeliveryUncertain: true };
    const key = JSON.stringify(next);
    if (key === previousState) return;
    previousState = key;
    options.onState(next);
  }
  function withoutHistoryAction() {
    if (options.continuity.seedNotice) options.continuity.seedNotice = { ...options.continuity.seedNotice, historyAvailable: false };
    if (!currentState?.historyAvailable) return;
    const next = { ...currentState };
    delete next.historyAvailable;
    state(next);
  }
  function markContinuityLost() {
    options.continuity.cursor = null;
    options.continuity.hadView = true;
    options.continuity.resumeUnavailable = false;
    options.continuity.seedNotice = undefined;
  }
  function canAutoRetry(): boolean {
    return !options.continuity.hadView || !!options.continuity.cursor || !!options.continuity.resumeUnavailable;
  }
  function send(attempt: Attempt, control: TerminalClientControl): boolean {
    if (active !== attempt || attempt.socket.readyState !== 1) return false;
    if (control.type === 'input' || control.type === 'input-bytes' || control.type === 'paste') attempt.sentInput = true;
    try { attempt.socket.send(JSON.stringify(control)); return true; }
    catch {
      if (!attempt.retiring && active === attempt) {
        retire(attempt, 'disconnected');
        if (!stopped && !suspended && !canAutoRetry()) {
          markContinuityLost();
          state({ kind: 'continuity-unavailable', reason: 'parser continuity unavailable' });
        } else {
          state({ kind: 'unavailable', reason: 'send failed' });
          scheduleRetry();
        }
      }
      return false;
    }
  }
  function ack(attempt: Attempt) {
    if (attempt.ackTimer !== null) clearTimeout(attempt.ackTimer);
    attempt.ackTimer = null;
    if (active !== attempt || !attempt.generation || attempt.processed === attempt.acknowledged) return;
    if (send(attempt, { type: 'ack', generation: attempt.generation, processed: attempt.processed })) {
      attempt.acknowledged = attempt.processed;
    }
  }
  function retire(attempt: Attempt, reason: 'superseded' | 'disconnected') {
    if (active !== attempt || attempt.retiring) return;
    attempt.retiring = true;
    // Hiding a pane or tab is not a connection failure. Do not let ordinary
    // navigation exhaust the outage budget shared across controller instances.
    if (reason === 'superseded') {
      const index = budget.attempts.indexOf(attempt.startedAt);
      if (index !== -1) budget.attempts.splice(index, 1);
    }
    // Socket enqueueing is not an agent-delivery receipt. Keep the warning
    // through output reconnection until the user checks the agent and dismisses it.
    if (reason === 'disconnected' && attempt.sentInput) inputDelivery.uncertain = true;
    ack(attempt);
    active = null;
    // A callback already inside xterm can still mutate the old parser. Without
    // its completion boundary the saved cursor no longer describes that parser.
    if (options.writer.hasInFlight || attempt.wireState === 'seed'
      || (attempt.wireState === 'live' && !attempt.ready)) options.continuity.cursor = null;
    // A replace seed already discarded the retained view (even if its seed-end
    // barrier has not drained yet), so retrying as a fresh view recovers instead of wedging.
    if ((attempt.wireState === 'seed' || (attempt.wireState === 'live' && !attempt.ready))
      && attempt.seedMode === 'replace') options.continuity.resumeUnavailable = true;
    attempt.writer.retire();
    for (const timer of [attempt.connectTimer, attempt.helloTimer, attempt.seedTimer, attempt.ackTimer, attempt.metricsTimer]) {
      if (timer !== null) clearTimeout(timer);
    }
    attempt.metrics.dispose(reason);
    attempt.socket.onopen = null;
    attempt.socket.onmessage = null;
    attempt.socket.onclose = null;
    attempt.socket.onerror = null;
    try { attempt.socket.close(); } catch { /* Already disconnected. */ }
  }
  function fail(attempt: Attempt, kind: TerminalStreamState['kind'], reason: string) {
    if (active !== attempt) return;
    retire(attempt, 'disconnected');
    if (kind === 'continuity-unavailable') markContinuityLost();
    else if (kind !== 'unavailable') options.continuity.seedNotice = undefined;
    state({ kind, reason });
  }
  function scheduleRetry() {
    if (stopped || suspended) return;
    const now = performance.now();
    budget.attempts = budget.attempts.filter((time) => now - time < 30_000);
    const exhausted = budget.attempts.length >= 3;
    if (exhausted) state({ kind: 'unavailable', reason: 'automatic retry limit reached' });
    // Keep the rate limit, but wake when its oldest attempt expires. A server
    // outage must not leave a healthy page permanently disconnected.
    const delay = exhausted ? Math.max(1, 30_000 - (now - budget.attempts[0]))
      : 1000 * Math.max(1, budget.attempts.length);
    retryTimer = setTimeout(() => { retryTimer = null; connect(false); }, delay);
  }
  function close(attempt: Attempt, code?: number) {
    if (active !== attempt) return;
    retire(attempt, 'disconnected');
    const kind = code === TERMINAL_CLOSE.lagged ? 'lagged'
      : code === TERMINAL_CLOSE.incompatible ? 'incompatible'
        : code === TERMINAL_CLOSE.accessDenied ? 'access-denied'
          : code === TERMINAL_CLOSE.ended ? 'ended'
            : code === TERMINAL_CLOSE.continuityLost ? 'continuity-unavailable' : 'unavailable';
    if (kind === 'continuity-unavailable' || (kind === 'unavailable' && !stopped && !suspended && !canAutoRetry())) {
      markContinuityLost();
      state({ kind: 'continuity-unavailable', ...(kind === 'unavailable' ? { reason: 'parser continuity unavailable' } : {}) });
      return;
    }
    if (kind !== 'unavailable') options.continuity.seedNotice = undefined;
    state({ kind });
    if (kind === 'unavailable') scheduleRetry();
  }
  function parsed(attempt: Attempt, bytes: number, source: TerminalSourceRange | null) {
    if (active !== attempt) return;
    const firstParse = attempt.processed === 0;
    attempt.processed += bytes;
    attempt.metrics.parsed();
    if (firstParse) {
      attempt.metricsTimer = setTimeout(() => { attempt.metricsTimer = null; attempt.metrics.flush(); }, 80);
    }
    if (source && options.continuity.cursor) {
      const size = options.getSize();
      const current = options.continuity.cursor;
      if (size.cols > 0 && size.rows > 0
        && source.cols === size.cols && source.rows === size.rows
        && source.geometryRevision === current.geometryRevision) {
        options.continuity.cursor = {
          epoch: source.epoch, position: source.end,
          geometryRevision: source.geometryRevision, cols: source.cols, rows: source.rows,
        };
      } else {
        // Geometry diverged (a resize debounce window, a transient 0x0 size readout,
        // or a changed geometryRevision where an intermediate resize cannot be ruled
        // out). Do not keep a stale cursor or re-enable exact resume after parsing
        // bytes at a mismatched geometry; mark resumeUnavailable so the live stream
        // keeps running and the next reconnect heals cleanly with one fresh view.
        options.continuity.cursor = null;
        options.continuity.resumeUnavailable = true;
      }
    }
    if (attempt.processed - attempt.acknowledged >= 32 * 1024 || attempt.processed === attempt.received) ack(attempt);
    else if (attempt.ackTimer === null) attempt.ackTimer = setTimeout(() => ack(attempt), 8);
    const now = performance.now();
    if (attempt.ready) {
      if (attempt.lastProgress === null || now - attempt.lastProgress > 5000) attempt.healthySince = now;
      attempt.lastProgress = now;
      if (attempt.healthySince !== null && now - attempt.healthySince >= 30_000) budget.attempts = [];
    }
  }
  function receiveControl(attempt: Attempt, control: TerminalServerControl) {
    if (control.type === 'hello') {
      if (attempt.generation !== null) { fail(attempt, 'incompatible', 'duplicate hello'); return; }
      attempt.generation = control.generation;
      if (attempt.helloTimer !== null) clearTimeout(attempt.helloTimer);
      attempt.helloTimer = null;
      const size = attempt.requestedCursor ?? options.getSize();
      attempt.attachedSize = { cols: size.cols, rows: size.rows };
      if (!send(attempt, { type: 'attach', generation: control.generation, attachId: attempt.attachId,
        cols: size.cols, rows: size.rows, ...(attempt.requestedCursor ? { cursor: attempt.requestedCursor } : { acceptGap: true }) })) return;
      attempt.seedTimer = setTimeout(() => { close(attempt, TERMINAL_CLOSE.unavailable); }, 5000);
      return;
    }
    if (!attempt.generation || control.generation !== attempt.generation) {
      fail(attempt, 'incompatible', 'control without matching hello'); return;
    }
    switch (control.type) {
      case 'seed-begin': {
        if (attempt.wireState === 'seed' || attempt.source || (control.mode === 'resume' && !attempt.requestedCursor)) {
          fail(attempt, 'incompatible', 'invalid seed transition'); return;
        }
        if (attempt.seedTimer !== null) clearTimeout(attempt.seedTimer);
        attempt.seedTimer = null;
        attempt.wireState = 'seed';
        attempt.ready = false;
        attempt.seedSeq++;
        attempt.seedMode = control.mode;
        attempt.transaction = control.transaction;
        options.continuity.cursor = null;
        state({ kind: 'seeding' });
        if (control.mode === 'replace' && !attempt.writer.reset()) fail(attempt, 'lagged', 'parser queue full');
        break;
      }
      case 'seed-end': {
        if (attempt.wireState !== 'seed' || attempt.transaction !== control.transaction) {
          fail(attempt, 'incompatible', 'unmatched seed boundary'); return;
        }
        attempt.wireState = 'live';
        attempt.expectedSource = control.cursor;
        const expectedSeedSeq = attempt.seedSeq;
        if (!attempt.writer.barrier(() => {
          if (active !== attempt || attempt.seedSeq !== expectedSeedSeq) return;
          const size = options.getSize();
          const hasCursor = !control.screenUnavailable && control.cursor !== null;
          const matchesSize = control.cursor !== null && control.cursor.cols === size.cols && control.cursor.rows === size.rows;
          options.continuity.cursor = hasCursor && matchesSize ? control.cursor : null;
          options.continuity.hadView = true;
          options.continuity.resumeUnavailable = !hasCursor || !matchesSize;
          attempt.ready = !control.screenUnavailable;
          // A history load on a resumed socket is a replacing seed: only a resume repeats the notice.
          if (control.screenUnavailable) {
            options.continuity.seedNotice = undefined;
          } else if (!(attempt.seedMode === 'resume' && options.continuity.seedNotice)) {
            options.continuity.seedNotice = { approximate: control.approximate, historyAvailable: control.historyAvailable };
          }
          const notice = options.continuity.seedNotice ?? { approximate: control.approximate, historyAvailable: control.historyAvailable };
          state(control.screenUnavailable
            ? { kind: 'unavailable', reason: 'current terminal screen unavailable' }
            : { kind: 'live', approximate: notice.approximate, ...(notice.historyAvailable ? { historyAvailable: true } : {}) });
          // A resize during seeding was dropped (resize() no-ops until ready) and
          // the fit scheduler will not re-emit it because xterm already matches the
          // new geometry. Reconcile the server PTY to the live geometry now, or it
          // stays stuck at the stale attach size until the next geometry change.
          if (attempt.ready && attempt.generation && attempt.attachedSize
            && (size.cols !== attempt.attachedSize.cols || size.rows !== attempt.attachedSize.rows)
            && size.cols > 0 && size.rows > 0) {
            send(attempt, { type: 'resize', generation: attempt.generation, cols: size.cols, rows: size.rows });
            attempt.attachedSize = { cols: size.cols, rows: size.rows };
          }
          ack(attempt);
        })) fail(attempt, 'lagged', 'parser queue full');
        break;
      }
      case 'source': {
        if (attempt.wireState !== 'live' || attempt.source
          || (attempt.expectedSource && (control.epoch !== attempt.expectedSource.epoch || control.start !== attempt.expectedSource.position))) {
          fail(attempt, 'continuity-unavailable', 'source position gap'); return;
        }
        attempt.source = control;
        attempt.expectedSource = { epoch: control.epoch, position: control.end };
        break;
      }
      case 'continuity-unavailable':
        if (attempt.seedTimer !== null) clearTimeout(attempt.seedTimer);
        attempt.seedTimer = null;
        attempt.wireState = 'gap';
        attempt.ready = false;
        attempt.seedSeq++;
        // Record the disclosed gap (including on a cold attach) so a follow-up
        // 1006 close or visibility toggle cannot silently bypass it with acceptGap.
        markContinuityLost();
        state({ kind: 'continuity-unavailable', reason: control.reason });
        break;
      case 'history-unavailable':
        // The server refused (absolute-TUI ring, seeding, or nothing older):
        // drop the action so the notice stops offering it.
        withoutHistoryAction();
        break;
      case 'attach_timing':
        Object.assign(attempt.metadata, {
          serverStrategy: control.strategy, seedCacheHit: control.seedCacheHit,
          recoveryUsed: control.recoveryUsed, serverTotalMs: control.totalMs,
          serverResizeWaitMs: control.resizeWaitMs, serverCaptureMs: control.captureMs,
          serverReconstructMs: control.reconstructMs,
        });
        attempt.metrics.flush();
        break;
    }
  }
  function receive(attempt: Attempt, data: unknown) {
    if (active !== attempt) return;
    if (typeof data === 'string') {
      const control = parseTerminalServerControl(data);
      if (!control) { fail(attempt, 'incompatible', 'unsupported terminal control'); return; }
      receiveControl(attempt, control);
      return;
    }
    const bytes = asTerminalOutputBytes(data);
    if (!bytes || !attempt.generation || (attempt.wireState !== 'seed' && attempt.wireState !== 'live')) {
      fail(attempt, 'incompatible', 'output before negotiated seed'); return;
    }
    if (bytes.byteLength === 0) return;
    const source = attempt.source;
    attempt.source = null;
    if (bytes.byteLength > TERMINAL_FRAME_BYTES
      || bytes.byteLength > TERMINAL_CREDIT_BYTES - (attempt.received - attempt.acknowledged)) {
      fail(attempt, 'lagged', 'invalid terminal output frame'); return;
    }
    if (attempt.wireState === 'live' && (!source || source.end - source.start !== bytes.byteLength)) {
      fail(attempt, 'continuity-unavailable', 'source position gap'); return;
    }
    attempt.received += bytes.byteLength;
    attempt.metrics.received(bytes.byteLength);
    options.onOutput?.(bytes);
    if (!attempt.writer.write(bytes, (count) => parsed(attempt, count, source))) fail(attempt, 'lagged', 'parser queue full');
  }
  function connect(newView: boolean) {
    if (stopped || suspended || active) return;
    const size = options.getSize();
    const cursor = options.continuity.cursor;
    const geometryChanged = cursor !== null && size.cols > 0 && size.rows > 0
      && (cursor.cols !== size.cols || cursor.rows !== size.rows);
    const openNewView = newView || (!!options.continuity.resumeUnavailable && !cursor) || geometryChanged;
    if (!openNewView && options.continuity.hadView && !cursor) {
      options.continuity.seedNotice = undefined;
      state({ kind: 'continuity-unavailable', reason: 'parser continuity unavailable' }); return;
    }
    const now = performance.now();
    budget.attempts = budget.attempts.filter((time) => now - time < 30_000);
    if (budget.attempts.length >= 3) { scheduleRetry(); return; }
    budget.attempts.push(now);
    state({ kind: 'negotiating' });
    let socket: TerminalSocket;
    try { socket = options.createSocket(); } catch { state({ kind: 'unavailable' }); scheduleRetry(); return; }
    socket.binaryType = 'arraybuffer';
    const attachId = globalThis.crypto?.randomUUID?.() ?? `attach-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const metadata: Record<string, unknown> = {
      attachId, clientWarm: options.continuity.hadView, warmLabel: options.continuity.hadView ? 'warm' : 'cold',
    };
    const metrics = createTerminalAttachMetrics({ getMetadata: () => ({ ...options.getMetadata(), ...metadata }),
      emit: options.onTelemetry, requestFrame: options.requestFrame, cancelFrame: options.cancelFrame });
    const requestedCursor = !openNewView ? cursor : null;
    const attempt: Attempt = {
      startedAt: now,
      socket, writer: options.writer.begin(false), metrics, metadata, generation: null, attachId,
      wireState: 'waiting', transaction: null, source: null, expectedSource: null, requestedCursor, seedMode: null,
      attachedSize: null, seedSeq: 0, ready: false, retiring: false, sentInput: false, processed: 0, received: 0, acknowledged: 0,
      connectTimer: null, helloTimer: null, seedTimer: null, ackTimer: null, metricsTimer: null, healthySince: null, lastProgress: null,
    };
    active = attempt;
    attempt.connectTimer = setTimeout(() => {
      if (active !== attempt) return;
      fail(attempt, 'unavailable', 'terminal connection timed out');
      scheduleRetry();
    }, CONNECT_TIMEOUT_MS);
    socket.onopen = () => {
      if (active !== attempt) return;
      if (attempt.connectTimer !== null) clearTimeout(attempt.connectTimer);
      attempt.connectTimer = null;
      // Some browsers/proxies omit the subprotocol echo. Still wait for hello:
      // a v2 hello is the application proof. A foreign protocol is not.
      if (socket.protocol && socket.protocol !== TERMINAL_V2_PROTOCOL) {
        fail(attempt, 'incompatible', 'terminal protocol unavailable'); return;
      }
      metrics.opened();
      // Only an established socket can receive the protocol hello. Starting
      // this clock at construction repeatedly cancels healthy slow upgrades.
      attempt.helloTimer = setTimeout(() => {
        if (active !== attempt) return;
        fail(attempt, 'unavailable', 'terminal hello timed out');
        scheduleRetry();
      }, HELLO_TIMEOUT_MS);
    };
    socket.onmessage = (event) => receive(attempt, event.data);
    socket.onclose = (event) => close(attempt, event?.code);
    socket.onerror = () => close(attempt);
  }
  function suspend() {
    suspended = true;
    if (retryTimer !== null) clearTimeout(retryTimer);
    retryTimer = null;
    if (active) retire(active, 'superseded');
    state({ kind: 'suspended' });
  }
  function resume() {
    if (stopped || !suspended || doc?.hidden) return;
    suspended = false;
    connect(false);
  }
  const visibility = () => { if (doc?.hidden) suspend(); else resume(); };

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      doc?.addEventListener('visibilitychange', visibility);
      doc?.addEventListener('freeze', suspend);
      doc?.addEventListener('resume', resume);
      if (doc?.hidden) suspend(); else connect(false);
    },
    stop() {
      stopped = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      doc?.removeEventListener('visibilitychange', visibility);
      doc?.removeEventListener('freeze', suspend);
      doc?.removeEventListener('resume', resume);
      if (active) retire(active, 'superseded');
    },
    retry(newView = false) {
      if (retryTimer !== null) clearTimeout(retryTimer);
      retryTimer = null;
      if (active) retire(active, 'superseded');
      if (newView) options.continuity.cursor = null;
      budget.attempts = [];
      connect(newView);
    },
    isEstablished() { return active?.ready === true; },
    dismissInputWarning() {
      inputDelivery.uncertain = false;
      if (currentState) state(currentState);
    },
    sendInput(data: string | Uint8Array): boolean {
      if (!active?.ready || !active.generation) return false;
      if (typeof data === 'string') return send(active, { type: 'input', generation: active.generation, text: data });
      // Raw paste remains byte-exact without a control/input JSON collision.
      let binary = '';
      for (let offset = 0; offset < data.length; offset += 8192) binary += String.fromCharCode(...data.subarray(offset, offset + 8192));
      return send(active, { type: 'input-bytes', generation: active.generation, base64: btoa(binary) });
    },
    paste(text: string): boolean {
      return !!active?.ready && !!active.generation && send(active, { type: 'paste', generation: active.generation, text });
    },
    resize(cols: number, rows: number): boolean {
      return !!active?.ready && !!active.generation && send(active, { type: 'resize', generation: active.generation, cols, rows });
    },
    requestHistory(): boolean {
      if (!active?.ready || !active.generation || !currentState?.historyAvailable) return false;
      if (!send(active, { type: 'request-history', generation: active.generation })) return false;
      withoutHistoryAction();
      return true;
    },
  };
}

export type TerminalStreamClient = ReturnType<typeof createTerminalStreamClient>;
