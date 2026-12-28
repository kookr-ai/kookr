/**
 * Counters for Lucy's operator conversation, kept apart from the helper-model
 * diagnostics on purpose: the helper model writes short summaries and names in the
 * background, while an operator turn is a question the operator is waiting on, costs
 * more and uses another model. Mixing the two would hide a problem in either.
 *
 * In memory only, since the server started. The interaction log
 * (`lucy-interactions.jsonl`) holds the lasting record of each turn.
 */

import type { LucyOperatorDiagnosticsSnapshot } from '../../shared/contracts/diagnostic.js';
import type { LucyTurnDoneEvent, LucyTurnEnd } from '../../shared/contracts/lucy-turn.js';
import {
  createLucySpendLedger,
  type LucyBudgetConfig,
  type LucySpendLedger,
  type LucySpendSnapshot,
} from './spend-ledger.js';

interface Counters {
  turns: number;
  byEnd: Partial<Record<LucyTurnEnd, number>>;
  boardReplies: number;
  budgetBoardReplies: number;
  modelCalls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costUsd: number;
  turnsWithCost: number;
  totalMs: number;
  maxMs: number;
  firstTextTotalMs: number;
  turnsWithText: number;
}

export interface LucyTurnDiagnosticsMeta {
  /** Model id used for fallback cost estimation when `done.costUsd` is null. */
  model?: string;
  cachedInputTokens?: number;
  reportedCostUsd?: number;
  estimatedCostUsd?: number;
  /** True when the turn short-circuited to `boardReply` due to the monthly USD cap. */
  budgetFallback?: boolean;
  /** Timestamp in ms since epoch; defaults to `Date.now()`. */
  at?: number;
}

export interface LucyAuxCallUsageInput {
  model?: string;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  costUsd: number | null;
  at?: number;
}

function empty(): Counters {
  return {
    turns: 0,
    byEnd: {},
    boardReplies: 0,
    budgetBoardReplies: 0,
    modelCalls: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    turnsWithCost: 0,
    totalMs: 0,
    maxMs: 0,
    firstTextTotalMs: 0,
    turnsWithText: 0,
  };
}

let counters = empty();
let spendLedger: LucySpendLedger = createLucySpendLedger();

/** Attach the durable spend ledger hydrated at server startup (independent of `lucyInteractionLog`). */
export function attachLucySpendLedger(ledger: LucySpendLedger | null): void {
  spendLedger = ledger ?? createLucySpendLedger();
}

/** Read the rolling 24h/30d spend and guardrail snapshot from the active spend ledger. */
export function getLucySpendSnapshot(now: number = Date.now()): LucySpendSnapshot {
  return spendLedger.snapshot(now);
}

/** Guardrail view consumed by `runLucyTurn` and `lucy-live`. */
export function getLucyBudgetSnapshot(now: number = Date.now()): {
  state: LucySpendSnapshot['budgetState'];
  spent24hUsd: number;
  spent30dUsd: number;
  monthlyBudgetUsd: number;
  dailyBurstBudgetUsd: number;
} {
  const s = spendLedger.snapshot(now);
  return {
    state: s.budgetState,
    spent24hUsd: s.spent24hUsd,
    spent30dUsd: s.spent30dUsd,
    monthlyBudgetUsd: s.monthlyBudgetUsd,
    dailyBurstBudgetUsd: s.dailyBurstBudgetUsd,
  };
}

/** True when Lucy is in eco mode (`soft_cap`) or hard-capped (`hard_cap`) and proactive LLM calls should stand down. */
export function isLucyProactiveLlmPaused(now: number = Date.now()): boolean {
  return spendLedger.snapshot(now).proactivePaused;
}

/** Record usage from a launch or action proposal writer call. */
export function recordLucyWriterCall(usage: LucyAuxCallUsageInput): void {
  spendLedger.record({
    kind: 'writer',
    model: usage.model,
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens,
    costUsd: usage.costUsd,
    at: usage.at,
  });
}

/** Record usage from a Lucy live (Talk) helper-model stream call. */
export function recordLucyLiveCall(usage: LucyAuxCallUsageInput): void {
  spendLedger.record({
    kind: 'live',
    model: usage.model,
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens,
    costUsd: usage.costUsd,
    at: usage.at,
  });
}

/** Count one finished turn. */
export function recordLucyOperatorTurn(done: LucyTurnDoneEvent, meta?: LucyTurnDiagnosticsMeta): void {
  counters.turns += 1;
  if (done.source === 'board') counters.boardReplies += 1;
  // Keep budget-triggered board fallbacks distinct from healthy model `answered` turns (issue #4390 / #4279).
  if (meta?.budgetFallback) {
    counters.budgetBoardReplies += 1;
  } else {
    counters.byEnd[done.end] = (counters.byEnd[done.end] ?? 0) + 1;
  }
  counters.modelCalls += done.steps;
  counters.inputTokens += done.inputTokens;
  if (meta?.cachedInputTokens !== undefined && Number.isFinite(meta.cachedInputTokens) && meta.cachedInputTokens > 0) {
    counters.cachedInputTokens += meta.cachedInputTokens;
  }
  counters.outputTokens += done.outputTokens;
  if (done.costUsd !== null && Number.isFinite(done.costUsd)) {
    counters.costUsd += done.costUsd;
    counters.turnsWithCost += 1;
  }
  counters.totalMs += done.totalMs;
  counters.maxMs = Math.max(counters.maxMs, done.totalMs);
  if (done.firstTextMs !== null) {
    counters.firstTextTotalMs += done.firstTextMs;
    counters.turnsWithText += 1;
  }

  // Only record actual model turns in the spend ledger (skip $0 deterministic confirmations and budget fallbacks).
  if (done.steps > 0 || done.inputTokens > 0 || done.outputTokens > 0 || (done.costUsd !== null && Number.isFinite(done.costUsd))) {
    const hasSplit = meta?.reportedCostUsd !== undefined || meta?.estimatedCostUsd !== undefined;
    spendLedger.record({
      kind: 'turn',
      model: meta?.model,
      inputTokens: done.inputTokens,
      cachedInputTokens: meta?.cachedInputTokens,
      outputTokens: done.outputTokens,
      ...(hasSplit
        ? { reportedCostUsd: meta?.reportedCostUsd ?? 0, estimatedCostUsd: meta?.estimatedCostUsd ?? 0 }
        : { costUsd: done.costUsd }),
      ...(meta?.at !== undefined ? { at: meta.at } : {}),
    });
  }
}

export function getLucyOperatorDiagnosticsSnapshot(now: number = Date.now()): LucyOperatorDiagnosticsSnapshot {
  const spend = spendLedger.snapshot(now);
  return {
    schemaVersion: 'lucy-operator-diagnostics.v1',
    generatedAt: now,
    turns: counters.turns,
    byEnd: { ...counters.byEnd },
    boardReplies: counters.boardReplies,
    budgetBoardReplies: counters.budgetBoardReplies,
    modelCalls: counters.modelCalls,
    inputTokens: counters.inputTokens,
    cachedInputTokens: counters.cachedInputTokens,
    outputTokens: counters.outputTokens,
    // Rounded to a millionth of a dollar: a turn costs a fraction of a cent.
    costUsd: Math.round(counters.costUsd * 1e6) / 1e6,
    turnsWithCost: counters.turnsWithCost,
    spent24hUsd: spend.spent24hUsd,
    spent30dUsd: spend.spent30dUsd,
    reportedCostUsd: spend.reported30dUsd,
    estimatedCostUsd: spend.estimated30dUsd,
    monthlyBudgetUsd: spend.monthlyBudgetUsd,
    dailyBurstBudgetUsd: spend.dailyBurstBudgetUsd,
    budgetState: spend.budgetState,
    costBasis: spend.costBasis,
    proactivePaused: spend.proactivePaused,
    turns30d: spend.turns30d,
    writerCalls30d: spend.writerCalls30d,
    liveCalls30d: spend.liveCalls30d,
    inputTokens30d: spend.inputTokens30d,
    cachedInputTokens30d: spend.cachedInputTokens30d,
    outputTokens30d: spend.outputTokens30d,
    averageTurnMs: counters.turns > 0 ? Math.round(counters.totalMs / counters.turns) : 0,
    maxTurnMs: Math.round(counters.maxMs),
    averageFirstTextMs: counters.turnsWithText > 0 ? Math.round(counters.firstTextTotalMs / counters.turnsWithText) : null,
  };
}

export function resetLucyOperatorDiagnosticsForTest(budget?: Partial<LucyBudgetConfig>): void {
  counters = empty();
  spendLedger = createLucySpendLedger(budget);
}
