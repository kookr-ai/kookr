import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, rm, readFile, writeFile, mkdir, chmod, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  loadSettings,
  saveSettings,
  validateSettings,
  validateSettingsWithWarnings,
  isWithinQuietHours,
  DEFAULT_SETTINGS,
  MAX_REPLY_SNIPPETS,
} from './settings-store.js';

describe('validateSettings', () => {
  it('returns defaults for empty object', () => {
    expect(validateSettings({})).toEqual(DEFAULT_SETTINGS);
  });

  it('defaults and clamps idempotency ledger retention settings (issue #2763)', () => {
    expect(DEFAULT_SETTINGS.idempotencyLedgerTtlMinutes).toBe(1440);
    expect(DEFAULT_SETTINGS.idempotencyLedgerMaxEntries).toBe(10_000);
    expect(validateSettings({}).idempotencyLedgerTtlMinutes).toBe(1440);
    expect(validateSettings({ idempotencyLedgerTtlMinutes: 0 }).idempotencyLedgerTtlMinutes).toBe(1);
    expect(validateSettings({ idempotencyLedgerTtlMinutes: 99_999 }).idempotencyLedgerTtlMinutes).toBe(10_080);
    expect(validateSettings({ idempotencyLedgerTtlMinutes: 12.6 }).idempotencyLedgerTtlMinutes).toBe(13);
    expect(validateSettings({ idempotencyLedgerTtlMinutes: 'forever' }).idempotencyLedgerTtlMinutes).toBe(1440);
    expect(validateSettings({ idempotencyLedgerMaxEntries: 0 }).idempotencyLedgerMaxEntries).toBe(1);
    expect(validateSettings({ idempotencyLedgerMaxEntries: 999_999 }).idempotencyLedgerMaxEntries).toBe(100_000);
    expect(validateSettings({ idempotencyLedgerMaxEntries: 12.6 }).idempotencyLedgerMaxEntries).toBe(13);
    expect(validateSettings({ idempotencyLedgerMaxEntries: 'unbounded' }).idempotencyLedgerMaxEntries).toBe(10_000);
  });

  it('accepts valid boolean for githubPollingEnabled', () => {
    expect(validateSettings({ githubPollingEnabled: false })).toEqual({
      ...DEFAULT_SETTINGS,
      githubPollingEnabled: false,
    });
  });

  it('falls back to default for non-boolean githubPollingEnabled', () => {
    expect(validateSettings({ githubPollingEnabled: 'yes' })).toEqual(DEFAULT_SETTINGS);
  });

  it('TS-CLEANUP-001: accepts the task completion worktree cleanup preference', () => {
    expect(validateSettings({ cleanupWorktreeOnComplete: false })).toEqual({
      ...DEFAULT_SETTINGS,
      cleanupWorktreeOnComplete: false,
    });
  });

  it('clamps interval below minimum to 15', () => {
    expect(validateSettings({ githubPollingIntervalSec: 5 })).toEqual({
      ...DEFAULT_SETTINGS,
      githubPollingIntervalSec: 15,
    });
  });

  it('clamps interval above maximum to 600', () => {
    expect(validateSettings({ githubPollingIntervalSec: 9999 })).toEqual({
      ...DEFAULT_SETTINGS,
      githubPollingIntervalSec: 600,
    });
  });

  it('rounds fractional interval', () => {
    expect(validateSettings({ githubPollingIntervalSec: 45.7 })).toEqual({
      ...DEFAULT_SETTINGS,
      githubPollingIntervalSec: 46,
    });
  });

  it('ignores non-number interval', () => {
    expect(validateSettings({ githubPollingIntervalSec: 'fast' })).toEqual(DEFAULT_SETTINGS);
  });

  it('ignores NaN and Infinity', () => {
    expect(validateSettings({ githubPollingIntervalSec: NaN })).toEqual(DEFAULT_SETTINGS);
    expect(validateSettings({ githubPollingIntervalSec: Infinity })).toEqual(DEFAULT_SETTINGS);
  });

  it('clamps watchdogStaleThresholdSec below minimum to 15', () => {
    expect(validateSettings({ watchdogStaleThresholdSec: 5 }).watchdogStaleThresholdSec).toBe(15);
  });

  it('clamps watchdogStaleThresholdSec above maximum to 90', () => {
    expect(validateSettings({ watchdogStaleThresholdSec: 200 }).watchdogStaleThresholdSec).toBe(90);
  });

  it('rounds fractional watchdogStaleThresholdSec', () => {
    expect(validateSettings({ watchdogStaleThresholdSec: 45.7 }).watchdogStaleThresholdSec).toBe(46);
  });

  it('defaults quotaHeadroomThreshold to 90 (issue #2185)', () => {
    expect(validateSettings({}).quotaHeadroomThreshold).toBe(90);
    expect(validateSettings({ quotaHeadroomThreshold: 'off' }).quotaHeadroomThreshold).toBe(90);
  });

  it('accepts 0 (gate disabled) and clamps quotaHeadroomThreshold to [0, 100]', () => {
    expect(validateSettings({ quotaHeadroomThreshold: 0 }).quotaHeadroomThreshold).toBe(0);
    expect(validateSettings({ quotaHeadroomThreshold: -5 }).quotaHeadroomThreshold).toBe(0);
    expect(validateSettings({ quotaHeadroomThreshold: 250 }).quotaHeadroomThreshold).toBe(100);
    expect(validateSettings({ quotaHeadroomThreshold: 95.4 }).quotaHeadroomThreshold).toBe(95);
  });

  it('clamps repeatedErrorThreshold below minimum to 2', () => {
    expect(validateSettings({ repeatedErrorThreshold: 0 }).repeatedErrorThreshold).toBe(2);
  });

  it('clamps repeatedErrorThreshold above maximum to 10', () => {
    expect(validateSettings({ repeatedErrorThreshold: 50 }).repeatedErrorThreshold).toBe(10);
  });

  it('clamps maxActiveTasks below minimum to 1', () => {
    expect(validateSettings({ maxActiveTasks: 0 }).maxActiveTasks).toBe(1);
  });

  it('clamps maxActiveTasks above maximum to 25', () => {
    expect(validateSettings({ maxActiveTasks: 100 }).maxActiveTasks).toBe(25);
  });

  it('defaults autoCloseCompletionReadyDelayMin to 30', () => {
    expect(validateSettings({}).autoCloseCompletionReadyDelayMin).toBe(30);
    expect(DEFAULT_SETTINGS.autoCloseCompletionReadyDelayMin).toBe(30);
  });

  it('accepts a valid autoCloseCompletionReadyDelayMin', () => {
    expect(validateSettings({ autoCloseCompletionReadyDelayMin: 45 }).autoCloseCompletionReadyDelayMin).toBe(45);
  });

  it('clamps autoCloseCompletionReadyDelayMin below minimum to 1', () => {
    expect(validateSettings({ autoCloseCompletionReadyDelayMin: 0 }).autoCloseCompletionReadyDelayMin).toBe(1);
  });

  it('clamps autoCloseCompletionReadyDelayMin above maximum to 1440', () => {
    expect(validateSettings({ autoCloseCompletionReadyDelayMin: 99999 }).autoCloseCompletionReadyDelayMin).toBe(1440);
  });

  it('rounds fractional autoCloseCompletionReadyDelayMin', () => {
    expect(validateSettings({ autoCloseCompletionReadyDelayMin: 30.6 }).autoCloseCompletionReadyDelayMin).toBe(31);
  });

  it('falls back to the default when autoCloseCompletionReadyDelayMin is not a number', () => {
    expect(validateSettings({ autoCloseCompletionReadyDelayMin: 'soon' }).autoCloseCompletionReadyDelayMin).toBe(30);
  });

  it('fills missing new fields with defaults', () => {
    const result = validateSettings({ githubPollingEnabled: false, githubPollingIntervalSec: 120 });
    expect(result.autoWatchOssSources).toBe(true);
    expect(result.watchdogStaleThresholdSec).toBe(30);
    expect(result.repeatedErrorThreshold).toBe(3);
    expect(result.maxActiveTasks).toBe(10);
    expect(result.defaultAgentType).toBe('claude-code');
    expect(result.shortcutBindings).toEqual({});
    expect(result.speakVerbosity).toBe('medium');
    expect(result.cleanupWorktreeOnComplete).toBe(true);
    expect(result.replySnippets).toEqual([]);
    expect(result.autoCloseCompletionReadyDelayMin).toBe(30);
    expect(result.completionReadyTtlMinutes).toBe(120);
    expect(result.hungTaskReapEnabled).toBe(true);
    expect(result.hungTaskReapMinutes).toBe(180);
    expect(result.postMergeCleanupBudgetMinutes).toBe(10);
  });

  it('defaults postMergeCleanupBudgetMinutes to 10 (issue #1560)', () => {
    expect(validateSettings({}).postMergeCleanupBudgetMinutes).toBe(10);
    expect(DEFAULT_SETTINGS.postMergeCleanupBudgetMinutes).toBe(10);
  });

  it('defaults automationKillSwitch off and safeModeSince null (issue #1710)', () => {
    expect(validateSettings({}).automationKillSwitch).toBe(false);
    expect(validateSettings({}).safeModeSince).toBeNull();
    expect(DEFAULT_SETTINGS.automationKillSwitch).toBe(false);
    expect(DEFAULT_SETTINGS.safeModeSince).toBeNull();
  });

  it('accepts an engaged kill-switch with ISO safeModeSince', () => {
    const result = validateSettings({
      automationKillSwitch: true,
      safeModeSince: '2026-08-01T12:00:00.000Z',
    });
    expect(result.automationKillSwitch).toBe(true);
    expect(result.safeModeSince).toBe('2026-08-01T12:00:00.000Z');
  });

  it('clears safeModeSince when the kill-switch is off', () => {
    const result = validateSettings({
      automationKillSwitch: false,
      safeModeSince: '2026-08-01T12:00:00.000Z',
    });
    expect(result.automationKillSwitch).toBe(false);
    expect(result.safeModeSince).toBeNull();
  });

  it('accepts a valid postMergeCleanupBudgetMinutes', () => {
    expect(validateSettings({ postMergeCleanupBudgetMinutes: 20 }).postMergeCleanupBudgetMinutes).toBe(20);
  });

  it('clamps postMergeCleanupBudgetMinutes below minimum to 1', () => {
    expect(validateSettings({ postMergeCleanupBudgetMinutes: 0 }).postMergeCleanupBudgetMinutes).toBe(1);
  });

  it('clamps postMergeCleanupBudgetMinutes above maximum to 120', () => {
    expect(validateSettings({ postMergeCleanupBudgetMinutes: 999 }).postMergeCleanupBudgetMinutes).toBe(120);
  });

  it('defaults mergedFinishedSettleMinutes to 2 and clamps it to 1–60 (issue #3930)', () => {
    expect(validateSettings({}).mergedFinishedSettleMinutes).toBe(2);
    expect(validateSettings({ mergedFinishedSettleMinutes: 5 }).mergedFinishedSettleMinutes).toBe(5);
    expect(validateSettings({ mergedFinishedSettleMinutes: 0 }).mergedFinishedSettleMinutes).toBe(1);
    expect(validateSettings({ mergedFinishedSettleMinutes: 999 }).mergedFinishedSettleMinutes).toBe(60);
    expect(validateSettings({ mergedFinishedSettleMinutes: 'soon' }).mergedFinishedSettleMinutes).toBe(2);
  });

  it('falls back to the default when postMergeCleanupBudgetMinutes is not a number', () => {
    expect(validateSettings({ postMergeCleanupBudgetMinutes: 'soon' }).postMergeCleanupBudgetMinutes).toBe(10);
  });

  it('defaults the idle-slot refinery OFF with N=3 and a 120m cooldown (issue #2144)', () => {
    const s = validateSettings({});
    expect(s.idleRefineryEnabled).toBe(false);
    expect(s.idleRefineryMinFreeSlots).toBe(3);
    expect(s.idleRefineryCooldownMinutes).toBe(120);
    expect(DEFAULT_SETTINGS.idleRefineryEnabled).toBe(false);
  });

  it('accepts idleRefineryEnabled only as a strict boolean', () => {
    expect(validateSettings({ idleRefineryEnabled: true }).idleRefineryEnabled).toBe(true);
    // Non-boolean keeps the OFF default (never truthy-coerced on).
    expect(validateSettings({ idleRefineryEnabled: 'yes' }).idleRefineryEnabled).toBe(false);
    expect(validateSettings({ idleRefineryEnabled: 1 }).idleRefineryEnabled).toBe(false);
  });

  it('clamps idleRefineryMinFreeSlots to 1..25 and rounds', () => {
    expect(validateSettings({ idleRefineryMinFreeSlots: 5 }).idleRefineryMinFreeSlots).toBe(5);
    expect(validateSettings({ idleRefineryMinFreeSlots: 0 }).idleRefineryMinFreeSlots).toBe(1);
    expect(validateSettings({ idleRefineryMinFreeSlots: 999 }).idleRefineryMinFreeSlots).toBe(25);
    expect(validateSettings({ idleRefineryMinFreeSlots: 3.7 }).idleRefineryMinFreeSlots).toBe(4);
    expect(validateSettings({ idleRefineryMinFreeSlots: 'lots' }).idleRefineryMinFreeSlots).toBe(3);
  });

  it('clamps idleRefineryCooldownMinutes to 15..1440', () => {
    expect(validateSettings({ idleRefineryCooldownMinutes: 60 }).idleRefineryCooldownMinutes).toBe(60);
    expect(validateSettings({ idleRefineryCooldownMinutes: 1 }).idleRefineryCooldownMinutes).toBe(15);
    expect(validateSettings({ idleRefineryCooldownMinutes: 99999 }).idleRefineryCooldownMinutes).toBe(1440);
    expect(validateSettings({ idleRefineryCooldownMinutes: 'later' }).idleRefineryCooldownMinutes).toBe(120);
  });

  it('defaults completionReadyTtlMinutes to 120', () => {
    expect(validateSettings({}).completionReadyTtlMinutes).toBe(120);
    expect(DEFAULT_SETTINGS.completionReadyTtlMinutes).toBe(120);
  });

  it('accepts a valid completionReadyTtlMinutes', () => {
    expect(validateSettings({ completionReadyTtlMinutes: 60 }).completionReadyTtlMinutes).toBe(60);
  });

  it('clamps completionReadyTtlMinutes below minimum to 5', () => {
    expect(validateSettings({ completionReadyTtlMinutes: 0 }).completionReadyTtlMinutes).toBe(5);
  });

  it('clamps completionReadyTtlMinutes above maximum to 10080', () => {
    expect(validateSettings({ completionReadyTtlMinutes: 999_999 }).completionReadyTtlMinutes).toBe(10_080);
  });

  it('falls back to the default when completionReadyTtlMinutes is not a number', () => {
    expect(validateSettings({ completionReadyTtlMinutes: 'later' }).completionReadyTtlMinutes).toBe(120);
  });

  it('defaults hungTaskReapEnabled to true and hungTaskReapMinutes to 180', () => {
    expect(validateSettings({}).hungTaskReapEnabled).toBe(true);
    expect(validateSettings({}).hungTaskReapMinutes).toBe(180);
    expect(DEFAULT_SETTINGS.hungTaskReapEnabled).toBe(true);
    expect(DEFAULT_SETTINGS.hungTaskReapMinutes).toBe(180);
  });

  it('accepts hungTaskReapEnabled: false (config flag to disable)', () => {
    expect(validateSettings({ hungTaskReapEnabled: false }).hungTaskReapEnabled).toBe(false);
  });

  it('clamps hungTaskReapMinutes below minimum to 15', () => {
    expect(validateSettings({ hungTaskReapMinutes: 1 }).hungTaskReapMinutes).toBe(15);
  });

  it('clamps hungTaskReapMinutes above maximum to 10080', () => {
    expect(validateSettings({ hungTaskReapMinutes: 999_999 }).hungTaskReapMinutes).toBe(10_080);
  });

  it('defaults hungTaskReapWarningEnabled to true and hungTaskReapGraceSeconds to 120', () => {
    expect(validateSettings({}).hungTaskReapWarningEnabled).toBe(true);
    expect(validateSettings({}).hungTaskReapGraceSeconds).toBe(120);
    expect(DEFAULT_SETTINGS.hungTaskReapWarningEnabled).toBe(true);
    expect(DEFAULT_SETTINGS.hungTaskReapGraceSeconds).toBe(120);
  });

  it('accepts hungTaskReapWarningEnabled: false (independent kill switch)', () => {
    expect(validateSettings({ hungTaskReapWarningEnabled: false }).hungTaskReapWarningEnabled).toBe(false);
  });

  it('clamps hungTaskReapGraceSeconds to the 10–600 range', () => {
    expect(validateSettings({ hungTaskReapGraceSeconds: 1 }).hungTaskReapGraceSeconds).toBe(10);
    expect(validateSettings({ hungTaskReapGraceSeconds: 99_999 }).hungTaskReapGraceSeconds).toBe(600);
  });

  it('defaults launchTimeoutSeconds to 180 and clamps to the 30–900 range (issue #1526 Phase C / #1528)', () => {
    expect(validateSettings({}).launchTimeoutSeconds).toBe(180);
    expect(DEFAULT_SETTINGS.launchTimeoutSeconds).toBe(180);
    expect(validateSettings({ launchTimeoutSeconds: 120 }).launchTimeoutSeconds).toBe(120);
    expect(validateSettings({ launchTimeoutSeconds: 1 }).launchTimeoutSeconds).toBe(30);
    expect(validateSettings({ launchTimeoutSeconds: 10_000 }).launchTimeoutSeconds).toBe(900);
    expect(validateSettings({ launchTimeoutSeconds: 'forever' }).launchTimeoutSeconds).toBe(180);
  });

  it('defaults deadManScheduleMinutes to 120 and clamps to the 30–1440 range (issue #1526 Phase C)', () => {
    expect(validateSettings({}).deadManScheduleMinutes).toBe(120);
    expect(DEFAULT_SETTINGS.deadManScheduleMinutes).toBe(120);
    expect(validateSettings({ deadManScheduleMinutes: 60 }).deadManScheduleMinutes).toBe(60);
    expect(validateSettings({ deadManScheduleMinutes: 5 }).deadManScheduleMinutes).toBe(30);
    expect(validateSettings({ deadManScheduleMinutes: 99_999 }).deadManScheduleMinutes).toBe(1440);
    expect(validateSettings({ deadManScheduleMinutes: 'never' }).deadManScheduleMinutes).toBe(120);
  });

  it('defaults staleScheduleAlarmMinutes to 360, clamps to 30–10080, and preserves 0 as disable (issue #2694)', () => {
    expect(validateSettings({}).staleScheduleAlarmMinutes).toBe(360);
    expect(DEFAULT_SETTINGS.staleScheduleAlarmMinutes).toBe(360);
    expect(validateSettings({ staleScheduleAlarmMinutes: 720 }).staleScheduleAlarmMinutes).toBe(720);
    expect(validateSettings({ staleScheduleAlarmMinutes: 5 }).staleScheduleAlarmMinutes).toBe(30);
    expect(validateSettings({ staleScheduleAlarmMinutes: 999_999 }).staleScheduleAlarmMinutes).toBe(10_080);
    // 0 (and any non-positive) is the explicit disable sentinel, not clamped up.
    expect(validateSettings({ staleScheduleAlarmMinutes: 0 }).staleScheduleAlarmMinutes).toBe(0);
    expect(validateSettings({ staleScheduleAlarmMinutes: -10 }).staleScheduleAlarmMinutes).toBe(0);
    // A small POSITIVE value is aggressive-but-valid intent — clamp up to the
    // floor, do NOT round-to-0 and silently disable the alarm.
    expect(validateSettings({ staleScheduleAlarmMinutes: 0.3 }).staleScheduleAlarmMinutes).toBe(30);
    expect(validateSettings({ staleScheduleAlarmMinutes: 'off' }).staleScheduleAlarmMinutes).toBe(360);
  });

  it('defaults providerParkAlarmMinutes to 360, clamps to 30–10080, and preserves 0 as disable (issue #3034)', () => {
    expect(validateSettings({}).providerParkAlarmMinutes).toBe(360);
    expect(DEFAULT_SETTINGS.providerParkAlarmMinutes).toBe(360);
    expect(validateSettings({ providerParkAlarmMinutes: 480 }).providerParkAlarmMinutes).toBe(480);
    expect(validateSettings({ providerParkAlarmMinutes: 5 }).providerParkAlarmMinutes).toBe(30);
    expect(validateSettings({ providerParkAlarmMinutes: 999_999 }).providerParkAlarmMinutes).toBe(10_080);
    // 0 (and any non-positive) is the explicit disable sentinel, not clamped up.
    expect(validateSettings({ providerParkAlarmMinutes: 0 }).providerParkAlarmMinutes).toBe(0);
    expect(validateSettings({ providerParkAlarmMinutes: -10 }).providerParkAlarmMinutes).toBe(0);
    // A small POSITIVE value is aggressive-but-valid intent — clamp up to the
    // floor, do NOT round-to-0 and silently disable the alarm.
    expect(validateSettings({ providerParkAlarmMinutes: 0.3 }).providerParkAlarmMinutes).toBe(30);
    expect(validateSettings({ providerParkAlarmMinutes: 'off' }).providerParkAlarmMinutes).toBe(360);
  });

  it('defaults scheduleFailureAlertThreshold to 3 and clamps to the 1–100 range (issue #1665)', () => {
    expect(validateSettings({}).scheduleFailureAlertThreshold).toBe(3);
    expect(DEFAULT_SETTINGS.scheduleFailureAlertThreshold).toBe(3);
    expect(validateSettings({ scheduleFailureAlertThreshold: 10 }).scheduleFailureAlertThreshold).toBe(10);
    expect(validateSettings({ scheduleFailureAlertThreshold: 0 }).scheduleFailureAlertThreshold).toBe(1);
    expect(validateSettings({ scheduleFailureAlertThreshold: 9_999 }).scheduleFailureAlertThreshold).toBe(100);
    expect(validateSettings({ scheduleFailureAlertThreshold: 'off' }).scheduleFailureAlertThreshold).toBe(3);
  });

  it('defaults maxPendingTasks to 24 and clamps to the 4–200 range (issue #1526 Phase C / C3)', () => {
    expect(validateSettings({}).maxPendingTasks).toBe(24);
    expect(DEFAULT_SETTINGS.maxPendingTasks).toBe(24);
    expect(validateSettings({ maxPendingTasks: 48 }).maxPendingTasks).toBe(48);
    expect(validateSettings({ maxPendingTasks: 1 }).maxPendingTasks).toBe(4);
    expect(validateSettings({ maxPendingTasks: 9_999 }).maxPendingTasks).toBe(200);
    expect(validateSettings({ maxPendingTasks: 'lots' }).maxPendingTasks).toBe(24);
  });

  it('defaults pendingTaskTtlMinutes to 240 and clamps to the 15–2880 range (issue #1526 Phase C / C3)', () => {
    expect(validateSettings({}).pendingTaskTtlMinutes).toBe(240);
    expect(DEFAULT_SETTINGS.pendingTaskTtlMinutes).toBe(240);
    expect(validateSettings({ pendingTaskTtlMinutes: 60 }).pendingTaskTtlMinutes).toBe(60);
    expect(validateSettings({ pendingTaskTtlMinutes: 1 }).pendingTaskTtlMinutes).toBe(15);
    expect(validateSettings({ pendingTaskTtlMinutes: 99_999 }).pendingTaskTtlMinutes).toBe(2880);
    expect(validateSettings({ pendingTaskTtlMinutes: 'forever' }).pendingTaskTtlMinutes).toBe(240);
  });

  it('defaults finishedAwaitingAckTtlMinutes to 15 and clamps to the 5-30 range, hard-capped at 30 (issue #1884)', () => {
    expect(validateSettings({}).finishedAwaitingAckTtlMinutes).toBe(15);
    expect(DEFAULT_SETTINGS.finishedAwaitingAckTtlMinutes).toBe(15);
    expect(validateSettings({ finishedAwaitingAckTtlMinutes: 10 }).finishedAwaitingAckTtlMinutes).toBe(10);
    expect(validateSettings({ finishedAwaitingAckTtlMinutes: 1 }).finishedAwaitingAckTtlMinutes).toBe(5);
    // Hard max: an operator override can never restore the chronic 30-45m
    // holds this setting exists to bound.
    expect(validateSettings({ finishedAwaitingAckTtlMinutes: 45 }).finishedAwaitingAckTtlMinutes).toBe(30);
    expect(validateSettings({ finishedAwaitingAckTtlMinutes: 99_999 }).finishedAwaitingAckTtlMinutes).toBe(30);
    expect(validateSettings({ finishedAwaitingAckTtlMinutes: 'forever' }).finishedAwaitingAckTtlMinutes).toBe(15);
  });

  it('defaults the FAA ack-path reaper knobs and clamps them (issue #2170)', () => {
    // Kill switch defaults on; a boolean is taken verbatim, non-booleans fall back.
    expect(DEFAULT_SETTINGS.finishedAwaitingAckAckReaperEnabled).toBe(true);
    expect(validateSettings({}).finishedAwaitingAckAckReaperEnabled).toBe(true);
    expect(validateSettings({ finishedAwaitingAckAckReaperEnabled: false }).finishedAwaitingAckAckReaperEnabled).toBe(false);
    expect(validateSettings({ finishedAwaitingAckAckReaperEnabled: 'nope' }).finishedAwaitingAckAckReaperEnabled).toBe(true);

    // Deadline defaults to 5m, clamps to [1, 15] so it can only ever be
    // tighter than the 15m strict TTL it front-runs.
    expect(DEFAULT_SETTINGS.finishedAwaitingAckAckReapMinutes).toBe(5);
    expect(validateSettings({}).finishedAwaitingAckAckReapMinutes).toBe(5);
    expect(validateSettings({ finishedAwaitingAckAckReapMinutes: 3 }).finishedAwaitingAckAckReapMinutes).toBe(3);
    expect(validateSettings({ finishedAwaitingAckAckReapMinutes: 0 }).finishedAwaitingAckAckReapMinutes).toBe(1);
    expect(validateSettings({ finishedAwaitingAckAckReapMinutes: 99 }).finishedAwaitingAckAckReapMinutes).toBe(15);
    expect(validateSettings({ finishedAwaitingAckAckReapMinutes: 'soon' }).finishedAwaitingAckAckReapMinutes).toBe(5);

    // Grace defaults to 60s, clamped by the shared [10, 600] reap-grace range.
    expect(DEFAULT_SETTINGS.finishedAwaitingAckAckReapGraceSeconds).toBe(60);
    expect(validateSettings({}).finishedAwaitingAckAckReapGraceSeconds).toBe(60);
    expect(validateSettings({ finishedAwaitingAckAckReapGraceSeconds: 30 }).finishedAwaitingAckAckReapGraceSeconds).toBe(30);
    expect(validateSettings({ finishedAwaitingAckAckReapGraceSeconds: 1 }).finishedAwaitingAckAckReapGraceSeconds).toBe(10);
    expect(validateSettings({ finishedAwaitingAckAckReapGraceSeconds: 5_000 }).finishedAwaitingAckAckReapGraceSeconds).toBe(600);
  });

  it('defaults hungSuspectTtlReclaimGraceSeconds to 300, keeps 0 as off, clamps the rest to 10-600 (issue #4241)', () => {
    expect(DEFAULT_SETTINGS.hungSuspectTtlReclaimGraceSeconds).toBe(300);
    expect(validateSettings({}).hungSuspectTtlReclaimGraceSeconds).toBe(300);
    expect(validateSettings({ hungSuspectTtlReclaimGraceSeconds: 0 }).hungSuspectTtlReclaimGraceSeconds).toBe(0);
    expect(validateSettings({ hungSuspectTtlReclaimGraceSeconds: -5 }).hungSuspectTtlReclaimGraceSeconds).toBe(0);
    expect(validateSettings({ hungSuspectTtlReclaimGraceSeconds: 3 }).hungSuspectTtlReclaimGraceSeconds).toBe(10);
    expect(validateSettings({ hungSuspectTtlReclaimGraceSeconds: 120 }).hungSuspectTtlReclaimGraceSeconds).toBe(120);
    expect(validateSettings({ hungSuspectTtlReclaimGraceSeconds: 9_999 }).hungSuspectTtlReclaimGraceSeconds).toBe(600);
    expect(validateSettings({ hungSuspectTtlReclaimGraceSeconds: 'x' }).hungSuspectTtlReclaimGraceSeconds).toBe(300);
  });

  it('defaults hungSuspectTtlMinutes to 25 and clamps to the 10-60 range, hard-capped at 60 (issue #1935)', () => {
    expect(validateSettings({}).hungSuspectTtlMinutes).toBe(25);
    expect(DEFAULT_SETTINGS.hungSuspectTtlMinutes).toBe(25);
    expect(validateSettings({ hungSuspectTtlMinutes: 20 }).hungSuspectTtlMinutes).toBe(20);
    expect(validateSettings({ hungSuspectTtlMinutes: 1 }).hungSuspectTtlMinutes).toBe(10);
    expect(validateSettings({ hungSuspectTtlMinutes: 90 }).hungSuspectTtlMinutes).toBe(60);
    expect(validateSettings({ hungSuspectTtlMinutes: 99_999 }).hungSuspectTtlMinutes).toBe(60);
    expect(validateSettings({ hungSuspectTtlMinutes: 'forever' }).hungSuspectTtlMinutes).toBe(25);
  });

  it('defaults longRunningJobReclaimCapHours to 12 and clamps to 1-48 (issue #4237)', () => {
    expect(DEFAULT_SETTINGS.longRunningJobReclaimCapHours).toBe(12);
    expect(validateSettings({}).longRunningJobReclaimCapHours).toBe(12);
    expect(validateSettings({ longRunningJobReclaimCapHours: 6 }).longRunningJobReclaimCapHours).toBe(6);
    expect(validateSettings({ longRunningJobReclaimCapHours: 0 }).longRunningJobReclaimCapHours).toBe(1);
    expect(validateSettings({ longRunningJobReclaimCapHours: 500 }).longRunningJobReclaimCapHours).toBe(48);
    expect(validateSettings({ longRunningJobReclaimCapHours: 'long' }).longRunningJobReclaimCapHours).toBe(12);
  });

  it('defaults firstHookDeadlineSeconds to 180 and clamps to the 30–900 range (issue #2036)', () => {
    expect(validateSettings({}).firstHookDeadlineSeconds).toBe(180);
    expect(DEFAULT_SETTINGS.firstHookDeadlineSeconds).toBe(180);
    expect(validateSettings({ firstHookDeadlineSeconds: 120 }).firstHookDeadlineSeconds).toBe(120);
    expect(validateSettings({ firstHookDeadlineSeconds: 1 }).firstHookDeadlineSeconds).toBe(30);
    expect(validateSettings({ firstHookDeadlineSeconds: 10_000 }).firstHookDeadlineSeconds).toBe(900);
    expect(validateSettings({ firstHookDeadlineSeconds: 'never' }).firstHookDeadlineSeconds).toBe(180);
  });

  it('defaults spawnBurstLimit to 30 and clamps to the 5–500 range (issue #1526 Phase C / C3)', () => {
    expect(validateSettings({}).spawnBurstLimit).toBe(30);
    expect(DEFAULT_SETTINGS.spawnBurstLimit).toBe(30);
    expect(validateSettings({ spawnBurstLimit: 100 }).spawnBurstLimit).toBe(100);
    expect(validateSettings({ spawnBurstLimit: 0 }).spawnBurstLimit).toBe(5);
    expect(validateSettings({ spawnBurstLimit: 9_999 }).spawnBurstLimit).toBe(500);
    expect(validateSettings({ spawnBurstLimit: null }).spawnBurstLimit).toBe(30);
  });

  it('defaults spawnBurstWindowMinutes to 10 and clamps to the 1–120 range (issue #1526 Phase C / C3)', () => {
    expect(validateSettings({}).spawnBurstWindowMinutes).toBe(10);
    expect(DEFAULT_SETTINGS.spawnBurstWindowMinutes).toBe(10);
    expect(validateSettings({ spawnBurstWindowMinutes: 30 }).spawnBurstWindowMinutes).toBe(30);
    expect(validateSettings({ spawnBurstWindowMinutes: 0 }).spawnBurstWindowMinutes).toBe(1);
    expect(validateSettings({ spawnBurstWindowMinutes: 9_999 }).spawnBurstWindowMinutes).toBe(120);
    expect(validateSettings({ spawnBurstWindowMinutes: false }).spawnBurstWindowMinutes).toBe(10);
  });

  it('defaults reservedActiveSlots to 2 and clamps to the 0–12 range (issue #1564)', () => {
    expect(validateSettings({}).reservedActiveSlots).toBe(2);
    expect(DEFAULT_SETTINGS.reservedActiveSlots).toBe(2);
    expect(validateSettings({ reservedActiveSlots: 3 }).reservedActiveSlots).toBe(3);
    expect(validateSettings({ reservedActiveSlots: -5 }).reservedActiveSlots).toBe(0);
    expect(validateSettings({ reservedActiveSlots: 9_999 }).reservedActiveSlots).toBe(12);
    expect(validateSettings({ reservedActiveSlots: 2.6 }).reservedActiveSlots).toBe(3);
    expect(validateSettings({ reservedActiveSlots: null }).reservedActiveSlots).toBe(2);
  });

  it("defaults reservedSlotSources to ['kookr'] and cleans the list (issue #1564)", () => {
    expect(validateSettings({}).reservedSlotSources).toEqual(['kookr']);
    expect(DEFAULT_SETTINGS.reservedSlotSources).toEqual(['kookr']);
    // Trims, drops blanks/non-strings, and de-duplicates order-preserving.
    expect(
      validateSettings({ reservedSlotSources: [' kookr ', '', 'ops', 'kookr', 42, null] }).reservedSlotSources,
    ).toEqual(['kookr', 'ops']);
    // A non-array falls back to the default.
    expect(validateSettings({ reservedSlotSources: 'kookr' }).reservedSlotSources).toEqual(['kookr']);
    // An explicit empty array is honored (reservation held from everyone).
    expect(validateSettings({ reservedSlotSources: [] }).reservedSlotSources).toEqual([]);
  });

  it('defaults replySnippets to an empty list', () => {
    expect(validateSettings({}).replySnippets).toEqual([]);
    expect(DEFAULT_SETTINGS.replySnippets).toEqual([]);
  });

  it('trims valid reply snippets and drops malformed ones with warnings', () => {
    const result = validateSettingsWithWarnings({
      replySnippets: [
        { label: ' Continue ', text: ' continue\n' },
        { label: ' ', text: 'missing label' },
        { label: 'Missing text', text: '' },
        { label: 'Bad text', text: 42 },
        'not an object',
      ],
    });

    expect(result.settings.replySnippets).toEqual([
      { label: 'Continue', text: 'continue' },
    ]);
    expect(result.warnings).toEqual([
      'Invalid replySnippets[1] (label and text must be non-empty strings); ignored',
      'Invalid replySnippets[2] (label and text must be non-empty strings); ignored',
      'Invalid replySnippets[3] (label and text must be non-empty strings); ignored',
      'Invalid replySnippets[4] (expected an object); ignored',
    ]);
  });

  it('caps reply snippets at 20 entries', () => {
    const snippets = Array.from({ length: MAX_REPLY_SNIPPETS + 5 }, (_, index) => ({
      label: `Snippet ${index + 1}`,
      text: `reply ${index + 1}`,
    }));

    const result = validateSettingsWithWarnings({ replySnippets: snippets });

    expect(result.settings.replySnippets).toHaveLength(MAX_REPLY_SNIPPETS);
    expect(result.settings.replySnippets.at(-1)).toEqual({
      label: `Snippet ${MAX_REPLY_SNIPPETS}`,
      text: `reply ${MAX_REPLY_SNIPPETS}`,
    });
    expect(result.warnings).toEqual([`replySnippets capped at ${MAX_REPLY_SNIPPETS} entries`]);
  });

  it('ignores non-array replySnippets with a warning', () => {
    const result = validateSettingsWithWarnings({ replySnippets: { label: 'Continue', text: 'continue' } });
    expect(result.settings.replySnippets).toEqual([]);
    expect(result.warnings).toEqual(['Invalid replySnippets (expected an array); ignored']);
  });

  describe('lucyInteractionLog', () => {
    it('defaults to true (log kept unless the operator opts out)', () => {
      expect(DEFAULT_SETTINGS.lucyInteractionLog).toBe(true);
      expect(validateSettings({}).lucyInteractionLog).toBe(true);
    });

    it('accepts an explicit false (the off switch) and true', () => {
      expect(validateSettings({ lucyInteractionLog: false }).lucyInteractionLog).toBe(false);
      expect(validateSettings({ lucyInteractionLog: true }).lucyInteractionLog).toBe(true);
    });

    it('falls back to the default for non-boolean values', () => {
      expect(validateSettings({ lucyInteractionLog: 'no' as unknown as boolean }).lucyInteractionLog).toBe(true);
      expect(validateSettings({ lucyInteractionLog: 0 as unknown as boolean }).lucyInteractionLog).toBe(true);
    });
  });

  describe('lucyAutonomy', () => {
    it('is absent by default, which means balanced', () => {
      expect('lucyAutonomy' in validateSettings({})).toBe(false);
      expect('lucyAutonomy' in DEFAULT_SETTINGS).toBe(false);
    });

    it.each(['careful', 'balanced', 'hands-off'])('accepts %s without a warning', (value) => {
      const result = validateSettingsWithWarnings({ lucyAutonomy: value });
      expect(result.settings.lucyAutonomy).toBe(value);
      expect(result.warnings).toEqual([]);
    });

    it.each(['bypass', 'HANDS-OFF', 3, true])('drops %j with a warning, never reading it as a looser level', (value) => {
      const result = validateSettingsWithWarnings({ lucyAutonomy: value });
      expect('lucyAutonomy' in result.settings).toBe(false);
      expect(result.warnings.join('\n')).toContain('Unknown lucyAutonomy value');
    });
  });

  describe('lucySaysMutedKinds', () => {
    it('is absent by default, which means nothing is muted', () => {
      expect('lucySaysMutedKinds' in validateSettings({})).toBe(false);
      expect('lucySaysMutedKinds' in DEFAULT_SETTINGS).toBe(false);
    });

    it('keeps known kinds once each, without a warning', () => {
      const result = validateSettingsWithWarnings({ lucySaysMutedKinds: ['task_stalled', 'task_failed', 'task_stalled'] });
      expect(result.settings.lucySaysMutedKinds).toEqual(['task_stalled', 'task_failed']);
      expect(result.warnings).toEqual([]);
    });

    it('drops an unknown kind, and "several" (a grouped line is not a kind to mute), with a warning', () => {
      const result = validateSettingsWithWarnings({ lucySaysMutedKinds: ['task_stalled', 'nonsense', 'several', 3] });
      expect(result.settings.lucySaysMutedKinds).toEqual(['task_stalled']);
      expect(result.warnings.filter((w) => w.includes('lucySaysMutedKinds'))).toHaveLength(3);
    });

    it('drops a value that is not a list, with a warning', () => {
      const result = validateSettingsWithWarnings({ lucySaysMutedKinds: 'task_failed' });
      expect('lucySaysMutedKinds' in result.settings).toBe(false);
      expect(result.warnings.join('\n')).toContain('lucySaysMutedKinds must be a list');
    });
  });

  describe('claudeAccountFailoverOrder', () => {
    it('is absent by default, which means automatic failover is off', () => {
      expect('claudeAccountFailoverOrder' in validateSettings({})).toBe(false);
      expect('claudeAccountFailoverOrder' in DEFAULT_SETTINGS).toBe(false);
    });

    it('keeps the order, trimmed and without repeats, with no warning', () => {
      const result = validateSettingsWithWarnings({ claudeAccountFailoverOrder: ['pro', ' team ', 'pro'] });
      expect(result.settings.claudeAccountFailoverOrder).toEqual(['pro', 'team']);
      expect(result.warnings).toEqual([]);
    });

    it('drops entries that are not names, with a warning each', () => {
      const result = validateSettingsWithWarnings({ claudeAccountFailoverOrder: ['pro', '', 3, '  '] });
      expect(result.settings.claudeAccountFailoverOrder).toEqual(['pro']);
      expect(result.warnings.filter((w) => w.includes('claudeAccountFailoverOrder'))).toHaveLength(3);
    });

    it('an empty list stays off (absent), and a non-list is dropped with a warning', () => {
      expect('claudeAccountFailoverOrder' in validateSettings({ claudeAccountFailoverOrder: [] })).toBe(false);
      const result = validateSettingsWithWarnings({ claudeAccountFailoverOrder: 'pro' });
      expect('claudeAccountFailoverOrder' in result.settings).toBe(false);
      expect(result.warnings.join('\n')).toContain('claudeAccountFailoverOrder must be a list');
    });
  });

  describe('lucyPermissionNoticeAfterSeconds', () => {
    it('is absent by default, which means 60 seconds', () => {
      expect('lucyPermissionNoticeAfterSeconds' in validateSettings({})).toBe(false);
      expect('lucyPermissionNoticeAfterSeconds' in DEFAULT_SETTINGS).toBe(false);
    });

    it.each([0, 30, 3600])('accepts %j without a warning', (value) => {
      const result = validateSettingsWithWarnings({ lucyPermissionNoticeAfterSeconds: value });
      expect(result.settings.lucyPermissionNoticeAfterSeconds).toBe(value);
      expect(result.warnings).toEqual([]);
    });

    it.each([-1, 3601, 1.5, '60', true])('drops %j with a warning', (value) => {
      const result = validateSettingsWithWarnings({ lucyPermissionNoticeAfterSeconds: value });
      expect('lucyPermissionNoticeAfterSeconds' in result.settings).toBe(false);
      expect(result.warnings.join('\n')).toContain('Invalid lucyPermissionNoticeAfterSeconds');
    });
  });

  describe('speakVoice', () => {
    it('is absent by default (install default applies)', () => {
      expect('speakVoice' in validateSettings({})).toBe(false);
      expect('speakVoice' in DEFAULT_SETTINGS).toBe(false);
    });

    it('accepts every known voice id without a warning', () => {
      for (const value of ['af_heart', 'af_sky', 'af_sarah', '/app/voices/matilda.mp3']) {
        const result = validateSettingsWithWarnings({ speakVoice: value });
        expect(result.settings.speakVoice).toBe(value);
        expect(result.warnings).toEqual([]);
      }
    });

    it.each([
      { value: 'bogus', serialized: '"bogus"' },
      { value: 42, serialized: '42' },
      { value: '/etc/passwd', serialized: '"/etc/passwd"' },
    ])('drops an unknown value ($serialized) with a warning', ({ value, serialized }) => {
      const result = validateSettingsWithWarnings({ speakVoice: value });
      expect('speakVoice' in result.settings).toBe(false);
      expect(result.warnings).toEqual([
        `Unknown speakVoice value ${serialized}; dropped (using the install default)`,
      ]);
    });

    it('clears when omitted or null on a full-object update, with no warning', () => {
      const withVoice = validateSettings({ speakVoice: 'af_sky' });
      expect(withVoice.speakVoice).toBe('af_sky');
      const { speakVoice: _omit, ...withoutVoice } = withVoice;
      expect('speakVoice' in validateSettings(withoutVoice)).toBe(false);
      const nulled = validateSettingsWithWarnings({ speakVoice: null });
      expect('speakVoice' in nulled.settings).toBe(false);
      expect(nulled.warnings).toEqual([]);
    });

    it('round-trips through save and load, and an unknown stored value is not persisted', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'kookr-voice-'));
      try {
        const file = join(dir, 'settings.json');
        await saveSettings(file, validateSettings({ speakVoice: 'af_sarah' }));
        expect((await loadSettings(file)).settings.speakVoice).toBe('af_sarah');

        await writeFile(file, JSON.stringify({ speakVoice: 'bogus' }));
        const loaded = await loadSettings(file);
        expect(loaded.settings.speakVoice).toBeUndefined();
        expect(loaded.warnings.some((w) => w.includes('speakVoice'))).toBe(true);
        await saveSettings(file, loaded.settings);
        expect(await readFile(file, 'utf-8')).not.toContain('speakVoice');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it('accepts valid speakVerbosity values', () => {
    for (const value of ['terse', 'brief', 'medium', 'detailed'] as const) {
      const result = validateSettingsWithWarnings({ speakVerbosity: value });
      expect(result.settings.speakVerbosity).toBe(value);
      expect(result.warnings).toEqual([]);
    }
  });

  it("clamps invalid speakVerbosity string to 'medium' with a warning", () => {
    const result = validateSettingsWithWarnings({ speakVerbosity: 'bogus' });
    expect(result.settings.speakVerbosity).toBe('medium');
    expect(result.warnings).toEqual([
      'Unknown speakVerbosity value "bogus"; clamped to "medium"',
    ]);
  });

  it.each([
    { value: 42, serialized: '42' },
    { value: null, serialized: 'null' },
    { value: true, serialized: 'true' },
    { value: [], serialized: '[]' },
    { value: {}, serialized: '{}' },
  ])("clamps non-string speakVerbosity ($serialized) to 'medium' with a warning", ({ value, serialized }) => {
    const result = validateSettingsWithWarnings({ speakVerbosity: value });
    expect(result.settings.speakVerbosity).toBe('medium');
    expect(result.warnings).toEqual([
      `Unknown speakVerbosity value ${serialized}; clamped to "medium"`,
    ]);
  });

  it('omits speakVerbosity warning when field is absent', () => {
    const result = validateSettingsWithWarnings({});
    expect(result.settings.speakVerbosity).toBe('medium');
    expect(result.warnings).toEqual([]);
  });

  it('accepts valid boolean for autoWatchOssSources', () => {
    expect(validateSettings({ autoWatchOssSources: false })).toEqual({
      ...DEFAULT_SETTINGS,
      autoWatchOssSources: false,
    });
  });

  it('accepts valid defaultAgentType values', () => {
    expect(validateSettings({ defaultAgentType: 'codex-cli' })).toEqual({
      ...DEFAULT_SETTINGS,
      defaultAgentType: 'codex-cli',
    });
  });

  it('falls back to default for invalid defaultAgentType values', () => {
    expect(validateSettings({ defaultAgentType: 'gemini-cli' })).toEqual(DEFAULT_SETTINGS);
    expect(validateSettings({ defaultAgentType: null })).toEqual(DEFAULT_SETTINGS);
  });

  it('accepts the round-robin defaultAgentType', () => {
    expect(validateSettings({ defaultAgentType: 'round-robin' })).toEqual({
      ...DEFAULT_SETTINGS,
      defaultAgentType: 'round-robin',
    });
  });

  it('defaults disallowAgentFallback to codex-cli (issue #2001)', () => {
    expect(DEFAULT_SETTINGS.disallowAgentFallback).toEqual(['codex-cli']);
    expect(DEFAULT_SETTINGS.agentFallbackAllowlist).toEqual([]);
    expect(validateSettings({}).disallowAgentFallback).toEqual(['codex-cli']);
  });

  it('accepts explicit empty disallowAgentFallback to opt into codex fallbacks', () => {
    expect(validateSettings({ disallowAgentFallback: [] })).toEqual({
      ...DEFAULT_SETTINGS,
      disallowAgentFallback: [],
    });
  });

  it('parses agentFallbackAllowlist and drops unknown agent types', () => {
    expect(
      validateSettings({
        agentFallbackAllowlist: ['claude-code', 'gemini-cli', 'claude-code'],
        disallowAgentFallback: ['codex-cli', 'not-an-agent'],
      }),
    ).toEqual({
      ...DEFAULT_SETTINGS,
      agentFallbackAllowlist: ['claude-code'],
      disallowAgentFallback: ['codex-cli'],
    });
  });

  it('defaults blacklistedAgentTypes to empty (issue #3025)', () => {
    expect(DEFAULT_SETTINGS.blacklistedAgentTypes).toEqual([]);
    expect(validateSettings({}).blacklistedAgentTypes).toEqual([]);
  });

  it('parses blacklistedAgentTypes and drops unknown strings', () => {
    expect(
      validateSettings({
        blacklistedAgentTypes: ['claude-code', 'gemini-cli', 'claude-code'],
      }).blacklistedAgentTypes,
    ).toEqual(['claude-code']);
  });

  it('accepts an explicit empty blacklist', () => {
    expect(validateSettings({ blacklistedAgentTypes: [] })).toEqual({
      ...DEFAULT_SETTINGS,
      blacklistedAgentTypes: [],
    });
  });

  it('switches a blacklisted concrete default to round-robin', () => {
    const { settings, warnings } = validateSettingsWithWarnings({
      defaultAgentType: 'claude-code',
      blacklistedAgentTypes: ['claude-code'],
    });
    expect(settings.defaultAgentType).toBe('round-robin');
    expect(settings.blacklistedAgentTypes).toEqual(['claude-code']);
    expect(warnings.some((warning) => warning.includes('blacklisted'))).toBe(true);
  });

  it('defaults roundRobinIndex to 0', () => {
    expect(validateSettings({}).roundRobinIndex).toBe(0);
  });

  it('accepts a valid non-negative integer roundRobinIndex', () => {
    expect(validateSettings({ roundRobinIndex: 7 }).roundRobinIndex).toBe(7);
  });

  it('falls back to 0 for negative, fractional, or non-number roundRobinIndex', () => {
    expect(validateSettings({ roundRobinIndex: -3 }).roundRobinIndex).toBe(0);
    expect(validateSettings({ roundRobinIndex: 2.5 }).roundRobinIndex).toBe(0);
    expect(validateSettings({ roundRobinIndex: 'five' }).roundRobinIndex).toBe(0);
    expect(validateSettings({ roundRobinIndex: NaN }).roundRobinIndex).toBe(0);
  });

  it('validates shortcut binding overrides with warnings', () => {
    const result = validateSettingsWithWarnings({
      shortcutBindings: {
        mac: {
          next_bottleneck: 'Cmd+Ctrl+Space',
          quick_launch: 'Cmd+Ctrl+Space',
          nope: 'Ctrl+X',
          previous_task: 'Ctrl+N+K',
        },
      },
    });

    expect(result.settings.shortcutBindings).toEqual({
      mac: { next_bottleneck: 'Cmd+Ctrl+Space' },
    });
    expect(result.warnings).toEqual([
      'Shortcut "quick_launch" in mac bindings conflicts with "next_bottleneck" on Cmd+Ctrl+Space; ignored',
      'Unknown shortcut action "nope" in mac bindings was ignored',
      'Shortcut "previous_task" in mac bindings has invalid binding "Ctrl+N+K"; ignored',
    ]);
  });
});

describe('loadSettings / saveSettings', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'settings-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('returns defaults when file does not exist', async () => {
    const result = await loadSettings(join(tmpDir, 'nonexistent.json'));
    expect(result.settings).toEqual(DEFAULT_SETTINGS);
    expect(result.loadedFromDefaults).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it('fails closed on corrupt JSON (issue #2085)', async () => {
    const filePath = join(tmpDir, 'settings.json');
    const nowIso = '2026-08-05T12:00:00.000Z';
    await writeFile(filePath, '{ invalid json', 'utf-8');
    const result = await loadSettings(filePath, nowIso);
    expect(result.loadedFromDefaults).toBe(true);
    expect(result.loadError).toMatch(/not valid JSON/i);
    expect(result.settings.automationKillSwitch).toBe(true);
    expect(result.settings.safeModeSince).toBe(nowIso);
    // Other fields still come from defaults.
    expect(result.settings.maxActiveTasks).toBe(DEFAULT_SETTINGS.maxActiveTasks);
    expect(result.warnings).toEqual([]);
  });

  it('fails closed on JSON array (issue #2085)', async () => {
    const filePath = join(tmpDir, 'settings.json');
    const nowIso = '2026-08-05T12:00:00.000Z';
    await writeFile(filePath, '[1, 2, 3]', 'utf-8');
    const result = await loadSettings(filePath, nowIso);
    expect(result.loadedFromDefaults).toBe(true);
    expect(result.loadError).toMatch(/not an object/i);
    expect(result.settings.automationKillSwitch).toBe(true);
    expect(result.settings.safeModeSince).toBe(nowIso);
  });

  it('fails closed when automationKillSwitch field is corrupt (issue #2085)', async () => {
    const filePath = join(tmpDir, 'settings.json');
    const nowIso = '2026-08-05T12:00:00.000Z';
    await writeFile(filePath, JSON.stringify({
      maxActiveTasks: 12,
      automationKillSwitch: 'yes',
    }), 'utf-8');
    const result = await loadSettings(filePath, nowIso);
    expect(result.loadedFromDefaults).toBe(false);
    expect(result.loadError).toMatch(/Corrupt automationKillSwitch/i);
    expect(result.settings.automationKillSwitch).toBe(true);
    expect(result.settings.safeModeSince).toBe(nowIso);
    // Non-kill-switch fields still parse normally.
    expect(result.settings.maxActiveTasks).toBe(12);
  });

  it('keeps kill-switch off when the field is missing from a valid file (upgrade-safe)', async () => {
    const filePath = join(tmpDir, 'settings.json');
    await writeFile(filePath, JSON.stringify({ maxActiveTasks: 8 }), 'utf-8');
    const result = await loadSettings(filePath);
    expect(result.loadError).toBeUndefined();
    expect(result.settings.automationKillSwitch).toBe(false);
    expect(result.settings.safeModeSince).toBeNull();
    expect(result.loadedFromDefaults).toBe(false);
  });

  it('does not fail closed on ENOENT first-run defaults', async () => {
    const result = await loadSettings(join(tmpDir, 'never-created.json'));
    expect(result.loadError).toBeUndefined();
    expect(result.settings.automationKillSwitch).toBe(false);
    expect(result.loadedFromDefaults).toBe(true);
  });

  it('fails closed on unreadable settings file (non-ENOENT I/O, issue #2085)', async () => {
    const filePath = join(tmpDir, 'settings.json');
    const nowIso = '2026-08-05T12:30:00.000Z';
    await writeFile(filePath, JSON.stringify({ automationKillSwitch: false }), 'utf-8');
    await chmod(filePath, 0);
    try {
      const result = await loadSettings(filePath, nowIso);
      // On platforms where root can still read mode-0 files this may not fail;
      // assert the fail-closed contract only when the OS actually denied access.
      if (result.loadError) {
        expect(result.loadError).toMatch(/Failed to read settings file/i);
        expect(result.settings.automationKillSwitch).toBe(true);
        expect(result.settings.safeModeSince).toBe(nowIso);
        expect(result.loadedFromDefaults).toBe(true);
      } else {
        // Fallback when chmod-0 is still readable (e.g. root): skip contract.
        expect(result.settings.automationKillSwitch).toBe(false);
      }
    } finally {
      await chmod(filePath, 0o600);
    }
  });

  it('preserves a valid engaged kill-switch on load (issue #2085)', async () => {
    const filePath = join(tmpDir, 'settings.json');
    await writeFile(filePath, JSON.stringify({
      automationKillSwitch: true,
      safeModeSince: '2026-08-01T12:00:00.000Z',
    }), 'utf-8');
    const result = await loadSettings(filePath);
    expect(result.loadError).toBeUndefined();
    expect(result.settings.automationKillSwitch).toBe(true);
    expect(result.settings.safeModeSince).toBe('2026-08-01T12:00:00.000Z');
    expect(result.loadedFromDefaults).toBe(false);
  });

  it('round-trips valid settings', async () => {
    const filePath = join(tmpDir, 'settings.json');
    const settings = {
      githubPollingEnabled: false,
      githubPollingIntervalSec: 120,
      autoWatchOssSources: false,
      watchdogStaleThresholdSec: 45,
      repeatedErrorThreshold: 5,
      maxActiveTasks: 15,
      cleanupWorktreeOnComplete: false,
      defaultAgentType: 'codex-cli' as const,
      roundRobinIndex: 3,
      shortcutBindings: {
        mac: { next_bottleneck: 'Cmd+Ctrl+Space' },
      },
      speakVerbosity: 'detailed' as const,
      lucyInteractionLog: false,
      agentEffort: { 'claude-code': 'high' as const, 'codex-cli': 'minimal' as const },
      quietHours: [{ start: '22:00', end: '08:00' }],
      askReminders: { afterMinutes: [15, 120], thenEveryMinutes: 0, beforeCloseMinutes: 30 },
      replySnippets: [{ label: 'Continue', text: 'continue' }],
      autoCloseCompletionReadyDelayMin: 45,
      completionReadyTtlMinutes: 90,
      hungTaskReapEnabled: false,
      hungTaskReapMinutes: 240,
      hungTaskReapWarningEnabled: true,
      hungTaskReapGraceSeconds: 120,
      launchTimeoutSeconds: 300,
      deadManScheduleMinutes: 240,
      staleScheduleAlarmMinutes: 720,
      providerParkAlarmMinutes: 480,
      scheduleFailureAlertThreshold: 5,
      maxPendingTasks: 48,
      pendingTaskTtlMinutes: 120,
      finishedAwaitingAckTtlMinutes: 20,
      finishedAwaitingAckAckReaperEnabled: false,
      finishedAwaitingAckAckReapMinutes: 3,
      finishedAwaitingAckAckReapGraceSeconds: 45,
      hungSuspectTtlMinutes: 30,
      hungSuspectTtlReclaimGraceSeconds: 90,
      longRunningJobReclaimCapHours: 6,
      firstHookDeadlineSeconds: 240,
      spawnBurstLimit: 60,
      spawnBurstWindowMinutes: 15,
      idempotencyLedgerTtlMinutes: 720,
      idempotencyLedgerMaxEntries: 500,
      reservedActiveSlots: 3,
      reservedSlotSources: ['kookr', 'ops'],
      postMergeCleanupBudgetMinutes: 15,
      mergedFinishedSettleMinutes: 3,
      automationKillSwitch: false,
      safeModeSince: null,
      idleRefineryEnabled: true,
      idleRefineryMinFreeSlots: 4,
      idleRefineryCooldownMinutes: 90,
      disallowAgentFallback: ['codex-cli'],
      agentFallbackAllowlist: ['claude-code'],
      blacklistedAgentTypes: ['grok-build'],
      quotaHeadroomThreshold: 85,
    };
    await saveSettings(filePath, settings);
    const result = await loadSettings(filePath);
    expect(result.settings).toEqual(settings);
    expect(result.loadedFromDefaults).toBe(false);
    expect(result.warnings).toEqual([]);
  });

  it('saves as pretty JSON', async () => {
    const filePath = join(tmpDir, 'settings.json');
    await saveSettings(filePath, DEFAULT_SETTINGS);
    const content = await readFile(filePath, 'utf-8');
    expect(content).toContain('\n');
    expect(content.endsWith('\n')).toBe(true);
  });

  it('persists settings.json as owner-only 0o600 (issue #2430)', async () => {
    const filePath = join(tmpDir, 'settings.json');
    await saveSettings(filePath, DEFAULT_SETTINGS);
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
  });

  it('rewrites an existing world-readable settings.json to 0o600 (issue #2430)', async () => {
    const filePath = join(tmpDir, 'settings.json');
    await saveSettings(filePath, DEFAULT_SETTINGS);
    await chmod(filePath, 0o644);
    expect((await stat(filePath)).mode & 0o777).toBe(0o644);
    await saveSettings(filePath, DEFAULT_SETTINGS);
    expect((await stat(filePath)).mode & 0o777).toBe(0o600);
  });

  it('forces 0o600 even when umask would leave the file world-readable (issue #2430)', async () => {
    // Without an explicit mode, open('w') is 0o666 masked by umask; 0o000
    // would leave 0o666. This asserts saveSettings passes a mode. fchmod
    // itself is covered in persistence-utils.test.ts (0o640 + umask 0o077).
    const previousUmask = process.umask(0o000);
    try {
      const filePath = join(tmpDir, 'settings.json');
      await saveSettings(filePath, DEFAULT_SETTINGS);
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previousUmask);
    }
  });

  it('validates on load — clamps out-of-range values', async () => {
    const filePath = join(tmpDir, 'settings.json');
    await writeFile(filePath, JSON.stringify({ githubPollingIntervalSec: 3 }), 'utf-8');
    const result = await loadSettings(filePath);
    expect(result.settings.githubPollingIntervalSec).toBe(15);
    expect(result.settings.githubPollingEnabled).toBe(true); // default
    expect(result.warnings).toEqual([]);
  });

  it('returns load-time shortcut warnings for hand-edited invalid settings', async () => {
    const filePath = join(tmpDir, 'settings.json');
    await writeFile(filePath, JSON.stringify({
      shortcutBindings: {
        darwin: { next_bottleneck: 'Cmd+Ctrl+Space' },
        mac: { quick_launch: 'N' },
      },
    }), 'utf-8');
    const result = await loadSettings(filePath);
    expect(result.settings.shortcutBindings).toEqual({ mac: {} });
    expect(result.loadedFromDefaults).toBe(false);
    expect(result.warnings).toEqual([
      'Unknown shortcut platform "darwin" was ignored',
      'Shortcut "quick_launch" in mac bindings has invalid binding "N"; ignored',
    ]);
  });

  it('fills missing new fields with defaults on load', async () => {
    const filePath = join(tmpDir, 'settings.json');
    // Old-format file with only github fields
    await writeFile(filePath, JSON.stringify({
      githubPollingEnabled: false,
      githubPollingIntervalSec: 120,
    }), 'utf-8');
    const result = await loadSettings(filePath);
    expect(result.settings.watchdogStaleThresholdSec).toBe(30);
    expect(result.settings.repeatedErrorThreshold).toBe(3);
    expect(result.settings.autoWatchOssSources).toBe(true);
    expect(result.settings.maxActiveTasks).toBe(10);
    expect(result.settings.defaultAgentType).toBe('claude-code');
    expect(result.settings.shortcutBindings).toEqual({});
    expect(result.settings.speakVerbosity).toBe('medium');
    expect(result.settings.agentEffort).toEqual({});
    expect(result.settings.replySnippets).toEqual([]);
    expect(result.loadedFromDefaults).toBe(false);
    expect(result.warnings).toEqual([]);
  });

  it('atomic write: temp file does not persist on success', async () => {
    const filePath = join(tmpDir, 'settings.json');
    await saveSettings(filePath, DEFAULT_SETTINGS);

    const { readdir } = await import('node:fs/promises');
    const files = await readdir(tmpDir);
    expect(files).toEqual(['settings.json']);
    expect(files).not.toContain('settings.json.tmp');
  });

  it('round-trips after concurrent saves (unique temp names + fsync path)', async () => {
    const filePath = join(tmpDir, 'settings.json');
    const a = { ...DEFAULT_SETTINGS, maxActiveTasks: 7 };
    const b = { ...DEFAULT_SETTINGS, maxActiveTasks: 11 };
    await Promise.all([saveSettings(filePath, a), saveSettings(filePath, b)]);
    const result = await loadSettings(filePath);
    expect([7, 11]).toContain(result.settings.maxActiveTasks);
    expect(result.loadedFromDefaults).toBe(false);
    const content = await readFile(filePath, 'utf-8');
    expect(() => JSON.parse(content)).not.toThrow();
    expect(content.endsWith('\n')).toBe(true);
  });
});

describe('agentEffort validation (#681)', () => {
  it('defaults to no effort overrides (model/CLI native defaults apply)', () => {
    expect(validateSettings({}).agentEffort).toEqual({});
    expect(DEFAULT_SETTINGS.agentEffort).toEqual({});
  });

  it('keeps an empty map empty rather than forcing a Codex max default', () => {
    expect(validateSettings({ agentEffort: {} }).agentEffort).toEqual({});
  });

  it('does not invent a Codex default when another agent has an explicit setting', () => {
    expect(validateSettings({ agentEffort: { 'claude-code': 'high' } }).agentEffort).toEqual({
      'claude-code': 'high',
    });
  });

  it('keeps valid (agent, level) pairs', () => {
    const { settings, warnings } = validateSettingsWithWarnings({
      agentEffort: { 'claude-code': 'max', 'codex-cli': 'minimal' },
    });
    expect(settings.agentEffort).toEqual({ 'claude-code': 'max', 'codex-cli': 'minimal' });
    expect(warnings).toEqual([]);
  });

  it('keeps max as a valid explicit Codex level', () => {
    const { settings, warnings } = validateSettingsWithWarnings({
      agentEffort: { 'codex-cli': 'max' },
    });
    expect(settings.agentEffort).toEqual({ 'codex-cli': 'max' });
    expect(warnings).toEqual([]);
  });

  it('keeps Sol ultra as an explicit Codex level', () => {
    const { settings, warnings } = validateSettingsWithWarnings({
      agentEffort: { 'codex-cli': 'ultra' },
    });
    expect(settings.agentEffort).toEqual({ 'codex-cli': 'ultra' });
    expect(warnings).toEqual([]);
  });

  it('drops unknown agent keys, with a warning', () => {
    const { settings, warnings } = validateSettingsWithWarnings({
      agentEffort: { 'gpt-5': 'high', 'claude-code': 'high' },
    });
    expect(settings.agentEffort).toEqual({ 'claude-code': 'high' });
    expect(warnings.some((w) => w.includes('gpt-5'))).toBe(true);
  });

  it('drops non-string values and ignores a non-object map', () => {
    expect(validateSettingsWithWarnings({ agentEffort: { 'claude-code': 3 } }).settings.agentEffort).toEqual({});
    expect(validateSettingsWithWarnings({ agentEffort: 'high' }).settings.agentEffort).toEqual({});
    expect(validateSettingsWithWarnings({ agentEffort: ['high'] }).settings.agentEffort).toEqual({});
  });
});

describe('quietHours validation', () => {
  it('defaults to an empty array', () => {
    expect(validateSettings({}).quietHours).toEqual([]);
  });

  it('keeps a valid window list', () => {
    const windows = [{ start: '22:00', end: '08:00' }, { start: '12:00', end: '13:00', days: [1, 2, 3] }];
    expect(validateSettings({ quietHours: windows }).quietHours).toEqual(windows);
  });

  it('drops a window with an invalid time and warns', () => {
    const { settings, warnings } = validateSettingsWithWarnings({
      quietHours: [{ start: '25:00', end: '08:00' }, { start: '22:00', end: '08:00' }],
    });
    expect(settings.quietHours).toEqual([{ start: '22:00', end: '08:00' }]);
    expect(warnings.some((w) => w.includes('invalid time'))).toBe(true);
  });

  it('drops an ambiguous window where start equals end', () => {
    const { settings, warnings } = validateSettingsWithWarnings({
      quietHours: [{ start: '09:00', end: '09:00' }],
    });
    expect(settings.quietHours).toEqual([]);
    expect(warnings.some((w) => w.includes('start equals end'))).toBe(true);
  });

  it('ignores a non-array quietHours value and warns', () => {
    const { settings, warnings } = validateSettingsWithWarnings({ quietHours: 'nope' });
    expect(settings.quietHours).toEqual([]);
    expect(warnings.some((w) => w.includes('must be an array'))).toBe(true);
  });

  it('normalizes days: dedups, sorts, drops out-of-range, warns', () => {
    const { settings, warnings } = validateSettingsWithWarnings({
      quietHours: [{ start: '22:00', end: '08:00', days: [2, 1, 2, 9, -1] }],
    });
    expect(settings.quietHours).toEqual([{ start: '22:00', end: '08:00', days: [1, 2] }]);
    expect(warnings.some((w) => w.includes('invalid entries'))).toBe(true);
  });

  it('treats a full week of days as "every day" (days omitted)', () => {
    const result = validateSettings({
      quietHours: [{ start: '22:00', end: '08:00', days: [0, 1, 2, 3, 4, 5, 6] }],
    });
    expect(result.quietHours).toEqual([{ start: '22:00', end: '08:00' }]);
  });

  it('caps the number of windows', () => {
    const many = Array.from({ length: 25 }, () => ({ start: '01:00', end: '02:00' }));
    const { settings, warnings } = validateSettingsWithWarnings({ quietHours: many });
    expect(settings.quietHours).toHaveLength(20);
    expect(warnings.some((w) => w.includes('capped'))).toBe(true);
  });
});

describe('isWithinQuietHours', () => {
  // Local-time fixtures. Jan 2026: 1st=Thu(4), 2nd=Fri(5), 3rd=Sat(6), 4th=Sun(0), 5th=Mon(1).
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 0, day, hour, minute);

  it('returns false with no windows', () => {
    expect(isWithinQuietHours([], at(5, 23))).toBe(false);
  });

  it('matches a same-day window with inclusive start and exclusive end', () => {
    const w = [{ start: '12:00', end: '13:00' }];
    expect(isWithinQuietHours(w, at(5, 12, 0))).toBe(true);
    expect(isWithinQuietHours(w, at(5, 12, 30))).toBe(true);
    expect(isWithinQuietHours(w, at(5, 11, 59))).toBe(false);
    expect(isWithinQuietHours(w, at(5, 13, 0))).toBe(false);
  });

  it('matches a window that wraps past midnight', () => {
    const w = [{ start: '22:00', end: '08:00' }];
    expect(isWithinQuietHours(w, at(5, 23, 0))).toBe(true); // evening half
    expect(isWithinQuietHours(w, at(6, 2, 0))).toBe(true); // morning half (next day)
    expect(isWithinQuietHours(w, at(5, 8, 0))).toBe(false); // end exclusive
    expect(isWithinQuietHours(w, at(5, 21, 59))).toBe(false); // before start
    expect(isWithinQuietHours(w, at(5, 9, 0))).toBe(false); // mid-day
  });

  it('applies a weekday filter to the start day of a wrap window', () => {
    const fridayNight = [{ start: '22:00', end: '08:00', days: [5] }]; // Fri 22:00 → Sat 08:00
    expect(isWithinQuietHours(fridayNight, at(2, 23, 0))).toBe(true); // Fri evening
    expect(isWithinQuietHours(fridayNight, at(3, 2, 0))).toBe(true); // Sat morning belongs to Fri
    expect(isWithinQuietHours(fridayNight, at(3, 23, 0))).toBe(false); // Sat evening — not Friday
    expect(isWithinQuietHours(fridayNight, at(4, 2, 0))).toBe(false); // Sun morning belongs to Sat
  });

  it('applies a weekday filter to a same-day window', () => {
    const weekdayLunch = [{ start: '12:00', end: '13:00', days: [1, 2, 3, 4, 5] }];
    expect(isWithinQuietHours(weekdayLunch, at(5, 12, 30))).toBe(true); // Monday
    expect(isWithinQuietHours(weekdayLunch, at(4, 12, 30))).toBe(false); // Sunday
  });
});

describe('lucy budget settings (issue #4390)', () => {
  it('accepts positive USD budgets and drops invalid values with warnings', () => {
    expect(validateSettings({})).not.toHaveProperty('lucyMonthlyBudgetUsd');
    expect(validateSettings({})).not.toHaveProperty('lucyDailyBurstBudgetUsd');
    const ok = validateSettingsWithWarnings({ lucyMonthlyBudgetUsd: 15.5, lucyDailyBurstBudgetUsd: 1.25 });
    expect(ok.settings.lucyMonthlyBudgetUsd).toBe(15.5);
    expect(ok.settings.lucyDailyBurstBudgetUsd).toBe(1.25);
    expect(ok.warnings).toEqual([]);

    const bad = validateSettingsWithWarnings({ lucyMonthlyBudgetUsd: 0, lucyDailyBurstBudgetUsd: -2 });
    expect(bad.settings).not.toHaveProperty('lucyMonthlyBudgetUsd');
    expect(bad.settings).not.toHaveProperty('lucyDailyBurstBudgetUsd');
    expect(bad.warnings).toHaveLength(2);
  });
});
