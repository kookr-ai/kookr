import type { TurnState } from './task-status.js';

/**
 * Persisted completion-hold overlay on `Task.completionHold` in `tasks.sqlite`.
 *
 * When an operator marks an active task "not complete yet", Kookr stores this
 * overlay instead of introducing a new `TaskStatus`. Derived expiry is never
 * persisted here because operators can adjust `longRunningJobReclaimCapHours`
 * at runtime; callers always compute the live expiry via
 * `effectiveCompletionHoldExpiresAtMs(hold, maxHoldMs)`.
 */
export interface TaskCompletionHold {
  /** ISO timestamp when the hold was placed or refreshed by an explicit revert. */
  markedAt: string;
  /**
   * Optional ISO expiry, clamped at write time to
   * `min(now + requestedDurationMs, markedAt + maxHoldMs)` (default ceiling
   * 12 hours, reusing `longRunningJobReclaimCapHours`). Absent means the hold
   * runs until `markedAt + maxHoldMs`.
   */
  holdUntil?: string;
  /** Optional free-text reason (never required, never prompted in UI). */
  reason?: string;
  /** Server-internal one-shot flag: true until prepended to the next operator message. */
  pendingAgentNotice?: boolean;
  /** Server-internal marker: true when placed automatically via Snooze (stripped from wire view). */
  fromSnooze?: boolean;
}

/**
 * Wire projection exposed on `AgentState.completionHold` and REST task payloads.
 * Strips server-internal flags (`pendingAgentNotice`, `fromSnooze`) and adds the
 * server-computed expiry against the live `longRunningJobReclaimCapHours` ceiling.
 */
export interface TaskCompletionHoldView {
  markedAt: string;
  holdUntil?: string;
  reason?: string;
  /** Server-computed expiry timestamp (ISO) using the live max-hold cap. */
  effectiveExpiresAt: string;
}

/**
 * Shared predicate identifying tasks/findings that visually present as
 * "complete / awaiting review" across server and frontend surfaces.
 *
 * Excludes `ask_user_question` prompts because an agent asking the operator a
 * real question after ending its turn is NOT a completion claim.
 */
export function isCompletionPresentation(input: {
  pendingSignalKind?: string;
  anomalyType?: string;
  anomalySubType?: string;
  turnState?: TurnState;
}): boolean {
  return (
    input.pendingSignalKind === 'completion_ready'
    || (
      input.anomalyType === 'needs_input'
      && input.anomalySubType !== 'ask_user_question'
      && input.turnState === 'completed_turn'
    )
  );
}
