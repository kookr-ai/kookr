import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { WebSocket } from 'ws';
import {
  type SessionId,
  type TerminalBackend,
  SessionAttachFailedError,
  SessionGoneError,
} from '../adapters/terminal-backend.js';
import {
  asTerminalInputWriterPort,
  type TerminalInputWriterPort,
} from '../core/ports/terminal-input-writer-port.js';
import type { TerminalSessionDataSource } from '../core/ports/terminal-session-stream-port.js';
import type { TerminalSourceRange, TerminalStreamSnapshot } from '../shared/terminal-stream.js';
import { ABSOLUTE_TUI_COLS } from '../shared/absolute-tui-geometry.js';
import { TERMINAL_CLOSE, TERMINAL_V2_PROTOCOL } from '../shared/terminal-protocol.js';
import { TerminalProtocolConnection, type TerminalAttachRequest } from './terminal-protocol-connection.js';
import { isAbsolutePositionTuiRing } from './absolute-position-tui-ring.js';
import { extractLastSubstantialAbsoluteFrame } from './absolute-position-tui-frame.js';
import {
  reconstructAbsoluteTuiScreen,
  reconstructAbsoluteTuiScreenResult,
  type AbsoluteTuiScreenResult,
} from './absolute-position-tui-screen.js';
import { getHotPathSampler } from '../core/hot-path-sampler.js';
import {
  getTerminalSeedFrameCache,
  seedFramesEqual,
  type TerminalSeedFrameCache,
  type TerminalSeedKind,
} from './terminal-seed-frame-cache.js';
import {
  cutStreamingAttachSeed,
  DEFAULT_STREAMING_ATTACH_VIEWPORT_BYTES,
} from './streaming-attach-seed.js';
import type { snapshotStreamingAttachSeed, StreamingAttachSnapshotResult } from './streaming-attach-snapshot.js';
import { snapshotStreamingAttachSeedIsolated } from './terminal-snapshot-worker.js';
import { getInstalledLiveScreenModels, type LiveScreenSeedResult, type LiveScreenSeedSource } from './terminal-live-screen-models.js';
import { operatorDraftRegistry } from './operator-draft-registry.js';
import type { OperatorDraftInput } from '../shared/operator-draft.js';

/**
 * Server → browser text control frame for attach join keys (RFC Phase 0.0).
 * Binary frames remain raw PTY output; clients must ignore JSON with this type.
 */
export const ATTACH_TIMING_CONTROL_TYPE = 'attach_timing' as const;

/**
 * Browser → server control frame: load full streaming scrollback after a
 * viewport-first attach (RFC Phase 1 / C4). Unknown to older servers — clients
 * must only send this when `historyAvailable` was true on attach_timing.
 */
export const REQUEST_HISTORY_CONTROL_TYPE = 'request-history' as const;

/**
 * Server → browser control frame preceding a full-history binary payload.
 * Older clients ignore unknown JSON text frames when they only parse
 * `attach_timing`; new clients should clear the terminal before applying the
 * following binary frame.
 */
export const HISTORY_CONTROL_TYPE = 'history' as const;

/** Bump when attach wire semantics change in a non-ignorable way. */
export const TERMINAL_ATTACH_PROTOCOL_VERSION = 1 as const;

export interface AttachTimingControlFrame {
  type: typeof ATTACH_TIMING_CONTROL_TYPE;
  attachId: string;
  strategy: string;
  seedCacheHit: boolean;
  recoveryUsed: boolean;
  totalMs: number;
  resizeWaitMs: number;
  captureMs: number;
  reconstructMs: number;
  replayBytes: number;
  earlySeedBytes: number;
  /**
   * Protocol version for partial-deploy safety. Clients that do not understand
   * extra fields ignore them; those that do gate `request-history` on
   * `historyAvailable` + this version.
   */
  protocolVersion: 1 | 2;
  generation?: string;
  /** True when more ring bytes exist than the attach seed (streaming only). */
  historyAvailable: boolean;
  /** How the default attach seed was chosen. */
  attachSeed: 'viewport' | 'full' | 'absolute' | 'empty';
}

export interface HistoryControlFrame {
  type: typeof HISTORY_CONTROL_TYPE;
  attachId: string;
  status: 'ok' | 'empty' | 'unavailable';
  byteLength: number;
  mode: 'full';
}

/**
 * Per-session single-flight for inputful absolute-TUI recovery (Ctrl+L /
 * secondary attach / reconnect). Concurrent owner attaches join the in-flight
 * promise; viewers never enter this path (issue #1933 / RFC Phase 0.5).
 */
const absoluteTuiRecoveryInFlight = new Map<SessionId, Promise<Uint8Array | null>>();

/** Observability counters for absolute-TUI recovery (#1933). */
export interface AbsoluteTuiRecoveryStats {
  started: number;
  joined: number;
  snapshotUsedNoCtrlL: number;
  ctrlLInjected: number;
  inFlightSessions: number;
}

const absoluteTuiRecoveryStats: AbsoluteTuiRecoveryStats = {
  started: 0,
  joined: 0,
  snapshotUsedNoCtrlL: 0,
  ctrlLInjected: 0,
  inFlightSessions: 0,
};

export function getAbsoluteTuiRecoveryStats(): AbsoluteTuiRecoveryStats {
  return {
    ...absoluteTuiRecoveryStats,
    inFlightSessions: absoluteTuiRecoveryInFlight.size,
  };
}

/** Test helper: clear recovery single-flight map and counters. */
export function resetAbsoluteTuiRecoveryForTests(): void {
  absoluteTuiRecoveryInFlight.clear();
  absoluteTuiRecoveryStats.started = 0;
  absoluteTuiRecoveryStats.joined = 0;
  absoluteTuiRecoveryStats.snapshotUsedNoCtrlL = 0;
  absoluteTuiRecoveryStats.ctrlLInjected = 0;
  absoluteTuiRecoveryStats.inFlightSessions = 0;
}

/**
 * SessionBridge — per-WS-client view over the backend's byte stream.
 *
 * V8 (rfc-v8-tmux-removal.md) makes the bridge a fan-out view, not an
 * independent owner of the attach:
 *   - on WS open, optionally replay the backend's ring buffer via
 *     `captureBytes` before wiring live updates — unless the ring looks like
 *     a dense absolute-position TUI (Grok Build), in which case we skip the
 *     smashy history and seed one clean frame by reconstructing the VT cell
 *     buffer from the ring (fallback: last sync frame / multi-attach / WINCH);
 *   - subscribe to live bytes via `backend.onData`;
 *   - forward inbound WS frames through the input-writer port and resize via the backend;
 *   - on WS close, unsubscribe.
 *
 * The ring buffer moved to the backend (one owner per session), so every
 * consumer — stuck detection, diagnostics, WS clients — sees the same bytes
 * without a second buffer. Per-WS-client bookkeeping (the unsubscribe
 * function, Enter-detection callbacks) stays here.
 *
 * WebSocket protocol (wire-compatible with the v7 TerminalBridge):
 *   Browser → Server: binary frames (preferred) OR raw text (fallback) OR
 *                     JSON text control frames:
 *                       `{"type":"resize","cols":N,"rows":M,"attachId"?:string}`
 *                       `{"type":"paste","text":"..."}`  (see kookr #356)
 *                       `{"type":"request-history"}`  (streaming full scrollback; #1934)
 *   Server → Browser: binary frames carrying raw child PTY output, plus a
 *                     JSON text `attach_timing` control frame after attach
 *                     settles (join key for client telemetry), and optional
 *                     `history` control + binary on request-history.
 *
 * Streaming attach (Claude/Codex-style scrollback) is viewport-first: a ring
 * within the viewport budget is sent whole. On the v2 protocol a larger ring is
 * replayed through a terminal emulator and its current screen is sent (see
 * `snapshotStreamingAttachSeed`, issue #3564), because the last N KB of a
 * differentially rendered stream do not rebuild the screen. The byte-tail cut
 * (`cutStreamingAttachSeed`) remains the fallback there and the only seed on
 * the legacy v1 path. Absolute-position TUIs keep reconstruct/seed and never
 * full-ring smash. Rollback: env `KOOKR_TERMINAL_ATTACH_FULL_RING=1` or option
 * `forceFullRingAttach`.
 */

/**
 * Bracketed-paste markers (xterm DECSET 2004). Wrapping pasted text in these
 * lets an agent TUI distinguish a paste from typed input, so newlines inside
 * the paste are buffered as literal characters instead of submitting a prompt
 * each. Exported for the paste-path tests.
 */
export const BRACKETED_PASTE_START = '\x1b[200~';
export const BRACKETED_PASTE_END = '\x1b[201~';

const DEFAULT_OUTPUT_BATCH_MS = 5;
const DEFAULT_BACKPRESSURE_RETRY_MS = 25;
const DEFAULT_BACKPRESSURE_SOFT_BYTES = 1 * 1024 * 1024;
const DEFAULT_VIEWER_BACKPRESSURE_HARD_BYTES = 16 * 1024 * 1024;
const DEFAULT_OWNER_BACKPRESSURE_HARD_BYTES = 64 * 1024 * 1024;
/**
 * Wait for the browser's first FitAddon resize before replaying the ring.
 * Kept short: TerminalPanel sends resize in onOpen, and a warm absolute-TUI
 * seed can paint before size arrives. Override via env if needed.
 */
const DEFAULT_INITIAL_RESIZE_WAIT_MS = 50;
/** Coalesce FitAddon/layout thrash so multi-tab owners do not WINCH-storm the agent. */
const DEFAULT_RESIZE_DEBOUNCE_MS = 80;
/** Pause between cols-1 and cols when forcing a live TUI repaint. */
const DEFAULT_LIVE_REDRAW_NUDGE_MS = 40;
const ON_DATA_SUBSCRIBE_RETRY_DELAYS_MS = [16, 32, 64] as const;

export type RingReplayPolicy = 'auto' | 'full' | 'skip-live-redraw';

type AttachStrategy =
  | 'seed-cache'
  | 'absolute-reconstruct'
  | 'absolute-frame'
  | 'absolute-snapshot'
  | 'viewport-ring'
  | 'viewport-snapshot'
  | 'live-screen'
  | 'full-ring'
  | 'empty';

type AttachSeedKind = AttachTimingControlFrame['attachSeed'];

function envFlagEnabled(name: string): boolean {
  const value = process.env[name];
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

interface PreReplayChunk {
  bytes: Buffer;
  countsAsLive: boolean;
  countsAsReplay: boolean;
}

interface TerminalSize {
  cols: number;
  rows: number;
}

function readPositiveIntegerEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return fallback;
  return parsed;
}

/** Like {@link readPositiveIntegerEnv} but accepts 0 (used to disable waits in tests). */
function readNonNegativeIntegerEnv(name: string, fallback: number): number {
  const value = process.env[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return parsed;
}

function roundTimingMs(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * dtach's attach client always emits ESC[H ESC[J before replaying its screen.
 * When the reconstructed screen is only sparse differential cells (common for
 * Grok --no-alt-screen), that leading clear leaves the browser blank. Strip
 * only a leading home+clear so any remaining dump still applies.
 */
export function stripLeadingTerminalClear(bytes: Uint8Array): Uint8Array {
  // ESC [ H ESC [ J  or  ESC [ H ESC [ 2 J
  if (bytes.length >= 6
    && bytes[0] === 0x1b && bytes[1] === 0x5b && bytes[2] === 0x48
    && bytes[3] === 0x1b && bytes[4] === 0x5b && bytes[5] === 0x4a) {
    return bytes.subarray(6);
  }
  if (bytes.length >= 7
    && bytes[0] === 0x1b && bytes[1] === 0x5b && bytes[2] === 0x48
    && bytes[3] === 0x1b && bytes[4] === 0x5b && bytes[5] === 0x32 && bytes[6] === 0x4a) {
    return bytes.subarray(7);
  }
  return bytes;
}

/** Decodes operator input for the draft tracker (lenient: bad bytes become U+FFFD). */
const INPUT_DECODER = new TextDecoder();

/** Construction options for {@link SessionBridge}. */
export interface SessionBridgeOptions {
  /**
   * When true, the bridge is **output-only**: the inbound `ws.on('message')`
   * handler is never registered, so no keystroke, resize, or paste frame can
   * reach the PTY (kookr #807, read-only shared view). Read-only is enforced
   * here — by not wiring the write path at all — rather than by omitting the
   * `onInput`/`onAnyKeystroke` activity callbacks, which are notifications and
   * not the write path. The output replay + `onData` stream still wire, so a
   * read-only viewer keeps receiving PTY output. Default: false (owner).
   */
  readOnly?: boolean;

  /** Live PTY output coalescing window. Defaults to `KOOKR_SESSION_BRIDGE_OUTPUT_BATCH_MS` or 5 ms. */
  outputBatchMs?: number;

  /** Retry cadence while `ws.bufferedAmount` is over the soft threshold. */
  backpressureRetryMs?: number;

  /** Above this `ws.bufferedAmount`, live output stays queued instead of sending. */
  backpressureSoftBytes?: number;

  /** Hard queued+buffered ceiling for owner bridges. */
  ownerBackpressureHardBytes?: number;

  /** Hard queued+buffered ceiling for read-only viewer bridges. */
  viewerBackpressureHardBytes?: number;

  /**
   * How to handle ring-buffer replay on connect:
   * - `auto` (default): skip + reconstruct/seed when the ring looks like a
   *   dense absolute-position TUI (Grok); otherwise viewport-first streaming
   *   seed (a screen snapshot on v2; the last N KB with safe cut as its
   *   fallback and on v1). Full 1 MiB is not the default.
   * - `full`: always replay full `captureBytes` for streaming rings (legacy
   *   smash path for absolute rings as well — prefer `forceFullRingAttach`
   *   for streaming-only rollback).
   * - `skip-live-redraw`: never replay; always nudge a live redraw when the
   *   bridge is writable.
   */
  ringReplay?: RingReplayPolicy;

  /**
   * Force streaming attaches to send the full ring (rollback of viewport-first).
   * Does **not** force absolute-TUI full-ring smash. Defaults from env
   * `KOOKR_TERMINAL_ATTACH_FULL_RING` or `KOOKR_TERMINAL_ATTACH_ALWAYS_HISTORY`.
   */
  forceFullRingAttach?: boolean;

  /**
   * Byte budget for the default streaming attach seed. A ring within it is
   * sent whole; a larger one is seeded with a screen snapshot trimmed to it.
   * Defaults to `KOOKR_TERMINAL_ATTACH_VIEWPORT_BYTES` or 64 KiB.
   */
  streamingAttachViewportBytes?: number;

  /**
   * Builds the screen-snapshot seed used when a streaming ring is larger than
   * the viewport budget (issue #3564). Defaults to replaying the ring through
   * a headless terminal emulator in a worker thread, so a ring that makes the
   * parser stall costs one attach its snapshot instead of blocking this
   * thread. Inject `snapshotStreamingAttachSeed` to run it in-thread, or a
   * stub to exercise the fallback to the byte-tail cut.
   */
  streamingAttachSnapshot?: typeof snapshotStreamingAttachSeed;

  /**
   * Live screen models (issue #3564, step 2): an emulator per session that has
   * seen every byte, so it still knows the screen when the ring has lost it.
   * Defaults to the models installed for this process
   * (`installLiveScreenModelsFromEnv`), or none when the switch is off. Pass
   * null to disable, or a stub in tests.
   */
  liveScreen?: LiveScreenSeedSource | null;

  /**
   * Milliseconds to wait for the browser's first `resize` control frame before
   * deciding on ring replay. Defaults to
   * `KOOKR_SESSION_BRIDGE_INITIAL_RESIZE_WAIT_MS` or 50. Set to 0 in unit tests.
   */
  initialResizeWaitMs?: number;

  /**
   * Absolute-TUI seed-frame cache. Defaults to the process-wide cache so
   * task switches reuse the last reconstructed frame without a ring walk.
   * Inject a fresh instance in unit tests.
   */
  seedFrameCache?: TerminalSeedFrameCache;

  /**
   * Coalesce subsequent resize control frames. Defaults to
   * `KOOKR_SESSION_BRIDGE_RESIZE_DEBOUNCE_MS` or 80. Set to 0 to apply immediately.
   */
  resizeDebounceMs?: number;

  /** Pause between the two WINCH steps of a live-redraw nudge. */
  liveRedrawNudgeMs?: number;

  /** Cross-signal browser bridge lifecycle hooks. Replay and live bytes are tracked separately. */
  onBridgeOpened?: (sessionId: SessionId) => void;
  onBridgeReplay?: (sessionId: SessionId) => void;
  onBridgeLiveBytes?: (sessionId: SessionId) => void;
  onBridgeClosed?: (sessionId: SessionId) => void;
  /**
   * Receives every chunk of operator input (keystrokes and paste frames) so
   * the operator's unsent draft can be tracked and protect the task from
   * background closes. Defaults to recording into the process-wide
   * {@link operatorDraftRegistry}; the terminal-host child overrides it to
   * forward the chunk to the server process over IPC.
   */
  onOperatorInput?: (sessionId: SessionId, input: OperatorDraftInput) => void;
}

export class SessionBridge {
  private unsubscribeData: (() => void) | null = null;
  private closed = false;
  private pendingOutputChunks: Buffer[] = [];
  private pendingOutputBytes = 0;
  private pendingOutputHasLiveBytes = false;
  private pendingOutputHasReplayBytes = false;
  private outputFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly sessionId: SessionId;
  private readonly ws: WebSocket;
  private readonly backend: TerminalBackend;
  private readonly inputWriter: TerminalInputWriterPort;
  private readonly onInput?: (sessionId: SessionId) => void;
  private readonly onAnyKeystroke?: (sessionId: SessionId) => void;
  private readonly readOnly: boolean;
  private readonly outputBatchMs: number;
  private readonly backpressureRetryMs: number;
  private readonly backpressureSoftBytes: number;
  private readonly backpressureHardBytes: number;
  private readonly onBridgeOpened?: (sessionId: SessionId) => void;
  private readonly onBridgeReplay?: (sessionId: SessionId) => void;
  private readonly onBridgeLiveBytes?: (sessionId: SessionId) => void;
  private readonly onBridgeClosed?: (sessionId: SessionId) => void;
  private readonly onOperatorInput: (sessionId: SessionId, input: OperatorDraftInput) => void;
  private readonly ringReplayPolicy: RingReplayPolicy;
  private readonly forceFullRingAttach: boolean;
  private readonly streamingAttachViewportBytes: number;
  private readonly streamingAttachSnapshot: typeof snapshotStreamingAttachSeed;
  private readonly liveScreen: LiveScreenSeedSource | null;
  private readonly initialResizeWaitMs: number;
  private readonly resizeDebounceMs: number;
  private readonly liveRedrawNudgeMs: number;
  private readonly seedFrameCache: TerminalSeedFrameCache;
  private bridgeHealthStarted = false;
  /** Latest browser-reported size observed before startup settles. */
  private pendingInitialResize: TerminalSize | null = null;
  private initialResizeResolver: (() => void) | null = null;
  /** After startup, further resizes are debounced. */
  private startupComplete = false;
  private inboundWired = false;
  private resizeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private debouncedResize: TerminalSize | null = null;
  private lastAppliedResize: TerminalSize | null = null;
  /**
   * Join key for client `terminal_switch_latency` ↔ server `terminal_bridge_timing`.
   * Client may supply via first resize; otherwise generated at start().
   */
  private attachId: string | null = null;
  /** True when attach used inputful recovery (absolute-snapshot / Ctrl+L path). */
  private recoveryUsed = false;
  /** Last attach seed kind for history / telemetry. */
  private lastAttachSeed: AttachSeedKind = 'empty';
  /** True when the attach seed stood in for a larger streaming ring (byte tail or screen snapshot). */
  private historyAvailable = false;
  /** True once a request-history full payload has been sent on this bridge. */
  private historyDelivered = false;
  private v2: TerminalProtocolConnection | null = null;
  private v2LastRange: TerminalSourceRange | null = null;
  private v2ReplayEpoch: string | null = null;
  private v2Seeding = false;

  constructor(
    sessionId: SessionId,
    ws: WebSocket,
    backend: TerminalBackend,
    inputWriterOrOnInput?: TerminalInputWriterPort | ((sessionId: SessionId) => void),
    onInputOrAnyKeystroke?: (sessionId: SessionId) => void,
    onAnyKeystroke?: (sessionId: SessionId) => void,
    options?: SessionBridgeOptions,
  ) {
    this.sessionId = sessionId;
    this.ws = ws;
    this.backend = backend;
    this.onBridgeOpened = options?.onBridgeOpened;
    this.onBridgeReplay = options?.onBridgeReplay;
    this.onBridgeLiveBytes = options?.onBridgeLiveBytes;
    this.onBridgeClosed = options?.onBridgeClosed;
    this.onOperatorInput = options?.onOperatorInput
      ?? ((id, input) => operatorDraftRegistry.record(id, input));
    this.readOnly = options?.readOnly ?? false;
    this.ringReplayPolicy = options?.ringReplay ?? 'auto';
    this.forceFullRingAttach = options?.forceFullRingAttach
      ?? (
        envFlagEnabled('KOOKR_TERMINAL_ATTACH_FULL_RING')
        || envFlagEnabled('KOOKR_TERMINAL_ATTACH_ALWAYS_HISTORY')
      );
    this.streamingAttachViewportBytes = options?.streamingAttachViewportBytes
      ?? readPositiveIntegerEnv(
        'KOOKR_TERMINAL_ATTACH_VIEWPORT_BYTES',
        DEFAULT_STREAMING_ATTACH_VIEWPORT_BYTES,
      );
    this.streamingAttachSnapshot = options?.streamingAttachSnapshot ?? snapshotStreamingAttachSeedIsolated;
    this.liveScreen = options?.liveScreen !== undefined ? options.liveScreen : getInstalledLiveScreenModels();
    this.initialResizeWaitMs = options?.initialResizeWaitMs
      ?? readNonNegativeIntegerEnv(
        'KOOKR_SESSION_BRIDGE_INITIAL_RESIZE_WAIT_MS',
        DEFAULT_INITIAL_RESIZE_WAIT_MS,
      );
    this.resizeDebounceMs = options?.resizeDebounceMs
      ?? readNonNegativeIntegerEnv(
        'KOOKR_SESSION_BRIDGE_RESIZE_DEBOUNCE_MS',
        DEFAULT_RESIZE_DEBOUNCE_MS,
      );
    this.liveRedrawNudgeMs = options?.liveRedrawNudgeMs
      ?? readNonNegativeIntegerEnv(
        'KOOKR_SESSION_BRIDGE_LIVE_REDRAW_NUDGE_MS',
        DEFAULT_LIVE_REDRAW_NUDGE_MS,
      );
    this.seedFrameCache = options?.seedFrameCache ?? getTerminalSeedFrameCache();
    this.outputBatchMs = options?.outputBatchMs
      ?? readPositiveIntegerEnv('KOOKR_SESSION_BRIDGE_OUTPUT_BATCH_MS', DEFAULT_OUTPUT_BATCH_MS);
    this.backpressureRetryMs = options?.backpressureRetryMs
      ?? readPositiveIntegerEnv('KOOKR_SESSION_BRIDGE_BACKPRESSURE_RETRY_MS', DEFAULT_BACKPRESSURE_RETRY_MS);
    this.backpressureSoftBytes = options?.backpressureSoftBytes
      ?? readPositiveIntegerEnv(
        'KOOKR_SESSION_BRIDGE_BACKPRESSURE_SOFT_BYTES',
        DEFAULT_BACKPRESSURE_SOFT_BYTES,
      );
    const ownerHardBytes = options?.ownerBackpressureHardBytes
      ?? readPositiveIntegerEnv(
        'KOOKR_SESSION_BRIDGE_OWNER_BACKPRESSURE_HARD_BYTES',
        DEFAULT_OWNER_BACKPRESSURE_HARD_BYTES,
      );
    const viewerHardBytes = options?.viewerBackpressureHardBytes
      ?? readPositiveIntegerEnv(
        'KOOKR_SESSION_BRIDGE_VIEWER_BACKPRESSURE_HARD_BYTES',
        DEFAULT_VIEWER_BACKPRESSURE_HARD_BYTES,
      );
    this.backpressureHardBytes = this.readOnly ? viewerHardBytes : ownerHardBytes;
    if (inputWriterOrOnInput && typeof inputWriterOrOnInput === 'object' && 'writeInput' in inputWriterOrOnInput) {
      this.inputWriter = inputWriterOrOnInput;
      this.onInput = onInputOrAnyKeystroke;
      this.onAnyKeystroke = onAnyKeystroke;
    } else {
      this.inputWriter = asTerminalInputWriterPort(backend);
      this.onInput = inputWriterOrOnInput as ((sessionId: SessionId) => void) | undefined;
      this.onAnyKeystroke = onInputOrAnyKeystroke;
    }
  }

  async start(_cols = 120, _rows = 40): Promise<void> {
    if (this.ws.protocol === TERMINAL_V2_PROTOCOL) {
      this.startV2();
      return;
    }
    const startedAt = performance.now();
    let resizeWaitMs = 0;
    let captureMs = 0;
    let reconstructMs = 0;
    let seedCacheHit = false;
    let strategy: AttachStrategy = 'empty';
    let replayBytes = 0;
    let earlySeedBytes = 0;
    // Client may set attachId via the first resize control frame during
    // waitForInitialResize; recordBridgeTiming falls back to a server UUID.
    this.recoveryUsed = false;
    this.lastAttachSeed = 'empty';
    this.historyAvailable = false;
    this.historyDelivered = false;

    this.onBridgeOpened?.(this.sessionId);
    this.bridgeHealthStarted = true;
    // Install the ws 'error' listener FIRST — before any awaits or safeSend
    // calls. Without this, a socket fault during the initial replay window
    // hits EventEmitter's no-listener path and re-raises as
    // uncaughtException. Must be the first thing we do.
    this.ws.on('error', (err) => {
      console.error(`[session-bridge] ws error for ${this.sessionId}:`, err);
      this.closeBridgeForFailure('ws error');
    });
    this.ws.on('close', () => {
      try {
        this.dispose();
      } catch (err) {
        console.error(`[session-bridge] dispose failed for ${this.sessionId}:`, err);
      }
    });

    // Owner bridges accept resize before ring replay so the browser FitAddon
    // size lands first. Read-only viewers never resize the shared PTY (#807).
    if (!this.readOnly) {
      this.wireInboundHandler();
    }

    // Subscribe before replay capture so bytes emitted while we are opening the
    // bridge are either in the replay snapshot or in the local pre-replay
    // buffer. `onData` itself has no history, so capture-after-subscribe closes
    // the retry/backoff gap without adding a second backend subscription.
    const preReplayChunks: PreReplayChunk[] = [];
    let preReplayBytes = 0;
    let replaySent = false;
    const subscribed = await this.subscribeToDataWithRetry((
      bytes: Uint8Array,
      source?: TerminalSessionDataSource,
    ) => {
      if (!replaySent) {
        const projectedBytes = this.getBufferedAmount() + preReplayBytes + bytes.length;
        if (projectedBytes > this.backpressureHardBytes) {
          this.closeBridgeForFailure(
            `terminal output backpressure exceeded (${projectedBytes} bytes queued before replay)`,
          );
          return;
        }
        preReplayChunks.push({
          bytes: Buffer.from(bytes),
          countsAsLive: source !== 'attach-replay',
          countsAsReplay: source === 'attach-replay',
        });
        preReplayBytes += bytes.length;
        return;
      }
      this.enqueueOutput(bytes, source !== 'attach-replay', source === 'attach-replay');
    });
    if (!subscribed) {
      return;
    }

    // Instant paint: serve the last absolute-TUI seed before resize/capture.
    // Scrollback rings are not cached here — only compact reconstructed frames.
    let earlySeed: Uint8Array | null = null;
    if (this.ringReplayPolicy !== 'full' && this.ringReplayPolicy !== 'skip-live-redraw') {
      const cached = this.seedFrameCache.get(this.sessionId);
      if (cached && cached.bytes.length > 0) {
        earlySeed = cached.bytes;
        seedCacheHit = true;
        earlySeedBytes = cached.bytes.length;
        strategy = 'seed-cache';
        this.lastAttachSeed = 'absolute';
        // Control frame first so client first-paint telemetry can join strategy
        // before the seed binary paints (final attach_timing still sent at end).
        this.sendAttachTimingControl({
          strategy: 'seed-cache',
          seedCacheHit: true,
          recoveryUsed: false,
          totalMs: roundTimingMs(performance.now() - startedAt),
          resizeWaitMs: 0,
          captureMs: 0,
          reconstructMs: 0,
          replayBytes: earlySeedBytes,
          earlySeedBytes,
          historyAvailable: false,
          attachSeed: 'absolute',
        });
        if (this.safeSend(Buffer.from(cached.bytes), true)) {
          this.onBridgeReplay?.(this.sessionId);
          // Allow live fan-out immediately so the pane is not frozen while we
          // recompute a fresher seed in the background of this start().
          replaySent = true;
        }
      }
    }

    // Prefer the browser's FitAddon size before replaying absolute-position
    // history. Without this, a 200-col Grok ring paints into a ~100-col xterm.
    const resizeWaitStarted = performance.now();
    await this.waitForInitialResize();
    resizeWaitMs = performance.now() - resizeWaitStarted;
    if (this.closed) {
      this.recordBridgeTiming({
        startedAt, resizeWaitMs, captureMs, reconstructMs, seedCacheHit,
        strategy, replayBytes: earlySeedBytes, earlySeedBytes,
      });
      return;
    }
    // Apply the latest pending size (may have been updated after the wait woke).
    this.applyPendingInitialResizeIfAny();

    // The backend owns the single ring buffer; this bridge is a stateless
    // view. `captureBytes` is lock-free and does not force a re-attach.
    let captured: Uint8Array;
    const captureStarted = performance.now();
    try {
      captured = await this.backend.captureBytes(this.sessionId);
    } catch (err) {
      if (this.isBackendSessionFailure(err)) {
        this.closeBridgeForFailure(`session ${this.sessionId} is gone`);
        return;
      }
      // Unknown failure mode — still don't let it escape to the process.
      // `start()` is called as `bridge.start().catch(log)` in the server,
      // so a throw only leaks to the caller, not to unhandledRejection.
      // Closing the bridge keeps the ws off as well.
      console.error(`[session-bridge] captureBytes failed for ${this.sessionId}:`, err);
      this.closeBridgeForFailure('captureBytes failed');
      return;
    } finally {
      captureMs = performance.now() - captureStarted;
    }

    // The WS may close while captureBytes awaits; in that case dispose() has
    // already removed the subscriber and there is no client left to replay to.
    if (this.closed) {
      this.recordBridgeTiming({
        startedAt, resizeWaitMs, captureMs, reconstructMs, seedCacheHit,
        strategy, replayBytes: earlySeedBytes, earlySeedBytes,
      });
      return;
    }

    // A late FitAddon frame may have arrived during capture — re-apply before
    // deciding on ring replay / live redraw so nudge uses the freshest size.
    this.applyPendingInitialResizeIfAny();

    const skipRingReplay = this.shouldSkipRingReplay(captured);
    let replay: Uint8Array = new Uint8Array(0);
    let seedKind: TerminalSeedKind | null = null;
    if (skipRingReplay) {
      // Dense absolute-position TUIs (Grok Build): replaying the *entire* ring
      // paints thousands of historical CUP frames at mixed widths. Instead:
      //
      //   0. Reconstruct the current screen by replaying the ring into a VT
      //      cell buffer (Grok paints differentially — last-sync-frame alone
      //      leaves missing letters; multi-attach is often empty for idle
      //      --no-alt-screen sessions). Browser xterm is pinned to ~200 cols.
      //   1. Fall back: last substantial DECSET-2026 sync frame
      //   2. Fall back: multi-attach + Ctrl+L (only when reconstruction failed)
      //   3. reconnectTransport / WINCH last resort
      //
      // When reconstruction succeeds we deliberately skip Ctrl+L: the live
      // repaint after a clear is sparse and would wipe the reconstructed seed.
      //
      // Read-only viewers never resize/snapshot/reconnect the shared PTY
      // (#807); they still get the reconstructed frame and live fan-out.
      const size = this.pendingInitialResize ?? this.lastAppliedResize;
      const seedCols = size?.cols && size.cols > 0 ? size.cols : 200;
      const seedRows = size?.rows && size.rows > 0 ? size.rows : 50;
      // Hot-path ranking (issue #1781): VT reconstruct is the terminal-lag
      // suspect the endpoint exists to rank. Async reconstruct (#1774) times
      // wall clock including cooperative yields via record().
      const reconstructStarted = performance.now();
      let reconstructed: Uint8Array | null = null;
      try {
        reconstructed = await reconstructAbsoluteTuiScreen(captured, {
          cols: seedCols,
          rows: seedRows,
          // Per-session queue depth so concurrent attaches wait rather than
          // silent busy-skip→Ctrl+L (issue #1933).
          sessionKey: this.sessionId,
        });
      } finally {
        reconstructMs = performance.now() - reconstructStarted;
        getHotPathSampler().record('vt_reconstruct', reconstructMs);
      }
      if (reconstructed && reconstructed.length > 0) {
        replay = reconstructed;
        seedKind = 'absolute-reconstruct';
        if (!seedCacheHit) strategy = 'absolute-reconstruct';
      } else {
        const ringFrame = extractLastSubstantialAbsoluteFrame(captured);
        if (ringFrame && ringFrame.length > 0) {
          replay = ringFrame;
          seedKind = 'absolute-frame';
          if (!seedCacheHit) strategy = 'absolute-frame';
        }
      }
      if (!this.readOnly) {
        if (size) {
          // Keep PTY size aligned for subsequent live paints even when we skip
          // the Ctrl+L refresh path.
          this.applyResizeNow(size.cols, size.rows);
          // Only force live refresh when we have no usable seed — Ctrl+L after
          // a good reconstruction often clears the browser and leaves spinner
          // differentials only.
          if (replay.length === 0) {
            const frame = await this.refreshAbsoluteTuiFrame(size);
            if (frame && frame.length > 0) {
              replay = frame;
              seedKind = 'absolute-snapshot';
              this.recoveryUsed = true;
              if (!seedCacheHit) strategy = 'absolute-snapshot';
            }
          }
        } else if (replay.length === 0 && !seedCacheHit) {
          console.warn(
            `[session-bridge] skipped absolute-TUI ring for ${this.sessionId} without a browser size; waiting for live frames`,
          );
        }
      }
      if (this.closed) {
        this.recordBridgeTiming({
          startedAt, resizeWaitMs, captureMs, reconstructMs, seedCacheHit,
          strategy, replayBytes: earlySeedBytes, earlySeedBytes,
          historyAvailable: false, attachSeed: 'absolute',
        });
        return;
      }
      this.lastAttachSeed = 'absolute';
      this.historyAvailable = false;
      if (replay.length > 0) {
        // Refresh only when we did not already paint an identical seed.
        const shouldSend = !earlySeed || !seedFramesEqual(earlySeed, replay);
        if (shouldSend) {
          if (this.safeSend(Buffer.from(replay), true)) {
            this.onBridgeReplay?.(this.sessionId);
          }
        }
        this.rememberSeedFrame(replay, seedKind ?? 'absolute-reconstruct', {
          cols: seedCols,
          rows: seedRows,
          sourceRingBytes: captured.length,
        });
        replayBytes = replay.length;
      } else {
        replayBytes = earlySeedBytes;
      }
    } else {
      // Streaming (line-oriented) scrollback: viewport-first by default.
      // Absolute path above never lands here. `ringReplay: 'full'` or the
      // force-full-ring flag restores legacy full-ring send for rollback /
      // "always load history".
      const useFullRing = this.ringReplayPolicy === 'full' || this.forceFullRingAttach;
      if (useFullRing) {
        replay = captured;
        if (!seedCacheHit) strategy = replay.length > 0 ? 'full-ring' : 'empty';
        this.lastAttachSeed = replay.length > 0 ? 'full' : 'empty';
        this.historyAvailable = false;
      } else {
        replay = cutStreamingAttachSeed(captured, this.streamingAttachViewportBytes);
        if (!seedCacheHit) {
          strategy = replay.length > 0 ? 'viewport-ring' : 'empty';
        }
        this.lastAttachSeed = replay.length > 0 ? 'viewport' : 'empty';
        this.historyAvailable = captured.length > replay.length;
      }
      if (replay.length > 0) {
        // Drop a stale absolute seed if this session is now a scrollback stream.
        if (seedCacheHit) this.seedFrameCache.delete(this.sessionId);
        if (this.safeSend(Buffer.from(replay), true)) {
          this.onBridgeReplay?.(this.sessionId);
        }
        replayBytes = replay.length;
      } else {
        replayBytes = earlySeedBytes;
      }
    }

    // If early seed already flipped replaySent, keep live path open; otherwise
    // open it now after the primary replay frame.
    replaySent = true;
    this.startupComplete = true;
    const primaryForOverlap = replay.length > 0 ? replay : (earlySeed ?? new Uint8Array(0));
    const bufferedPreReplay = this.removeReplayOverlap(primaryForOverlap, preReplayChunks);
    for (const chunk of bufferedPreReplay) {
      this.enqueueOutput(chunk.bytes, chunk.countsAsLive, chunk.countsAsReplay);
    }

    this.recordBridgeTiming({
      startedAt,
      resizeWaitMs,
      captureMs,
      reconstructMs,
      seedCacheHit,
      strategy,
      replayBytes,
      earlySeedBytes,
      historyAvailable: this.historyAvailable,
      attachSeed: this.lastAttachSeed,
    });
  }

  private startV2(): void {
    if (this.v2 || this.closed) return;
    this.onBridgeOpened?.(this.sessionId);
    this.bridgeHealthStarted = true;
    this.v2 = new TerminalProtocolConnection({
      ws: this.ws, readOnly: this.readOnly,
      onAttach: (request) => this.attachV2(request),
      onClosed: () => this.dispose(),
      onControl: (control) => {
        switch (control.type) {
          case 'input': {
            const bytes = new TextEncoder().encode(control.text);
            this.safeForwardWrite(bytes);
            this.notifyInput(bytes);
            break;
          }
          case 'input-bytes': {
            const bytes = Buffer.from(control.base64, 'base64');
            this.safeForwardWrite(bytes);
            this.notifyInput(bytes);
            break;
          }
          case 'paste': this.forwardPaste(control.text); break;
          case 'resize': this.handleResizeControl(control.cols, control.rows); break;
          case 'request-history': {
            if (this.v2Seeding || this.lastAttachSeed === 'absolute' || !this.historyAvailable) {
              this.v2?.output.control({ type: 'history-unavailable', generation: this.v2.generation });
              break;
            }
            const size = this.lastAppliedResize ?? { cols: 80, rows: 24 };
            void this.attachV2({ type: 'attach', generation: control.generation,
              attachId: this.attachId ?? randomUUID(), ...size, acceptGap: true }, true);
            break;
          }
        }
      },
    });
    this.v2.start();
  }

  private async attachV2(request: TerminalAttachRequest, history = false): Promise<void> {
    const startedAt = performance.now();
    let resizeWaitMs = 0;
    const connection = this.v2;
    if (!connection || this.closed || this.v2Seeding) return;
    if (!this.backend.captureStreamSnapshot) {
      connection.close(TERMINAL_CLOSE.incompatible, 'terminal source positions unavailable');
      return;
    }
    this.v2Seeding = true;
    this.v2ReplayEpoch = null;
    this.startupComplete = false;
    this.attachId = request.attachId;
    connection.output.setPaused(true);
    try {
      if (!this.unsubscribeData) {
        this.unsubscribeData = this.backend.onData(this.sessionId, (bytes, source, range) => {
          if (this.closed || !bytes.byteLength) return;
          if (source === 'attach-replay') {
            if (this.startupComplete) {
              connection.close(TERMINAL_CLOSE.continuityLost, 'terminal attach replay changed continuity');
              return;
            }
            this.v2ReplayEpoch = range?.epoch ?? null;
            connection.output.enqueue(bytes);
            return;
          }
          if (!range || (this.startupComplete && this.v2LastRange
            && (range.epoch !== this.v2LastRange.epoch || range.start !== this.v2LastRange.end))) {
            connection.close(TERMINAL_CLOSE.continuityLost, 'terminal source gap');
            return;
          }
          this.v2LastRange = range;
          connection.output.enqueue(bytes, range);
          this.onBridgeLiveBytes?.(this.sessionId);
        });
      }
      // Classify from the live ring *before* any FitAddon shrink. Grok's
      // spawn size is 200×50; shrinking first used to hide the wide chrome
      // and smash the pane. Continuity probes still never resize.
      const captureStarted = performance.now();
      let snapshot = await this.backend.captureStreamSnapshot(this.sessionId);
      let captureMs = performance.now() - captureStarted;
      if (this.closed) return;
      if (request.cursor) {
        const cursor = request.cursor;
        const reason = cursor.epoch !== snapshot.epoch ? 'epoch'
          : cursor.geometryRevision !== snapshot.geometryRevision || cursor.cols !== snapshot.cols
            || cursor.rows !== snapshot.rows || request.cols !== cursor.cols || request.rows !== cursor.rows ? 'geometry'
            : cursor.position < snapshot.start || cursor.position > snapshot.end ? 'history' : null;
        if (reason) {
          // No output or inputful recovery follows a failed probe. The user
          // explicitly starts a new view, retaining the current screen meanwhile.
          connection.output.discardUnsent();
          connection.output.control({ type: 'continuity-unavailable', generation: connection.generation, reason });
          connection.output.setPaused(false);
          connection.allowNewAttach();
          this.unsubscribeData?.();
          this.unsubscribeData = null;
          return;
        }
      }
      const looksAbsolute = !request.cursor && this.shouldSkipRingReplay(snapshot.bytes);
      // Grok's dashboard pin sends 200 cols. A FitAddon-narrow Claude/Codex
      // request must still shrink from the 200×50 spawn size even if that
      // spawn-width ring trips the absolute-TUI heuristic.
      const absolute = looksAbsolute && request.cols >= ABSOLUTE_TUI_COLS;
      const seedCols = absolute ? Math.max(request.cols, ABSOLUTE_TUI_COLS) : request.cols;
      const seedRows = request.rows;
      const didResize = !request.cursor && !this.readOnly
        && (snapshot.cols !== seedCols || snapshot.rows !== seedRows);
      if (!request.cursor && !this.readOnly) {
        const resizeStarted = performance.now();
        await this.backend.resize(this.sessionId, seedCols, seedRows);
        resizeWaitMs = performance.now() - resizeStarted;
        this.lastAppliedResize = { cols: seedCols, rows: seedRows };
      }
      // Streaming agents still need a seed that matches the post-resize PTY.
      // Recapture after a real size change; Grok keeps the pre-shrink ring
      // for reconstruct so a narrow attach cannot smash the frame.
      if (!absolute && didResize) {
        const recaptureStarted = performance.now();
        snapshot = await this.backend.captureStreamSnapshot(this.sessionId);
        captureMs += performance.now() - recaptureStarted;
        if (this.closed) return;
      }
      const seedStarted = performance.now();
      // A wrapped Grok ring often holds only spinner-sized cell updates. The
      // rebuilt grid then stays under the printable-cell floor, and pausing
      // input does not bring the screen back. Try the secondary-attach frame
      // first. If that is empty too, ask the TUI to repaint once and rebuild
      // from the ring after the paint lands. A busy reconstruct must not take
      // this path — that would poke the agent only because the CPU queue was full.
      let absoluteStrategy: 'absolute-display-only' | 'absolute-snapshot' | 'absolute-redraw' = 'absolute-display-only';
      let reconstruction = absolute ? await this.reconstructAbsoluteSnapshot(snapshot, seedCols, seedRows) : null;
      if (
        absolute && !this.readOnly && reconstruction?.kind === 'unavailable'
        && reconstruction.reason === 'insufficient-cells'
      ) {
        const captured = await this.captureUsableAbsoluteFrame(seedCols, seedRows);
        if (this.closed) return;
        if (captured?.kind === 'display-only') {
          // Bytes that arrived while the secondary attach was reading are
          // already in the ring and queued. Recapture so the seed boundary
          // covers them; otherwise they replay on top of the recovered frame
          // and can clear it. Prefer a fresh ring rebuild when it succeeds.
          const recaptureStarted = performance.now();
          snapshot = await this.backend.captureStreamSnapshot(this.sessionId);
          captureMs += performance.now() - recaptureStarted;
          if (this.closed) return;
          const refreshed = await this.reconstructAbsoluteSnapshot(snapshot, seedCols, seedRows);
          reconstruction = refreshed.kind === 'display-only' ? refreshed : captured;
          this.recoveryUsed = true;
          absoluteStrategy = 'absolute-snapshot';
        } else if (captured?.reason === 'busy') {
          // The CPU queue was full. Do not poke the agent; leave input paused.
        } else if (await this.requestAbsoluteRedraw()) {
          const recaptureStarted = performance.now();
          snapshot = await this.backend.captureStreamSnapshot(this.sessionId);
          captureMs += performance.now() - recaptureStarted;
          if (this.closed) return;
          reconstruction = await this.reconstructAbsoluteSnapshot(snapshot, seedCols, seedRows);
          if (reconstruction.kind === 'display-only') {
            this.recoveryUsed = true;
            absoluteStrategy = 'absolute-redraw';
          }
        }
      }
      // A ring larger than the viewport budget cannot be sent whole, and its
      // byte tail is not a picture of the screen: agent TUIs redraw with
      // relative cursor moves, so a suffix replays as edits on a blank pane
      // (issue #3564). Send a picture of the screen instead. The live screen
      // model has seen every byte, so it is right even when the ring has lost
      // the base screen (shrunk by the fleet budget, or wrapped): it is used
      // for a large ring and for any ring that is not the complete stream. A
      // small complete ring is still sent whole, since only that earns a
      // resume cursor. Without a model, a large ring is replayed through an
      // emulator (step 1), and if that fails too, cut to its byte tail.
      const wantsFullRing = history || this.forceFullRingAttach || this.ringReplayPolicy === 'full';
      const ringLarger = this.streamingAttachViewportBytes > 0 && snapshot.bytes.byteLength > this.streamingAttachViewportBytes;
      const ringComplete = snapshot.originComplete && snapshot.start === 0;
      let liveScreenSeed: Uint8Array | null = null;
      /** Source range the seed stands for: a model may already have seen bytes past the capture. */
      let seedRange: TerminalStreamSnapshot = snapshot;
      let screenSnapshot: Uint8Array | null = null;
      let snapshotMs = 0;
      if (
        this.liveScreen && !request.cursor && !absolute && !wantsFullRing
        && this.streamingAttachViewportBytes > 0 && snapshot.bytes.byteLength > 0
        && (ringLarger || !ringComplete)
      ) {
        let result: LiveScreenSeedResult;
        try {
          result = await this.liveScreen.seed(this.sessionId, {
            cols: snapshot.cols, rows: snapshot.rows, maxBytes: this.streamingAttachViewportBytes,
          });
        } catch (error) {
          console.error('[session-bridge] live screen model threw:', error);
          result = { kind: 'unavailable', reason: 'failed', elapsedMs: 0 };
        }
        if (this.closed) return;
        snapshotMs = result.elapsedMs;
        getHotPathSampler().record('terminal_attach_live_screen', snapshotMs);
        if (result.kind === 'seed' && result.end >= snapshot.end) {
          // Live bytes up to `end` are queued behind this seed; `output.seed`
          // drops them by source position.
          liveScreenSeed = result.bytes;
          seedRange = { ...snapshot, end: result.end };
        } else if (result.kind === 'seed' && result.end >= snapshot.start) {
          // The model stopped short of the capture: the ring has the rest.
          const rest = snapshot.bytes.subarray(result.end - snapshot.start);
          liveScreenSeed = new Uint8Array(result.bytes.byteLength + rest.byteLength);
          liveScreenSeed.set(result.bytes, 0);
          liveScreenSeed.set(rest, result.bytes.byteLength);
        } else if (result.kind === 'unavailable' && result.reason !== 'no-model') {
          console.warn(`[session-bridge] live screen model unavailable for ${this.sessionId} (${result.reason}); replaying the ring`);
        }
      }
      if (liveScreenSeed === null && !request.cursor && !absolute && !wantsFullRing && ringLarger) {
        let result: StreamingAttachSnapshotResult;
        try {
          result = await this.streamingAttachSnapshot(snapshot.bytes, {
            cols: snapshot.cols, rows: snapshot.rows, maxBytes: this.streamingAttachViewportBytes, sessionKey: this.sessionId,
          });
        } catch (error) {
          // The builder promises not to throw. If it does anyway, the attach
          // still gets the byte tail rather than being closed over a seed.
          console.error('[session-bridge] screen snapshot builder threw:', error);
          result = { kind: 'unavailable', reason: 'failed', elapsedMs: 0 };
        }
        if (this.closed) return;
        snapshotMs += result.elapsedMs;
        getHotPathSampler().record('terminal_attach_snapshot', result.elapsedMs);
        if (result.kind === 'snapshot') {
          screenSnapshot = result.bytes;
        } else {
          console.warn(
            `[session-bridge] screen snapshot unavailable for ${this.sessionId} (${result.reason}); `
            + `seeding with the last ${this.streamingAttachViewportBytes} bytes, which may paint an incomplete screen`,
          );
        }
      }
      const seed = request.cursor ? snapshot.bytes.subarray(request.cursor.position - snapshot.start)
        : absolute ? reconstruction?.bytes ?? new Uint8Array(0)
          : liveScreenSeed ?? screenSnapshot ?? (wantsFullRing ? snapshot.bytes
            : cutStreamingAttachSeed(snapshot.bytes, this.streamingAttachViewportBytes));
      if (this.closed) return;
      const replayFallback = seed.byteLength === 0 && connection.output.hasUnpositionedOutput;
      // A snapshot stands in for a ring that was too large to send, so older
      // output is still only reachable through request-history. Its length says
      // nothing about that: compare by what was done, not by byte counts. A
      // model seed of a small ring leaves nothing better behind: the full ring
      // would replay to the very screen the model got right, or a blank one.
      const partialSeed = liveScreenSeed !== null ? ringLarger
        : screenSnapshot !== null || seed.byteLength < snapshot.bytes.byteLength;

      this.lastAttachSeed = absolute ? 'absolute' : partialSeed || liveScreenSeed !== null ? 'viewport' : 'full';
      // A resume brings the client's own retained view up to date and replaces
      // nothing, so what it can still ask for is what a full replacement would
      // add: the ring, when it is larger than the viewport budget. The client
      // keeps the notice of the seed it resumes.
      this.historyAvailable = !absolute && (request.cursor ? ringLarger : partialSeed);
      const transaction = randomUUID();
      // A suffix can omit persistent modes or a partial control sequence.
      // Only a complete origin seed or an already retained parser can supply
      // an exact cursor. Explicit initial/new views keep best-effort input
      // separately, as the RFC requires; they cannot claim exact recovery.
      // Resume cursors must describe the PTY after any post-classify resize.
      // A recaptured streaming snapshot can match; a pre-shrink Grok snapshot
      // will not, and must not claim exact recovery.
      // A serialized screen is not the byte stream: it leaves out parser state
      // the serializer does not carry (the scroll region, the mouse encoding).
      // It still stands at a known source position, so the client can resume
      // from there without a gap or a duplicate: every byte after the position
      // reaches it once. What the seed itself got wrong stays wrong, which is
      // what `approximate` says. The cursor's geometry revision is the capture's
      // even when the position lies past it; a resize in between only costs a
      // new view, never a gap.
      const screenSeed = liveScreenSeed !== null || screenSnapshot !== null;
      const resumable = !absolute && !replayFallback
        && snapshot.cols === seedCols && snapshot.rows === seedRows
        && (!!request.cursor || screenSeed
          || (snapshot.originComplete && snapshot.start === 0 && seed.byteLength === snapshot.bytes.byteLength));
      const screenUnavailable = reconstruction?.kind === 'unavailable' && !replayFallback;
      const cursor = resumable ? {
        epoch: snapshot.epoch, position: seedRange.end, geometryRevision: snapshot.geometryRevision,
        cols: snapshot.cols, rows: snapshot.rows,
      } : null;
      if ((this.v2ReplayEpoch && this.v2ReplayEpoch !== snapshot.epoch) || !connection.output.seed(seedRange, seed,
        { type: 'seed-begin', generation: connection.generation, transaction, mode: request.cursor ? 'resume' : 'replace' },
        { type: 'seed-end', generation: connection.generation, transaction, cursor,
          historyAvailable: this.historyAvailable,
          ...(screenUnavailable ? { screenUnavailable: true } : {}),
          approximate: !resumable || screenSeed }, replayFallback)) {
        connection.close(TERMINAL_CLOSE.continuityLost, 'terminal changed during capture');
        return;
      }
      this.v2LastRange = this.v2LastRange && this.v2LastRange.epoch === seedRange.epoch && this.v2LastRange.end > seedRange.end
        ? this.v2LastRange : seedRange;
      this.startupComplete = true;
      if (!screenUnavailable) connection.markReady();
      connection.output.setPaused(false);
      this.onBridgeReplay?.(this.sessionId);
      this.recordBridgeTiming({
        startedAt, resizeWaitMs, captureMs, reconstructMs: absolute ? performance.now() - seedStarted : 0,
        seedCacheHit: false, strategy: request.cursor ? 'source-resume' : absolute ? absoluteStrategy
          : liveScreenSeed ? 'live-screen' : screenSnapshot ? 'viewport-snapshot' : partialSeed ? 'viewport-ring' : 'full-ring',
        replayBytes: seed.byteLength, earlySeedBytes: 0, snapshotMs,
      });
    } catch (error) {
      connection.close(error instanceof SessionGoneError ? TERMINAL_CLOSE.ended : TERMINAL_CLOSE.unavailable,
        error instanceof SessionGoneError ? 'terminal session ended' : 'terminal capture unavailable');
    } finally {
      this.v2Seeding = false;
    }
  }

  private rememberSeedFrame(
    bytes: Uint8Array,
    kind: TerminalSeedKind,
    meta: { cols: number; rows: number; sourceRingBytes: number },
  ): void {
    this.seedFrameCache.set(this.sessionId, bytes, {
      kind,
      cols: meta.cols,
      rows: meta.rows,
      sourceRingBytes: meta.sourceRingBytes,
    });
  }

  private recordBridgeTiming(parts: {
    startedAt: number;
    resizeWaitMs: number;
    captureMs: number;
    reconstructMs: number;
    seedCacheHit: boolean;
    strategy: string;
    replayBytes: number;
    earlySeedBytes: number;
    /** Time spent building a screen-snapshot seed; log only, not sent to the browser. */
    snapshotMs?: number;
    historyAvailable?: boolean;
    attachSeed?: AttachSeedKind;
  }): void {
    const totalMs = performance.now() - parts.startedAt;
    const attachId = this.attachId ?? randomUUID();
    const historyAvailable = parts.historyAvailable ?? this.historyAvailable;
    const attachSeed = parts.attachSeed ?? this.lastAttachSeed;
    const sampler = getHotPathSampler();
    sampler.record('terminal_bridge_start', totalMs);
    sampler.record('terminal_bridge_resize_wait', parts.resizeWaitMs);
    sampler.record('terminal_bridge_capture_bytes', parts.captureMs);
    if (parts.reconstructMs > 0) {
      // vt_reconstruct already recorded at the walk site; also rank total attach.
      sampler.record('terminal_bridge_absolute_path', totalMs);
    }
    if (parts.seedCacheHit) {
      sampler.record('terminal_bridge_seed_cache_hit', totalMs);
    } else {
      sampler.record('terminal_bridge_seed_cache_miss', totalMs);
    }
    const timingPayload = {
      msg: 'terminal_bridge_timing' as const,
      sessionId: this.sessionId,
      attachId,
      totalMs: roundTimingMs(totalMs),
      resizeWaitMs: roundTimingMs(parts.resizeWaitMs),
      captureMs: roundTimingMs(parts.captureMs),
      reconstructMs: roundTimingMs(parts.reconstructMs),
      // The browser validates attach_timing with a strict schema, so this
      // stays in the server log line and out of the control frame below.
      ...(parts.snapshotMs ? { snapshotMs: roundTimingMs(parts.snapshotMs) } : {}),
      seedCacheHit: parts.seedCacheHit,
      strategy: parts.strategy,
      recoveryUsed: this.recoveryUsed,
      replayBytes: parts.replayBytes,
      earlySeedBytes: parts.earlySeedBytes,
      readOnly: this.readOnly,
      protocolVersion: this.v2 ? 2 : TERMINAL_ATTACH_PROTOCOL_VERSION,
      historyAvailable,
      attachSeed,
    };
    console.log(JSON.stringify(timingPayload));

    // Share join keys with the browser so client terminal_switch_latency can
    // carry strategy / seedCacheHit without log forensics (RFC Phase 0.0).
    this.sendAttachTimingControl({
      strategy: parts.strategy,
      seedCacheHit: parts.seedCacheHit,
      recoveryUsed: this.recoveryUsed,
      totalMs: timingPayload.totalMs,
      resizeWaitMs: timingPayload.resizeWaitMs,
      captureMs: timingPayload.captureMs,
      reconstructMs: timingPayload.reconstructMs,
      replayBytes: parts.replayBytes,
      earlySeedBytes: parts.earlySeedBytes,
      historyAvailable,
      attachSeed,
    });
  }

  private sendAttachTimingControl(parts: {
    strategy: string;
    seedCacheHit: boolean;
    recoveryUsed: boolean;
    totalMs: number;
    resizeWaitMs: number;
    captureMs: number;
    reconstructMs: number;
    replayBytes: number;
    earlySeedBytes: number;
    historyAvailable: boolean;
    attachSeed: AttachSeedKind;
  }): void {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
    const attachId = this.attachId ?? randomUUID();
    if (!this.attachId) this.attachId = attachId;
    const control: AttachTimingControlFrame = {
      type: ATTACH_TIMING_CONTROL_TYPE,
      attachId,
      strategy: parts.strategy,
      seedCacheHit: parts.seedCacheHit,
      recoveryUsed: parts.recoveryUsed,
      totalMs: parts.totalMs,
      resizeWaitMs: parts.resizeWaitMs,
      captureMs: parts.captureMs,
      reconstructMs: parts.reconstructMs,
      replayBytes: parts.replayBytes,
      earlySeedBytes: parts.earlySeedBytes,
      protocolVersion: this.v2 ? 2 : TERMINAL_ATTACH_PROTOCOL_VERSION,
      historyAvailable: parts.historyAvailable,
      attachSeed: parts.attachSeed,
    };
    // Text frame (string), not binary — browser clients parse JSON strings;
    // binaryType=arraybuffer would otherwise surface a Buffer as ArrayBuffer.
    try {
      if (this.v2) this.v2.output.control({ ...control, generation: this.v2.generation });
      else this.ws.send(JSON.stringify(control));
    } catch (err) {
      console.error(`[session-bridge] attach_timing send failed for ${this.sessionId}:`, err);
      this.closeBridgeForFailure('attach_timing send failed');
    }
  }

  /**
   * Register the inbound `ws.on('message')` write path: keystrokes, resize, and
   * paste control frames all flow to the PTY here. Only owner (writable) bridges
   * call this; read-only viewer bridges skip it entirely (#807).
   */
  private wireInboundHandler(): void {
    if (this.inboundWired) return;
    this.inboundWired = true;
    this.ws.on('message', (data, isBinary) => {
      if (this.closed) return;

      // Binary frames: PTY input, verbatim. Byte-transparent.
      if (isBinary && Buffer.isBuffer(data)) {
        const bytes = new Uint8Array(data);
        this.safeForwardWrite(bytes);
        this.notifyInput(bytes);
        return;
      }

      // Text frames: control JSON (resize, paste) or raw keystroke text.
      // Control frames are JSON with a `type` field so they can't collide
      // with ordinary keystrokes.
      const text = data.toString();
      if (text.startsWith('{') && text.includes('"type"')) {
        try {
          const parsed = JSON.parse(text);
          if (parsed.type === 'resize') {
            if (
              typeof parsed.attachId === 'string'
              && parsed.attachId.length > 0
              && parsed.attachId.length <= 128
            ) {
              // Prefer the client's join key so first-paint and bridge timing share attachId.
              this.attachId = parsed.attachId;
            }
            if (
              Number.isInteger(parsed.cols)
              && parsed.cols > 0
              && Number.isInteger(parsed.rows)
              && parsed.rows > 0
            ) {
              this.handleResizeControl(parsed.cols, parsed.rows);
            }
            return;
          }
          if (parsed.type === 'paste') {
            // A `paste` frame is always a control frame, never stdin — drop
            // it silently when `text` is missing rather than leaking the
            // raw JSON to the PTY.
            if (typeof parsed.text === 'string') {
              this.forwardPaste(parsed.text);
            }
            return;
          }
          if (parsed.type === REQUEST_HISTORY_CONTROL_TYPE || parsed.type === 'request-history') {
            // Full scrollback on demand (viewport-first attach). Never inject
            // into the PTY — always treated as a control frame.
            void this.handleRequestHistory();
            return;
          }
          // Known JSON control envelope with an unrecognized type: drop it
          // rather than leaking the raw JSON as keystrokes (partial-deploy
          // safety for future control frames).
          if (typeof parsed.type === 'string' && parsed.type.length > 0) {
            return;
          }
        } catch {
          // Not a control frame — fall through as keystroke text.
        }
      }
      const bytes = new TextEncoder().encode(text);
      this.safeForwardWrite(bytes);
      this.notifyInput(bytes);
    });
  }

  private shouldSkipRingReplay(captured: Uint8Array): boolean {
    if (this.ringReplayPolicy === 'skip-live-redraw') return true;
    if (this.ringReplayPolicy === 'full') return false;
    return isAbsolutePositionTuiRing(captured);
  }

  /**
   * Deliver full streaming ring history after a viewport-first attach.
   * Absolute-TUI sessions refuse full-ring smash (AC1): reply `unavailable`.
   * Idempotent: a second request after successful delivery is a no-op ok/empty.
   */
  private async handleRequestHistory(): Promise<void> {
    if (this.closed || !this.startupComplete) return;

    const sendHistoryControl = (status: HistoryControlFrame['status'], byteLength: number) => {
      if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
      const attachId = this.attachId ?? randomUUID();
      if (!this.attachId) this.attachId = attachId;
      const control: HistoryControlFrame = {
        type: HISTORY_CONTROL_TYPE,
        attachId,
        status,
        byteLength,
        mode: 'full',
      };
      try {
        this.ws.send(JSON.stringify(control));
      } catch (err) {
        console.error(`[session-bridge] history control send failed for ${this.sessionId}:`, err);
        this.closeBridgeForFailure('history control send failed');
      }
    };

    // Never smash absolute-TUI with full ring history.
    if (this.lastAttachSeed === 'absolute') {
      sendHistoryControl('unavailable', 0);
      return;
    }

    if (this.historyDelivered || this.lastAttachSeed === 'full') {
      // Already have full ring on the client (attach was full, or prior request).
      sendHistoryControl('empty', 0);
      return;
    }

    let captured: Uint8Array;
    try {
      captured = await this.backend.captureBytes(this.sessionId);
    } catch (err) {
      if (this.isBackendSessionFailure(err)) {
        this.closeBridgeForFailure(`session ${this.sessionId} is gone`);
        return;
      }
      console.error(`[session-bridge] request-history captureBytes failed for ${this.sessionId}:`, err);
      sendHistoryControl('unavailable', 0);
      return;
    }
    if (this.closed) return;

    // If the live ring now looks absolute, refuse smash.
    if (isAbsolutePositionTuiRing(captured)) {
      sendHistoryControl('unavailable', 0);
      return;
    }

    if (captured.length === 0) {
      sendHistoryControl('empty', 0);
      this.historyDelivered = true;
      this.historyAvailable = false;
      return;
    }

    sendHistoryControl('ok', captured.length);
    if (this.safeSend(Buffer.from(captured), true)) {
      this.onBridgeReplay?.(this.sessionId);
      this.historyDelivered = true;
      this.historyAvailable = false;
    }
  }

  private waitForInitialResize(): Promise<TerminalSize | null> {
    if (this.pendingInitialResize) return Promise.resolve(this.pendingInitialResize);
    if (this.initialResizeWaitMs <= 0 || this.readOnly) {
      return Promise.resolve(this.pendingInitialResize);
    }
    return new Promise((resolve) => {
      const finish = () => {
        if (timer) clearTimeout(timer);
        this.initialResizeResolver = null;
        resolve(this.pendingInitialResize);
      };
      this.initialResizeResolver = finish;
      const timer = setTimeout(finish, this.initialResizeWaitMs);
    });
  }

  private handleResizeControl(cols: number, rows: number): void {
    // Always remember the latest browser size for the startup path.
    this.pendingInitialResize = { cols, rows };
    if (!this.startupComplete) {
      // Unblock waitForInitialResize. Apply immediately so a late FitAddon
      // frame during capture/nudge is not dropped when no size was applied yet
      // (e.g. the wait timed out with no earlier resize).
      this.initialResizeResolver?.();
      this.initialResizeResolver = null;
      this.applyResizeNow(cols, rows);
      return;
    }
    this.scheduleDebouncedResize(cols, rows);
  }

  /** Apply `pendingInitialResize` if present and different from last applied. */
  private applyPendingInitialResizeIfAny(): void {
    if (this.readOnly || !this.pendingInitialResize) return;
    this.applyResizeNow(this.pendingInitialResize.cols, this.pendingInitialResize.rows);
  }

  private scheduleDebouncedResize(cols: number, rows: number): void {
    if (
      this.lastAppliedResize
      && this.lastAppliedResize.cols === cols
      && this.lastAppliedResize.rows === rows
    ) {
      return;
    }
    this.debouncedResize = { cols, rows };
    if (this.resizeDebounceMs <= 0) {
      this.flushDebouncedResize();
      return;
    }
    if (this.resizeDebounceTimer) clearTimeout(this.resizeDebounceTimer);
    this.resizeDebounceTimer = setTimeout(() => {
      this.resizeDebounceTimer = null;
      this.flushDebouncedResize();
    }, this.resizeDebounceMs);
  }

  private flushDebouncedResize(): void {
    const next = this.debouncedResize;
    this.debouncedResize = null;
    if (!next || this.closed) return;
    this.applyResizeNow(next.cols, next.rows);
  }

  private applyResizeNow(cols: number, rows: number): void {
    if (
      this.lastAppliedResize
      && this.lastAppliedResize.cols === cols
      && this.lastAppliedResize.rows === rows
    ) {
      return;
    }
    this.lastAppliedResize = { cols, rows };
    this.safeForwardResize(cols, rows);
  }

  private reconstructAbsoluteSnapshot(
    snapshot: TerminalStreamSnapshot,
    cols: number,
    rows: number,
  ): Promise<AbsoluteTuiScreenResult> {
    return reconstructAbsoluteTuiScreenResult(snapshot.bytes, {
      cols, rows, sessionKey: this.sessionId,
      source: {
        epoch: snapshot.epoch, start: snapshot.start, end: snapshot.end,
        geometryRevision: snapshot.geometryRevision, cols: snapshot.cols, rows: snapshot.rows,
      },
    });
  }

  /**
   * Secondary dtach attach, reconstructed the same way as the ring. A raw
   * dump that our cell walker cannot turn into a screen is treated as a miss
   * so we do not enable input on a blank pane.
   */
  private async captureUsableAbsoluteFrame(cols: number, rows: number): Promise<AbsoluteTuiScreenResult | null> {
    const captureFrame = this.backend.captureCurrentFrame?.bind(this.backend);
    if (!captureFrame) return null;
    try {
      const raw = await captureFrame(this.sessionId, {
        cols, rows,
        timeoutMs: Math.max(800, this.liveRedrawNudgeMs * 10 || 800),
      });
      const frame = raw.byteLength > 0 ? stripLeadingTerminalClear(raw) : raw;
      if (frame.byteLength === 0) return null;
      return await reconstructAbsoluteTuiScreenResult(frame, {
        cols, rows, sessionKey: this.sessionId,
      });
    } catch (error) {
      console.warn(`[session-bridge] absolute frame snapshot failed for ${this.sessionId}:`, error);
      return null;
    }
  }

  /** One Ctrl+L. The caller recaptures the ring after the TUI has had time to repaint. */
  private async requestAbsoluteRedraw(): Promise<boolean> {
    try {
      await this.inputWriter.writeInput(this.sessionId, new Uint8Array([0x0c]), {
        reason: 'absolute-tui-redraw',
      });
    } catch (error) {
      this.handleBackendRejection(error, 'write');
      return false;
    }
    this.recoveryUsed = true;
    if (this.closed) return false;
    if (this.liveRedrawNudgeMs > 0) {
      await this.sleep(Math.max(450, this.liveRedrawNudgeMs * 12));
    }
    return !this.closed;
  }

  /**
   * Recover a readable frame after skipping absolute-TUI ring history.
   * 1. Apply the browser size (WINCH the agent so subsequent live paints match).
   * 2. Prefer `captureCurrentFrame` — temporary secondary dtach attach.
   * 3. If the snapshot is non-empty after stripping dtach's leading clear,
   *    return it **without** injecting Ctrl+L (issue #1933 / RFC R7).
   * 4. Only when the snapshot is empty: force a full TUI repaint via Ctrl+L
   *    and wait briefly so live paint lands in preReplayChunks.
   * 5. Fall back to `reconnectTransport` (primary attach recycle; rate-limited).
   * 6. Last resort: cols±1 WINCH nudge when both are missing/empty/capped.
   *
   * Inputful recovery is single-flight per session: concurrent owners join the
   * in-flight promise. Viewers never call this path (`readOnly` gate above).
   *
   * @returns Snapshot bytes to send as the client's initial frame, or null
   *   when recovery relied on reconnect attach-replay / live bytes instead.
   */
  private async refreshAbsoluteTuiFrame(size: TerminalSize): Promise<Uint8Array | null> {
    if (this.closed || this.readOnly) return null;

    const existing = absoluteTuiRecoveryInFlight.get(this.sessionId);
    if (existing) {
      absoluteTuiRecoveryStats.joined += 1;
      return existing;
    }

    const work = this.runAbsoluteTuiRecovery(size).finally(() => {
      absoluteTuiRecoveryInFlight.delete(this.sessionId);
    });
    absoluteTuiRecoveryInFlight.set(this.sessionId, work);
    absoluteTuiRecoveryStats.started += 1;
    return work;
  }

  private async runAbsoluteTuiRecovery(size: TerminalSize): Promise<Uint8Array | null> {
    if (this.closed) return null;
    this.applyResizeNow(size.cols, size.rows);

    let snapshot: Uint8Array | null = null;
    const captureFrame = this.backend.captureCurrentFrame?.bind(this.backend);
    if (captureFrame) {
      try {
        const frame = await captureFrame(this.sessionId, {
          cols: size.cols,
          rows: size.rows,
          // Match the reconnect liveness floor so a slow Grok dump still lands.
          timeoutMs: Math.max(800, this.liveRedrawNudgeMs * 10 || 800),
        });
        if (frame.length > 0) {
          // Strip dtach attach's leading clear so a sparse dump after ESC[H ESC[J]
          // does not wipe a browser that already has useful cells.
          snapshot = stripLeadingTerminalClear(frame);
        } else {
          console.warn(
            `[session-bridge] absolute-TUI frame snapshot for ${this.sessionId} was empty; forcing live repaint`,
          );
        }
      } catch (err) {
        console.warn(
          `[session-bridge] absolute-TUI frame snapshot failed for ${this.sessionId}; forcing live repaint:`,
          err,
        );
      }
    }

    // Non-empty secondary-attach snapshot: paint it and do not poke the agent
    // with Ctrl+L (RFC Phase 0.5 / R7). Bare clear/home alone is not useful.
    if (snapshot && snapshot.length > 0) {
      absoluteTuiRecoveryStats.snapshotUsedNoCtrlL += 1;
      return snapshot;
    }

    // Ctrl+L: full repaint for TUIs that honor it (and for dtach -r winch
    // redraw paths). Live bytes fan into preReplayChunks while we wait.
    // liveRedrawNudgeMs === 0 skips the wait in unit tests.
    absoluteTuiRecoveryStats.ctrlLInjected += 1;
    this.safeForwardWrite(new Uint8Array([0x0c]));
    if (this.liveRedrawNudgeMs > 0) {
      await this.sleep(Math.max(450, this.liveRedrawNudgeMs * 12));
    }
    if (this.closed) return snapshot;

    const reconnect = this.backend.reconnectTransport?.bind(this.backend);
    if (reconnect) {
      try {
        const result = await reconnect(this.sessionId, {
          reason: 'absolute-tui-frame-refresh',
          // dtach attach-replay of a full Grok frame can take hundreds of ms;
          // a 200ms window was timing out as inconclusive and dropping content.
          livenessTimeoutMs: Math.max(800, this.liveRedrawNudgeMs * 10 || 800),
          actor: 'session-bridge',
        });
        if (result.outcome === 'success' || result.outcome === 'inconclusive') {
          // Attach-replay / live bytes fan out via onData into preReplayChunks
          // (before replaySent) or enqueueOutput (after).
          return snapshot;
        }
        console.warn(
          `[session-bridge] absolute-TUI reconnect for ${this.sessionId} was ${result.outcome}/${result.reason}; falling back to WINCH nudge`,
        );
      } catch (err) {
        console.warn(
          `[session-bridge] absolute-TUI reconnect failed for ${this.sessionId}; falling back to WINCH nudge:`,
          err,
        );
      }
    }

    await this.nudgeLiveRedraw(size.cols, size.rows);
    return snapshot;
  }

  /**
   * Toggle the PTY size by one column so absolute-position TUIs (Grok, Ink)
   * repaint the live viewport after we skipped historical ring replay.
   * No-ops when the bridge is closed or size is degenerate.
   */
  private async nudgeLiveRedraw(cols: number, rows: number): Promise<void> {
    if (this.closed || cols < 2 || rows < 1) return;
    this.applyResizeNow(cols - 1, rows);
    if (this.liveRedrawNudgeMs > 0) {
      await this.sleep(this.liveRedrawNudgeMs);
    }
    if (this.closed) return;
    this.applyResizeNow(cols, rows);
  }

  /**
   * Send a buffer to the WS, contained. ws.send throws synchronously on some
   * socket states; a throw from the onData callback (or the initial replay)
   * would otherwise propagate up to the backend's subscriber loop or to
   * `start()`'s caller. We handle it locally and close the bridge.
   */
  private safeSend(payload: Buffer, enforceBackpressure = false): boolean {
    if (this.ws.readyState !== this.ws.OPEN) return false;
    if (enforceBackpressure) {
      const projectedBufferedBytes = this.getBufferedAmount() + payload.length;
      if (projectedBufferedBytes > this.backpressureHardBytes) {
        this.closeBridgeForFailure(
          `terminal output backpressure exceeded (${projectedBufferedBytes} bytes in replay)`,
        );
        return false;
      }
    }
    try {
      this.ws.send(payload);
      return true;
    } catch (err) {
      console.error(`[session-bridge] ws.send failed for ${this.sessionId}:`, err);
      this.closeBridgeForFailure('ws.send failed');
      return false;
    }
  }

  private async subscribeToDataWithRetry(
    onBytes: (bytes: Uint8Array, source?: TerminalSessionDataSource) => void,
  ): Promise<boolean> {
    for (let attempt = 0; attempt <= ON_DATA_SUBSCRIBE_RETRY_DELAYS_MS.length; attempt++) {
      // A client can disconnect while a retry backoff is sleeping; stop
      // before registering a backend subscriber with no live WS owner.
      if (this.closed) return false;
      try {
        this.unsubscribeData = this.backend.onData(this.sessionId, (
          bytes: Uint8Array,
          source?: TerminalSessionDataSource,
        ) => {
          onBytes(bytes, source);
        });
        return true;
      } catch (err) {
        this.unsubscribeData = null;
        if (this.isBackendSessionFailure(err)) {
          this.closeBridgeForFailure(`session ${this.sessionId} is gone`);
          return false;
        }
        const delayMs = ON_DATA_SUBSCRIBE_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined) {
          console.error(`[session-bridge] onData subscribe failed for ${this.sessionId}:`, err);
          this.closeBridgeForFailure('onData subscribe failed');
          return false;
        }
        console.warn(
          `[session-bridge] onData subscribe failed for ${this.sessionId}; retrying in ${delayMs}ms:`,
          err,
        );
        await this.sleep(delayMs);
      }
    }
    return false;
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private removeReplayOverlap(replay: Uint8Array, chunks: PreReplayChunk[]): PreReplayChunk[] {
    if (chunks.length === 0) return [];
    const buffered = chunks.length === 1
      ? chunks[0].bytes
      : Buffer.concat(chunks.map((chunk) => chunk.bytes));
    // Bytes emitted after subscribe but before capture returns can be present
    // in both places: at the replay snapshot's suffix and the live buffer's
    // prefix. Trim that shared prefix so startup neither drops nor duplicates
    // terminal output.
    const overlap = this.findSuffixPrefixOverlap(replay, buffered);
    if (overlap >= buffered.length) return [];

    let skip = overlap;
    const remaining: PreReplayChunk[] = [];
    for (const chunk of chunks) {
      if (skip >= chunk.bytes.length) {
        skip -= chunk.bytes.length;
        continue;
      }
      remaining.push({
        bytes: chunk.bytes.subarray(skip),
        countsAsLive: chunk.countsAsLive,
        countsAsReplay: chunk.countsAsReplay,
      });
      skip = 0;
    }
    return remaining;
  }

  private findSuffixPrefixOverlap(suffixSource: Uint8Array, prefixSource: Uint8Array): number {
    const maxOverlap = Math.min(suffixSource.length, prefixSource.length);
    for (let length = maxOverlap; length > 0; length--) {
      let matched = true;
      const suffixStart = suffixSource.length - length;
      for (let i = 0; i < length; i++) {
        if (suffixSource[suffixStart + i] !== prefixSource[i]) {
          matched = false;
          break;
        }
      }
      if (matched) return length;
    }
    return 0;
  }

  /**
   * Live PTY output can arrive as a fire-hose of tiny chunks. Queue it briefly
   * so each bridge sends fewer binary frames, and isolate slow sockets with a
   * per-bridge backpressure policy instead of pushing on the shared backend
   * stream.
   */
  private enqueueOutput(bytes: Uint8Array, countsAsLive = true, countsAsReplay = false): void {
    if (this.closed || bytes.length === 0) return;
    const projectedBufferedBytes = this.getBufferedAmount() + this.pendingOutputBytes + bytes.length;
    if (projectedBufferedBytes > this.backpressureHardBytes) {
      this.closeBridgeForFailure(
        `terminal output backpressure exceeded (${projectedBufferedBytes} bytes queued)`,
      );
      return;
    }
    this.pendingOutputChunks.push(Buffer.from(bytes));
    this.pendingOutputBytes += bytes.length;
    this.pendingOutputHasLiveBytes ||= countsAsLive;
    this.pendingOutputHasReplayBytes ||= countsAsReplay;
    this.scheduleOutputFlush(this.outputBatchMs);
  }

  private scheduleOutputFlush(delayMs: number): void {
    if (this.closed || this.outputFlushTimer) return;
    this.outputFlushTimer = setTimeout(() => {
      this.outputFlushTimer = null;
      this.flushOutput();
    }, delayMs);
  }

  private flushOutput(): void {
    if (this.closed || this.pendingOutputBytes === 0) return;
    if (this.ws.readyState !== this.ws.OPEN) return;

    const bufferedAmount = this.getBufferedAmount();
    const projectedBufferedBytes = bufferedAmount + this.pendingOutputBytes;
    if (projectedBufferedBytes > this.backpressureHardBytes) {
      this.closeBridgeForFailure(
        `terminal output backpressure exceeded (${projectedBufferedBytes} bytes queued)`,
      );
      return;
    }

    if (bufferedAmount > this.backpressureSoftBytes) {
      this.scheduleOutputFlush(this.backpressureRetryMs);
      return;
    }

    const payload = this.pendingOutputChunks.length === 1
      ? this.pendingOutputChunks[0]
      : Buffer.concat(this.pendingOutputChunks, this.pendingOutputBytes);
    const hasLiveBytes = this.pendingOutputHasLiveBytes;
    const hasReplayBytes = this.pendingOutputHasReplayBytes;
    this.pendingOutputChunks = [];
    this.pendingOutputBytes = 0;
    this.pendingOutputHasLiveBytes = false;
    this.pendingOutputHasReplayBytes = false;
    if (this.safeSend(payload)) {
      if (hasReplayBytes) this.onBridgeReplay?.(this.sessionId);
      if (hasLiveBytes) this.onBridgeLiveBytes?.(this.sessionId);
    }
  }

  private getBufferedAmount(): number {
    const bufferedAmount = (this.ws as WebSocket & { bufferedAmount?: number }).bufferedAmount;
    return typeof bufferedAmount === 'number' && Number.isFinite(bufferedAmount)
      ? Math.max(0, bufferedAmount)
      : 0;
  }

  /**
   * Fire-and-forget backend.write with its rejection contained. Pre-fix this
   * path was `void this.backend.write(...)` — a rejecting promise escaped as
   * an unhandledRejection, which in Node 15+ terminates the process by
   * default. SessionGoneError / SessionAttachFailedError / WriteTimeoutError
   * all land here; each one retires this bridge rather than crashing the
   * server.
   */
  private safeForwardWrite(bytes: Uint8Array): void {
    if (this.closed) return;
    this.inputWriter.writeInput(this.sessionId, bytes, { reason: 'browser-terminal-input' }).catch((err: unknown) => {
      this.handleBackendRejection(err, 'write');
    });
  }

  /** Same contract as safeForwardWrite but for resize. */
  private safeForwardResize(cols: number, rows: number): void {
    if (this.closed) return;
    this.backend.resize(this.sessionId, cols, rows).catch((err: unknown) => {
      this.handleBackendRejection(err, 'resize');
    });
  }

  /**
   * Forward a browser paste as one bracketed-paste write.
   *
   * The frontend routes multiline / large pastes here (TerminalPanel,
   * kookr #356) instead of letting xterm.js stream raw bytes: streamed raw,
   * every newline in the paste makes the agent TUI submit a prompt, so one
   * pasted JSON blob becomes dozens of prompts.
   *
   * Wrapping the text in DECSET-2004 markers tells the agent TUI "this is one
   * paste" — newlines land as literal characters in its input buffer and the
   * user submits once. The markers are honored by the *child PTY*, which
   * enabled bracketed-paste mode itself; they do not depend on this server
   * (or a late-connecting browser's xterm, whose replay buffer may have
   * wrapped past the child's original DECSET) still tracking that mode.
   *
   * A paste is deliberately not a submit: `onAnyKeystroke` fires (the activity
   * is real) but `onInput` does not — the user still presses Enter separately.
   * Running `notifyInput`'s CR/LF scan over the wrapped bytes would misfire
   * `onInput` for every newline in the blob.
   */
  private forwardPaste(text: string): void {
    if (this.closed) return;
    // Strip embedded paste markers so pasted content cannot break out of the
    // bracketed-paste envelope (the classic bracketed-paste injection).
    const sanitized = text
      .replaceAll(BRACKETED_PASTE_START, '')
      .replaceAll(BRACKETED_PASTE_END, '');
    const bytes = new TextEncoder().encode(
      BRACKETED_PASTE_START + sanitized + BRACKETED_PASTE_END,
    );
    this.safeForwardWrite(bytes);
    this.onAnyKeystroke?.(this.sessionId);
    this.recordOperatorInput({ text: sanitized, paste: true });
  }

  /** Feed operator input to the draft tracker; never lets it break the write path. */
  private recordOperatorInput(input: OperatorDraftInput): void {
    try {
      this.onOperatorInput(this.sessionId, input);
    } catch {
      // Draft tracking is advisory; a failure must not drop keystrokes.
    }
  }

  private handleBackendRejection(err: unknown, op: 'write' | 'resize'): void {
    // Once the bridge is closed, rejections from writes that were already
    // in flight don't add information — just noise. `closed` flips on the
    // first close path (closeBridgeForFailure or ws 'close'), so subsequent
    // rejections get a single no-op instead of duplicate close attempts
    // and duplicate log lines.
    if (this.closed) return;
    if (this.v2) {
      this.v2.close(err instanceof SessionGoneError ? TERMINAL_CLOSE.ended : TERMINAL_CLOSE.unavailable,
        err instanceof SessionGoneError ? 'terminal session ended' : `terminal ${op} unavailable`);
      return;
    }
    if (this.isBackendSessionFailure(err)) {
      // Session genuinely gone from under us — retire this WS.
      console.warn(`[session-bridge] ${op} rejected for ${this.sessionId}: ${String(err)}`);
      this.closeBridgeForFailure(`session ${this.sessionId} is gone`);
      return;
    }
    // Unknown failure (timeout, EIO, …) — log and close the bridge. Keeping
    // it open would let the client keep sending inputs the backend can't
    // deliver, which silently loses keystrokes.
    console.error(`[session-bridge] ${op} failed for ${this.sessionId}:`, err);
    this.closeBridgeForFailure(`${op} failed`);
  }

  /**
   * Typed backend errors that mean "this session is permanently unreachable
   * from this bridge's perspective". Both SessionGoneError (socket gone) and
   * SessionAttachFailedError (reattach cap exhausted) fall in this bucket —
   * keeping the WS open after either one is just silent keystroke loss.
   */
  private isBackendSessionFailure(err: unknown): boolean {
    return err instanceof SessionGoneError || err instanceof SessionAttachFailedError;
  }

  private closeBridgeForFailure(reason: string): void {
    try {
      if (this.ws.readyState === this.ws.OPEN) {
        this.ws.close(1011, reason);
      }
    } catch {
      // ws.close can itself throw on a broken socket. Ignore — the bridge
      // is ending either way.
    }
    try {
      this.dispose();
    } catch (err) {
      // dispose throws are not a reason to cross back into the caller with
      // an exception, but we log for parity with the ws 'close' handler so
      // operators see both paths on the same channel.
      console.error(`[session-bridge] dispose failed for ${this.sessionId}:`, err);
    }
  }

  dispose(): void {
    const wasClosed = this.closed;
    this.closed = true;
    this.v2?.dispose();
    if (this.outputFlushTimer) {
      clearTimeout(this.outputFlushTimer);
      this.outputFlushTimer = null;
    }
    if (this.resizeDebounceTimer) {
      clearTimeout(this.resizeDebounceTimer);
      this.resizeDebounceTimer = null;
    }
    this.debouncedResize = null;
    // Unblock start() if it is still waiting for the browser FitAddon size.
    const pendingResolver = this.initialResizeResolver;
    this.initialResizeResolver = null;
    pendingResolver?.();
    this.pendingOutputChunks = [];
    this.pendingOutputBytes = 0;
    this.pendingOutputHasLiveBytes = false;
    this.pendingOutputHasReplayBytes = false;
    this.unsubscribeData?.();
    this.unsubscribeData = null;
    if (!wasClosed && this.bridgeHealthStarted) {
      this.bridgeHealthStarted = false;
      this.onBridgeClosed?.(this.sessionId);
    }
  }

  private notifyInput(bytes: Uint8Array): void {
    this.onAnyKeystroke?.(this.sessionId);
    this.recordOperatorInput({ text: INPUT_DECODER.decode(bytes) });
    // Fire onInput when the user submits — Enter key. Parity with the v7
    // TerminalBridge behavior used by permission-response detection.
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0x0d /* \r */ || bytes[i] === 0x0a /* \n */) {
        this.onInput?.(this.sessionId);
        return;
      }
    }
  }
}
