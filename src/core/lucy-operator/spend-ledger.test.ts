import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const writeHook = vi.hoisted(() => ({
  beforeWrite: null as null | (() => Promise<void>),
}));

vi.mock('../persistence-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../persistence-utils.js')>();
  return {
    ...actual,
    atomicWriteFile: async (...args: Parameters<typeof actual.atomicWriteFile>) => {
      if (writeHook.beforeWrite) {
        const hook = writeHook.beforeWrite;
        writeHook.beforeWrite = null;
        await hook();
      }
      return actual.atomicWriteFile(...args);
    },
  };
});
import {
  classifyLucyCostBasis,
  createLucySpendLedger,
  DEFAULT_LUCY_DAILY_BURST_BUDGET_USD,
  DEFAULT_LUCY_MONTHLY_BUDGET_USD,
  defaultLucySpendLedgerPath,
  evaluateLucyBudgetState,
  resolveLucyBudgetConfig,
  utcDayKey,
} from './spend-ledger.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'lucy-spend-ledger-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  writeHook.beforeWrite = null;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveLucyBudgetConfig', () => {
  test('uses defaults ($20 monthly, $2 daily burst) when unset or invalid', () => {
    expect(resolveLucyBudgetConfig({})).toEqual({
      monthlyBudgetUsd: DEFAULT_LUCY_MONTHLY_BUDGET_USD,
      dailyBurstBudgetUsd: DEFAULT_LUCY_DAILY_BURST_BUDGET_USD,
    });
    expect(resolveLucyBudgetConfig({
      KOOKR_LUCY_MONTHLY_BUDGET_USD: '-5',
      KOOKR_LUCY_DAILY_BURST_BUDGET_USD: 'not-a-number',
    })).toEqual({
      monthlyBudgetUsd: 20,
      dailyBurstBudgetUsd: 2,
    });
  });

  test('applies precedence: settings > env > default', () => {
    expect(resolveLucyBudgetConfig({
      KOOKR_LUCY_MONTHLY_BUDGET_USD: '15',
      KOOKR_LUCY_DAILY_BURST_BUDGET_USD: '1.5',
    })).toEqual({
      monthlyBudgetUsd: 15,
      dailyBurstBudgetUsd: 1.5,
    });
    expect(resolveLucyBudgetConfig(
      { KOOKR_LUCY_MONTHLY_BUDGET_USD: '15', KOOKR_LUCY_DAILY_BURST_BUDGET_USD: '1.5' },
      { lucyMonthlyBudgetUsd: 12, lucyDailyBurstBudgetUsd: 0 },
    )).toEqual({
      monthlyBudgetUsd: 12,
      dailyBurstBudgetUsd: 1.5,
    });
  });
});

describe('classifyLucyCostBasis and evaluateLucyBudgetState', () => {
  test('classifies cost basis cleanly', () => {
    expect(classifyLucyCostBasis(0, 0)).toBe('none');
    expect(classifyLucyCostBasis(1.2, 0)).toBe('reported');
    expect(classifyLucyCostBasis(0, 0.4)).toBe('estimated');
    expect(classifyLucyCostBasis(1.2, 0.4)).toBe('mixed');
  });

  test('handles ok, soft_cap (80% monthly or 100% daily), and hard_cap (100% monthly) boundaries', () => {
    const budget = { monthlyBudgetUsd: 20, dailyBurstBudgetUsd: 2 };
    expect(evaluateLucyBudgetState(0, 0, budget)).toBe('ok');
    expect(evaluateLucyBudgetState(15.99, 1.99, budget)).toBe('ok');
    expect(evaluateLucyBudgetState(16.0, 0.1, budget)).toBe('soft_cap');
    expect(evaluateLucyBudgetState(2.0, 2.0, budget)).toBe('soft_cap');
    expect(evaluateLucyBudgetState(20.0, 0.1, budget)).toBe('hard_cap');
    expect(evaluateLucyBudgetState(20.0, 2.5, budget)).toBe('hard_cap');
  });
});

describe('createLucySpendLedger', () => {
  test('persists daily buckets atomically with 0o600 mode and hydrates across restarts', async () => {
    const dir = makeTempDir();
    const filePath = defaultLucySpendLedgerPath(dir);
    const nowMs = Date.parse('2026-12-28T12:00:00.000Z');

    const first = createLucySpendLedger({ filePath, now: () => nowMs });
    // OpenRouter reported turn
    first.record({
      kind: 'turn',
      model: 'deepseek/deepseek-v4.1-flash-1214',
      inputTokens: 10_000,
      cachedInputTokens: 2_000,
      outputTokens: 1_000,
      costUsd: 0.25,
    });
    // Baseten writer call with null costUsd -> estimated from pricing table
    // (1_000_000 gross input, 500_000 cached, 1_000_000 output)
    // = 0.5M * 0.60 + 0.5M * 0.012 + 1M * 2.40 = 0.30 + 0.006 + 2.40 = 2.706
    first.record({
      kind: 'writer',
      model: 'deepseek-ai/DeepSeek-V4.1-Flash-Fast',
      inputTokens: 1_000_000,
      cachedInputTokens: 500_000,
      outputTokens: 1_000_000,
      costUsd: null,
    });
    // Live call on an earlier day inside the 30-day window
    first.record({
      kind: 'live',
      model: 'deepseek/deepseek-v4.1-flash-1017',
      inputTokens: 500,
      outputTokens: 100,
      costUsd: 0.5,
      at: nowMs - 5 * DAY_MS,
    });

    await first.flush();

    // eslint-disable-next-line no-bitwise
    expect(statSync(filePath).mode & 0o777).toBe(0o600);

    const restarted = createLucySpendLedger({ filePath, now: () => nowMs });
    const snap = restarted.snapshot();
    expect(snap).toMatchObject({
      spent24hUsd: 2.956,
      spent30dUsd: 3.456,
      reported30dUsd: 0.75,
      estimated30dUsd: 2.706,
      costBasis: 'mixed',
      budgetState: 'soft_cap', // daily burst >= $2.00
      proactivePaused: true,
      turns30d: 1,
      writerCalls30d: 1,
      liveCalls30d: 1,
      inputTokens30d: 1_010_500,
      cachedInputTokens30d: 502_000,
      outputTokens30d: 1_001_100,
    });
  });

  test('includes only 30 days in snapshot and prunes buckets older than 90 days', async () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'lucy-spend-ledger.json');
    const nowMs = Date.parse('2026-12-28T12:00:00.000Z');
    const day95Ago = utcDayKey(nowMs - 95 * DAY_MS);
    const day40Ago = utcDayKey(nowMs - 40 * DAY_MS);
    const day29Ago = utcDayKey(nowMs - 29 * DAY_MS);
    const today = utcDayKey(nowMs);

    writeFileSync(filePath, JSON.stringify({
      version: 1,
      days: {
        [day95Ago]: { turns: 1, writerCalls: 0, liveCalls: 0, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reportedCostUsd: 9, estimatedCostUsd: 0 },
        [day40Ago]: { turns: 1, writerCalls: 0, liveCalls: 0, inputTokens: 2, cachedInputTokens: 0, outputTokens: 2, reportedCostUsd: 4, estimatedCostUsd: 0 },
        [day29Ago]: { turns: 1, writerCalls: 0, liveCalls: 0, inputTokens: 3, cachedInputTokens: 0, outputTokens: 3, reportedCostUsd: 1.5, estimatedCostUsd: 0 },
        __proto__: { turns: 99, writerCalls: 0, liveCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reportedCostUsd: 999, estimatedCostUsd: 0 },
        'not-a-day': { turns: 5, writerCalls: 0, liveCalls: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reportedCostUsd: 50, estimatedCostUsd: 0 },
      },
    }), 'utf8');

    const ledger = createLucySpendLedger({ filePath, now: () => nowMs });
    const snap = ledger.snapshot();
    expect(snap.spent30dUsd).toBe(1.5);
    expect(snap.turns30d).toBe(1);
    expect(snap.costBasis).toBe('reported');

    await ledger.flush();
    const persisted = JSON.parse(readFileSync(filePath, 'utf8')) as { days: Record<string, unknown> };
    expect(Object.keys(persisted.days)).toEqual([day40Ago, day29Ago]);
    expect(today in persisted.days).toBe(false);
  });

  test('recovers safely from corrupt JSON without throwing', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'lucy-spend-ledger.json');
    const warnings: string[] = [];
    writeFileSync(filePath, '{corrupt json', 'utf8');

    const ledger = createLucySpendLedger({ filePath, warn: (m) => warnings.push(m) });
    expect(ledger.snapshot().spent30dUsd).toBe(0);
    expect(ledger.snapshot().costBasis).toBe('none');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('damaged');
  });

  test('quarantines a corrupt ledger once before overwriting on the next flush (#4664)', async () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'lucy-spend-ledger.json');
    const warnings: string[] = [];
    const damaged = '{corrupt json';
    writeFileSync(filePath, damaged, 'utf8');

    const ledger = createLucySpendLedger({ filePath, warn: (m) => warnings.push(m) });
    ledger.record({ kind: 'turn', inputTokens: 10, outputTokens: 5, costUsd: 0.25 });
    await ledger.flush();

    const quarantined = readdirSync(dir).filter((name) => name.startsWith('lucy-spend-ledger.json.corrupt-'));
    expect(quarantined).toHaveLength(1);
    expect(readFileSync(join(dir, quarantined[0]!), 'utf8')).toBe(damaged);
    expect(JSON.parse(readFileSync(filePath, 'utf8')).version).toBe(1);

    // Subsequent writes must not create a second quarantine file.
    ledger.record({ kind: 'turn', inputTokens: 10, outputTokens: 5, costUsd: 0.5 });
    await ledger.flush();
    expect(readdirSync(dir).filter((name) => name.startsWith('lucy-spend-ledger.json.corrupt-'))).toHaveLength(1);
  });

  test('refuses to overwrite an unreadable ledger on flush (#4664)', async () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'lucy-spend-ledger.json');
    const warnings: string[] = [];
    const original = JSON.stringify({
      version: 1,
      days: {
        [utcDayKey(Date.now())]: {
          turns: 5,
          writerCalls: 0,
          liveCalls: 0,
          inputTokens: 1000,
          cachedInputTokens: 0,
          outputTokens: 500,
          reportedCostUsd: 25,
          estimatedCostUsd: 0,
        },
      },
    });
    writeFileSync(filePath, original, 'utf8');
    chmodSync(filePath, 0o000);
    // Skip chmod assertion when running as root (UID 0 bypasses DAC read bits).
    let isReadable = false;
    try {
      readFileSync(filePath, 'utf8');
      isReadable = true;
    } catch {
      isReadable = false;
    }
    try {
      if (isReadable) return;
      const ledger = createLucySpendLedger({ filePath, warn: (m) => warnings.push(m) });
      ledger.record({ kind: 'turn', inputTokens: 10, outputTokens: 5, costUsd: 0.01 });
      await ledger.flush();
      await ledger.flush();
      chmodSync(filePath, 0o600);
      expect(readFileSync(filePath, 'utf8')).toBe(original);
      expect(warnings.some((m) => m.includes('refusing to overwrite unreadable'))).toBe(true);
    } finally {
      chmodSync(filePath, 0o600);
    }
  });

  test('keeps dirty state on transient write failure and retries on next flush (#4664)', async () => {
    const dir = makeTempDir();
    const blockingParent = join(dir, 'parent');
    const filePath = join(blockingParent, 'lucy-spend-ledger.json');
    const warnings: string[] = [];
    const nowMs = Date.parse('2026-12-28T12:00:00.000Z');

    // Load while parent is absent (ENOENT => loadState is 'ok'), then introduce
    // a transient write failure by placing a regular file at the parent path.
    const ledger = createLucySpendLedger({ filePath, now: () => nowMs, warn: (m) => warnings.push(m) });
    writeFileSync(blockingParent, 'not a directory', 'utf8');
    ledger.record({ kind: 'turn', inputTokens: 100, outputTokens: 20, costUsd: 1.5 });
    await ledger.flush();
    expect(existsSync(filePath)).toBe(false);
    expect(warnings.some((m) => m.includes('could not write'))).toBe(true);

    unlinkSync(blockingParent);
    await ledger.flush();
    expect(existsSync(filePath)).toBe(true);
    const reloaded = createLucySpendLedger({ filePath, now: () => nowMs });
    expect(reloaded.snapshot().spent30dUsd).toBe(1.5);
  });

  test('keeps dirty true when a record arrives during an in-flight write (#4664)', async () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'lucy-spend-ledger.json');
    const nowMs = Date.parse('2026-12-28T12:00:00.000Z');
    const ledger = createLucySpendLedger({ filePath, now: () => nowMs });

    let signalStarted!: () => void;
    let releaseWrite!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const release = new Promise<void>((resolve) => { releaseWrite = resolve; });
    writeHook.beforeWrite = async () => {
      signalStarted();
      await release;
    };

    ledger.record({ kind: 'turn', inputTokens: 100, outputTokens: 20, costUsd: 1.0 });
    const firstFlush = ledger.flush();
    await started;

    // Record arrives while the first atomicWriteFile is still in flight.
    ledger.record({ kind: 'turn', inputTokens: 200, outputTokens: 40, costUsd: 2.5 });
    releaseWrite();
    await firstFlush;

    // A follow-up flush must still write the newer generation.
    await ledger.flush();
    const reloaded = createLucySpendLedger({ filePath, now: () => nowMs });
    expect(reloaded.snapshot().spent30dUsd).toBe(3.5);
    expect(reloaded.snapshot().turns30d).toBe(2);
  });

  test('supports floating-point exact boundary transitions and live budget changes', () => {
    const nowMs = Date.parse('2026-12-28T12:00:00.000Z');
    let budget = { monthlyBudgetUsd: 20, dailyBurstBudgetUsd: 2 };
    const ledger = createLucySpendLedger({ getBudget: () => budget, now: () => nowMs });

    for (let i = 0; i < 10; i++) {
      ledger.record({ kind: 'turn', inputTokens: 100, outputTokens: 10, costUsd: 0.2, at: nowMs - i * DAY_MS });
    }
    expect(ledger.snapshot().spent30dUsd).toBe(2);
    expect(ledger.snapshot().budgetState).toBe('ok');

    // Lower live monthly cap to $2 -> hard_cap immediately without restart.
    budget = { monthlyBudgetUsd: 2, dailyBurstBudgetUsd: 2 };
    expect(ledger.snapshot().budgetState).toBe('hard_cap');
    expect(ledger.snapshot().proactivePaused).toBe(true);
  });
});
