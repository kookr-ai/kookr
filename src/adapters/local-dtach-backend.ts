/**
 * LocalDtachBackend — the session I/O hub.
 *
 * V8 (rfc-v8-tmux-removal.md) widens this backend's responsibilities:
 *
 *   - Session lifecycle (create, kill, list, isAlive).
 *   - Persistent per-session attach — one internal node-pty handle per
 *     session, opened in `createSession` and reused for every subsequent
 *     `write` / `captureBytes` / `onData`.
 *   - Per-session 1 MB ring buffer backed by a monotonic `head` counter
 *     (lock-free reads; no torn wraparound). Snapshotted to
 *     `<instanceDir>/rings/<sessionId>.ring` — a single file committed with
 *     one atomic rename (issue #2829) — on the configured flush interval and
 *     once during `close()` so the scrollback survives a Kookr restart that
 *     left the dtach masters running.
 *   - Per-session write mutex with a 2 s timeout that releases on
 *     `pty.write` backpressure so `captureBytes` and other consumers are
 *     never starved.
 *   - Lazy re-attach with a 3-per-60-s cap, surfacing
 *     `session-attach-recovered` on recovery and `session-attach-failed`
 *     on cap exhaustion.
 *   - Manifest pid verification via `/proc/<pid>/exe` + `/proc/<pid>/cmdline`
 *     on Linux, or a `ps` command-line check on macOS (guards against pid
 *     recycling).
 *   - Manifest corruption recovery — on parse failure, the corrupt file is
 *     renamed to `.corrupt-<ts>` and entries are rebuilt from the socket
 *     directory; a `manifest-corrupt` error is emitted.
 *
 * Capability modules (kookr-ai/kookr#1465):
 *   - local-dtach-shared.ts — constants, types, buildDtachSpawn
 *   - local-dtach-process-identity.ts — pid/socket ownership helpers
 *   - local-dtach-stream.ts — attach / ring / write path
 *   - local-dtach-recovery.ts — startup recovery + reconnect
 *
 * See: docs/rfc/rfc-v8-tmux-removal.md
 * See: docs/adr/014-local-dtach-backend.md
 */
import { spawn as spawnChild } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  unlinkSync,
} from 'node:fs';
import { access as fsAccess } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import type { TerminalSessionDataSource } from '../core/ports/terminal-session-stream-port.js';
import type { TerminalSourceRange, TerminalStreamSnapshot } from '../shared/terminal-stream.js';
import {
  isBackendRecoverySignal,
  isRecoverableSessionFault,
  type BackendError,
  type BackendStats,
  type CaptureCurrentFrameOptions,
  type LaunchAbandonedRecoveryResult,
  type RecoverLaunchAbandonedOptions,
  type ReconnectTransportOptions,
  type ReconnectTransportResult,
  type SessionId,
  type SessionSpec,
  type StartupRecoveryState,
  type StartupRecoveryStatus,
  type TerminalBackend,
  type VerifyRecoveredSessionOptions,
  type VerifyRecoveredSessionResult,
} from './terminal-backend.js';
import type {
  TerminalSessionDiagnostics,
  TerminalSessionDiagnosticsSource,
} from './terminal-session-diagnostics.js';
import {
  type DtachManifestEntry,
  DtachManifestStore,
} from './dtach-manifest-store.js';
import { ensureDtachDir } from './dtach-instance-dir.js';
import {
  DEFAULT_RING_FLUSH_INTERVAL_MS,
  DtachRingStore,
  RING_BUFFER_BYTES,
  RING_IDLE_CAPACITY_BYTES,
  enforceRingFleetBudget,
  expandRing,
  ringFleetBudgetSnapshot,
  totalRingFleetBytes,
} from './dtach-ring-store.js';
import { killProcessTree } from './process-tree.js';
import { composeSessionSpawnEnv } from './session-spawn-env.js';
import { buildAgentCpuCommand, validateAgentCpuList } from './agent-cpu-budget.js';
import {
  findAgentPidSync as findAgentPidSyncImpl,
  findDtachMasterPid,
  findDtachMasterPidSync as findDtachMasterPidSyncImpl,
  isDtachMasterProcess,
} from './local-dtach-process-identity.js';
import { LocalDtachRecovery } from './local-dtach-recovery.js';
import {
  type AttachedSession,
  type LocalDtachBackendOptions,
  DEFAULT_MAX_SESSION_ID_LEN,
  DEFAULT_WRITE_TIMEOUT_MS,
  KILL_WAIT_SECONDS,
  RECONNECT_COOLDOWN_MS,
  RINGS_DIRNAME,
  SUN_PATH_LIMIT,
  buildDtachSpawn,
  sleep,
} from './local-dtach-shared.js';
import { LocalDtachStream } from './local-dtach-stream.js';

export type { LocalDtachBackendOptions } from './local-dtach-shared.js';
export { buildDtachSpawn } from './local-dtach-shared.js';

/** How long `getSessionRootPid` reuses a verified master off Linux, where verifying spawns `ps`. */
export const ROOT_PID_VERIFY_TTL_MS = 10_000;

export class LocalDtachBackend implements TerminalBackend, TerminalSessionDiagnosticsSource {
  private readonly instanceDir: string;
  private readonly manifestStore: DtachManifestStore;
  private readonly ringStore: DtachRingStore;
  private readonly dtachBinary: string;
  private readonly agentCpuList: string | undefined;
  private readonly instanceId: string;
  /** Unique process-generation stamp for restart-safe launch handoff markers. */
  private readonly launchCreatorId = randomUUID();
  private readonly writeTimeoutMs: number;
  private readonly reconnectCooldownMs: number;
  /** Fleet sum of ring capacities; `0` disables shrink (issue #1779). */
  private readonly ringFleetBudgetBytes: number;

  /**
   * Per-session in-flight reconnect. A duplicate `reconnectTransport` call
   * while one is running collapses onto the same promise (serialization +
   * idempotency, kookr-ai/kookr#1347).
   */
  private readonly reconnectInFlight = new Map<SessionId, Promise<ReconnectTransportResult>>();
  /** Per-session timestamps of recent completed reconnects, for the cap + cooldown. */
  private readonly reconnectHistory = new Map<SessionId, number[]>();

  /** Sessions whose internal transport is currently being repaired. */
  private readonly recoveryInProgress = new Set<SessionId>();

  /** Active attached sessions (persistent internal attaches). */
  private readonly attached = new Map<SessionId, AttachedSession>();
  /** `<pid>\0<sock>` -> time until which `getSessionRootPid` trusts a verified master (off Linux). */
  private readonly rootPidVerifiedUntil = new Map<string, number>();

  /** Cumulative re-attach counters reported via `getStats`. */
  private readonly reattachCounts: Record<SessionId, number> = {};

  /** Subscribers to structured backend errors. */
  private readonly errorSubscribers = new Set<(err: BackendError) => void>();

  /**
   * The latest fault that is still current, unverified recoveries excepted: those are kept per
   * session below. Kept apart so that the end of one never hides the other; `currentError` picks
   * the most recent of both, by `seq` (the value of `errorCount` when it was recorded).
   */
  private otherFault: { err: BackendError; seq: number } | null = null;
  /**
   * Sessions still reported as `session-recovery-unverified`. The finding says that a session's
   * terminal connection could not be revived after a restart, so it ends when that connection
   * delivers output, or when the session itself ends.
   */
  private readonly unverifiedRecoveries = new Map<
    SessionId,
    { err: Extract<BackendError, { kind: 'session-recovery-unverified' }>; seq: number }
  >();
  private errorCount = 0;
  /** Epoch ms of the most recent recorded fault, or null (issue #2810). */
  private lastErrorAt: number | null = null;
  /** Epoch ms a recovery last cleared the current fault, or null (issue #2810). */
  private lastRecoveredAt: number | null = null;
  /** High-water mark of aggregate writeMutex queue depth (issue #1776). */
  private maxPendingWriters = 0;
  /** Cumulative write-timed-out errors (issue #1776). */
  private writeTimeoutCount = 0;
  /** Cumulative re-attach budget exhaustion faults (issue #3114). */
  private attachFailedCount = 0;
  /** Cumulative ring shrink events under fleet budget pressure (issue #1779). */
  private ringShrinkCount = 0;
  /** Last observed over-budget residual after enforce (issue #1779). */
  private ringFleetOverBudgetBytes = 0;
  /** Exact prior-process launch-abandoned masters reaped during this boot. */
  private launchAbandonedRecoveredCount = 0;
  /** Launch-abandoned candidates that could not be reaped during this boot. */
  private launchAbandonedRecoveryFailureCount = 0;

  /** Periodic ring-buffer snapshot timer; null after `close()`. */
  private flushTimer: NodeJS.Timeout | null = null;

  /** True after `close()` has torn down the backend. Prevents double-close. */
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private readonly asyncRingPersistence: boolean;

  /**
   * Stable outcome of constructor-time startup recovery (issue #2828). Starts
   * `pending`; `runStartupRecovery` flips it to `succeeded`, or to `failed` with
   * `startupRecoveryError` set, when recovery settles. Unlike the transient
   * `lastError`, this is never overwritten by later errors, so it is the stable
   * current recovery state an operator reads to distinguish a degraded backend.
   */
  private startupRecoveryStatus: StartupRecoveryStatus = 'pending';
  private startupRecoveryError: string | null = null;
  /**
   * Settles (never rejects) when startup recovery finishes — on both success and
   * contained failure. A caller that needs to synchronize on recovery (the tests
   * do) awaits this instead of racing an arbitrary timer against the old
   * fire-and-forget recovery.
   */
  private readonly startupRecoverySettled: Promise<void>;
  /** Resolves in-flight recovery waits immediately when shutdown starts. */
  private readonly closeWaiters = new Set<() => void>();

  private readonly stream: LocalDtachStream;
  private readonly recovery: LocalDtachRecovery;

  constructor(options: LocalDtachBackendOptions = {}) {
    this.asyncRingPersistence = options.asyncRingPersistence === true;
    this.instanceId = options.instanceId ?? 'default';
    this.dtachBinary = options.dtachBinary ?? 'dtach';
    this.agentCpuList = validateAgentCpuList(options.agentCpuList, process.platform);
    this.writeTimeoutMs = options.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
    this.reconnectCooldownMs = options.reconnectCooldownMs ?? RECONNECT_COOLDOWN_MS;
    this.ringFleetBudgetBytes = options.ringFleetBudgetBytes ?? 0;

    // On macOS, `os.tmpdir()` returns `/var/folders/<XX>/<hash>/T` (~48 chars).
    // Combined with `kookr-dtach/<uid>/<instanceId>/<sessionId>.sock`, that
    // overflows macOS's 103-byte `sun_path` limit on any standard install.
    // `/tmp` is writable on both Linux and macOS (a symlink to `/private/tmp`
    // there) and keeps every realistic socket path well under the limit.
    const baseDir =
      options.socketDir ?? join('/tmp', 'kookr-dtach', String(process.getuid?.() ?? 'unknown'));
    this.instanceDir = join(baseDir, this.instanceId);
    ensureDtachDir(this.instanceDir);
    this.manifestStore = new DtachManifestStore(join(this.instanceDir, 'manifest.json'), this.instanceId);
    this.ringStore = new DtachRingStore(join(this.instanceDir, RINGS_DIRNAME), {
      asyncPersistence: options.asyncRingPersistence,
    });

    this.stream = new LocalDtachStream({
      attached: this.attached,
      ringStore: this.ringStore,
      manifestStore: this.manifestStore,
      dtachBinary: this.dtachBinary,
      writeTimeoutMs: this.writeTimeoutMs,
      reattachCounts: this.reattachCounts,
      isClosed: () => this.closed,
      emitError: (err) => this.emitError(err),
      observeWriteQueueDepth: () => this.observeWriteQueueDepth(),
      onRingStateChanged: () => this.enforceRingFleetBudget(),
      onLiveOutput: (id) => this.resolveUnverifiedRecovery(id, 'output'),
      tryExpandRing: (sess) => this.tryExpandRing(sess),
      ringObserver: options.ringObserver,
    });
    this.recovery = new LocalDtachRecovery({
      attached: this.attached,
      manifestStore: this.manifestStore,
      ringStore: this.ringStore,
      reconnectInFlight: this.reconnectInFlight,
      reconnectHistory: this.reconnectHistory,
      recoveryInProgress: this.recoveryInProgress,
      closeWaiters: this.closeWaiters,
      reconnectCooldownMs: this.reconnectCooldownMs,
      instanceDir: this.instanceDir,
      instanceId: this.instanceId,
      launchCreatorId: this.launchCreatorId,
      dtachBinary: this.dtachBinary,
      isClosed: () => this.closed,
      emitError: (err) => this.emitError(err),
      raceWithClose: (operation) => this.raceWithClose(operation),
      // Dynamic property lookup so characterization tests can monkey-patch
      // these private methods on the façade instance.
      createAttachedState: (id, sock) => this.createAttachedState(id, sock),
      attachPtyInto: (sess, sock, initialSize, suppress, classify) =>
        this.attachPtyInto(sess, sock, initialSize, suppress, classify),
      disposeAttachChildOnly: (sess) => this.disposeAttachChildOnly(sess),
      killSession: (id) => this.killSession(id),
    });

    // Startup recovery is fire-once, but its rejection must not escape the
    // backend boundary as an unhandled promise rejection nor leave a silent
    // partial startup (issue #2828). `runStartupRecovery` contains any failure
    // (ENOSPC, unwritable/corrupt manifest rebuild) into a stable, observable
    // state and a structured `startup-recovery-failed` error. It never rejects,
    // so the stored promise is a clean await point rather than a `void` cast.
    this.startupRecoverySettled = this.runStartupRecovery();

    const flushInterval = options.ringFlushIntervalMs ?? DEFAULT_RING_FLUSH_INTERVAL_MS;
    this.flushTimer = setInterval(() => {
      void this.stream.flushAllRings();
      // Re-check budget on the flush cadence so idle rings that aged out of
      // recent activity can be reclaimed even when no new sessions attach.
      this.enforceRingFleetBudget();
    }, flushInterval);
    // Don't keep the event loop alive just for the flush timer.
    this.flushTimer.unref?.();
  }

  /**
   * When fleet capacity exceeds {@link ringFleetBudgetBytes}, shrink
   * least-recently-active rings to {@link RING_IDLE_CAPACITY_BYTES}. Each
   * shrink first saves the full ring to a pre-shrink snapshot that the
   * periodic flush never overwrites, so a restart still restores the full
   * scrollback (issue #3565).
   */
  private enforceRingFleetBudget(): void {
    if (!(this.ringFleetBudgetBytes > 0) || this.closed) {
      this.ringFleetOverBudgetBytes = 0;
      return;
    }
    const total = totalRingFleetBytes(this.attached.values());
    if (total <= this.ringFleetBudgetBytes) {
      this.ringFleetOverBudgetBytes = 0;
      return;
    }
    const result = enforceRingFleetBudget(
      this.attached.values(),
      this.ringFleetBudgetBytes,
      RING_IDLE_CAPACITY_BYTES,
      (sess, capacity) => this.ringStore.shrink(sess, capacity),
    );
    this.ringShrinkCount += result.shrunk;
    this.ringFleetOverBudgetBytes = result.overBudgetBytes;
  }

  /**
   * Expand a shrunken ring back to full capacity when the fleet has room
   * (active sessions regain full scrollback under budget).
   */
  private tryExpandRing(sess: AttachedSession): boolean {
    if (sess.ringBuffer.length >= RING_BUFFER_BYTES) return false;
    const budget = this.ringFleetBudgetBytes;
    if (budget > 0) {
      const total = totalRingFleetBytes(this.attached.values());
      const projected = total - sess.ringBuffer.length + RING_BUFFER_BYTES;
      if (projected > budget) return false;
    }
    return expandRing(sess, RING_BUFFER_BYTES);
  }

  /**
   * Gracefully tear down this backend. Stops the periodic flush timer, runs a
   * final flush so in-flight bytes land on disk, and disposes every internal
   * attach child. The dtach masters themselves are not killed — they were
   * spawned via `setsid` and survive this call so the next Kookr restart can
   * re-attach to them. Idempotent.
   */
  close(): void {
    if (this.asyncRingPersistence) { void this.closeAndDrain(); return; }
    if (this.closed) return;
    this.closed = true;
    void this.stopTimerAndFlush();
  }

  /**
   * Stop the periodic flush, persist every dirty ring, and dispose attaches.
   * Resolves once the final manifest size write has landed.
   */
  private stopTimerAndFlush(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    // Final flush first so disposal can't race the last snapshot.
    const sizesSaved = this.stream.flushAllRings();
    for (const resolve of this.closeWaiters) resolve();
    this.closeWaiters.clear();
    this.recoveryInProgress.clear();
    for (const id of [...this.attached.keys()]) {
      this.stream.disposeAttach(id);
    }
    return sizesSaved;
  }

  /** Freeze ring producers, drain older writes, then persist the final snapshot. */
  closeAndDrain(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.closed) return this.ringStore.drain();
    this.closed = true;
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    // Preserve ring state while preventing new output or resize-triggered
    // flushes from racing the drain. The dtach masters continue running.
    for (const session of this.attached.values()) this.stream.disposeAttachChildOnly(session);
    this.closePromise = (async () => {
      await this.ringStore.drain();
      await Promise.all([this.stopTimerAndFlush(), this.ringStore.drain()]);
    })();
    return this.closePromise;
  }

  getPersistenceStats() { return this.ringStore.persistenceStats(); }

  // ─── TerminalBackend surface ────────────────────────────────────────────

  async createSession(spec: SessionSpec): Promise<void> {
    this.validateSessionId(spec.id);
    // The instance directory was created at construction time, but it lives in
    // /tmp and can be swept away while the server runs. Re-create it here so
    // the pending-manifest write below — the step that used to fail closed and
    // brick every later launch — has a directory to land in (kookr-ai/kookr#3042).
    //
    // This does NOT guarantee the directory still exists when dtach binds its
    // socket further down: the manifest write is awaited in between, so a sweep
    // inside that window is still possible. That case is already survivable —
    // `waitForSocket` times out, the manifest entry is removed, and the next
    // launch re-creates the directory and succeeds.
    ensureDtachDir(this.instanceDir);
    const sock = this.socketPathFor(spec.id);

    // Step 1: write `pending` manifest entry before spawn so a mid-spawn crash
    // is recoverable.
    const startedAt = new Date().toISOString();
    await this.manifestStore.update((manifest) => {
      manifest.entries = manifest.entries.filter((e) => e.sessionId !== spec.id);
      manifest.entries.push({
        sessionId: spec.id,
        pid: -1,
        startedAt,
        status: 'pending',
        sock,
        launchState: 'unadopted',
        launchCreatorId: this.launchCreatorId,
      });
    });

    // Step 2: spawn the dtach master so it outlives this Kookr process.
    const agentCommand = buildAgentCpuCommand(spec.command, spec.args, this.agentCpuList);
    const dtachArgs = ['-n', sock, '-r', 'winch', '-E', agentCommand.command, ...agentCommand.args];
    const { command, args } = buildDtachSpawn(process.platform, this.dtachBinary, dtachArgs);
    // `envMode: 'replace'` gives the caller an exact allowlisted child env (the
    // Grok adapter uses it to keep server secrets out of the agent process);
    // the default 'inherit' preserves the historical `{...process.env, ...}`
    // merge for Claude Code / Codex CLI, minus the server's own process-tree
    // markers. dtach itself is exec'd with the same env, so a 'replace' caller
    // must include PATH so the multiplexer resolves. See session-spawn-env.ts
    // for the composition order; this is the final spawn choke point, so
    // neither an inherited nor an explicit TERM=dumb can reach a PTY-backed
    // Codex session.
    const env = composeSessionSpawnEnv({ specEnv: spec.env, envMode: spec.envMode });
    try {
      this.assertExecutableAvailable(spec.id, this.dtachBinary, env);
      if (this.agentCpuList) this.assertExecutableAvailable(spec.id, 'taskset', env);
      if (command !== this.dtachBinary) this.assertExecutableAvailable(spec.id, command, env);
    } catch (err) {
      await this.removeManifestEntry(spec.id);
      throw err;
    }
    const child = spawnChild(command, args, {
      env,
      cwd: spec.cwd ?? process.cwd(),
      stdio: 'ignore',
      detached: true,
    });

    const spawnError = new Promise<never>((_, reject) => {
      child.once('error', (err: NodeJS.ErrnoException) => {
        reject(this.dtachUnavailableError(spec.id, command, err.code, err));
      });
    });
    child.unref();

    // Step 3: wait for socket.
    try {
      await Promise.race([this.waitForSocket(sock, spec.id), spawnError]);
    } catch (err) {
      await this.removeManifestEntry(spec.id);
      throw err;
    }

    // Step 4: resolve dtach master pid (best-effort; -1 ok).
    const masterPid = await findDtachMasterPid(sock, this.dtachBinary);

    // Step 5: flip manifest → active.
    await this.manifestStore.update((manifest) => {
      const entry = manifest.entries.find((e) => e.sessionId === spec.id);
      if (entry) {
        entry.status = 'active';
        entry.pid = masterPid;
      }
    });

    // Step 6: open the persistent internal attach. From this point all I/O
    // flows through `this.attached.get(id)`.
    this.stream.openAttach(spec.id, sock, spec.size, true);
  }

  async listSessions(): Promise<SessionId[]> {
    const manifest = this.manifestStore.read();
    return manifest.entries
      .filter((e) => e.status === 'active' || e.status === 'recovered')
      .map((e) => e.sessionId);
  }

  async isAlive(id: SessionId): Promise<boolean> {
    const entry = await this.readEntry(id);
    if (!entry || entry.status === 'pending') return false;
    // Use async fs so a stuck filesystem (WSL fuse, NFS) does not block the
    // event loop and so callers can race the probe against a timeout.
    try {
      await fsAccess(entry.sock);
    } catch {
      return false;
    }
    if (entry.pid > 0) {
      try {
        process.kill(entry.pid, 0);
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }

  async killSession(id: SessionId): Promise<void> {
    const entry = await this.readEntry(id);
    // Always dispose any internal attach, even if the manifest has no entry
    // (e.g. in recovery scenarios). Remove persisted ring files inline so a
    // concurrent flush tick can't resurrect them — `disposeAttach` has already
    // removed the session from `this.attached`, so `flushAllRings` won't see
    // it either.
    this.stream.disposeAttach(id);
    this.resolveUnverifiedRecovery(id, 'session-ended');
    await this.ringStore.remove(id);

    if (!entry) return;

    // Only ever signal a VERIFIED master (kookr-ai/kookr#4352); see
    // resolveVerifiedMasterPid for the recycled-pid and pid -1 fallbacks.
    const masterPid = this.resolveVerifiedMasterPid(entry);

    // Reap the master AND its descendant tree. dtach forks the agent
    // (`claude`/`codex`) into its own session, so the agent is NOT in the
    // master's process group — signalling the master alone leaks the agent,
    // which ignores the pty's SIGHUP and survives reparented to init
    // (kookr-ai/kookr#784). killProcessTree snapshots the descendants from
    // /proc first, then SIGTERM → grace → SIGKILL.
    if (masterPid > 0) {
      await killProcessTree(masterPid, { graceMs: KILL_WAIT_SECONDS * 1000 });
    }

    if (existsSync(entry.sock)) {
      try {
        unlinkSync(entry.sock);
      } catch {
        // fine
      }
    }
    await this.manifestStore.update((manifest) => {
      manifest.entries = manifest.entries.filter((e) => e.sessionId !== id);
    });
    // Again: a post-restart check still running for this session may have reported it meanwhile.
    this.resolveUnverifiedRecovery(id, 'session-ended');
  }

  async write(id: SessionId, data: Uint8Array): Promise<void> {
    const sess = this.stream.ensureWritable(id);
    await this.stream.runUnderMutex(sess, () => this.stream.writeWithTimeout(sess, data));
  }

  async writeSequence(id: SessionId, payloads: Uint8Array[]): Promise<void> {
    if (payloads.length === 0) return;
    const sess = this.stream.ensureWritable(id);
    await this.stream.runUnderMutex(sess, async () => {
      for (const payload of payloads) {
        await this.stream.writeWithTimeout(sess, payload);
      }
    });
  }

  async captureBytes(id: SessionId, maxBytes: number = RING_BUFFER_BYTES): Promise<Uint8Array> {
    return this.stream.captureBytes(id, maxBytes);
  }

  async captureStreamSnapshot(id: SessionId, maxBytes: number = RING_BUFFER_BYTES): Promise<TerminalStreamSnapshot> {
    return this.stream.captureStreamSnapshot(id, maxBytes);
  }

  async captureCurrentFrame(
    id: SessionId,
    options: CaptureCurrentFrameOptions = {},
  ): Promise<Uint8Array> {
    return this.stream.captureCurrentFrame(id, options);
  }

  onData(id: SessionId, cb: (data: Uint8Array, source?: TerminalSessionDataSource, range?: TerminalSourceRange) => void): () => void {
    const sess = this.stream.ensureReadable(id);
    sess.dataSubscribers.add(cb);
    return () => {
      sess.dataSubscribers.delete(cb);
    };
  }

  onBackendError(cb: (err: BackendError) => void): () => void {
    this.errorSubscribers.add(cb);
    return () => {
      this.errorSubscribers.delete(cb);
    };
  }

  async resize(id: SessionId, cols: number, rows: number): Promise<void> {
    const sess = this.stream.ensureWritable(id);
    // Remember the size even if the attach is currently detached — the size
    // will be reapplied to the next pty by `attachPtyInto` so re-attaches
    // keep the viewport stable.
    this.stream.setGeometry(sess, { cols, rows });
    if (!sess.pty) return;
    try {
      sess.pty.resize(cols, rows);
    } catch {
      // attach raced with exit; ignore.
    }
  }

  async reconnectTransport(
    id: SessionId,
    options: ReconnectTransportOptions = {},
  ): Promise<ReconnectTransportResult> {
    return this.recovery.reconnectTransport(id, options);
  }

  async verifyRecoveredSession(
    id: SessionId,
    options: VerifyRecoveredSessionOptions,
  ): Promise<VerifyRecoveredSessionResult> {
    return this.recovery.verifyRecoveredSession(id, options);
  }

  async recoverLaunchAbandonedSessions(
    durablyAdoptedSessionIds: ReadonlySet<SessionId>,
    options: RecoverLaunchAbandonedOptions = {},
  ): Promise<LaunchAbandonedRecoveryResult> {
    await this.whenStartupRecoverySettled();
    const result = await this.recovery.recoverLaunchAbandonedSessions(
      durablyAdoptedSessionIds,
      options,
    );
    this.launchAbandonedRecoveredCount += result.recoveredSessionIds.length;
    this.launchAbandonedRecoveryFailureCount += result.failures.length;
    for (const id of result.recoveredSessionIds) {
      this.emitError({ kind: 'launch-abandoned-recovered', id });
    }
    for (const failure of result.failures) {
      this.emitError({
        kind: 'launch-abandoned-recovery-failed',
        id: failure.sessionId,
        error: failure.error,
      });
    }
    return result;
  }

  getStats(): BackendStats {
    let pending = 0;
    for (const s of this.attached.values()) pending += s.pendingWriters;
    const ringSnap = ringFleetBudgetSnapshot(this.attached.values(), this.ringFleetBudgetBytes);
    return {
      attachedSessions: this.attached.size,
      reattachCounts: { ...this.reattachCounts },
      pendingWriters: pending,
      maxPendingWriters: this.maxPendingWriters,
      writeTimeoutCount: this.writeTimeoutCount,
      attachFailedCount: this.attachFailedCount,
      lastError: this.currentError(),
      errorCount: this.errorCount,
      lastErrorAt: this.lastErrorAt,
      lastRecoveredAt: this.lastRecoveredAt,
      ringFleetBytes: ringSnap.totalBytes,
      ringFleetBudgetBytes: ringSnap.budgetBytes,
      ringFleetOverBudgetBytes: this.ringFleetBudgetBytes > 0
        ? Math.max(ringSnap.overBudgetBytes, this.ringFleetOverBudgetBytes)
        : 0,
      ringShrunkenSessions: ringSnap.shrunkenSessions,
      ringShrinkCount: this.ringShrinkCount,
      startupRecoveryState: this.getStartupRecoveryState(),
      launchAbandonedRecoveredCount: this.launchAbandonedRecoveredCount,
      launchAbandonedRecoveryFailureCount: this.launchAbandonedRecoveryFailureCount,
    };
  }

  /**
   * Wall-clock ms since epoch this session's manifest entry was created, or
   * `null` when there is no entry or `startedAt` fails to parse. Used by the
   * orphan/terminal-task session reaper (issue #1720) to age-gate reaping.
   */
  async getSessionRootPid(id: SessionId): Promise<number | null> {
    const entry = await this.readEntry(id);
    if (!entry || entry.status === 'pending') return null;
    // Never report an unverified manifest pid: it may have been recycled by an
    // unrelated host process (kookr-ai/kookr#4352, #4374).
    const pid = this.verifiedRootPid(entry);
    return pid > 0 ? pid : null;
  }

  /**
   * `verifiedManifestMasterPid` for the polled root-pid read. Off Linux the
   * check spawns `ps` synchronously (no `/proc`), and the job snapshotter calls
   * this once per live session on every pass (issue #4406). A master that was
   * verified a moment ago is almost certainly still the same process, so a
   * positive result is reused for {@link ROOT_PID_VERIFY_TTL_MS}. If the master
   * dies and the OS hands its pid to another process inside that window, that
   * pid is reported for at most that long; the snapshotter only lists the jobs
   * under it and never signals it. A failed check is never cached, and neither
   * is a pid found by a socket scan (`entry.pid <= 0`). Linux reads `/proc`,
   * which is cheap, and keeps checking every time.
   */
  private verifiedRootPid(entry: DtachManifestEntry): number {
    if (process.platform === 'linux') return this.verifiedManifestMasterPid(entry);
    const key = `${entry.pid}\0${entry.sock}`;
    const now = Date.now();
    const cachedUntil = this.rootPidVerifiedUntil.get(key);
    if (cachedUntil !== undefined && now < cachedUntil && entry.pid > 0) return entry.pid;
    const pid = this.verifiedManifestMasterPid(entry);
    if (pid > 0 && entry.pid > 0) {
      for (const [k, until] of this.rootPidVerifiedUntil) if (until <= now) this.rootPidVerifiedUntil.delete(k);
      this.rootPidVerifiedUntil.set(key, now + ROOT_PID_VERIFY_TTL_MS);
    } else {
      this.rootPidVerifiedUntil.delete(key);
    }
    return pid;
  }

  async getSessionStartedAt(id: SessionId): Promise<number | null> {
    const entry = await this.readEntry(id);
    if (!entry) return null;
    const parsed = Date.parse(entry.startedAt);
    return Number.isNaN(parsed) ? null : parsed;
  }

  /**
   * Absolute path to this backend's dtach socket/manifest directory
   * (`/tmp/kookr-dtach/<uid>/<instanceId>`). Used by the stale-attach-client
   * reaper (issue #1720) to scope its process-table scan to sessions THIS
   * instance owns — never another port's sessions or a user's own terminal.
   */
  getInstanceDir(): string {
    return this.instanceDir;
  }

  getSessionDiagnostics(id: SessionId): TerminalSessionDiagnostics | null {
    const entry = this.manifestStore.read().entries.find((candidate) => candidate.sessionId === id);
    const sess = this.attached.get(id);
    if (!entry && !sess) return null;

    const socketPresent = entry ? existsSync(entry.sock) : null;
    // Only a verified `dtach -n <sock>` master is reported: a recycled manifest
    // pid must not show up as the session's master (kookr-ai/kookr#4374).
    const resolvedMasterPid = entry ? this.verifiedManifestMasterPid(entry) : -1;
    const masterPid = resolvedMasterPid > 0 ? resolvedMasterPid : null;
    // A manifest pid that no longer verifies means the recorded master is
    // gone: identity is false, as before.
    // A recovered manifest can lack a PID when the platform has no /proc
    // process table (notably macOS). The owned socket is useful best-effort
    // identity evidence there; on Linux an unresolved PID remains unknown
    // rather than being turned into either a false live or false lost state.
    const identityVerified = entry === undefined
      ? null
      : masterPid !== null
        ? socketPresent === true
        : entry.pid > 0 || socketPresent === false ? false : null;
    return {
      sessionId: id,
      socketPresent,
      identityVerified,
      masterPid,
      // Agent PID lookup scans the full process table and is only needed for
      // explicit reconnect/recovery audit results, not health classification.
      agentPid: null,
      attachChildAlive: sess ? sess.pty !== null : null,
      recoveryInProgress: this.recoveryInProgress.has(id),
      attachGeneration: sess?.attachGeneration ?? 0,
      reattachCount: sess?.reattachCount ?? 0,
      ringHead: sess?.ringHead ?? 0,
      lastByteAt: sess?.lastByteAt ?? null,
      lastAttachAt: sess?.lastAttachAt ?? null,
    };
  }

  // ─── Internal hooks (characterization tests monkey-patch these) ─────────

  /** @internal Exposed via cast for tests; delegates to stream collaborator. */
  private createAttachedState(id: SessionId, sock: string): AttachedSession {
    return this.stream.createAttachedState(id, sock);
  }

  /** @internal Exposed via cast for tests; delegates to stream collaborator. */
  private attachPtyInto(
    sess: AttachedSession,
    sock: string,
    initialSize?: { cols: number; rows: number },
    suppressAttachReplay = false,
    classifyFirstChunkAsReplay = true,
  ): void {
    this.stream.attachPtyInto(sess, sock, initialSize, suppressAttachReplay, classifyFirstChunkAsReplay);
  }

  /** @internal Exposed via cast for tests; delegates to stream collaborator. */
  private disposeAttachChildOnly(sess: AttachedSession): void {
    this.stream.disposeAttachChildOnly(sess);
  }

  /**
   * The session's dtach master pid, verified (dtach executable, `-n`, exact
   * socket), or -1. The manifest pid is used only when it still verifies: it
   * may have been recycled by an unrelated host process (kookr-ai/kookr#4352).
   * Otherwise — recycled, dead, or a recovered entry with pid -1 — fall back
   * to a live scan keyed on the socket path, which only returns verified
   * masters. The socket file is not required, so a live master whose socket
   * was deleted is still found (kookr-ai/kookr#784).
   */
  private resolveVerifiedMasterPid(entry: DtachManifestEntry): number {
    if (entry.pid > 0 && isDtachMasterProcess(entry.pid, entry.sock, this.dtachBinary)) {
      return entry.pid;
    }
    return this.findDtachMasterPidSync(entry.sock);
  }

  /**
   * Read-path variant of {@link resolveVerifiedMasterPid} for diagnostics and
   * job snapshots, which are polled: a positive manifest pid is returned only
   * when it still verifies, else -1, with no process-table scan. Only an
   * entry without a pid (-1, e.g. recovered on a host where the scan failed)
   * is resolved by the socket-keyed scan, as before (kookr-ai/kookr#4374).
   */
  private verifiedManifestMasterPid(entry: DtachManifestEntry): number {
    if (entry.pid > 0) {
      return isDtachMasterProcess(entry.pid, entry.sock, this.dtachBinary) ? entry.pid : -1;
    }
    return this.findDtachMasterPidSync(entry.sock);
  }

  /** @internal Exposed via cast for tests; delegates to process-identity module. */
  private findDtachMasterPidSync(sock: string): number {
    return findDtachMasterPidSyncImpl(sock, this.dtachBinary);
  }

  /** @internal Exposed via cast for tests; delegates to process-identity module. */
  private findAgentPidSync(masterPid: number): number | null {
    return findAgentPidSyncImpl(masterPid);
  }

  // ─── Startup recovery containment (issue #2828) ─────────────────────────

  /**
   * Run constructor-time startup recovery exactly once and contain any failure.
   *
   * The old `void this.recovery.recoverOnStartup()` let a rejection — a disk-full
   * `ENOSPC`, an unwritable instance dir, a corrupt-manifest rebuild that cannot
   * be persisted — escape as an unhandled promise rejection while the operator
   * saw no stable recovery state. Here the failure is contained into a durable
   * state (`startupRecoveryStatus`/`startupRecoveryError`) and a structured
   * `startup-recovery-failed` error (which bumps the cumulative `errorCount` and
   * `lastError` like every other backend fault). Recovery is not retried: it is a
   * single bounded pass, so containment adds no duplicate work or unbounded
   * resource growth. The backend stays fail-open — new `createSession` calls are
   * unaffected — so the catch never masks an otherwise-usable backend.
   */
  private async runStartupRecovery(): Promise<void> {
    try {
      await this.recovery.recoverOnStartup();
      this.startupRecoveryStatus = 'succeeded';
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.startupRecoveryStatus = 'failed';
      this.startupRecoveryError = reason;
      this.emitError({ kind: 'startup-recovery-failed', reason });
    }
  }

  /**
   * Await startup-recovery completion. Resolves on both success and contained
   * failure and never rejects, so a caller can synchronize on recovery instead
   * of racing a fixed timer against the async startup pass. Currently a
   * test-support / observability seam — no production path awaits it.
   */
  whenStartupRecoverySettled(): Promise<void> {
    return this.startupRecoverySettled;
  }

  /** Stable current startup-recovery state (issue #2828). */
  getStartupRecoveryState(): StartupRecoveryState {
    return { status: this.startupRecoveryStatus, error: this.startupRecoveryError };
  }

  // ─── Error emission ─────────────────────────────────────────────────────

  /** The most recent fault that is still current, or null. */
  private currentError(): BackendError | null {
    let latest = this.otherFault;
    for (const finding of this.unverifiedRecoveries.values()) {
      if (!latest || finding.seq > latest.seq) latest = finding;
    }
    return latest?.err ?? null;
  }

  /**
   * Withdraw a session's `session-recovery-unverified` finding. A healthy agent that is quiet during
   * the few seconds of the post-restart check (waiting for a background job, or for its model) gets
   * that finding too, and it used to keep `/api/health` on `degraded` until the next restart, even
   * after the session had ended. Counters are kept.
   *
   * Output proves only that the connection works, so it does not withdraw a finding about anything
   * else (`identity-unverified`). It counts as a recovery (`lastRecoveredAt`); ending does not.
   */
  private resolveUnverifiedRecovery(id: SessionId, cause: 'output' | 'session-ended'): void {
    const finding = this.unverifiedRecoveries.get(id);
    if (!finding) return;
    if (cause === 'output') {
      const { failureReason } = finding.err;
      if (failureReason !== 'no-liveness-after-repair' && failureReason !== 'attach-spawn-failed') return;
      this.lastRecoveredAt = Date.now();
    }
    this.unverifiedRecoveries.delete(id);
  }

  private emitError(err: BackendError): void {
    if (isBackendRecoverySignal(err)) {
      // A recovery signal is a proven success, not an incident: it never bumps
      // errorCount. If it resolves the *current* recoverable transient fault for
      // the same session, clear the sticky current-error projection so a
      // recovered backend stops reporting `degraded` from a stale `lastError`
      // (issue #2810). `errorCount`/`lastErrorAt` are retained so a flapping
      // session stays visible for diagnosis.
      if (
        this.otherFault &&
        isRecoverableSessionFault(this.otherFault.err) &&
        this.otherFault.err.id === err.id
      ) {
        this.otherFault = null;
        this.lastRecoveredAt = Date.now();
      }
    } else {
      // A fault: record it as the current projection and advance the monotonic
      // incident counter + timestamp.
      this.errorCount += 1;
      if (err.kind === 'session-recovery-unverified') {
        this.unverifiedRecoveries.set(err.id, { err, seq: this.errorCount });
      } else {
        this.otherFault = { err, seq: this.errorCount };
      }
      this.lastErrorAt = Date.now();
      if (err.kind === 'write-timed-out') this.writeTimeoutCount += 1;
      if (err.kind === 'session-attach-failed') this.attachFailedCount += 1;
    }
    for (const cb of this.errorSubscribers) {
      try {
        cb(err);
      } catch {
        // subscriber threw — keep serving others
      }
    }
  }

  /** Recompute aggregate writeMutex depth and bump the process high-water mark. */
  private observeWriteQueueDepth(): void {
    let pending = 0;
    for (const s of this.attached.values()) pending += s.pendingWriters;
    if (pending > this.maxPendingWriters) this.maxPendingWriters = pending;
  }

  // ─── Helpers ────────────────────────────────────────────────────────────

  private socketPathFor(id: SessionId): string {
    return join(this.instanceDir, `${id}.sock`);
  }

  private validateSessionId(id: SessionId): void {
    if (!id || id.length === 0) throw new Error('session id cannot be empty');
    if (id.length > DEFAULT_MAX_SESSION_ID_LEN) {
      throw new Error(
        `session id too long (${id.length} > ${DEFAULT_MAX_SESSION_ID_LEN}); would risk overflowing the platform sun_path limit (${SUN_PATH_LIMIT} bytes on ${process.platform})`,
      );
    }
    const projected = this.socketPathFor(id).length;
    if (projected > SUN_PATH_LIMIT) {
      throw new Error(
        `socket path would be ${projected} bytes, exceeding the ${SUN_PATH_LIMIT}-byte sun_path limit on ${process.platform}; pass a shorter socketDir option or use a shorter instanceId`,
      );
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
      throw new Error(`session id must match [a-zA-Z0-9_-]+ (got ${id})`);
    }
  }

  private async readEntry(id: SessionId): Promise<DtachManifestEntry | null> {
    return this.manifestStore.getEntry(id);
  }

  private dtachUnavailableError(
    id: SessionId,
    binary: string,
    detail?: string,
    cause?: Error,
  ): Error {
    const suffix = detail ? ` (${detail})` : '';
    this.emitError({ kind: 'dtach-unavailable', binary });
    const error = new Error(
      `dtach master spawn failed for session ${id}: ${binary} not found or not executable${suffix}`,
    );
    if (cause) error.cause = cause;
    return error;
  }

  private assertExecutableAvailable(id: SessionId, binary: string, env: NodeJS.ProcessEnv): void {
    if (binary.includes('/')) {
      this.assertExecutablePath(id, binary, binary);
      return;
    }

    const pathValue = env.PATH ?? '';
    for (const dir of pathValue.split(delimiter)) {
      const candidate = join(dir || '.', binary);
      try {
        accessSync(candidate, fsConstants.X_OK);
        return;
      } catch {
        // Keep searching PATH.
      }
    }
    throw this.dtachUnavailableError(id, binary, 'ENOENT');
  }

  private assertExecutablePath(id: SessionId, path: string, binary: string): void {
    try {
      accessSync(path, fsConstants.X_OK);
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : undefined;
      throw this.dtachUnavailableError(id, binary, code, err instanceof Error ? err : undefined);
    }
  }

  private async raceWithClose<T>(operation: Promise<T>): Promise<T | 'backend-closed'> {
    if (this.closed) return 'backend-closed';
    let resolveClosed!: () => void;
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const onClose = () => resolveClosed();
    this.closeWaiters.add(onClose);
    try {
      return await Promise.race([operation, closed.then(() => 'backend-closed' as const)]);
    } finally {
      this.closeWaiters.delete(onClose);
    }
  }

  private async removeManifestEntry(id: SessionId): Promise<void> {
    await this.manifestStore.update((manifest) => {
      manifest.entries = manifest.entries.filter((e) => e.sessionId !== id);
    });
  }

  private async waitForSocket(sock: string, id: SessionId): Promise<void> {
    const deadline = Date.now() + 3_000;
    while (!existsSync(sock) && Date.now() < deadline) {
      await sleep(25);
    }
    if (!existsSync(sock)) {
      throw new Error(`dtach socket did not appear for session ${id}`);
    }
  }
}
