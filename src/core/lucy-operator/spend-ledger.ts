/**
 * Durable 30-day spend ledger and two-tier budget guardrail for Lucy (issue #4390).
 *
 * Why a dedicated file instead of piggybacking on `lucy-interactions.jsonl`:
 * the interaction log is an operator-toggleable transcript (`lucyInteractionLog`),
 * and it is written for inspection rather than fast startup hydration. The spend
 * ledger must stay active regardless of that toggle so a server restart never
 * wipes Lucy's rolling 30-day USD spend or lets proactive work blow past the cap.
 *
 * Data is stored in daily UTC buckets (`YYYY-MM-DD`) in an owner-only (`0o600`),
 * atomically replaced JSON file (`<kookrDir>/lucy-spend-ledger.json`), pruned
 * to 90 days of retention.
 *
 * Guardrail tiers (defaults: $20.00 / 30 days, $2.00 / UTC day burst):
 * - `ok`: under both thresholds; normal limits and reasoning apply.
 * - `soft_cap` (>= 80% monthly OR >= 100% daily burst): eco mode — clamps
 *   reasoning to at most `'low'`, `maxSteps` to 2, `maxTokens` to 12,000, and
 *   flags `proactivePaused: true` so background/proactive LLM calls stand down.
 * - `hard_cap` (>= 100% monthly): short-circuits turns to offline `boardReply`
 *   before any provider call; deterministic confirmations and `/api/lucy/briefing`
 *   stay fully operational.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { LucyBudgetState, LucyCostBasis } from '../../shared/contracts/diagnostic.js';
import { atomicWriteFile, quarantineCorruptJsonFile } from '../persistence-utils.js';
import { estimateModelCost } from '../pricing-tables.js';

export const LUCY_SPEND_LEDGER_FILE = 'lucy-spend-ledger.json';
export const DEFAULT_LUCY_MONTHLY_BUDGET_USD = 20;
export const DEFAULT_LUCY_DAILY_BURST_BUDGET_USD = 2;
export const LUCY_BUDGET_SOFT_MONTHLY_RATIO = 0.8;
export const LUCY_SPEND_WINDOW_DAYS = 30;
export const LUCY_SPEND_RETENTION_DAYS = 90;

/** Clamps applied when Lucy enters eco mode (`budgetState === 'soft_cap'`). */
export const ECO_LUCY_TURN_LIMITS = {
  maxSteps: 2,
  maxTokens: 12_000,
  reasoningCap: 'low' as const,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const WRITE_DELAY_MS = 1000;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const defaultLucySpendLedgerPath = (kookrDir: string): string => join(kookrDir, LUCY_SPEND_LEDGER_FILE);

/** Per-UTC-day accounting bucket stored in `lucy-spend-ledger.json`. */
export interface LucySpendDayBucket {
  turns: number;
  writerCalls: number;
  liveCalls: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reportedCostUsd: number;
  estimatedCostUsd: number;
}

export interface LucySpendLedgerFile {
  version: 1;
  days: Record<string, LucySpendDayBucket>;
}

export interface LucyBudgetConfig {
  monthlyBudgetUsd: number;
  dailyBurstBudgetUsd: number;
}

export type LucySpendCallKind = 'turn' | 'writer' | 'live';

export interface LucySpendRecordInput {
  kind: LucySpendCallKind;
  /** Model id used when `costUsd` is null and cost must be estimated from `pricing-tables.ts`. */
  model?: string;
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  /**
   * Provider-reported USD cost for a single call (or null when omitted, e.g. Baseten).
   * Ignored when `reportedCostUsd` / `estimatedCostUsd` are supplied explicitly.
   */
  costUsd?: number | null;
  /** Pre-split provider-reported cost across a multi-step turn (skips fallback estimation). */
  reportedCostUsd?: number;
  /** Pre-split locally estimated cost across a multi-step turn (skips fallback estimation). */
  estimatedCostUsd?: number;
  /** Timestamp in ms since epoch; defaults to `now()`. */
  at?: number;
}

export interface LucySpendSnapshot {
  /** Spend recorded in the current UTC calendar day bucket (resets at 00:00 UTC). */
  spent24hUsd: number;
  /** Spend recorded across the rolling 30-day window ending today (inclusive). */
  spent30dUsd: number;
  reported30dUsd: number;
  estimated30dUsd: number;
  monthlyBudgetUsd: number;
  dailyBurstBudgetUsd: number;
  budgetState: LucyBudgetState;
  costBasis: LucyCostBasis;
  /** True when eco mode (soft cap or hard cap) should pause background/proactive LLM calls. */
  proactivePaused: boolean;
  turns30d: number;
  writerCalls30d: number;
  liveCalls30d: number;
  inputTokens30d: number;
  cachedInputTokens30d: number;
  outputTokens30d: number;
}

export interface LucySpendLedger {
  record(entry: LucySpendRecordInput): void;
  snapshot(at?: number): LucySpendSnapshot;
  /** Write any buffered changes to disk immediately. Never rejects. */
  flush(): Promise<void>;
}

export interface LucySpendLedgerOptions {
  /** Omit (undefined) for in-memory mode (e.g. unit tests). */
  filePath?: string;
  monthlyBudgetUsd?: number;
  dailyBurstBudgetUsd?: number;
  /** Live override reader (e.g. Settings + env). */
  getBudget?: () => LucyBudgetConfig;
  retentionDays?: number;
  now?: () => number;
  warn?: (message: string) => void;
}

function emptyBucket(): LucySpendDayBucket {
  return {
    turns: 0,
    writerCalls: 0,
    liveCalls: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reportedCostUsd: 0,
    estimatedCostUsd: 0,
  };
}

function nonNegativeFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function roundUsd(value: number): number {
  return Math.round(value * 1e8) / 1e8;
}

function parseBudgetNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Resolve Lucy's 30-day and daily burst USD caps.
 *
 * Precedence: live settings > environment (`KOOKR_LUCY_MONTHLY_BUDGET_USD`,
 * `KOOKR_LUCY_DAILY_BURST_BUDGET_USD`) > defaults ($20.00 / $2.00). Non-positive
 * or unparseable values fall back to the next tier instead of disabling the cap.
 */
export function resolveLucyBudgetConfig(
  env: Record<string, string | undefined> = {},
  settings?: { lucyMonthlyBudgetUsd?: number; lucyDailyBurstBudgetUsd?: number },
): LucyBudgetConfig {
  const monthlyBudgetUsd =
    parseBudgetNumber(settings?.lucyMonthlyBudgetUsd)
    ?? parseBudgetNumber(env.KOOKR_LUCY_MONTHLY_BUDGET_USD)
    ?? DEFAULT_LUCY_MONTHLY_BUDGET_USD;
  const dailyBurstBudgetUsd =
    parseBudgetNumber(settings?.lucyDailyBurstBudgetUsd)
    ?? parseBudgetNumber(env.KOOKR_LUCY_DAILY_BURST_BUDGET_USD)
    ?? DEFAULT_LUCY_DAILY_BURST_BUDGET_USD;
  return { monthlyBudgetUsd, dailyBurstBudgetUsd };
}

/** UTC calendar day key (`YYYY-MM-DD`) for `ms`. */
export function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Classify whether USD spend is provider-reported, locally estimated, both, or empty. */
export function classifyLucyCostBasis(reportedCostUsd: number, estimatedCostUsd: number): LucyCostBasis {
  const hasReported = nonNegativeFinite(reportedCostUsd) > 0;
  const hasEstimated = nonNegativeFinite(estimatedCostUsd) > 0;
  if (hasReported && hasEstimated) return 'mixed';
  if (hasReported) return 'reported';
  if (hasEstimated) return 'estimated';
  return 'none';
}

/** Determine guardrail tier from rounded 24h/30d spend and configured caps. */
export function evaluateLucyBudgetState(
  spent30dUsd: number,
  spent24hUsd: number,
  budget: LucyBudgetConfig,
): LucyBudgetState {
  const monthly = roundUsd(budget.monthlyBudgetUsd);
  const daily = roundUsd(budget.dailyBurstBudgetUsd);
  const total30d = roundUsd(nonNegativeFinite(spent30dUsd));
  const total24h = roundUsd(nonNegativeFinite(spent24hUsd));
  if (monthly > 0 && total30d >= monthly) return 'hard_cap';
  const softMonthly = roundUsd(monthly * LUCY_BUDGET_SOFT_MONTHLY_RATIO);
  if ((monthly > 0 && total30d >= softMonthly) || (daily > 0 && total24h >= daily)) return 'soft_cap';
  return 'ok';
}

function parseBucket(raw: unknown): LucySpendDayBucket | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  return {
    turns: Math.floor(nonNegativeFinite(obj.turns)),
    writerCalls: Math.floor(nonNegativeFinite(obj.writerCalls)),
    liveCalls: Math.floor(nonNegativeFinite(obj.liveCalls)),
    inputTokens: Math.floor(nonNegativeFinite(obj.inputTokens)),
    cachedInputTokens: Math.floor(nonNegativeFinite(obj.cachedInputTokens)),
    outputTokens: Math.floor(nonNegativeFinite(obj.outputTokens)),
    reportedCostUsd: roundUsd(nonNegativeFinite(obj.reportedCostUsd)),
    estimatedCostUsd: roundUsd(nonNegativeFinite(obj.estimatedCostUsd)),
  };
}

export function createLucySpendLedger(options: LucySpendLedgerOptions = {}): LucySpendLedger {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(`[lucy-spend] ${message}`));
  const retentionDays = Math.max(LUCY_SPEND_WINDOW_DAYS, Math.floor(options.retentionDays ?? LUCY_SPEND_RETENTION_DAYS));
  const filePath = options.filePath;
  const defaultBudget: LucyBudgetConfig = {
    monthlyBudgetUsd: parseBudgetNumber(options.monthlyBudgetUsd) ?? DEFAULT_LUCY_MONTHLY_BUDGET_USD,
    dailyBurstBudgetUsd: parseBudgetNumber(options.dailyBurstBudgetUsd) ?? DEFAULT_LUCY_DAILY_BURST_BUDGET_USD,
  };
  const readBudget = (): LucyBudgetConfig => {
    const live = options.getBudget?.();
    if (!live) return defaultBudget;
    return {
      monthlyBudgetUsd: parseBudgetNumber(live.monthlyBudgetUsd) ?? defaultBudget.monthlyBudgetUsd,
      dailyBurstBudgetUsd: parseBudgetNumber(live.dailyBurstBudgetUsd) ?? defaultBudget.dailyBurstBudgetUsd,
    };
  };

  // Map prevents prototype-key collisions on arbitrary parsed JSON keys.
  const days = new Map<string, LucySpendDayBucket>();
  // `unreadable`: read failed for a reason other than ENOENT (do not overwrite).
  // `damaged`: content was not usable JSON/schema (quarantine once before writing).
  let loadState: 'ok' | 'damaged' | 'unreadable' = 'ok';
  let warnedUnreadableWrite = false;
  let dirty = false;
  let generation = 0;
  let timer: NodeJS.Timeout | undefined;
  let writing: Promise<void> = Promise.resolve();

  const markDirty = (): void => {
    generation += 1;
    dirty = true;
  };

  const pruneOldDays = (atMs: number): boolean => {
    const cutoffKey = utcDayKey(atMs - (retentionDays - 1) * DAY_MS);
    let pruned = false;
    for (const key of days.keys()) {
      if (key < cutoffKey) {
        days.delete(key);
        pruned = true;
      }
    }
    return pruned;
  };

  const load = (): void => {
    if (!filePath) return;
    let raw: string;
    try {
      raw = readFileSync(filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        loadState = 'ok';
        return;
      }
      loadState = 'unreadable';
      warn(`could not read ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('ledger root is not an object');
      }
      const rawDays = (parsed as { days?: unknown }).days;
      if (typeof rawDays !== 'object' || rawDays === null || Array.isArray(rawDays)) {
        throw new Error('ledger days is not an object');
      }
      for (const [key, value] of Object.entries(rawDays)) {
        if (!DAY_KEY_RE.test(key)) continue;
        const bucket = parseBucket(value);
        if (bucket) days.set(key, bucket);
      }
      loadState = 'ok';
      if (pruneOldDays(now())) markDirty();
    } catch (err) {
      loadState = 'damaged';
      warn(`${filePath} is damaged; starting with an empty spend ledger (${err instanceof Error ? err.message : String(err)})`);
    }
  };

  const serialize = (): string => {
    pruneOldDays(now());
    const ordered: Record<string, LucySpendDayBucket> = {};
    for (const key of [...days.keys()].sort()) {
      ordered[key] = days.get(key)!;
    }
    const payload: LucySpendLedgerFile = { version: 1, days: ordered };
    return JSON.stringify(payload);
  };

  const write = (): Promise<void> => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (!filePath || !dirty) return writing;
    if (loadState === 'unreadable') {
      if (!warnedUnreadableWrite) {
        warnedUnreadableWrite = true;
        warn(`refusing to overwrite unreadable spend ledger ${filePath}`);
      }
      return writing;
    }
    writing = writing.then(async () => {
      if (!dirty) return;
      if (loadState === 'unreadable') return;
      if (loadState === 'damaged') {
        try {
          const quarantinedPath = await quarantineCorruptJsonFile(filePath);
          loadState = 'ok';
          warn(`${filePath} was damaged; moved it to ${quarantinedPath} before saving`);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            loadState = 'ok';
          } else {
            warn(`could not quarantine damaged ${filePath}; refusing to overwrite (${err instanceof Error ? err.message : String(err)})`);
            return;
          }
        }
      }
      const targetGeneration = generation;
      const data = serialize();
      try {
        mkdirSync(dirname(filePath), { recursive: true });
        await atomicWriteFile(filePath, data, { mode: 0o600 });
        if (generation === targetGeneration) {
          dirty = false;
        }
      } catch (err) {
        warn(`could not write ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    return writing;
  };

  const touch = (): void => {
    if (!filePath) return;
    markDirty();
    if (timer) return;
    timer = setTimeout(() => { void write(); }, WRITE_DELAY_MS);
    timer.unref?.();
  };

  load();

  return {
    record(entry) {
      const atMs = entry.at ?? now();
      const key = utcDayKey(atMs);
      let bucket = days.get(key);
      if (!bucket) {
        bucket = emptyBucket();
        days.set(key, bucket);
      }

      if (entry.kind === 'turn') bucket.turns += 1;
      else if (entry.kind === 'writer') bucket.writerCalls += 1;
      else bucket.liveCalls += 1;

      const inputTokens = Math.floor(nonNegativeFinite(entry.inputTokens));
      const outputTokens = Math.floor(nonNegativeFinite(entry.outputTokens));
      const cachedInputTokens = Math.min(inputTokens, Math.floor(nonNegativeFinite(entry.cachedInputTokens)));
      bucket.inputTokens += inputTokens;
      bucket.cachedInputTokens += cachedInputTokens;
      bucket.outputTokens += outputTokens;

      const hasExplicitSplit = entry.reportedCostUsd !== undefined || entry.estimatedCostUsd !== undefined;
      if (hasExplicitSplit) {
        bucket.reportedCostUsd = roundUsd(bucket.reportedCostUsd + nonNegativeFinite(entry.reportedCostUsd));
        bucket.estimatedCostUsd = roundUsd(bucket.estimatedCostUsd + nonNegativeFinite(entry.estimatedCostUsd));
      } else if (entry.costUsd !== null && entry.costUsd !== undefined && Number.isFinite(entry.costUsd) && entry.costUsd >= 0) {
        bucket.reportedCostUsd = roundUsd(bucket.reportedCostUsd + entry.costUsd);
      } else {
        const estimated = estimateModelCost(entry.model, inputTokens, outputTokens, cachedInputTokens);
        if (estimated !== null) {
          bucket.estimatedCostUsd = roundUsd(bucket.estimatedCostUsd + estimated);
        }
      }

      pruneOldDays(atMs);
      touch();
    },

    snapshot(at = now()) {
      const todayKey = utcDayKey(at);
      const startKey = utcDayKey(at - (LUCY_SPEND_WINDOW_DAYS - 1) * DAY_MS);
      const today = days.get(todayKey);
      const spent24hUsd = today ? roundUsd(today.reportedCostUsd + today.estimatedCostUsd) : 0;

      let reported30dUsd = 0;
      let estimated30dUsd = 0;
      let turns30d = 0;
      let writerCalls30d = 0;
      let liveCalls30d = 0;
      let inputTokens30d = 0;
      let cachedInputTokens30d = 0;
      let outputTokens30d = 0;

      for (const [key, bucket] of days) {
        if (key < startKey || key > todayKey) continue;
        reported30dUsd += bucket.reportedCostUsd;
        estimated30dUsd += bucket.estimatedCostUsd;
        turns30d += bucket.turns;
        writerCalls30d += bucket.writerCalls;
        liveCalls30d += bucket.liveCalls;
        inputTokens30d += bucket.inputTokens;
        cachedInputTokens30d += bucket.cachedInputTokens;
        outputTokens30d += bucket.outputTokens;
      }

      reported30dUsd = roundUsd(reported30dUsd);
      estimated30dUsd = roundUsd(estimated30dUsd);
      const spent30dUsd = roundUsd(reported30dUsd + estimated30dUsd);
      const budget = readBudget();
      const budgetState = evaluateLucyBudgetState(spent30dUsd, spent24hUsd, budget);

      return {
        spent24hUsd,
        spent30dUsd,
        reported30dUsd,
        estimated30dUsd,
        monthlyBudgetUsd: budget.monthlyBudgetUsd,
        dailyBurstBudgetUsd: budget.dailyBurstBudgetUsd,
        budgetState,
        costBasis: classifyLucyCostBasis(reported30dUsd, estimated30dUsd),
        proactivePaused: budgetState !== 'ok',
        turns30d,
        writerCalls30d,
        liveCalls30d,
        inputTokens30d,
        cachedInputTokens30d,
        outputTokens30d,
      };
    },

    flush: () => write(),
  };
}
