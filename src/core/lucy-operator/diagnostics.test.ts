import { beforeEach, describe, expect, test } from 'vitest';
import type { LucyTurnDoneEvent } from '../../shared/contracts/lucy-turn.js';
import {
  getLucyOperatorDiagnosticsSnapshot,
  recordLucyOperatorTurn,
  resetLucyOperatorDiagnosticsForTest,
} from './diagnostics.js';

function doneEvent(overrides: Partial<LucyTurnDoneEvent> = {}): LucyTurnDoneEvent {
  return {
    type: 'done',
    end: 'answered',
    firstTextMs: 120,
    totalMs: 400,
    steps: 1,
    inputTokens: 100,
    outputTokens: 50,
    costUsd: 0.01,
    ...overrides,
  };
}

describe('lucy-operator diagnostics', () => {
  beforeEach(() => {
    resetLucyOperatorDiagnosticsForTest();
  });

  test('starts with zeroed counters and null averageFirstTextMs', () => {
    expect(getLucyOperatorDiagnosticsSnapshot(1234)).toMatchObject({
      generatedAt: 1234,
      turns: 0,
      costUsd: 0,
      turnsWithCost: 0,
      averageTurnMs: 0,
      averageFirstTextMs: null,
    });
  });

  test('accumulates finite costs and skips null without poisoning', () => {
    recordLucyOperatorTurn(doneEvent({ costUsd: 0.012345 }));
    recordLucyOperatorTurn(doneEvent({ costUsd: null }));
    recordLucyOperatorTurn(doneEvent({ costUsd: 0.02 }));

    const snap = getLucyOperatorDiagnosticsSnapshot(1234);
    expect(snap.turns).toBe(3);
    expect(snap.turnsWithCost).toBe(2);
    expect(snap.costUsd).toBe(0.032345);
  });

  test('ignores non-finite costUsd values so counters cannot become NaN or Infinity', () => {
    recordLucyOperatorTurn(doneEvent({ costUsd: 0.01 }));
    recordLucyOperatorTurn(doneEvent({ costUsd: Number.NaN }));
    recordLucyOperatorTurn(doneEvent({ costUsd: Number.POSITIVE_INFINITY }));
    recordLucyOperatorTurn(doneEvent({ costUsd: Number.NEGATIVE_INFINITY }));
    recordLucyOperatorTurn(doneEvent({ costUsd: 0.025 }));

    const snap = getLucyOperatorDiagnosticsSnapshot(1234);
    expect(snap.turns).toBe(5);
    expect(snap.turnsWithCost).toBe(2);
    expect(snap.costUsd).toBe(0.035);
    expect(Number.isFinite(snap.costUsd)).toBe(true);
  });
});
