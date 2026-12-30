import { describe, expect, test } from 'vitest';
import {
  DEFAULT_MAX_COMPLETION_HOLD_MS,
  effectiveCompletionHoldExpiresAtMs,
  hasUnexpiredCompletionHold,
  isCompletionHoldActive,
  isCompletionPresentation,
  isCompletionSignalReverted,
  mergeCompletionHold,
  toCompletionHoldView,
  type TaskCompletionHold,
} from './completion-hold.js';

const NOW = Date.parse('2026-12-29T12:00:00.000Z');
const H = 60 * 60 * 1000;

describe('completion-hold pure helpers', () => {
  test('effectiveCompletionHoldExpiresAtMs clamps holdUntil to markedAt + maxHoldMs and fails closed on invalid input', () => {
    const markedAt = new Date(NOW).toISOString();
    expect(effectiveCompletionHoldExpiresAtMs({ markedAt }, DEFAULT_MAX_COMPLETION_HOLD_MS))
      .toBe(NOW + 12 * H);
    expect(effectiveCompletionHoldExpiresAtMs({ markedAt, holdUntil: new Date(NOW + 2 * H).toISOString() }, 12 * H))
      .toBe(NOW + 2 * H);
    expect(effectiveCompletionHoldExpiresAtMs({ markedAt, holdUntil: new Date(NOW + 24 * H).toISOString() }, 12 * H))
      .toBe(NOW + 12 * H);
    // Respects non-default maxHoldMs (e.g. 6h).
    expect(effectiveCompletionHoldExpiresAtMs({ markedAt, holdUntil: new Date(NOW + 10 * H).toISOString() }, 6 * H))
      .toBe(NOW + 6 * H);
    // Invalid dates or non-positive cap fail closed (NaN).
    expect(Number.isNaN(effectiveCompletionHoldExpiresAtMs({ markedAt: 'not-a-date' }, 12 * H))).toBe(true);
    expect(Number.isNaN(effectiveCompletionHoldExpiresAtMs({ markedAt, holdUntil: 'bad' }, 12 * H))).toBe(true);
    expect(Number.isNaN(effectiveCompletionHoldExpiresAtMs({ markedAt }, 0))).toBe(true);
  });

  test('hasUnexpiredCompletionHold covers open/pending/inProgress while isCompletionHoldActive requires inProgress', () => {
    const hold: TaskCompletionHold = { markedAt: new Date(NOW).toISOString() };
    expect(hasUnexpiredCompletionHold({ status: 'open', completionHold: hold }, NOW + H, 12 * H)).toBe(true);
    expect(hasUnexpiredCompletionHold({ status: 'pending', completionHold: hold }, NOW + H, 12 * H)).toBe(true);
    expect(hasUnexpiredCompletionHold({ status: 'inProgress', completionHold: hold }, NOW + H, 12 * H)).toBe(true);
    expect(hasUnexpiredCompletionHold({ status: 'completed', completionHold: hold }, NOW + H, 12 * H)).toBe(false);
    expect(hasUnexpiredCompletionHold({ status: 'inProgress', completionHold: hold }, NOW + 12 * H, 12 * H)).toBe(false);

    expect(isCompletionHoldActive({ status: 'open', completionHold: hold }, NOW + H, 12 * H)).toBe(false);
    expect(isCompletionHoldActive({ status: 'pending', completionHold: hold }, NOW + H, 12 * H)).toBe(false);
    expect(isCompletionHoldActive({ status: 'inProgress', completionHold: hold }, NOW + H, 12 * H)).toBe(true);
    expect(isCompletionHoldActive({ status: 'inProgress', completionHold: hold }, NOW + 6 * H, 6 * H)).toBe(false);
  });

  test('isCompletionSignalReverted uses strict signal-id matching (issue #4716)', () => {
    expect(isCompletionSignalReverted({ revertedCompletionSignalId: 'sig-1' }, 'sig-1')).toBe(true);
    expect(isCompletionSignalReverted({ revertedCompletionSignalId: 'sig-1' }, 'sig-2')).toBe(false);
    expect(isCompletionSignalReverted({ revertedCompletionSignalId: 'sig-1' }, undefined)).toBe(false);
    expect(isCompletionSignalReverted({}, 'sig-1')).toBe(false);
  });

  test('isCompletionPresentation excludes ask_user_question', () => {
    expect(isCompletionPresentation({ pendingSignalKind: 'completion_ready' })).toBe(true);
    expect(isCompletionPresentation({ anomalyType: 'needs_input', turnState: 'completed_turn' })).toBe(true);
    expect(isCompletionPresentation({
      anomalyType: 'needs_input',
      anomalySubType: 'ask_user_question',
      turnState: 'completed_turn',
    })).toBe(false);
    expect(isCompletionPresentation({ anomalyType: 'needs_input', turnState: 'running' })).toBe(false);
  });

  test('toCompletionHoldView strips internal flags and omits expired/invalid holds', () => {
    const view = toCompletionHoldView({
      markedAt: new Date(NOW).toISOString(),
      holdUntil: new Date(NOW + 2 * H).toISOString(),
      reason: 'waiting on deploy',
      pendingAgentNotice: true,
      fromSnooze: true,
    }, 12 * H, NOW + H);
    expect(view).toEqual({
      markedAt: new Date(NOW).toISOString(),
      holdUntil: new Date(NOW + 2 * H).toISOString(),
      reason: 'waiting on deploy',
      effectiveExpiresAt: new Date(NOW + 2 * H).toISOString(),
    });
    expect('pendingAgentNotice' in (view ?? {})).toBe(false);
    expect('fromSnooze' in (view ?? {})).toBe(false);
    expect(toCompletionHoldView({ markedAt: new Date(NOW).toISOString() }, 12 * H, NOW + 12 * H)).toBeUndefined();
    expect(toCompletionHoldView({ markedAt: 'bad' }, 12 * H, NOW)).toBeUndefined();
  });

  test('mergeCompletionHold preserves longer holds, promotes snooze holds, and deduplicates same-turn explicit clicks', () => {
    const explicitFull: TaskCompletionHold = {
      markedAt: new Date(NOW).toISOString(),
      reason: 'existing reason',
      pendingAgentNotice: true,
    };

    // Snooze on an already-held explicit task must not shorten or downgrade it.
    const snoozeOverExplicit = mergeCompletionHold({
      existing: explicitFull,
      nowMs: NOW + 10_000,
      maxHoldMs: 12 * H,
      holdDurationMs: 60 * 60 * 1000,
      fromSnooze: true,
      isNewTurn: false,
    });
    expect(snoozeOverExplicit.hold.fromSnooze).toBeUndefined();
    expect(snoozeOverExplicit.hold.holdUntil).toBeUndefined();
    expect(snoozeOverExplicit.hold.pendingAgentNotice).toBe(true);
    expect(snoozeOverExplicit.shouldIncrementRevertCount).toBe(false);

    // Explicit click on a snooze hold promotes it, clears shorter holdUntil, increments count, arms notice.
    const snoozeHold: TaskCompletionHold = {
      markedAt: new Date(NOW).toISOString(),
      holdUntil: new Date(NOW + H).toISOString(),
      fromSnooze: true,
    };
    const promoted = mergeCompletionHold({
      existing: snoozeHold,
      nowMs: NOW + 10_000,
      maxHoldMs: 12 * H,
      fromSnooze: false,
      isNewTurn: false,
    });
    expect(promoted.hold.fromSnooze).toBeUndefined();
    expect(promoted.hold.holdUntil).toBeUndefined();
    expect(promoted.hold.pendingAgentNotice).toBe(true);
    expect(promoted.shouldIncrementRevertCount).toBe(true);
    expect(promoted.isDuplicateSameTurn).toBe(false);

    // Duplicate explicit click on same already-held turn is idempotent and updates reason only if supplied.
    const dup = mergeCompletionHold({
      existing: explicitFull,
      nowMs: NOW + 20_000,
      maxHoldMs: 12 * H,
      reason: 'updated note',
      fromSnooze: false,
      isNewTurn: false,
    });
    expect(dup.isDuplicateSameTurn).toBe(true);
    expect(dup.shouldIncrementRevertCount).toBe(false);
    expect(dup.hold.reason).toBe('updated note');

    // Explicit revert on a new turn increments count and re-arms pendingAgentNotice.
    const nextTurn = mergeCompletionHold({
      existing: { markedAt: new Date(NOW).toISOString() },
      nowMs: NOW + 60_000,
      maxHoldMs: 12 * H,
      fromSnooze: false,
      isNewTurn: true,
    });
    expect(nextTurn.isDuplicateSameTurn).toBe(false);
    expect(nextTurn.shouldIncrementRevertCount).toBe(true);
    expect(nextTurn.hold.pendingAgentNotice).toBe(true);

    // Snooze on a new turn while already explicitly held keeps hold bounds/origin
    // and revert count intact, while clearing duplicate status so callers advance
    // revertedCompletionSignalId (#4718).
    const snoozeNewTurn = mergeCompletionHold({
      existing: explicitFull,
      nowMs: NOW + 60_000,
      maxHoldMs: 12 * H,
      holdDurationMs: 60 * 60 * 1000,
      fromSnooze: true,
      isNewTurn: true,
    });
    expect(snoozeNewTurn.isDuplicateSameTurn).toBe(false);
    expect(snoozeNewTurn.shouldIncrementRevertCount).toBe(false);
    expect(snoozeNewTurn.hold.fromSnooze).toBeUndefined();
    expect(snoozeNewTurn.hold.holdUntil).toBeUndefined();
    expect(snoozeNewTurn.hold.pendingAgentNotice).toBe(true);

    // Snooze on the same turn while already held stays a duplicate.
    expect(snoozeOverExplicit.isDuplicateSameTurn).toBe(true);
  });
});
