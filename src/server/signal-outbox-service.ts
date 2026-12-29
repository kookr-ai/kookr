/**
 * Background drain for the durable agent-side signal outbox (issue #1541).
 *
 * When agents raise `kookr signal <verb>` while the daemon is down, the CLI
 * write-behinds the signal under `~/.kookr/playbook-state/signal-outbox/`.
 * This service flushes that spool on boot and on a short interval by applying
 * each entry directly against the local TaskStore (no HTTP hop — same process).
 *
 * Permanent failures (unknown / terminal task) drop the entry; transient
 * internal errors leave it for a later tick.
 */

import { isTerminalStatus } from '../core/task-status.js';
import { DEFAULT_MAX_COMPLETION_HOLD_MS, hasUnexpiredCompletionHold } from '../core/completion-hold.js';
import type { TaskStore } from '../core/tasks.js';
import type { PendingAgentSignal } from '../shared/contracts/agent-signal.js';
import {
  defaultSignalOutboxDir,
  drainSignalOutbox,
  readPendingSignals,
  type DrainSignalResult,
  type SignalOutboxEntry,
} from '../core/signal-outbox.js';
import {
  evaluateLessonDecisionGate,
  hooksDirFromKookrDir,
  isLessonDecisionGateEnabled,
  resolveTaskLessonDecision,
} from '../core/lesson-decision.js';
import {
  createGhMergedAtVerifier,
  isMergeRequiredGateEnabled,
  resolveMergeRequiredGate,
  shouldUseLiveMergeVerify,
} from '../core/merge-required.js';

/** Default drain interval: 30 seconds — signals are more time-sensitive than lessons. */
export const DEFAULT_SIGNAL_OUTBOX_DRAIN_INTERVAL_MS = 30_000;

/** Initial drain shortly after boot so a pre-existing spool does not wait a full interval. */
export const DEFAULT_SIGNAL_OUTBOX_BOOT_DELAY_MS = 5_000;

export interface SignalOutboxServiceOptions {
  taskStore: TaskStore;
  spoolDir?: string;
  intervalMs?: number;
  bootDelayMs?: number;
  now?: () => Date;
  log?: (msg: string) => void;
  /**
   * Optional hook fired when a completion_ready signal is newly applied
   * (mirrors the HTTP route's onTaskOutcome). Not fired on pure signalId
   * replays.
   */
  onTaskOutcome?: (
    taskId: string,
    outcome: { kind: 'completion_ready'; note?: string },
  ) => void;
  /** Optional snapshot broadcast after any successful deliver. */
  onDelivered?: () => void;
  /**
   * Kookr data dir (contains `hooks/`). When set, completion_ready drains
   * enforce the same lesson-decision gate as the HTTP signal route so the
   * outbox cannot silently bypass issue #1538 / #1608.
   */
  kookrDir?: string;
  /** Live `longRunningJobReclaimCapHours * 3_600_000` ceiling for completion holds. */
  getLongRunningJobReclaimCapMs?: () => number;
}

export interface SignalOutboxTickResult {
  pendingBefore: number;
  drained: DrainSignalResult;
}

export class SignalOutboxService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private readonly taskStore: TaskStore;
  private readonly spoolDir: string;
  private readonly intervalMs: number;
  private readonly bootDelayMs: number;
  private readonly now: () => Date;
  private readonly log: (msg: string) => void;
  private readonly onTaskOutcome?: SignalOutboxServiceOptions['onTaskOutcome'];
  private readonly onDelivered?: () => void;
  private readonly kookrDir?: string;
  private readonly getLongRunningJobReclaimCapMs?: () => number;

  constructor(opts: SignalOutboxServiceOptions) {
    this.taskStore = opts.taskStore;
    this.spoolDir = opts.spoolDir ?? defaultSignalOutboxDir();
    this.intervalMs = opts.intervalMs ?? DEFAULT_SIGNAL_OUTBOX_DRAIN_INTERVAL_MS;
    this.bootDelayMs = opts.bootDelayMs ?? DEFAULT_SIGNAL_OUTBOX_BOOT_DELAY_MS;
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? ((msg) => console.log(msg));
    this.onTaskOutcome = opts.onTaskOutcome;
    this.onDelivered = opts.onDelivered;
    this.kookrDir = opts.kookrDir;
    this.getLongRunningJobReclaimCapMs = opts.getLongRunningJobReclaimCapMs;
  }

  start(): void {
    if (this.timer) return;
    this.log(
      `[signal-outbox] started (interval=${this.intervalMs}ms, dir=${this.spoolDir})`,
    );
    this.bootTimer = setTimeout(() => {
      void this.tick().catch((err) => {
        this.log(`[signal-outbox] initial tick failed: ${err instanceof Error ? err.message : err}`);
      });
    }, this.bootDelayMs);
    if (typeof this.bootTimer === 'object' && this.bootTimer && 'unref' in this.bootTimer) {
      this.bootTimer.unref();
    }
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        this.log(`[signal-outbox] tick failed: ${err instanceof Error ? err.message : err}`);
      });
    }, this.intervalMs);
    if (typeof this.timer === 'object' && this.timer && 'unref' in this.timer) {
      this.timer.unref();
    }
  }

  stop(): void {
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<SignalOutboxTickResult> {
    if (this.running) {
      const pending = await readPendingSignals(this.spoolDir);
      return {
        pendingBefore: pending.length,
        drained: {
          attempted: 0,
          delivered: 0,
          permanentFailed: 0,
          transientFailed: 0,
          remaining: pending.length,
          deliveredIds: [],
          failedIds: [],
        },
      };
    }
    this.running = true;
    try {
      return await this.runTick();
    } finally {
      this.running = false;
    }
  }

  private async runTick(): Promise<SignalOutboxTickResult> {
    const pendingBefore = (await readPendingSignals(this.spoolDir)).length;
    if (pendingBefore === 0) {
      return {
        pendingBefore: 0,
        drained: {
          attempted: 0,
          delivered: 0,
          permanentFailed: 0,
          transientFailed: 0,
          remaining: 0,
          deliveredIds: [],
          failedIds: [],
        },
      };
    }

    let anyDelivered = false;
    const drained = await drainSignalOutbox({
      spoolDir: this.spoolDir,
      now: this.now(),
      deliver: async (entry) => {
        const result = await this.deliverLocal(entry);
        if (result.outcome === 'delivered') anyDelivered = true;
        return result;
      },
    });

    if (drained.attempted > 0) {
      this.log(
        `[signal-outbox] drain attempted=${drained.attempted} delivered=${drained.delivered} `
          + `permanentFailed=${drained.permanentFailed} transientFailed=${drained.transientFailed} `
          + `remaining=${drained.remaining}`,
      );
    }
    if (anyDelivered) {
      try {
        this.onDelivered?.();
      } catch (err) {
        this.log(`[signal-outbox] onDelivered threw: ${err instanceof Error ? err.message : err}`);
      }
    }

    return { pendingBefore, drained };
  }

  /**
   * Apply one outbox entry against the local TaskStore. Pure signalId replays
   * count as delivered (safe to drop from the spool).
   *
   * completion_ready entries are subject to the same lesson-decision gate as
   * the HTTP route (issue #1608) so a daemon-down spool cannot re-open the
   * silent-bypass hole #1538 closed. A gate rejection is permanent_fail so the
   * entry is dropped (mirrors the CLI treating 409 as non-retryable).
   */
  async deliverLocal(entry: SignalOutboxEntry): Promise<{
    outcome: 'delivered' | 'permanent_fail' | 'transient_fail';
    error?: string;
  }> {
    try {
      const nowMs = this.now().getTime();
      const maxHoldMs = this.getLongRunningJobReclaimCapMs?.() ?? DEFAULT_MAX_COMPLETION_HOLD_MS;
      const taskBeforeReplay = this.taskStore.getTask(entry.taskId);
      // Check hold BEFORE replay so a replayed signalId never returns `'delivered'`
      // while the operator holds the task as not complete.
      if (
        entry.kind === 'completion_ready'
        && taskBeforeReplay
        && hasUnexpiredCompletionHold(taskBeforeReplay, nowMs, maxHoldMs)
      ) {
        this.log(
          `[signal-outbox] drop completion_ready for ${entry.taskId}: completion_held`,
        );
        return { outcome: 'permanent_fail', error: 'completion_held' };
      }

      const prior = this.taskStore.getProcessedSignal(entry.signalId);
      if (prior && prior.taskId === entry.taskId && prior.kind === entry.kind) {
        return { outcome: 'delivered' };
      }

      const task = taskBeforeReplay;
      if (!task) {
        return { outcome: 'permanent_fail', error: 'Task not found' };
      }
      if (isTerminalStatus(task.status)) {
        return {
          outcome: 'permanent_fail',
          error: `Cannot signal a task in status "${task.status}"`,
        };
      }

      // Session/generation identity fence (issue #3066). A completion delivery
      // that carries the session it was raised for must only terminalize THAT
      // generation of the task. A stale entry surviving a crash/restart, drained
      // against a task that has since started a new live session (a new
      // iteration/relaunch reusing the same task id), belongs to a prior
      // generation — applying it would auto-complete a live worker with an
      // unrelated older delivery (the 2026-09-08 `outbox_drained` incident).
      // Quarantine it with an observable reason instead of accepting it. The
      // live delivered-completion sweep re-raises a fresh, correctly-bound entry
      // if the current generation is itself genuinely delivered, so a truly-done
      // task is not stranded.
      if (entry.kind === 'completion_ready' && entry.boundSessionId) {
        const currentSessionId = task.sessions[task.sessions.length - 1]?.tmuxSession;
        if (currentSessionId !== entry.boundSessionId) {
          const reason =
            `quarantined stale completion delivery: bound session ${entry.boundSessionId} != `
            + `current session ${currentSessionId ?? '(none)'} — entry belongs to a prior generation`;
          // Same `drop completion_ready` log prefix as the sibling gate rejections
          // below, so one grep audits every rejected delivery; the reason word
          // "quarantined" distinguishes a stale-identity discard from a policy drop.
          this.log(`[signal-outbox] drop completion_ready for ${entry.taskId}: ${reason}`);
          return { outcome: 'permanent_fail', error: reason };
        }
      }

      if (entry.kind === 'completion_ready' && isLessonDecisionGateEnabled()) {
        const hooksDir = this.kookrDir ? hooksDirFromKookrDir(this.kookrDir) : undefined;
        if (hooksDir) {
          const resolved = await resolveTaskLessonDecision(task, hooksDir);
          const gate = evaluateLessonDecisionGate({
            sessionsScanned: resolved.sessionsScanned,
            decision: resolved.decision,
            missingLogs: resolved.missingLogs,
            observed: resolved.observed,
          });
          if (!gate.allow) {
            this.log(
              `[signal-outbox] drop completion_ready for ${entry.taskId}: ${gate.code ?? 'gate'} — ${gate.reason}`,
            );
            return {
              outcome: 'permanent_fail',
              error: gate.reason,
            };
          }
        }
      }

      // Issue #1836: same merge-required gate as the HTTP route so a daemon-down
      // spool cannot re-open the stranded-PR completion hole.
      if (entry.kind === 'completion_ready' && isMergeRequiredGateEnabled()) {
        const hooksDir = this.kookrDir ? hooksDirFromKookrDir(this.kookrDir) : undefined;
        const mergeGate = await resolveMergeRequiredGate(task, hooksDir, {
          ...(shouldUseLiveMergeVerify()
            ? { verifyMerged: createGhMergedAtVerifier({ cwd: task.cwd }) }
            : {}),
        });
        if (!mergeGate.allow) {
          this.log(
            `[signal-outbox] drop completion_ready for ${entry.taskId}: ${mergeGate.reason}`,
          );
          return {
            outcome: 'permanent_fail',
            error: mergeGate.reason,
          };
        }
      }

      const alreadyPending = this.taskStore.getPendingSignal(entry.taskId);
      const isSameKindReplay = alreadyPending?.kind === entry.kind;

      const signal: PendingAgentSignal = {
        kind: entry.kind,
        raisedAt: this.now().toISOString(),
        ...(entry.note ? { note: entry.note } : {}),
        signalId: entry.signalId,
        source: 'outbox',
      };
      const storeResult = this.taskStore.setPendingSignalChecked(entry.taskId, signal, {
        nowMs: this.now().getTime(),
        maxHoldMs,
      });
      if (storeResult === 'completion_held') {
        this.log(
          `[signal-outbox] drop completion_ready for ${entry.taskId}: completion_held`,
        );
        return { outcome: 'permanent_fail', error: 'completion_held' };
      }
      if (storeResult === 'not_found') {
        return { outcome: 'permanent_fail', error: 'Task not found' };
      }

      // Fire outcome only on the first completion_ready for this task state —
      // same-kind replays already had their hook fired by the original raise.
      if (entry.kind === 'completion_ready' && !isSameKindReplay && !prior) {
        try {
          this.onTaskOutcome?.(entry.taskId, {
            kind: 'completion_ready',
            ...(entry.note ? { note: entry.note } : {}),
          });
        } catch (err) {
          this.log(
            `[signal-outbox] onTaskOutcome threw: ${err instanceof Error ? err.message : err}`,
          );
        }
      }

      return { outcome: 'delivered' };
    } catch (err) {
      return {
        outcome: 'transient_fail',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
