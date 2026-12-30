import type {
  TaskCompletionHold,
  TaskCompletionHoldView,
} from '../shared/contracts/completion-hold.js';
import type { TaskStatus } from './task-status.js';
import { isTerminalStatus } from './task-status.js';

export type {
  TaskCompletionHold,
  TaskCompletionHoldView,
} from '../shared/contracts/completion-hold.js';
export { isCompletionPresentation } from '../shared/contracts/completion-hold.js';

/**
 * Fallback max completion-hold duration (12 hours) when no live
 * `longRunningJobReclaimCapHours` setting override is available. Runtime
 * callers MUST pass the live `maxHoldMs` explicitly.
 */
export const DEFAULT_MAX_COMPLETION_HOLD_MS = 12 * 60 * 60 * 1000;

/**
 * Compute the effective expiry (epoch ms) of a completion hold against the
 * live `maxHoldMs` ceiling. Returns `NaN` when `markedAt`, `holdUntil`, or
 * `maxHoldMs` is invalid so callers fail closed (treat as expired).
 */
export function effectiveCompletionHoldExpiresAtMs(
  hold: Pick<TaskCompletionHold, 'markedAt' | 'holdUntil'>,
  maxHoldMs: number,
): number {
  if (!Number.isFinite(maxHoldMs) || maxHoldMs <= 0) return NaN;
  const markedAtMs = Date.parse(hold.markedAt);
  if (!Number.isFinite(markedAtMs)) return NaN;
  const ceilingMs = markedAtMs + maxHoldMs;
  if (hold.holdUntil === undefined) return ceilingMs;
  const untilMs = Date.parse(hold.holdUntil);
  if (!Number.isFinite(untilMs)) return NaN;
  return Math.min(untilMs, ceilingMs);
}

/**
 * True when a non-terminal task (`open`, `pending`, or `inProgress`) carries
 * an unexpired completion hold.
 *
 * Used by admission gates and reconciliation so holds preserved across
 * `inProgress -> open` rotations (`switchClaudeAccount`, failover, crash
 * recovery, legacy `stop`) cannot be bypassed before the task returns to
 * `inProgress`.
 */
export function hasUnexpiredCompletionHold(
  task: {
    status: TaskStatus;
    completionHold?: Pick<TaskCompletionHold, 'markedAt' | 'holdUntil'>;
  },
  nowMs: number,
  maxHoldMs: number,
): boolean {
  if (isTerminalStatus(task.status) || !task.completionHold) return false;
  const expiresAtMs = effectiveCompletionHoldExpiresAtMs(task.completionHold, maxHoldMs);
  return Number.isFinite(expiresAtMs) && nowMs < expiresAtMs;
}

/**
 * True when an `inProgress` task carries an unexpired completion hold.
 * Accepts either persisted `TaskCompletionHold` or wire `TaskCompletionHoldView`.
 */
export function isCompletionHoldActive(
  task: {
    status: TaskStatus;
    completionHold?: Pick<TaskCompletionHold, 'markedAt' | 'holdUntil' | 'reason'>;
  },
  nowMs: number,
  maxHoldMs: number,
): boolean {
  if (task.status !== 'inProgress' || !task.completionHold) return false;
  const expiresAtMs = effectiveCompletionHoldExpiresAtMs(task.completionHold, maxHoldMs);
  return Number.isFinite(expiresAtMs) && nowMs < expiresAtMs;
}

/**
 * True when `signalId` strictly matches the task's reverted completion-signal
 * ID. Strict ID comparison ensures a genuinely new autonomous turn finishing
 * after hold expiry displays "SIGNALED COMPLETE" again instead of staying
 * permanently neutral (issue #4716).
 */
export function isCompletionSignalReverted(
  task: { revertedCompletionSignalId?: string },
  signalId: string | undefined,
): boolean {
  return Boolean(signalId && task.revertedCompletionSignalId === signalId);
}

/**
 * Project a persisted {@link TaskCompletionHold} into its wire view, stripping
 * server-internal flags (`pendingAgentNotice`, `fromSnooze`) and attaching
 * `effectiveExpiresAt`. Returns `undefined` when absent, invalid, or expired.
 */
export function toCompletionHoldView(
  hold: TaskCompletionHold | undefined,
  maxHoldMs: number,
  nowMs: number = Date.now(),
): TaskCompletionHoldView | undefined {
  if (!hold) return undefined;
  const expiresAtMs = effectiveCompletionHoldExpiresAtMs(hold, maxHoldMs);
  if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) return undefined;
  const view: TaskCompletionHoldView = {
    markedAt: hold.markedAt,
    effectiveExpiresAt: new Date(expiresAtMs).toISOString(),
  };
  if (hold.holdUntil !== undefined) view.holdUntil = hold.holdUntil;
  if (hold.reason !== undefined) view.reason = hold.reason;
  return view;
}

export interface MergeCompletionHoldInput {
  existing: TaskCompletionHold | undefined;
  nowMs: number;
  maxHoldMs: number;
  holdDurationMs?: number;
  reason?: string;
  fromSnooze: boolean;
  /** True when the operator reverted a different turn than the already-held one. */
  isNewTurn: boolean;
}

/**
 * Pure merge rules for placing or updating a completion hold:
 * - Snooze (`fromSnooze: true`) never shortens an existing longer hold and
 *   never downgrades an explicit hold into a snooze-originated hold. When the
 *   agent finished a new turn while already held (`isNewTurn: true`), snooze
 *   reports `isDuplicateSameTurn: false` (without incrementing revert count)
 *   so callers advance `revertedCompletionSignalId` to the new turn.
 * - Explicit revert on a snoozed-and-held task promotes it to an explicit hold,
 *   clears the shorter snooze `holdUntil` (unless a new duration was passed),
 *   and re-arms `pendingAgentNotice`.
 * - Duplicate explicit revert on the same already-held turn is idempotent and
 *   only updates `reason` when newly supplied.
 */
export function mergeCompletionHold(input: MergeCompletionHoldInput): {
  hold: TaskCompletionHold;
  isDuplicateSameTurn: boolean;
  shouldIncrementRevertCount: boolean;
} {
  const { existing, nowMs, maxHoldMs, holdDurationMs, reason, fromSnooze, isNewTurn } = input;
  const normalizedReason = reason !== undefined && reason.trim().length > 0 ? reason.trim() : undefined;
  const existingExp = existing ? effectiveCompletionHoldExpiresAtMs(existing, maxHoldMs) : NaN;
  const existingActive = existing !== undefined && Number.isFinite(existingExp) && nowMs < existingExp;

  const requestedUntilMs = holdDurationMs !== undefined && Number.isFinite(holdDurationMs) && holdDurationMs > 0
    ? Math.min(nowMs + holdDurationMs, nowMs + maxHoldMs)
    : undefined;

  if (fromSnooze) {
    if (existingActive && existing) {
      const targetExp = requestedUntilMs ?? (nowMs + maxHoldMs);
      const keepExistingLonger = existingExp >= targetExp;
      const mergedUntilMs = keepExistingLonger ? existingExp : targetExp;
      const hold: TaskCompletionHold = {
        markedAt: existing.markedAt,
        ...(existing.fromSnooze === true ? { fromSnooze: true } : {}),
        ...(existing.pendingAgentNotice ? { pendingAgentNotice: true } : {}),
      };
      // Preserve an explicit unbounded hold (no holdUntil) when snooze doesn't extend it.
      if (existing.holdUntil === undefined && keepExistingLonger) {
        // leave holdUntil undefined
      } else if (mergedUntilMs < Date.parse(existing.markedAt) + maxHoldMs) {
        hold.holdUntil = new Date(mergedUntilMs).toISOString();
      }
      const nextReason = existing.reason ?? normalizedReason;
      if (nextReason !== undefined) hold.reason = nextReason;
      return {
        hold,
        isDuplicateSameTurn: !isNewTurn,
        shouldIncrementRevertCount: false,
      };
    }

    const hold: TaskCompletionHold = {
      markedAt: new Date(nowMs).toISOString(),
      fromSnooze: true,
    };
    if (requestedUntilMs !== undefined) {
      hold.holdUntil = new Date(requestedUntilMs).toISOString();
    }
    if (normalizedReason !== undefined) {
      hold.reason = normalizedReason;
    }
    return {
      hold,
      isDuplicateSameTurn: false,
      shouldIncrementRevertCount: false,
    };
  }

  // Explicit revert: idempotent only when already explicitly held for the same turn.
  const isDuplicateSameTurn = Boolean(
    existingActive
    && existing
    && existing.fromSnooze !== true
    && !isNewTurn,
  );
  if (isDuplicateSameTurn && existing) {
    const hold: TaskCompletionHold = {
      ...existing,
      ...(normalizedReason !== undefined ? { reason: normalizedReason } : {}),
    };
    // Allow an explicit re-click with a specific duration to update holdUntil only if explicitly requested.
    if (requestedUntilMs !== undefined) {
      const markedAtMs = Date.parse(existing.markedAt);
      if (Number.isFinite(markedAtMs)) {
        hold.holdUntil = new Date(Math.min(requestedUntilMs, markedAtMs + maxHoldMs)).toISOString();
      }
    }
    return {
      hold,
      isDuplicateSameTurn: true,
      shouldIncrementRevertCount: false,
    };
  }

  // Fresh explicit hold, promotion from snooze hold, or explicit revert on a new turn.
  const hold: TaskCompletionHold = {
    markedAt: new Date(nowMs).toISOString(),
    pendingAgentNotice: true,
  };
  if (requestedUntilMs !== undefined) {
    hold.holdUntil = new Date(requestedUntilMs).toISOString();
  }
  const nextReason = normalizedReason ?? (existingActive && existing?.fromSnooze === true ? existing.reason : undefined);
  if (nextReason !== undefined) {
    hold.reason = nextReason;
  }
  return {
    hold,
    isDuplicateSameTurn: false,
    shouldIncrementRevertCount: true,
  };
}
