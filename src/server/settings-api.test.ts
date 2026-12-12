import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FakeTerminalBackend } from '../adapters/fake-terminal-backend.js';
import { createKookrServerInternal } from './index.js';
import type { KookrServerInternal } from './server-test-helpers.js';

function getActualPort(server: KookrServerInternal): number {
  const addr = server.httpServer.address();
  if (addr && typeof addr === 'object') return addr.port;
  throw new Error('Server not listening');
}

describe('Settings API', () => {
  let tempDir: string;
  let server: KookrServerInternal;
  let baseUrl: string;

  async function startServer() {
    server = await createKookrServerInternal({
      port: 0,
      host: '127.0.0.1',
      kookrDir: tempDir,
      tasksFile: join(tempDir, 'tasks.json'),
      hooksDir: join(tempDir, 'hooks'),
      settingsDir: join(tempDir, 'settings'),
      serverCwd: '/test/cwd',
      frontendDir: join(tempDir, 'frontend'),
      saveIntervalMs: 600_000,
      livenessIntervalMs: 600_000,
      terminalBackend: new FakeTerminalBackend(),
    });
    baseUrl = `http://127.0.0.1:${getActualPort(server)}`;
  }

  async function stopServer() {
    await server.close();
  }

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-settings-test-'));
    await startServer();
  });

  afterEach(async () => {
    await stopServer();
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('GET /api/settings returns defaults with loadedFromDefaults flag', async () => {
    const res = await fetch(`${baseUrl}/api/settings`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data).toEqual({
      githubPollingEnabled: true,
      githubPollingIntervalSec: 60,
      autoWatchOssSources: true,
      automationKillSwitch: false,
      safeModeSince: null,
      watchdogStaleThresholdSec: 30,
      repeatedErrorThreshold: 3,
      maxActiveTasks: 10,
      cleanupWorktreeOnComplete: true,
      defaultAgentType: 'claude-code',
      disallowAgentFallback: ['codex-cli'],
      agentFallbackAllowlist: [],
      blacklistedAgentTypes: [],
      quotaHeadroomThreshold: 90,
      roundRobinIndex: 0,
      shortcutBindings: {},
      speakVerbosity: 'medium',
      lucyInteractionLog: true,
      agentEffort: {},
      quietHours: [],
      askReminders: { afterMinutes: [10, 60], thenEveryMinutes: 240, beforeCloseMinutes: 10 },
      replySnippets: [],
      autoCloseCompletionReadyDelayMin: 30,
      completionReadyTtlMinutes: 120,
      hungTaskReapEnabled: true,
      hungTaskReapMinutes: 180,
      hungTaskReapWarningEnabled: true,
      hungTaskReapGraceSeconds: 120,
      launchTimeoutSeconds: 180,
      deadManScheduleMinutes: 120,
      staleScheduleAlarmMinutes: 360,
      providerParkAlarmMinutes: 360,
      scheduleFailureAlertThreshold: 3,
      maxPendingTasks: 24,
      pendingTaskTtlMinutes: 240,
      finishedAwaitingAckTtlMinutes: 15,
      finishedAwaitingAckAckReaperEnabled: true,
      finishedAwaitingAckAckReapMinutes: 5,
      finishedAwaitingAckAckReapGraceSeconds: 60,
      hungSuspectTtlMinutes: 25,
      hungSuspectTtlReclaimGraceSeconds: 300,
      longRunningJobReclaimCapHours: 12,
      firstHookDeadlineSeconds: 180,
      spawnBurstLimit: 30,
      spawnBurstWindowMinutes: 10,
      idempotencyLedgerTtlMinutes: 1440,
      idempotencyLedgerMaxEntries: 10000,
      reservedActiveSlots: 2,
      reservedSlotSources: ['kookr'],
      postMergeCleanupBudgetMinutes: 10,
      mergedFinishedSettleMinutes: 2,
      idleRefineryEnabled: false,
      idleRefineryMinFreeSlots: 3,
      idleRefineryCooldownMinutes: 120,
      loadedFromDefaults: true,
      warnings: [],
      // Issue #3924: where server alerts go. The value depends on the host's
      // Telegram/Discord env, so only its shape is pinned here.
      alertDestination: expect.objectContaining({
        channels: expect.any(Array),
        label: expect.any(String),
      }),
    });
  });

  test('PUT /api/settings persists valid settings with warnings array', async () => {
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        githubPollingEnabled: false,
        githubPollingIntervalSec: 120,
        cleanupWorktreeOnComplete: false,
        defaultAgentType: 'codex-cli',
        shortcutBindings: {
          mac: { next_bottleneck: 'Cmd+Ctrl+Space' },
        },
        idempotencyLedgerTtlMinutes: 60,
        idempotencyLedgerMaxEntries: 2,
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.githubPollingEnabled).toBe(false);
    expect(data.githubPollingIntervalSec).toBe(120);
    expect(data.cleanupWorktreeOnComplete).toBe(false);
    expect(data.defaultAgentType).toBe('codex-cli');
    expect(data.shortcutBindings).toEqual({
      mac: { next_bottleneck: 'Cmd+Ctrl+Space' },
    });
    expect(data.idempotencyLedgerTtlMinutes).toBe(60);
    expect(data.idempotencyLedgerMaxEntries).toBe(2);
    expect(data.warnings).toEqual([]);

    // Verify persisted to file
    const fileContent = JSON.parse(readFileSync(join(tempDir, 'settings.json'), 'utf-8'));
    expect(fileContent.githubPollingEnabled).toBe(false);
    expect(fileContent.githubPollingIntervalSec).toBe(120);
    expect(fileContent.cleanupWorktreeOnComplete).toBe(false);
    expect(fileContent.defaultAgentType).toBe('codex-cli');
    expect(fileContent.shortcutBindings).toEqual({
      mac: { next_bottleneck: 'Cmd+Ctrl+Space' },
    });
    expect(fileContent.idempotencyLedgerTtlMinutes).toBe(60);
    expect(fileContent.idempotencyLedgerMaxEntries).toBe(2);

    const metrics = await fetch(`${baseUrl}/metrics`);
    expect(metrics.status).toBe(200);
    const metricsBody = await metrics.text();
    expect(metricsBody).toContain('kookr_idempotency_ledger_ttl_seconds 3600');
    expect(metricsBody).toContain('kookr_idempotency_ledger_max_entries 2');
  });

  test('PUT /api/settings clamps out-of-range interval', async () => {
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        githubPollingEnabled: true,
        githubPollingIntervalSec: 5, // below min of 15
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.githubPollingIntervalSec).toBe(15);
  });

  test('PUT /api/settings keeps the Claude account failover order, and GET reads it back', async () => {
    const put = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ claudeAccountFailoverOrder: ['pro', ' team ', 'pro'] }),
    });
    expect(put.status).toBe(200);
    expect((await put.json()).claudeAccountFailoverOrder).toEqual(['pro', 'team']);

    const data = await (await fetch(`${baseUrl}/api/settings`)).json();
    expect(data.claudeAccountFailoverOrder).toEqual(['pro', 'team']);

    // Absent from a fresh PUT means off again.
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ claudeAccountFailoverOrder: [] }),
    });
    const off = await (await fetch(`${baseUrl}/api/settings`)).json();
    expect(off.claudeAccountFailoverOrder).toBeUndefined();
  });

  test('PUT /api/settings validates body is an object', async () => {
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([1, 2, 3]),
    });
    expect(res.status).toBe(400);
  });

  test('GET /api/settings reflects previous PUT', async () => {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        githubPollingEnabled: false,
        githubPollingIntervalSec: 300,
      }),
    });

    const res = await fetch(`${baseUrl}/api/settings`);
    const data = await res.json();
    expect(data.githubPollingEnabled).toBe(false);
    expect(data.githubPollingIntervalSec).toBe(300);
    expect(data.loadedFromDefaults).toBe(false); // After PUT, no longer defaults
  });

  test('PUT /api/settings with unknown keys still validates known keys', async () => {
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        githubPollingEnabled: false,
        unknownSetting: 'value',
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.githubPollingEnabled).toBe(false);
    // Unknown keys are stripped
    expect(data.unknownSetting).toBeUndefined();
  });

  test('PUT /api/settings validates shortcut bindings with warnings', async () => {
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        shortcutBindings: {
          mac: {
            next_bottleneck: 'Cmd+Ctrl+Space',
            quick_launch: 'Cmd+Ctrl+Space',
            previous_task: 'Ctrl+N+K',
          },
        },
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.shortcutBindings).toEqual({
      mac: { next_bottleneck: 'Cmd+Ctrl+Space' },
    });
    expect(data.warnings).toEqual([
      'Shortcut "quick_launch" in mac bindings conflicts with "next_bottleneck" on Cmd+Ctrl+Space; ignored',
      'Shortcut "previous_task" in mac bindings has invalid binding "Ctrl+N+K"; ignored',
    ]);
  });

  test('GET /api/settings surfaces shortcut validation warnings from hand-edited settings file', async () => {
    writeFileSync(join(tempDir, 'settings.json'), JSON.stringify({
      shortcutBindings: {
        darwin: { next_bottleneck: 'Cmd+Ctrl+Space' },
        mac: { quick_launch: 'N' },
      },
    }));

    await stopServer();
    await startServer();

    const res = await fetch(`${baseUrl}/api/settings`);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.shortcutBindings).toEqual({ mac: {} });
    expect(data.warnings).toEqual([
      'Unknown shortcut platform "darwin" was ignored',
      'Shortcut "quick_launch" in mac bindings has invalid binding "N"; ignored',
    ]);
  });

  test('PUT /api/settings rejects invalid defaultAgentType to the safe default', async () => {
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaultAgentType: 'gemini-cli',
      }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.defaultAgentType).toBe('claude-code');
  });

  test('PUT /api/settings accepts the round-robin defaultAgentType', async () => {
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultAgentType: 'round-robin' }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.defaultAgentType).toBe('round-robin');

    const fileContent = JSON.parse(readFileSync(join(tempDir, 'settings.json'), 'utf-8'));
    expect(fileContent.defaultAgentType).toBe('round-robin');
  });

  test('PUT /api/settings does not let the client roll back the server-managed round-robin cursor', async () => {
    // roundRobinIndex is server-managed; a PUT carrying a stale/forged value
    // must not overwrite the live cursor. No launches have run on this test
    // server, so the cursor stays at its default of 0.
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roundRobinIndex: 999 }),
    });
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.roundRobinIndex).toBe(0);

    const getRes = await fetch(`${baseUrl}/api/settings`);
    expect((await getRes.json()).roundRobinIndex).toBe(0);

    const fileContent = JSON.parse(readFileSync(join(tempDir, 'settings.json'), 'utf-8'));
    expect(fileContent.roundRobinIndex).toBe(0);
  });

  test('disabling polling stops the GitHub scanner', async () => {
    // Initially active (or may not be if gh is unavailable in test env)
    const initialStatus = await (await fetch(`${baseUrl}/api/github/status`)).json();

    // Disable polling
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        githubPollingEnabled: false,
        githubPollingIntervalSec: 60,
      }),
    });

    const statusAfter = await (await fetch(`${baseUrl}/api/github/status`)).json();
    expect(statusAfter.active).toBe(false);
  });

  test('PUT /api/settings persists the lucyInteractionLog off switch', async () => {
    const before = await (await fetch(`${baseUrl}/api/settings`)).json();
    expect(before.lucyInteractionLog).toBe(true);
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lucyInteractionLog: false }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).lucyInteractionLog).toBe(false);
    const persisted = JSON.parse(readFileSync(join(tempDir, 'settings.json'), 'utf-8'));
    expect(persisted.lucyInteractionLog).toBe(false);
  });

  test('GET /api/diagnostics/lucy-interactions/summary aggregates the local log', async () => {
    const line = JSON.stringify({
      v: 1, ts: new Date().toISOString(), kind: 'said', clipId: 'c1', source: 'task_summary',
      text: 'Done.', usedFallback: false, cached: false, llmMs: 1, ttsMs: 1, durationMs: 900, words: 1,
    });
    writeFileSync(join(tempDir, 'lucy-interactions.jsonl'), `${line}\nnot json\n`);
    const res = await fetch(`${baseUrl}/api/diagnostics/lucy-interactions/summary?days=3`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ days: 3, corruptLines: 1, filesRead: 1, said: { count: 1 } });
  });
});
