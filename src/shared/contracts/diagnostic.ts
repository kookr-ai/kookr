import type { LucyTurnEnd } from './lucy-turn.js';
import type { PersistenceHealthSnapshot } from './persistence-health.js';

export type DiagnosticSeverity = 'warning' | 'critical';

export interface DiagnosticFinding {
  checkId: string;
  title: string;
  description: string;
  severity: DiagnosticSeverity;
  observed: number;
  threshold: number;
  scope: string;
}

export type HelperLlmFailureCategory =
  | 'network_timeout'
  | 'unreachable'
  | 'auth'
  | 'client_4xx'
  | 'server_5xx'
  | 'malformed_response'
  | 'other';

export type LlmUseCase =
  | 'agent_speech_summary'
  | 'criteria_verdict'
  | 'finding_evidence_review'
  | 'response_suggestion'
  | 'task_naming'
  | 'task_speech_summary'
  | 'unspecified';

export interface HelperLlmDiagnosticsCounters {
  requestCount: number;
  successCount: number;
  failureCount: number;
  nullResponseCount: number;
  errorCount: number;
  abortedCount: number;
  totalLatencyMs: number;
  averageLatencyMs: number;
  maxLatencyMs: number;
  failureCategories: Partial<Record<HelperLlmFailureCategory, number>>;
}

export type HelperLlmUseCaseDiagnostics = HelperLlmDiagnosticsCounters & {
  useCase: LlmUseCase;
};

export type HelperLlmProviderDiagnostics = HelperLlmDiagnosticsCounters & {
  provider: string;
  model: string;
};

export type HelperLlmUseCaseProviderDiagnostics = HelperLlmDiagnosticsCounters & {
  useCase: LlmUseCase;
  provider: string;
  model: string;
};

/** Provider/model currently skipped by FallbackLlmClient after an auth, HTTP 402 Payment Required, or HTTP 410 Gone failure. */
export interface HelperLlmPausedProvider {
  provider: string;
  model: string;
  reason: 'auth';
  pausedAt: number;
  pausedUntil: number;
  remainingMs: number;
  skipCount: number;
  lastMessage: string;
}

/**
 * Secret-free helper-LLM pause row for GET `/api/health` (issue #2641).
 * One row per paused provider. `pausedUntil` is ISO-8601. Never includes
 * API keys or raw provider error bodies.
 */
export interface HelperLlmHealthPausedEntry {
  provider: string;
  model: string;
  category: HelperLlmFailureCategory;
  pausedUntil: string;
}

/**
 * LLM task-namer health on GET `/api/health.taskNamer` (issue #3616). `silent`
 * is true once every naming attempt has failed across at least `thresholdMs`
 * (the first and latest failure since the last success that far apart).
 * Times are ISO-8601. `enabled` is false when no LLM provider is configured
 * or the threshold is `0`.
 */
export interface TaskNamerHealthSnapshot {
  enabled: boolean;
  silent: boolean;
  thresholdMs: number;
  lastSuccessAt: string | null;
  failingSince: string | null;
  lastFailureAt: string | null;
  /** Failed naming attempts since the last success. */
  failedAttempts: number;
}

/**
 * How Lucy's language model is doing, published as `lucyOperator` on GET `/api/health`.
 * `lastFailure` is one sentence built from checked fields only (never the provider's own text).
 * Times are ISO-8601, since the server started; `breakerOpen` means calls are being refused for a minute.
 */
/** Whether Lucy's rolling 30-day spend is under cap, in eco mode, or blocking model calls. */
export type LucyBudgetState = 'ok' | 'soft_cap' | 'hard_cap';

/** Whether recorded Lucy USD spend came from provider billing, local rate estimates, both, or neither yet. */
export type LucyCostBasis = 'reported' | 'estimated' | 'mixed' | 'none';

export interface LucyOperatorHealth {
  configured: boolean;
  /** The service her model is called on; null when she is not configured. */
  provider: 'baseten' | 'openrouter' | null;
  model: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailure: string | null;
  breakerOpen: boolean;
  /** Spend recorded in the current UTC day bucket (resets at 00:00 UTC). */
  spent24hUsd: number;
  /** Spend recorded across the rolling 30-day ledger window (survives restarts). */
  spent30dUsd: number;
  /** Configured 30-day USD ceiling before Lucy falls back to offline board mode. */
  monthlyBudgetUsd: number;
  /** Configured daily burst USD ceiling that triggers eco mode. */
  dailyBurstBudgetUsd: number;
  budgetState: LucyBudgetState;
  costBasis: LucyCostBasis;
  /** True when eco mode (soft cap or hard cap) pauses background/proactive LLM calls. */
  proactivePaused: boolean;
}

/** Slim helper-LLM pause / storm view published on GET `/api/health`. */
export interface HelperLlmHealthSnapshot {
  paused: HelperLlmHealthPausedEntry[];
  stormsSuppressed: number;
}

/** Process-wide helper-LLM provider-attempt budget (issue #2083). */
export interface HelperLlmProviderAttemptBudget {
  /** Max network attempts allowed inside the sliding window (`0` = disabled). */
  limit: number;
  /** Sliding-window size in ms. */
  windowMs: number;
  /** Attempts already recorded inside the current window. */
  attemptsInWindow: number;
}

export interface HelperLlmDiagnosticsSnapshot {
  schemaVersion: 'helper-llm-diagnostics.v1';
  generatedAt: number;
  totals: HelperLlmDiagnosticsCounters;
  byUseCase: HelperLlmUseCaseDiagnostics[];
  byProvider: HelperLlmProviderDiagnostics[];
  byUseCaseProvider: HelperLlmUseCaseProviderDiagnostics[];
  /** Providers currently in the auth / HTTP 402 Payment Required / HTTP 410 Gone cool-down window. */
  pausedProviders: HelperLlmPausedProvider[];
  /**
   * Lifetime count of provider network attempts refused because the process-wide
   * attempt budget was exhausted (free-tier 429 / cascade thrash suppression).
   */
  stormsSuppressed: number;
  /** Live view of the process-wide provider-attempt budget window. */
  providerAttemptBudget: HelperLlmProviderAttemptBudget;
}

/**
 * Counters for Lucy's operator conversation (`POST /api/lucy/turn`) since the server
 * started. Kept apart from {@link HelperLlmDiagnosticsSnapshot}: another model, another
 * price, and a person waiting on the answer.
 */
export interface LucyOperatorDiagnosticsSnapshot {
  schemaVersion: 'lucy-operator-diagnostics.v1';
  generatedAt: number;
  /** Finished turns, however they ended. */
  turns: number;
  /** Turns per ending: `answered`, `step_cap`, `time_cap`, `token_cap`, `aborted`, `error`. */
  byEnd: Partial<Record<LucyTurnEnd, number>>;
  /**
   * Turns the model could not answer, so the reply was written from the board (`source: 'board'`).
   * Model-failure board fallbacks are still counted under `answered` (issue #4279); budget-triggered
   * board fallbacks are counted under `budgetBoardReplies` instead.
   */
  boardReplies: number;
  /** Turns short-circuited to `boardReply` because Lucy reached her monthly USD budget (excluded from `byEnd.answered`). */
  budgetBoardReplies?: number;
  /** Model calls over all turns (a turn makes one to four). */
  modelCalls: number;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  /** What the provider charged over all turns since startup, in US dollars. Counts only turns where a cost was known. */
  costUsd: number;
  turnsWithCost: number;
  /** Rolling UTC-day spend from the durable spend ledger. */
  spent24hUsd?: number;
  /** Rolling 30-day spend from the durable spend ledger (reported + estimated). */
  spent30dUsd?: number;
  reportedCostUsd?: number;
  estimatedCostUsd?: number;
  monthlyBudgetUsd?: number;
  dailyBurstBudgetUsd?: number;
  budgetState?: LucyBudgetState;
  costBasis?: LucyCostBasis;
  proactivePaused?: boolean;
  turns30d?: number;
  writerCalls30d?: number;
  liveCalls30d?: number;
  inputTokens30d?: number;
  cachedInputTokens30d?: number;
  outputTokens30d?: number;
  averageTurnMs: number;
  maxTurnMs: number;
  /** Average time to the first piece of her reply; null when no turn produced text. */
  averageFirstTextMs: number | null;
}

export interface DiagnosticReport {
  timestamp: number;
  findings: DiagnosticFinding[];
  helperLlm?: HelperLlmDiagnosticsSnapshot;
  /** Counters for Lucy's operator conversation; all zero while it is switched off. Absent on older servers. */
  lucyOperator?: LucyOperatorDiagnosticsSnapshot;
  persistenceHealth?: PersistenceHealthSnapshot;
}
