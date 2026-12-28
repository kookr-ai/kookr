import { beforeEach, describe, expect, test } from 'vitest';
import type { LucyTurnDoneEvent } from '../../shared/contracts/lucy-turn.js';
import {
  attachLucySpendLedger,
  getLucyOperatorDiagnosticsSnapshot,
  isLucyProactiveLlmPaused,
  recordLucyLiveCall,
  recordLucyOperatorTurn,
  recordLucyWriterCall,
  resetLucyOperatorDiagnosticsForTest,
} from './diagnostics.js';
import { createLucySpendLedger } from './spend-ledger.js';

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

  test('tracks budget-triggered board fallbacks separately from model answered turns', () => {
    recordLucyOperatorTurn(doneEvent({ end: 'answered', source: 'board', steps: 0, inputTokens: 0, outputTokens: 0, costUsd: null }), { budgetFallback: true });
    recordLucyOperatorTurn(doneEvent({ end: 'answered', steps: 1, costUsd: 0.05 }));

    const snap = getLucyOperatorDiagnosticsSnapshot(1234);
    expect(snap.turns).toBe(2);
    expect(snap.boardReplies).toBe(1);
    expect(snap.budgetBoardReplies).toBe(1);
    expect(snap.byEnd).toEqual({ answered: 1 });
  });

  test('hydrates from attached spend ledger and records writer and live calls', () => {
    const nowMs = Date.parse('2026-12-28T12:00:00.000Z');
    const ledger = createLucySpendLedger({ monthlyBudgetUsd: 20, dailyBurstBudgetUsd: 2, now: () => nowMs });
    ledger.record({ kind: 'turn', inputTokens: 1000, outputTokens: 500, costUsd: 1.5, at: nowMs });
    attachLucySpendLedger(ledger);

    recordLucyWriterCall({ model: 'deepseek-ai/DeepSeek-V4.1-Flash-Fast', inputTokens: 1_000_000, outputTokens: 0, costUsd: null, at: nowMs });
    recordLucyLiveCall({ model: 'deepseek-ai/DeepSeek-V4.1-Flash-Fast', inputTokens: 0, outputTokens: 100_000, costUsd: null, at: nowMs });

    const snap = getLucyOperatorDiagnosticsSnapshot(nowMs);
    expect(snap.spent30dUsd).toBeCloseTo(2.34, 6);
    expect(snap.reportedCostUsd).toBeCloseTo(1.5, 6);
    expect(snap.estimatedCostUsd).toBeCloseTo(0.84, 6);
    expect(snap.costBasis).toBe('mixed');
    expect(snap.budgetState).toBe('soft_cap');
    expect(snap.proactivePaused).toBe(true);
    expect(snap.turns30d).toBe(1);
    expect(snap.writerCalls30d).toBe(1);
    expect(snap.liveCalls30d).toBe(1);
    expect(isLucyProactiveLlmPaused(nowMs)).toBe(true);
  });
});
