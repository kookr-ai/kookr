import { afterEach, describe, expect, test, vi } from 'vitest';
import { createTerminalWriter, createTerminalWriteScheduler } from './terminal-writer.js';
import { createTerminalStreamClient, type TerminalContinuity } from './terminal-stream-client.js';
import { TERMINAL_V2_PROTOCOL, TERMINAL_CLOSE } from '../shared/terminal-protocol.js';
import type { SocketLike } from './reconnecting-socket.js';

class Socket implements SocketLike {
  protocol = TERMINAL_V2_PROTOCOL;
  binaryType = 'arraybuffer';
  readyState = 1;
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  send = vi.fn();
  close = vi.fn();
}

function harness(continuity: TerminalContinuity = { cursor: null, hadView: false }, doc?: Document) {
  const tasks: Array<() => void> = [];
  const parses: Array<() => void> = [];
  const terminal = { reset: vi.fn(), write: vi.fn((_data: Uint8Array, callback: () => void) => parses.push(callback)) };
  const writer = createTerminalWriter({ terminal, scheduler: createTerminalWriteScheduler((task) => tasks.push(task)), onStall: vi.fn() });
  const sockets: Socket[] = [];
  const onState = vi.fn();
  const size = { cols: 80, rows: 24 };
  const client = createTerminalStreamClient({
    writer, continuity, document: doc, getSize: () => ({ cols: size.cols, rows: size.rows }),
    createSocket: () => { const socket = new Socket(); sockets.push(socket); return socket; },
    onState, getMetadata: () => ({}), onTelemetry: vi.fn(), requestFrame: (cb) => { cb(); return 1; },
    cancelFrame: vi.fn(),
  });
  client.start();
  const socket = sockets[0];
  const control = (frame: Record<string, unknown>, target = socket) => target.onmessage?.({ data: JSON.stringify({ generation: 'g', ...frame }) });
  const hello = (target = socket) => { target.onopen?.(); control({ type: 'hello', version: 2, creditBytes: 131072, frameBytes: 8192 }, target); };
  const begin = () => control({ type: 'seed-begin', transaction: 't', mode: 'replace' });
  const data = (text: string) => socket.onmessage?.({ data: new TextEncoder().encode(text).buffer });
  const end = (position: number) => control({ type: 'seed-end', transaction: 't',
    cursor: { epoch: 'e', position, geometryRevision: 1, cols: 80, rows: 24 }, approximate: false, historyAvailable: false });
  const turn = () => tasks.shift()?.();
  const parse = () => parses.shift()?.();
  const settle = () => { while (tasks.length || parses.length) { turn(); parse(); } };
  return { client, sockets, socket, control, hello, begin, data, end, turn, parse, settle, terminal, continuity, onState, writer, size };
}

describe('NFR-TERM-001: terminal streaming client', () => {
  afterEach(() => vi.useRealTimers());

  test('discloses uncertain input after disconnect without replaying it on retry', () => {
    const h = harness(); h.hello(); h.begin(); h.end(0); h.settle();
    expect(h.client.sendInput('run-command\r')).toBe(true);
    h.socket.onclose?.({ code: TERMINAL_CLOSE.lagged });
    expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({ inputDeliveryUncertain: true }));
    h.client.retry();
    expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({ inputDeliveryUncertain: true }));
    expect(h.sockets[1].send).not.toHaveBeenCalled();
    h.client.dismissInputWarning();
    expect(h.onState.mock.lastCall?.[0].inputDeliveryUncertain).not.toBe(true);
    h.client.stop(); h.writer.dispose();
  });

  test('reconciles the server PTY when geometry changed during seeding (resize dropped before ready)', () => {
    const h = harness();
    h.hello(); // attach carries the geometry at hello time (80x24)
    // A container resize during seeding grows xterm; resize() no-ops until ready,
    // and the fit scheduler will not re-emit it because xterm already matches.
    h.size.cols = 100; h.size.rows = 30;
    h.begin(); h.end(0); h.settle();
    const sent = h.socket.send.mock.calls.map(([frame]) => JSON.parse(frame));
    expect(sent).toContainEqual({ type: 'resize', generation: 'g', cols: 100, rows: 30 });
    // The attach itself still carried the pre-resize geometry.
    expect(sent.find((f) => f.type === 'attach')).toMatchObject({ cols: 80, rows: 24 });
    h.client.stop(); h.writer.dispose();
  });

  test('does not emit a redundant resize when geometry is unchanged through seeding', () => {
    const h = harness();
    h.hello(); h.begin(); h.end(0); h.settle();
    const resizes = h.socket.send.mock.calls.map(([frame]) => JSON.parse(frame)).filter((f) => f.type === 'resize');
    expect(resizes).toHaveLength(0);
    h.client.stop(); h.writer.dispose();
  });

  test('reconnects a display-only absolute seed as a new view instead of blocking on a missing cursor', () => {
    const h = harness();
    h.hello(); h.begin(); h.data('seed');
    h.control({ type: 'seed-end', transaction: 't', cursor: null, historyAvailable: false, approximate: true });
    h.settle();
    expect(h.client.isEstablished()).toBe(true);
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    h.socket.onclose?.({ code: TERMINAL_CLOSE.lagged });
    h.client.retry();
    expect(h.sockets).toHaveLength(2);
    h.hello(h.sockets[1]);
    const attach = h.sockets[1].send.mock.calls.map(([frame]) => JSON.parse(frame)).find((frame) => frame.type === 'attach');
    expect(attach).toMatchObject({ acceptGap: true });
    expect(attach.cursor).toBeUndefined();
    h.client.stop(); h.writer.dispose();
  });

  test('reopens a truncated ring as a new view even when older history is available', () => {
    const h = harness(); h.hello(); h.begin(); h.data('suffix');
    h.control({ type: 'seed-end', transaction: 't', cursor: null, historyAvailable: true, approximate: true });
    h.settle();
    expect(h.client.isEstablished()).toBe(true);
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'live', approximate: true, historyAvailable: true });
    h.control({ type: 'source', epoch: 'e', start: 106, end: 110, geometryRevision: 1, cols: 80, rows: 24 });
    h.data('live'); h.settle();
    expect(h.continuity.cursor).toBeNull();
    h.socket.onclose?.({ code: TERMINAL_CLOSE.lagged });
    h.client.retry();
    expect(h.sockets).toHaveLength(2);
    h.hello(h.sockets[1]);
    const attach = h.sockets[1].send.mock.calls.map(([frame]) => JSON.parse(frame)).find((frame) => frame.type === 'attach');
    expect(attach).toMatchObject({ acceptGap: true });
    expect(attach.cursor).toBeUndefined();
    h.client.stop(); h.writer.dispose();
  });

  test('keeps input disabled when reconstruction could not produce a usable screen', () => {
    const h = harness(); h.hello(); h.begin();
    h.control({ type: 'seed-end', transaction: 't', cursor: null, historyAvailable: false,
      approximate: true, screenUnavailable: true });
    h.settle();
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'unavailable', reason: 'current terminal screen unavailable' });
    expect(h.client.sendInput('unsafe')).toBe(false);
    h.client.stop(); h.writer.dispose();
  });

  test('waits for a valid hello before sending controls and never falls back to raw input', () => {
    const h = harness();
    h.socket.onopen?.();
    expect(h.socket.send).not.toHaveBeenCalled();
    expect(h.client.sendInput('x')).toBe(false);
    h.control({ type: 'attach_timing' });
    expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'incompatible' }));
    h.client.stop(); h.writer.dispose();
  });

  test('still attaches when the browser omits the subprotocol echo but hello is v2', () => {
    const h = harness();
    h.socket.protocol = '';
    h.hello();
    h.begin();
    h.end(0);
    h.settle();
    expect(h.client.isEstablished()).toBe(true);
    expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'live' }));
    h.client.stop(); h.writer.dispose();
  });

  test('allows a slow transport handshake before starting the hello deadline', () => {
    vi.useFakeTimers();
    const h = harness();
    h.socket.readyState = 0;
    vi.advanceTimersByTime(3000);
    expect(h.socket.close).not.toHaveBeenCalled();
    expect(h.sockets).toHaveLength(1);
    expect(h.client.sendInput('before open')).toBe(false);

    h.socket.readyState = 1;
    h.socket.onopen?.();
    vi.advanceTimersByTime(1999);
    h.control({ type: 'hello', version: 2, creditBytes: 131072, frameBytes: 8192 });
    h.begin(); h.data('ready'); h.end(5); h.settle();
    vi.advanceTimersByTime(10_000);
    expect(h.client.isEstablished()).toBe(true);
    expect(h.sockets).toHaveLength(1);
    expect(h.client.sendInput('after open')).toBe(true);
    h.client.stop(); h.writer.dispose();
  });

  test('bounds a transport that never opens and retries without replaying input', () => {
    vi.useFakeTimers();
    const h = harness();
    h.socket.readyState = 0;
    expect(h.client.sendInput('not queued')).toBe(false);
    vi.advanceTimersByTime(9999);
    expect(h.socket.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(h.socket.close).toHaveBeenCalledOnce();
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'unavailable', reason: 'terminal connection timed out' });
    vi.advanceTimersByTime(1000);
    expect(h.sockets).toHaveLength(2);
    const recovered = h.sockets[1];
    h.hello(recovered);
    h.control({ type: 'seed-begin', transaction: 't', mode: 'replace' }, recovered);
    h.control({ type: 'seed-end', transaction: 't', cursor: null,
      historyAvailable: false, approximate: true }, recovered);
    h.settle();
    expect(h.client.isEstablished()).toBe(true);
    expect(recovered.send.mock.calls.map(([frame]) => JSON.parse(frame)))
      .toEqual([expect.objectContaining({ type: 'attach' })]);
    h.client.stop(); h.writer.dispose();
    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(2);
  });

  test('a missing hello on a negotiated v2 socket is retryable, not a reload trap', () => {
    vi.useFakeTimers();
    const h = harness();
    h.socket.onopen?.();
    vi.advanceTimersByTime(2000);
    expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: 'unavailable', reason: 'terminal hello timed out',
    }));
    vi.advanceTimersByTime(1000);
    expect(h.sockets).toHaveLength(2);
    h.client.stop(); h.writer.dispose();
  });

  test('a foreign subprotocol on open is incompatible', () => {
    const h = harness();
    h.socket.protocol = 'kookr-terminal.v1';
    h.socket.onopen?.();
    expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: 'incompatible', reason: 'terminal protocol unavailable',
    }));
    h.client.stop(); h.writer.dispose();
  });

  test('a missing hello with an empty subprotocol echo is retryable like negotiated v2', () => {
    vi.useFakeTimers();
    const h = harness();
    h.socket.protocol = '';
    h.socket.onopen?.();
    vi.advanceTimersByTime(2000);
    expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: 'unavailable', reason: 'terminal hello timed out',
    }));
    h.client.stop(); h.writer.dispose();
  });

  test('accepts Uint8Array binary frames the way some WebSocket hosts deliver them', () => {
    const h = harness();
    h.hello(); h.begin();
    h.socket.onmessage?.({ data: new TextEncoder().encode('seed') });
    h.end(4); h.settle();
    expect(h.client.isEstablished()).toBe(true);
    expect(h.terminal.write).toHaveBeenCalled();
    h.client.stop(); h.writer.dispose();
  });

  test('keeps an absolute Grok seed interactive when live source frames follow a null cursor', () => {
    const h = harness();
    h.hello(); h.begin();
    h.data('seed');
    h.control({ type: 'seed-end', transaction: 't', cursor: null, historyAvailable: false, approximate: true });
    h.settle();
    expect(h.client.isEstablished()).toBe(true);
    h.control({ type: 'attach_timing', protocolVersion: 2, attachId: 'a', strategy: 'absolute-display-only',
      seedCacheHit: false, recoveryUsed: false, totalMs: 1, resizeWaitMs: 0, captureMs: 0, reconstructMs: 1,
      replayBytes: 4, earlySeedBytes: 0, historyAvailable: false, attachSeed: 'absolute' });
    h.control({ type: 'source', epoch: 'e', start: 8_626_682, end: 8_626_686, geometryRevision: 1, cols: 200, rows: 50 });
    h.data('live');
    h.settle();
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'live', approximate: true });
    expect(h.client.isEstablished()).toBe(true);
    h.client.stop(); h.writer.dispose();
  });

  test('a live frame without a source marker is a recoverable view gap, not a reload trap', () => {
    const h = harness();
    h.hello(); h.begin(); h.end(0); h.settle();
    h.data('orphan');
    expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: 'continuity-unavailable', reason: 'source position gap',
    }));
    h.client.stop(); h.writer.dispose();
  });

  test('ACKs parsed bytes, but keeps input gated until every seed chunk is parsed', () => {
    const h = harness();
    h.hello(); h.begin(); h.data('first'); h.data('last'); h.end(9);
    h.turn(); // ordered reset
    h.turn(); // first write
    expect(h.client.isEstablished()).toBe(false);
    expect(h.socket.send.mock.calls.some(([frame]) => JSON.parse(frame).type === 'ack')).toBe(false);
    h.parse(); h.turn();
    expect(h.client.isEstablished()).toBe(false);
    h.parse(); h.turn();
    expect(h.client.isEstablished()).toBe(true);
    expect(h.continuity.cursor?.position).toBe(9);
    expect(h.socket.send.mock.calls.map(([frame]) => JSON.parse(frame))).toContainEqual({ type: 'ack', generation: 'g', processed: 9 });
    expect(h.client.sendInput('{"type":"resize"}')).toBe(true);
    expect(JSON.parse(h.socket.send.mock.lastCall![0])).toEqual({ type: 'input', generation: 'g', text: '{"type":"resize"}' });
    h.client.stop(); h.writer.dispose();
  });

  test('explicit empty seed is ready without waiting for a visual write', () => {
    const h = harness();
    h.hello(); h.begin(); h.end(0); h.settle();
    expect(h.client.isEstablished()).toBe(true);
    expect(h.terminal.write).not.toHaveBeenCalled();
    h.client.stop(); h.writer.dispose();
  });

  test('retirement with an in-flight parse invalidates exact resume and ignores its callback', () => {
    const h = harness();
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    h.control({ type: 'source', epoch: 'e', start: 4, end: 8, geometryRevision: 1, cols: 80, rows: 24 });
    h.data('late'); h.turn();
    h.client.stop();
    h.parse();
    expect(h.continuity.cursor).toBeNull();
    expect(h.socket.send.mock.calls.map(([frame]) => JSON.parse(frame)).filter((frame) => frame.type === 'ack').at(-1)?.processed).toBe(4);
    h.writer.dispose();
  });

  test('resume keeps the retained parser and commits the cursor only at seed-end', () => {
    const h = harness({ cursor: { epoch: 'e', position: 4, geometryRevision: 1, cols: 80, rows: 24 }, hadView: true });
    h.hello();
    expect(JSON.parse(h.socket.send.mock.calls[0][0])).toMatchObject({ type: 'attach', cursor: { position: 4 } });
    h.control({ type: 'seed-begin', transaction: 't', mode: 'resume' });
    h.data('next'); h.end(8); h.settle();
    expect(h.terminal.reset).not.toHaveBeenCalled();
    expect(h.continuity.cursor?.position).toBe(8);
    h.client.stop(); h.writer.dispose();
  });

  describe('the notice of a snapshot seed survives a resume (issue #3564)', () => {
    const seedWithNotice = (h: ReturnType<typeof harness>, historyAvailable: boolean) => {
      h.hello(); h.begin(); h.data('screen');
      h.control({ type: 'seed-end', transaction: 't', cursor: { epoch: 'e', position: 6, geometryRevision: 1, cols: 80, rows: 24 },
        approximate: true, historyAvailable });
      h.settle();
    };
    /** The tab was hidden and shown again: a new socket resumes from the cursor and reports an exact, history-less seed. */
    const resume = (h: ReturnType<typeof harness>) => {
      h.socket.onclose?.({ code: 1006 });
      h.client.retry();
      const next = h.sockets.at(-1)!;
      h.hello(next);
      h.control({ type: 'seed-begin', transaction: 't', mode: 'resume' }, next);
      next.onmessage?.({ data: new TextEncoder().encode('more').buffer });
      h.control({ type: 'seed-end', transaction: 't', cursor: { epoch: 'e', position: 10, geometryRevision: 1, cols: 80, rows: 24 },
        approximate: false, historyAvailable: false }, next);
      h.settle();
    };

    test('keeps the approximate notice and the history action after the resume', () => {
      const h = harness();
      seedWithNotice(h, true);
      expect(h.continuity.cursor?.position).toBe(6); // a snapshot seed is resumable
      resume(h);
      expect(h.sockets).toHaveLength(2);
      expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'live', approximate: true, historyAvailable: true }));
      expect(h.continuity.cursor?.position).toBe(10);
      h.client.stop(); h.writer.dispose();
    });

    test('keeps them when the pane is remounted over the same retained view', () => {
      const first = harness();
      seedWithNotice(first, true);
      first.client.stop(); first.writer.dispose();
      const h = harness(first.continuity); // a new client, the same continuity (cursor and notice)
      h.hello();
      expect(JSON.parse(h.socket.send.mock.calls[0][0])).toMatchObject({ type: 'attach', cursor: { position: 6 } });
      h.control({ type: 'seed-begin', transaction: 't', mode: 'resume' });
      h.data('more');
      h.control({ type: 'seed-end', transaction: 't', cursor: { epoch: 'e', position: 10, geometryRevision: 1, cols: 80, rows: 24 },
        approximate: false, historyAvailable: false });
      h.settle();
      expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'live', approximate: true, historyAvailable: true }));
      h.client.stop(); h.writer.dispose();
    });

    test('states the notice of a replacing seed served on a resumed socket (a history load)', () => {
      const h = harness();
      seedWithNotice(h, true);
      resume(h);
      const next = h.sockets.at(-1)!;
      expect(h.client.requestHistory()).toBe(true);
      h.control({ type: 'seed-begin', transaction: 'u', mode: 'replace' }, next);
      h.control({ type: 'seed-end', transaction: 'u', cursor: { epoch: 'e', position: 10, geometryRevision: 1, cols: 80, rows: 24 },
        approximate: false, historyAvailable: false }, next);
      h.settle();
      const last = h.onState.mock.lastCall?.[0];
      expect(last).toMatchObject({ kind: 'live', approximate: false });
      expect(last.historyAvailable).toBeUndefined();
      h.client.stop(); h.writer.dispose();
    });

    test('does not bring back an action the server already refused', () => {
      const h = harness();
      seedWithNotice(h, true);
      h.control({ type: 'history-unavailable' });
      resume(h);
      const last = h.onState.mock.lastCall?.[0];
      expect(last).toMatchObject({ kind: 'live', approximate: true });
      expect(last.historyAvailable).toBeUndefined();
      h.client.stop(); h.writer.dispose();
    });
  });

  test('known lag stays recoverable and never automatically retries or claims the agent ended', () => {
    vi.useFakeTimers();
    const h = harness();
    h.hello(); h.begin(); h.end(0); h.settle();
    h.socket.onclose?.({ code: TERMINAL_CLOSE.lagged });
    vi.advanceTimersByTime(30_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'lagged' }));
    h.client.stop(); h.writer.dispose();
  });

  test('caps automatic reconnects across hello-only generations', () => {
    vi.useFakeTimers();
    const h = harness();
    for (let i = 0; i < 3; i++) {
      const socket = h.sockets.at(-1)!;
      h.hello(socket);
      socket.onclose?.({ code: 1006 });
      vi.advanceTimersByTime(1000 * (i + 1));
    }
    expect(h.sockets).toHaveLength(3);
    expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'unavailable' }));
    h.client.stop(); h.writer.dispose();
  });

  test.each([true, false])('tab switches do not consume the outage budget (exact cursor: %s)', (exact) => {
    vi.useFakeTimers();
    const doc = new EventTarget() as Document;
    const h = harness(undefined, doc);
    for (let i = 0; i < 5; i++) {
      const socket = h.sockets[i];
      expect(socket).toBeDefined();
      h.hello(socket);
      h.control({ type: 'seed-begin', transaction: 't', mode: i > 0 && exact ? 'resume' : 'replace' }, socket);
      h.control({ type: 'seed-end', transaction: 't', cursor: exact
        ? { epoch: 'e', position: 0, geometryRevision: 1, cols: 80, rows: 24 } : null,
      historyAvailable: true, approximate: !exact }, socket);
      h.settle();
      expect(h.client.sendInput('x')).toBe(true);
      Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(h.client.sendInput('hidden')).toBe(false);
      Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
      doc.dispatchEvent(new Event('visibilitychange'));
      // The replacement connection must never replay earlier input.
      expect(h.sockets[i + 1].send).not.toHaveBeenCalled();
    }
    h.client.stop(); h.writer.dispose();
  });

  test.each([false, true])('recovers after the retry window expires (suspended during cooldown: %s)', (suspendDuringCooldown) => {
    vi.useFakeTimers();
    const doc = new EventTarget() as Document;
    const h = harness(undefined, doc);
    for (let i = 0; i < 3; i++) {
      const socket = h.sockets.at(-1)!;
      h.hello(socket);
      socket.onclose?.({ code: 1006 });
      vi.advanceTimersByTime(1000 * (i + 1));
    }
    expect(h.sockets).toHaveLength(3);
    if (suspendDuringCooldown) {
      Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
      doc.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
      doc.dispatchEvent(new Event('visibilitychange'));
      expect(h.sockets).toHaveLength(3);
    }
    vi.advanceTimersByTime(24_000);
    expect(h.sockets).toHaveLength(4);
    const recovered = h.sockets[3];
    h.hello(recovered);
    h.control({ type: 'seed-begin', transaction: 't', mode: 'replace' }, recovered);
    h.control({ type: 'seed-end', transaction: 't', cursor: null, historyAvailable: true, approximate: true }, recovered);
    h.settle();
    expect(h.client.sendInput('after recovery')).toBe(true);
    h.client.stop(); h.writer.dispose();
    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(4);
  });

  describe('loading earlier output (#3564)', () => {
    const sent = (socket: Socket) => socket.send.mock.calls.map(([frame]) => JSON.parse(String(frame)));
    const partialSeed = () => {
      const h = harness(); h.hello(); h.begin(); h.data('snapshot');
      h.control({ type: 'seed-end', transaction: 't', cursor: null, historyAvailable: true, approximate: true });
      h.settle();
      return h;
    };

    test('sends one request-history and replaces the view with the full ring', () => {
      const h = partialSeed();
      expect(h.onState).toHaveBeenLastCalledWith({ kind: 'live', approximate: true, historyAvailable: true });
      expect(h.client.requestHistory()).toBe(true);
      expect(h.client.requestHistory()).toBe(false);
      expect(sent(h.socket).filter((frame) => frame.type === 'request-history')).toEqual([{ type: 'request-history', generation: 'g' }]);
      expect(h.onState).toHaveBeenLastCalledWith({ kind: 'live', approximate: true });

      // The server answers with a second replace seed on the same connection.
      // A full ring is larger than one credit window, so the client must ACK
      // its way through it while the attempt is already live.
      h.terminal.reset.mockClear();
      h.begin();
      const frame = 'x'.repeat(8192);
      for (let i = 0; i < 20; i++) { h.data(frame); h.settle(); }
      expect(h.terminal.reset).toHaveBeenCalledTimes(1);
      h.control({ type: 'seed-end', transaction: 't', cursor: null, historyAvailable: false, approximate: true });
      h.settle();
      const kinds = h.onState.mock.calls.map(([next]) => next.kind);
      expect(kinds).not.toContain('lagged');
      expect(kinds).not.toContain('incompatible');
      expect(h.onState).toHaveBeenLastCalledWith({ kind: 'live', approximate: true });
      expect(h.client.isEstablished()).toBe(true);
      expect(h.client.requestHistory()).toBe(false);
      h.client.stop(); h.writer.dispose();
    });

    test('a refused request drops the action', () => {
      const h = partialSeed();
      h.control({ type: 'history-unavailable' });
      expect(h.onState).toHaveBeenLastCalledWith({ kind: 'live', approximate: true });
      expect(h.client.requestHistory()).toBe(false);
      expect(sent(h.socket).some((frame) => frame.type === 'request-history')).toBe(false);
      h.client.stop(); h.writer.dispose();
    });

    test('is not offered when the seed already held the whole ring', () => {
      const h = harness(); h.hello(); h.begin(); h.data('whole ring'); h.end(10); h.settle();
      expect(h.onState).toHaveBeenLastCalledWith({ kind: 'live', approximate: false });
      expect(h.client.requestHistory()).toBe(false);
      expect(sent(h.socket).some((frame) => frame.type === 'request-history')).toBe(false);
      h.client.stop(); h.writer.dispose();
    });
  });

  test('a failed ACK send cannot recurse during retirement', () => {
    const h = harness();
    h.hello(); h.begin(); h.data('seed'); h.end(4);
    h.socket.send.mockImplementation(() => { throw new Error('closed'); });
    expect(() => h.settle()).not.toThrow();
    expect(h.onState).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'unavailable' }));
    h.client.stop(); h.writer.dispose();
  });

  test('a throwing attach send retries and does not arm an orphaned seed timer', () => {
    vi.useFakeTimers();
    const h = harness();
    h.socket.send.mockImplementationOnce(() => { throw new Error('send boom'); });
    h.hello();
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'unavailable', reason: 'send failed' });
    expect(h.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1000);
    expect(h.sockets).toHaveLength(2);
    const recovered = h.sockets[1];
    h.hello(recovered);
    h.control({ type: 'seed-begin', transaction: 't', mode: 'replace' }, recovered);
    h.control({ type: 'seed-end', transaction: 't', cursor: null, historyAvailable: false, approximate: true }, recovered);
    h.settle();
    vi.advanceTimersByTime(10_000);
    expect(h.client.isEstablished()).toBe(true);
    expect(h.sockets).toHaveLength(2);
    h.client.stop(); h.writer.dispose();
  });

  test('mid-replace-seed disconnect reopens a fresh view instead of wedging on continuity-unavailable', () => {
    vi.useFakeTimers();
    const h = harness();
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    expect(h.continuity.hadView).toBe(true);
    expect(h.continuity.resumeUnavailable).toBe(false);
    // Start a replacing seed (as requestHistory() triggers) and drop before seed-end.
    h.control({ type: 'seed-begin', transaction: 'replace-2', mode: 'replace' });
    h.socket.onclose?.({ code: 1006 });
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'unavailable' });
    vi.advanceTimersByTime(1000);
    expect(h.sockets).toHaveLength(2);
    const next = h.sockets[1];
    h.hello(next);
    const attach = next.send.mock.calls.map(([frame]) => JSON.parse(String(frame))).find((frame) => frame.type === 'attach');
    expect(attach).toMatchObject({ acceptGap: true });
    expect(attach.cursor).toBeUndefined();
    h.client.stop(); h.writer.dispose();
  });

  test('mid-resume-seed disconnect reports continuity-unavailable immediately without scheduling a doomed retry', () => {
    vi.useFakeTimers();
    const h = harness({ cursor: { epoch: 'e', position: 4, geometryRevision: 1, cols: 80, rows: 24 }, hadView: true });
    h.hello();
    h.control({ type: 'seed-begin', transaction: 'resume-1', mode: 'resume' });
    h.socket.onclose?.({ code: 1006 });
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBeFalsy();
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'continuity-unavailable', reason: 'parser continuity unavailable' });
    vi.advanceTimersByTime(10_000);
    expect(h.sockets).toHaveLength(1);
    h.client.stop(); h.writer.dispose();
  });

  test('live disconnect with an in-flight parse reports continuity-unavailable immediately without scheduling a doomed retry', () => {
    vi.useFakeTimers();
    const h = harness();
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    h.control({ type: 'source', epoch: 'e', start: 4, end: 8, geometryRevision: 1, cols: 80, rows: 24 });
    h.data('late');
    h.turn(); // leaves parse in flight
    h.socket.onclose?.({ code: 1006 });
    expect(h.continuity.cursor).toBeNull();
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'continuity-unavailable', reason: 'parser continuity unavailable' });
    vi.advanceTimersByTime(10_000);
    expect(h.sockets).toHaveLength(1);
    h.client.stop(); h.writer.dispose();
  });

  test('throwing send during a mid-resume-seed disconnect reports continuity-unavailable without a doomed retry', () => {
    vi.useFakeTimers();
    const h = harness({ cursor: { epoch: 'e', position: 4, geometryRevision: 1, cols: 80, rows: 24 }, hadView: true });
    h.hello();
    h.control({ type: 'seed-begin', transaction: 'resume-1', mode: 'resume' });
    h.data('more');
    h.socket.send.mockImplementation(() => { throw new Error('send boom'); });
    h.settle();
    expect(h.continuity.cursor).toBeNull();
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'continuity-unavailable', reason: 'parser continuity unavailable' });
    vi.advanceTimersByTime(10_000);
    expect(h.sockets).toHaveLength(1);
    h.client.stop(); h.writer.dispose();
  });

  test('does not re-enable exact resume after parsing mismatched-geometry bytes, and heals with a fresh view', () => {
    const doc = new EventTarget() as Document;
    const h = harness(undefined, doc);
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    // Client resizes while server still emits old-geometry bytes: parser diverges.
    h.size.cols = 101; h.size.rows = 46;
    h.control({ type: 'source', epoch: 'e', start: 4, end: 8, geometryRevision: 1, cols: 80, rows: 24 });
    h.data('old!'); h.settle();
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    // Subsequent output at 101x46 must NOT restore exact resume on a diverged parser.
    h.control({ type: 'source', epoch: 'e', start: 8, end: 12, geometryRevision: 2, cols: 101, rows: 46 });
    h.data('new!'); h.settle();
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    // Hiding and restoring opens a clean fresh view instead of resuming diverged state or wedging.
    Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.sockets).toHaveLength(2);
    h.hello(h.sockets[1]);
    const attach = h.sockets[1].send.mock.calls.map(([frame]) => JSON.parse(String(frame))).find((frame) => frame.type === 'attach');
    expect(attach).toMatchObject({ cols: 101, rows: 46, acceptGap: true });
    expect(attach.cursor).toBeUndefined();
    h.client.stop(); h.writer.dispose();
  });

  test('auto-retries with a fresh view on a 1006 disconnect during a resize debounce window', () => {
    vi.useFakeTimers();
    const h = harness();
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    h.size.cols = 101; h.size.rows = 46;
    h.control({ type: 'source', epoch: 'e', start: 4, end: 8, geometryRevision: 1, cols: 80, rows: 24 });
    h.data('old!'); h.settle();
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    h.socket.onclose?.({ code: 1006 });
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'unavailable' });
    vi.advanceTimersByTime(1000);
    expect(h.sockets).toHaveLength(2);
    h.hello(h.sockets[1]);
    const attach = h.sockets[1].send.mock.calls.map(([frame]) => JSON.parse(String(frame))).find((frame) => frame.type === 'attach');
    expect(attach).toMatchObject({ cols: 101, rows: 46, acceptGap: true });
    expect(attach.cursor).toBeUndefined();
    h.client.stop(); h.writer.dispose();
  });

  test('handles a resize during seeding without wedging and reconciles the server PTY', () => {
    const doc = new EventTarget() as Document;
    const h = harness(undefined, doc);
    h.hello();
    h.begin(); h.data('seed');
    h.size.cols = 100; h.size.rows = 30;
    h.end(4); h.settle();
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    expect(h.socket.send.mock.calls.map(([frame]) => JSON.parse(String(frame))))
      .toContainEqual({ type: 'resize', generation: 'g', cols: 100, rows: 30 });
    // Even after 100x30 live frames arrive, a seed serialized at 80x24 does not silently upgrade to an exact cursor.
    h.control({ type: 'source', epoch: 'e', start: 4, end: 8, geometryRevision: 2, cols: 100, rows: 30 });
    h.data('live'); h.settle();
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    // Switching away recovers cleanly with a fresh view at 100x30.
    Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.sockets).toHaveLength(2);
    h.hello(h.sockets[1]);
    const attach = h.sockets[1].send.mock.calls.map(([frame]) => JSON.parse(String(frame))).find((frame) => frame.type === 'attach');
    expect(attach).toMatchObject({ cols: 100, rows: 30, acceptGap: true });
    expect(attach.cursor).toBeUndefined();
    h.client.stop(); h.writer.dispose();
  });

  test('clears cursor instead of leaving it stale when size transiently reads 0x0 during parsed output', () => {
    const doc = new EventTarget() as Document;
    const h = harness(undefined, doc);
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    h.size.cols = 0; h.size.rows = 0;
    h.control({ type: 'source', epoch: 'e', start: 4, end: 8, geometryRevision: 1, cols: 80, rows: 24 });
    h.data('live'); h.settle();
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    // Once size returns, reconnect opens a fresh view instead of replaying [4, 8) twice.
    h.size.cols = 80; h.size.rows = 24;
    Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.sockets).toHaveLength(2);
    h.hello(h.sockets[1]);
    const attach = h.sockets[1].send.mock.calls.map(([frame]) => JSON.parse(String(frame))).find((frame) => frame.type === 'attach');
    expect(attach).toMatchObject({ cols: 80, rows: 24, acceptGap: true });
    expect(attach.cursor).toBeUndefined();
    h.client.stop(); h.writer.dispose();
  });

  test('keeps a valid cursor across reconnect if size transiently reads 0x0 before any frame parses', () => {
    const doc = new EventTarget() as Document;
    const h = harness(undefined, doc);
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    h.size.cols = 0; h.size.rows = 0;
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.sockets).toHaveLength(2);
    h.hello(h.sockets[1]);
    const attach = h.sockets[1].send.mock.calls.map(([frame]) => JSON.parse(String(frame))).find((frame) => frame.type === 'attach');
    expect(attach).toMatchObject({ cursor: { epoch: 'e', position: 4, geometryRevision: 1, cols: 80, rows: 24 } });
    expect(attach.acceptGap).toBeUndefined();
    h.client.stop(); h.writer.dispose();
  });

  test('clears cursor and allows a fresh view when source geometryRevision changes at the same dimensions', () => {
    const doc = new EventTarget() as Document;
    const h = harness(undefined, doc);
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    h.control({ type: 'source', epoch: 'e', start: 4, end: 8, geometryRevision: 2, cols: 80, rows: 24 });
    h.data('rev!'); h.settle();
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.sockets).toHaveLength(2);
    h.hello(h.sockets[1]);
    const attach = h.sockets[1].send.mock.calls.map(([frame]) => JSON.parse(String(frame))).find((frame) => frame.type === 'attach');
    expect(attach).toMatchObject({ cols: 80, rows: 24, acceptGap: true });
    expect(attach.cursor).toBeUndefined();
    h.client.stop(); h.writer.dispose();
  });

  test('does not wedge when disconnecting after a replace seed-end arrives before its barrier runs', () => {
    vi.useFakeTimers();
    const h = harness();
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    h.control({ type: 'seed-begin', transaction: 'replace-2', mode: 'replace' });
    h.control({ type: 'seed-end', transaction: 'replace-2', cursor: { epoch: 'e', position: 8, geometryRevision: 1, cols: 80, rows: 24 },
      approximate: false, historyAvailable: false });
    // Barrier has not executed yet, so attempt.ready is still false.
    h.socket.onclose?.({ code: 1006 });
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'unavailable' });
    vi.advanceTimersByTime(1000);
    expect(h.sockets).toHaveLength(2);
    h.hello(h.sockets[1]);
    const attach = h.sockets[1].send.mock.calls.map(([frame]) => JSON.parse(String(frame))).find((frame) => frame.type === 'attach');
    expect(attach).toMatchObject({ acceptGap: true });
    expect(attach.cursor).toBeUndefined();
    h.client.stop(); h.writer.dispose();
  });

  test('screenUnavailable seed-end clears stale seedNotice and stays non-resumable', () => {
    const h = harness();
    h.hello(); h.begin(); h.data('seed');
    h.control({ type: 'seed-end', transaction: 't', cursor: { epoch: 'e', position: 4, geometryRevision: 1, cols: 80, rows: 24 },
      approximate: true, historyAvailable: true });
    h.settle();
    expect(h.continuity.seedNotice).toEqual({ approximate: true, historyAvailable: true });
    h.control({ type: 'seed-begin', transaction: 't2', mode: 'replace' });
    h.control({ type: 'seed-end', transaction: 't2', cursor: { epoch: 'e', position: 8, geometryRevision: 1, cols: 80, rows: 24 },
      approximate: true, historyAvailable: true, screenUnavailable: true });
    h.settle();
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    expect(h.continuity.seedNotice).toBeUndefined();
    expect(h.client.isEstablished()).toBe(false);
    h.client.stop(); h.writer.dispose();
  });

  test.each([false, true])('continuity-unavailable latches the disclosed gap across 1006 and visibility toggles (prior resumeUnavailable=%s)', (priorResumeUnavailable) => {
    vi.useFakeTimers();
    const doc = new EventTarget() as Document;
    const h = harness(undefined, doc);
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    h.continuity.resumeUnavailable = priorResumeUnavailable;
    expect(h.continuity.cursor).not.toBeNull();
    h.control({ type: 'continuity-unavailable', reason: 'source-gap' });
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.hadView).toBe(true);
    expect(h.continuity.resumeUnavailable).toBe(false);
    h.socket.onclose?.({ code: 1006 });
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'continuity-unavailable', reason: 'parser continuity unavailable' });
    vi.advanceTimersByTime(10_000);
    expect(h.sockets).toHaveLength(1);
    Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.sockets).toHaveLength(1);
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'continuity-unavailable', reason: 'parser continuity unavailable' });
    h.client.stop(); h.writer.dispose();
  });

  test('ignores a stale seed-end barrier after cold-attach continuity-unavailable and blocks 1006/visibility bypass', () => {
    vi.useFakeTimers();
    const doc = new EventTarget() as Document;
    const h = harness(undefined, doc);
    h.hello(); h.begin(); h.data('seed');
    h.control({ type: 'seed-end', transaction: 't', cursor: { epoch: 'e', position: 4, geometryRevision: 1, cols: 80, rows: 24 },
      approximate: false, historyAvailable: true });
    h.control({ type: 'continuity-unavailable', reason: 'source-gap' });
    h.settle();
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.hadView).toBe(true);
    expect(h.continuity.resumeUnavailable).toBe(false);
    expect(h.continuity.seedNotice).toBeUndefined();
    expect(h.client.isEstablished()).toBe(false);
    h.socket.onclose?.({ code: 1006 });
    vi.advanceTimersByTime(10_000);
    expect(h.sockets).toHaveLength(1);
    Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.sockets).toHaveLength(1);
    h.client.stop(); h.writer.dispose();
  });

  test('client-detected continuity-unavailable and close 4410 clear resumeUnavailable so visibility toggle cannot bypass gap', () => {
    const doc = new EventTarget() as Document;
    const h = harness(undefined, doc);
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    // Simulate a prior replace seed-end whose barrier has not run yet, then a source gap.
    h.control({ type: 'seed-begin', transaction: 'replace-2', mode: 'replace' });
    h.control({ type: 'seed-end', transaction: 'replace-2', cursor: { epoch: 'e', position: 8, geometryRevision: 1, cols: 80, rows: 24 },
      approximate: false, historyAvailable: false });
    h.data('orphan-without-source');
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(false);
    expect(h.onState).toHaveBeenLastCalledWith({ kind: 'continuity-unavailable', reason: 'source position gap' });
    Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.sockets).toHaveLength(1);
    h.client.stop(); h.writer.dispose();

    const h2 = harness(undefined, new EventTarget() as Document);
    h2.hello(); h2.begin(); h2.data('seed'); h2.end(4); h2.settle();
    h2.continuity.resumeUnavailable = true;
    h2.socket.onclose?.({ code: TERMINAL_CLOSE.continuityLost });
    expect(h2.continuity.cursor).toBeNull();
    expect(h2.continuity.resumeUnavailable).toBe(false);
    expect(h2.onState).toHaveBeenLastCalledWith({ kind: 'continuity-unavailable' });
    h2.client.stop(); h2.writer.dispose();
  });

  test('reopens a fresh view without a doomed socket when geometry changed while hidden or idle', () => {
    const doc = new EventTarget() as Document;
    const h = harness(undefined, doc);
    h.hello(); h.begin(); h.data('seed'); h.end(4); h.settle();
    Object.defineProperty(doc, 'hidden', { value: true, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    h.size.cols = 101; h.size.rows = 46;
    Object.defineProperty(doc, 'hidden', { value: false, configurable: true });
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(h.sockets).toHaveLength(2);
    expect(h.sockets[1].close).not.toHaveBeenCalled();
    h.hello(h.sockets[1]);
    const attach = h.sockets[1].send.mock.calls.map(([frame]) => JSON.parse(String(frame))).find((frame) => frame.type === 'attach');
    expect(attach).toMatchObject({ cols: 101, rows: 46, acceptGap: true });
    expect(attach.cursor).toBeUndefined();
    h.client.stop(); h.writer.dispose();
  });

  test('does not fabricate a resume cursor on live source frames after a null-cursor seed', () => {
    const h = harness();
    h.hello(); h.begin(); h.data('seed');
    h.control({ type: 'seed-end', transaction: 't', cursor: null, approximate: true, historyAvailable: true });
    h.settle();
    h.control({ type: 'source', epoch: 'e', start: 4, end: 8, geometryRevision: 1, cols: 80, rows: 24 });
    h.data('live'); h.settle();
    expect(h.continuity.cursor).toBeNull();
    expect(h.continuity.resumeUnavailable).toBe(true);
    h.client.stop(); h.writer.dispose();
  });
});
