import { describe, expect, test, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Hono } from 'hono';
import { CircuitBreaker, CircuitBreakerRegistry } from '../../core/circuit-breaker.js';
import { AttentionQueue } from '../../core/attention-queue.js';
import type { Anomaly } from '../../core/types.js';
import { Watchdog } from '../../core/watchdog.js';
import { TaskSaveMetricsRecorder } from '../../core/task-save-metrics.js';
import { AuthThrottle } from '../auth-throttle.js';
import { RequestDurationMetrics } from '../request-duration-metrics.js';
import { PROMETHEUS_CONTENT_TYPE } from '../prometheus-exposition.js';
import { TerminalInputRttMetrics } from '../terminal-input-rtt-metrics.js';
import { TerminalInputCoordinator } from '../terminal-input-coordinator.js';
import { FakeTerminalBackend } from '../../adapters/fake-terminal-backend.js';
import { registerMetricsRoutes } from './metrics-routes.js';
import type { RouteDeps } from './shared.js';
import { LessonYieldHealthCache } from '../lesson-yield-health-cache.js';
import { LESSON_YIELD_SCHEMA_VERSION } from '../../core/lesson-decision.js';
import { HealthBodyCacheStats } from '../health-body-cache-stats.js';
import { HungSuspectTtlReclaimMetrics } from '../hung-suspect-ttl-sweep.js';
import { ProviderPausedOccupancyMetrics } from '../provider-paused-ttl-sweep.js';
import { buildAuditRecord, JsonlResourceWatchdogAuditSink } from '../../core/resource-watchdog-audit.js';

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
}));

function mkApp(deps: Partial<RouteDeps>): Hono {
  const app = new Hono();
  registerMetricsRoutes(app, deps as RouteDeps);
  return app;
}

function makeAnomaly(agentId: string): Anomaly {
  return {
    agentId,
    type: 'needs_input',
    severity: 'info',
    explanation: `needs_input for ${agentId}`,
    detectedAt: new Date('2026-01-01T00:00:00Z'),
  };
}

describe('metrics routes', () => {
  test('scrapes each provider_paused reclaim skip reason under its own label (issue #3574)', async () => {
    const providerPausedOccupancyMetrics = new ProviderPausedOccupancyMetrics();
    providerPausedOccupancyMetrics.recordSelection({
      candidatesConsidered: 6,
      skips: {
        skipped_under_ttl: 0,
        skipped_open_pr_confirmed: 0,
        skipped_open_pr_unknown: 0,
        skipped_no_pause_start: 0,
        skipped_awaiting_provider_reset: 1,
        skipped_provider_reset_unresolved: 2,
        skipped_provider_quota_healthy: 3,
      },
    });
    const res = await mkApp({ providerPausedOccupancyMetrics }).request('/metrics');
    expect(res.status).toBe(200);
    const lines = (await res.text()).split('\n');
    const metric = 'kookr_provider_paused_ttl_reclaim_skipped_total';
    expect(lines).toContain(`${metric}{reason="provider_quota_healthy"} 3`);
    expect(lines).toContain(`${metric}{reason="provider_reset_unresolved"} 2`);
    expect(lines).toContain(`${metric}{reason="awaiting_provider_reset"} 1`);
  });

  test('scrapes the hungSuspect supervision-wake skip under its own reason label (issue #4171)', async () => {
    const hungSuspectTtlReclaimMetrics = new HungSuspectTtlReclaimMetrics();
    hungSuspectTtlReclaimMetrics.recordSelection({
      candidatesConsidered: 4,
      skips: {
        skipped_no_liveness: 0,
        skipped_open_pr_confirmed: 0,
        skipped_open_pr_unknown: 0,
        skipped_under_ttl: 0,
        skipped_exempt_anomaly: 0,
        skipped_provider_paused: 1,
        skipped_supervision_wake_scheduled: 3,
      },
    });
    const res = await mkApp({ hungSuspectTtlReclaimMetrics }).request('/metrics');
    expect(res.status).toBe(200);
    const lines = (await res.text()).split('\n');
    const metric = 'kookr_hung_suspect_ttl_reclaim_skipped_total';
    expect(lines).toContain(`${metric}{reason="supervision_wake_scheduled"} 3`);
    expect(lines).toContain(`${metric}{reason="provider_paused"} 1`);
  });

  test('scrapes the boot-deprioritized launch counter without recording attempts', async () => {
    const { AgentBootLatencyMonitor } = await import('../../core/agent-boot-latency.js');
    const monitor = new AgentBootLatencyMonitor({ minSlowSamples: 1 });
    monitor.record('codex-cli', {
      phases: [{ phase: 'agent-boot', durationMs: 90_000, completed: false }],
      totalMs: 90_000,
    });
    const app = mkApp({ agentBootLatency: monitor });
    const metric = 'kookr_agent_boot_latency_all_launchable_deprioritized_total';
    const initial = await app.request('/metrics');
    expect(await initial.text()).toContain(`${metric} 0\n`);
    monitor.recordLaunchResolution(['codex-cli']);
    for (let i = 0; i < 2; i += 1) {
      const res = await app.request('/metrics');
      expect(res.status).toBe(200);
      expect(await res.text()).toContain(`${metric} 1\n`);
    }
    expect(monitor.getHealthSnapshot().allLaunchableDeprioritizedTotal).toBe(1);
  });

  test('serves Prometheus text exposition with the expected content type', async () => {
    const requestDurationMetrics = new RequestDurationMetrics();
    requestDurationMetrics.record({ method: 'GET', route: '/api/tasks', durationMs: 42 });
    const circuitBreakerRegistry = new CircuitBreakerRegistry();
    circuitBreakerRegistry.register(new CircuitBreaker({ name: 'github' }));
    const watchdog = new Watchdog();
    watchdog.registerAgent('agent-1', 1_000, 1_000);
    watchdog.recordEvents('agent-1', [{
      type: 'tool_use',
      sessionId: 's1',
      toolName: 'Bash',
      toolUseId: 't1',
    }], 1_000);
    watchdog.recordEvents('agent-1', [{
      type: 'tool_result',
      sessionId: 's1',
      toolName: 'Bash',
      toolUseId: 't1',
    }], 1_042);

    const res = await mkApp({ requestDurationMetrics, circuitBreakerRegistry, watchdog }).request('/metrics');

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(PROMETHEUS_CONTENT_TYPE);
    const body = await res.text();
    expect(body).toContain('# TYPE kookr_http_request_duration_observations_total counter');
    expect(body).toContain('kookr_http_request_duration_observations_total{method="GET",route="/api/tasks"} 1');
    expect(body).toContain('# TYPE kookr_tool_duration_observations_total counter');
    expect(body).toContain('kookr_tool_duration_observations_total{tool="Bash"} 1');
    expect(body).toContain('kookr_tool_duration_seconds{tool="Bash",quantile="0.5"} 0.042');
    expect(body).toContain('kookr_tool_duration_seconds{tool="Bash",quantile="0.95"} 0.042');
    expect(body).toContain('kookr_circuit_breaker_state{name="github",state="closed"} 1');
    expect(body).toContain('kookr_auth_failed_attempts_total 0');
    expect(body).toContain('kookr_auth_throttled_attempts_total 0');
    expect(body).toContain('kookr_auth_locked_out_sources 0');
  });

  test('serves live attention queue suppression counters', async () => {
    const queue = new AttentionQueue();
    queue.enqueue('agent-1', makeAnomaly('agent-1'));
    queue.enqueue('agent-1', makeAnomaly('agent-1'));

    const res = await mkApp({ queue }).request('/metrics');

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('kookr_attention_suppressed_total{reason="queue_dedupe"} 1');
    expect(body).toContain('kookr_attention_suppressed_total{reason="queue_snoozed"} 0');
  });

  test('serves live idempotency ledger metrics', async () => {
    const res = await mkApp({
      idempotencyLedger: {
        getMetrics: () => ({
          schemaVersion: 'idempotency-ledger-metrics.v1' as const,
          entryCount: 7,
          pendingCount: 1,
          maxEntries: 100,
          ttlMs: 86_400_000,
          expiredTotal: 3,
          evictedTotal: 2,
        }),
      },
    }).request('/metrics');

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('kookr_idempotency_ledger_entries 7');
    expect(body).toContain('kookr_idempotency_ledger_expired_total 3');
    expect(body).toContain('kookr_idempotency_ledger_evicted_total 2');
  });

  test('serves live audit sink health metrics', async () => {
    const res = await mkApp({
      auditSinks: {
        getAllSnapshots: () => [{
          sink: 'private_network_collaboration',
          writable: false,
          appendFailureCount: 2,
        }],
      },
    }).request('/metrics');

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('kookr_audit_sink_writable{sink="private_network_collaboration"} 0');
    expect(body).toContain('kookr_audit_append_failures_total{sink="private_network_collaboration"} 2');
  });

  test('scrapes watchdog append failure and recovery without filesystem work or private data', async () => {
    const dir = await fs.mkdtemp(join(tmpdir(), 'rw-metrics-'));
    const path = join(dir, 'private-audit.jsonl');
    const record = buildAuditRecord({
      action: 'spawn_failed', timestamp: '2026-07-31T12:00:00.000Z',
      taskId: 'private-task-id', error: 'private command and transcript',
    });
    const sink = new JsonlResourceWatchdogAuditSink(path);
    const app = mkApp({ auditSinks: { getAllSnapshots: () => [{ sink: 'resource_watchdog', ...sink.status() }] } });
    const io = [
      vi.spyOn(fs, 'appendFile').mockRejectedValueOnce(new Error(`raw append error: ${path}`)),
      vi.spyOn(fs, 'mkdir'), vi.spyOn(fs, 'stat'), vi.spyOn(fs, 'rename'),
      vi.spyOn(fs, 'unlink'), vi.spyOn(fs, 'chmod'), vi.spyOn(fs, 'readFile'),
    ];
    try {
      expect(sink.append(record)).toBeUndefined();
      await vi.waitFor(() => expect(sink.status()).toEqual({ writable: false, appendFailureCount: 1 }));
      for (const writable of [false, true]) {
        if (writable) {
          sink.append(record);
          await vi.waitFor(() => expect(sink.status()).toEqual({ writable: true, appendFailureCount: 1 }));
        }
        for (const spy of io) spy.mockClear();
        for (let scrape = 0; scrape < 2; scrape++) {
          const res = await app.request('/metrics');
          expect(res.status).toBe(200);
          const body = await res.text();
          expect(body).toContain(`kookr_audit_sink_writable{sink="resource_watchdog"} ${writable ? 1 : 0}`);
          expect(body).toContain('kookr_audit_append_failures_total{sink="resource_watchdog"} 1');
          for (const privateValue of [path, record.taskId!, record.error!, 'raw append error', record.timestamp]) {
            expect(body).not.toContain(privateValue);
          }
        }
        for (const spy of io) expect(spy).not.toHaveBeenCalled();
      }
    } finally {
      vi.restoreAllMocks();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  test('serves live webhook delivery outcome counters', async () => {
    const res = await mkApp({
      webhookNotifier: {
        getDeliveryCounts: () => ({
          success: 3,
          failed: 5,
          dropped: 2,
        }),
      },
    }).request('/metrics');

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('kookr_webhook_deliveries_total{outcome="success"} 3');
    expect(body).toContain('kookr_webhook_deliveries_total{outcome="failed"} 5');
    expect(body).toContain('kookr_webhook_deliveries_total{outcome="dropped"} 2');
  });

  test('serves terminalWrite saturation gauges from backend + coordinator (issue #1776)', async () => {
    const res = await mkApp({
      terminalBackend: {
        getStats: () => ({
          attachedSessions: 1,
          reattachCounts: {},
          pendingWriters: 2,
          maxPendingWriters: 7,
          writeTimeoutCount: 4,
          attachFailedCount: 5,
          lastError: null,
          errorCount: 4,
        }),
      } as never,
      terminalInputCoordinator: {
        getWriteMetrics: () => ({ pendingWrites: 1, maxPendingWrites: 3 }),
      } as never,
    }).request('/metrics');

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('kookr_terminal_write_pending_writers 2');
    expect(body).toContain('kookr_terminal_write_max_pending_writers 7');
    expect(body).toContain('kookr_terminal_write_timeouts_total 4');
    expect(body).toContain('kookr_terminal_attach_failures_total 5');
    expect(body).toContain('kookr_terminal_write_pending_writes 1');
    expect(body).toContain('kookr_terminal_write_max_pending_writes 3');
  });

  test('serves always-on task-save timing metrics without env flag (issue #1777)', async () => {
    // Private recorder so parallel vitest files cannot pollute exact counters.
    const recorder = new TaskSaveMetricsRecorder();
    recorder.record({
      serializeMs: 10,
      writeMs: 40,
      totalMs: 50,
      bytes: 1_500_000,
      taskCount: 42,
      relationCount: 2,
      backend: 'json',
    });

    const res = await mkApp({ taskSaveMetrics: recorder }).request('/metrics');

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('kookr_task_save_observations_total 1');
    expect(body).toContain('kookr_task_save_sample_count 1');
    expect(body).toContain('kookr_task_save_duration_seconds{phase="write",quantile="0.95"} 0.04');
    expect(body).toContain('kookr_task_save_last_bytes 1500000');
    expect(body).toContain('kookr_task_save_last_task_count 42');
    expect(process.env.KOOKR_LOG_TASK_SAVE_METRICS).not.toBe('1');
  });

  test('serves live aggregate auth throttle metrics', async () => {
    const authThrottle = new AuthThrottle({ freeFailures: 0, audit: () => {} });
    authThrottle.recordFailure('10.0.0.12', 'bad_token');
    authThrottle.recordThrottledAttempt('10.0.0.12');

    const res = await mkApp({
      apiAuth: { required: true, token: 'owner-token', authThrottle },
    }).request('/metrics', {
      headers: { authorization: 'Bearer owner-token' },
    });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('kookr_auth_failed_attempts_total 1');
    expect(body).toContain('kookr_auth_throttled_attempts_total 1');
    expect(body).toContain('kookr_auth_locked_out_sources 1');
    expect(body).not.toContain('10.0.0.12');
  });

  test('exposes terminal input RTT recorded by a real coordinator write (issue #1773)', async () => {
    // End-to-end: a successful coordinator write records a sample through the
    // live histogram, which then surfaces on /metrics with quantiles + count.
    const clock = [4, 10];
    const terminalInputRttMetrics = new TerminalInputRttMetrics({ nowMs: () => clock.shift() ?? 0 });
    const backend = new FakeTerminalBackend();
    await backend.createSession({ id: 's1', command: 'agent', args: [] });
    const coordinator = new TerminalInputCoordinator(backend, undefined, terminalInputRttMetrics);
    coordinator.registerSession('s1');
    await coordinator.writeInput('s1', new TextEncoder().encode('x'));

    const res = await mkApp({ terminalInputRttMetrics }).request('/metrics');

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('# TYPE kookr_terminal_input_rtt_seconds gauge');
    // 6ms round-trip rendered as Prometheus base-unit seconds.
    expect(body).toContain('kookr_terminal_input_rtt_seconds{quantile="0.5"} 0.006');
    expect(body).toContain('kookr_terminal_input_rtt_observations_total 1');
  });

  test('requires an owner credential when non-loopback API auth is required', async () => {
    const app = mkApp({ apiAuth: { required: true, token: 'owner-token' } });

    expect((await app.request('/metrics')).status).toBe(401);
    for (const headers of [
      { authorization: 'Bearer owner-token' },
      { 'x-kookr-api-token': 'owner-token' },
      { cookie: 'kookr_session=owner-token' },
    ]) {
      expect((await app.request('/metrics', { headers })).status).toBe(200);
    }
  });

  test('rejects viewer credentials when non-loopback API auth is required', async () => {
    const app = mkApp({
      apiAuth: {
        required: true,
        token: 'owner-token',
        resolveViewer: (token) => token === 'viewer-token'
          ? { kind: 'valid', grantId: 'viewer-1', scope: { kind: 'all' } }
          : { kind: 'not-found' },
      },
    });

    const res = await app.request('/metrics', {
      headers: { authorization: 'Bearer viewer-token' },
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'forbidden' });
  });

  test('serves capacity ledger gauges from a fixture task list (issue #1856)', async () => {
    const now = Date.now();
    const raisedAt = new Date(now - 60_000).toISOString();
    const res = await mkApp({
      getMaxActiveTasks: () => 10,
      taskStore: {
        listTasks: () => [
          {
            id: 'working-1',
            status: 'inProgress',
            createdAt: new Date(now - 120_000),
            sessions: [{ tmuxSession: 'agent-working' }],
          },
          {
            id: 'ack-1',
            status: 'inProgress',
            createdAt: new Date(now - 90_000),
            pendingSignal: { kind: 'completion_ready', raisedAt },
            sessions: [{ tmuxSession: 'agent-ack' }],
          },
          {
            id: 'pending-1',
            status: 'pending',
            createdAt: new Date(now - 30_000),
            sessions: [],
          },
        ],
        hasFreshActiveLaunchReservation: () => false,
      } as never,
    }).request('/metrics');

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('# TYPE kookr_capacity_active gauge');
    expect(body).toContain('kookr_capacity_active 2');
    expect(body).toContain('kookr_capacity_free 8');
    expect(body).toContain('kookr_capacity_max 10');
    expect(body).toContain('kookr_capacity_by_class{class="working"} 1');
    expect(body).toContain('kookr_capacity_by_class{class="finishedAwaitingAck"} 1');
    expect(body).toContain('kookr_capacity_by_class{class="hungSuspect"} 0');
    expect(body).toContain('kookr_capacity_by_class{class="launching"} 0');
    expect(body).toContain('kookr_capacity_pending_queue_depth 1');
    expect(body).toMatch(/kookr_capacity_oldest_pending_age_seconds [0-9.]+/);
    expect(body).toMatch(/kookr_capacity_oldest_finished_awaiting_ack_age_seconds [0-9.]+/);
  });

  test('serves lesson-yield gauges from a warm health cache without scanning (issue #1857)', async () => {
    const lessonYieldHealth = new LessonYieldHealthCache();
    lessonYieldHealth.set(1, {
      schemaVersion: LESSON_YIELD_SCHEMA_VERSION,
      generatedAt: '2026-08-01T12:00:00.000Z',
      windowDays: 1,
      windowStartMs: 0,
      tasksInWindow: 12,
      completedInWindow: 5,
      completedWithLogs: 5,
      buckets: {
        wroteLesson: 2,
        explicitSkip: 1,
        searchOnly: 1,
        noKbActivity: 1,
      },
      decided: 3,
      yieldRate: 0.6,
      yieldRateAmongLogged: 0.6,
      byCompletionPath: {},
      gateExemptReasons: {},
      explainedExceptions: 0,
      contractRate: 0.6,
    }, Date.now() + 60_000);

    const res = await mkApp({ lessonYieldHealth }).request('/metrics');

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('# TYPE kookr_lesson_yield_decided gauge');
    expect(body).toContain('kookr_lesson_yield_decided 3');
    expect(body).toContain('kookr_lesson_yield_completed 5');
    expect(body).toContain('kookr_lesson_yield_wrote_lesson 2');
    expect(body).toContain('kookr_lesson_yield_explicit_skip 1');
    expect(body).toContain('kookr_lesson_yield_no_kb_activity 1');
    expect(body).toContain('kookr_lesson_yield_ratio 0.6');
  });

  test('omits lesson-yield series when health cache is cold (issue #1857)', async () => {
    const res = await mkApp({ lessonYieldHealth: new LessonYieldHealthCache() }).request('/metrics');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain('kookr_lesson_yield_');
  });

  test('serves health-body cache gauges from the shared stats (issue #2497)', async () => {
    const healthBodyCacheStats = new HealthBodyCacheStats();
    healthBodyCacheStats.record(42, 1_700_000_000_000);
    // Read 250ms after the body landed ⇒ cacheAgeMs = 250.
    const res = await mkApp({
      healthBodyCacheStats,
      nowMs: () => 1_700_000_000_250,
    }).request('/metrics');

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('# TYPE kookr_health_body_assembly_seconds gauge');
    expect(body).toContain('kookr_health_body_assembly_seconds 0.042');
    expect(body).toContain('# TYPE kookr_health_body_cache_age_seconds gauge');
    expect(body).toContain('kookr_health_body_cache_age_seconds 0.25');
  });

  test('omits health-body cache series when the cache is cold (issue #2497)', async () => {
    const res = await mkApp({ healthBodyCacheStats: new HealthBodyCacheStats() }).request('/metrics');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain('kookr_health_body_');
  });

  test('serves hungSuspect TTL sweep-failure series cleared by a later success (issue #2897)', async () => {
    const metrics = new HungSuspectTtlReclaimMetrics();
    metrics.recordSweepFailure(new TypeError('raw exception text'), 1_700_000_000_000);

    const failed = await mkApp({ hungSuspectTtlReclaimMetrics: metrics }).request('/metrics');
    expect(failed.status).toBe(200);
    const failedBody = await failed.text();
    expect(failedBody).toContain('# TYPE kookr_hung_suspect_ttl_sweep_failures_total counter');
    expect(failedBody).toContain('kookr_hung_suspect_ttl_sweep_failures_total 1');
    expect(failedBody).toContain(
      '# TYPE kookr_hung_suspect_ttl_sweep_last_failure_timestamp_seconds gauge',
    );
    expect(failedBody).toContain(
      'kookr_hung_suspect_ttl_sweep_last_failure_timestamp_seconds 1700000000',
    );
    // Never leaks raw exception text into the exposition.
    expect(failedBody).not.toContain('raw exception text');

    metrics.recordSweepSuccess();
    const recovered = await mkApp({ hungSuspectTtlReclaimMetrics: metrics }).request('/metrics');
    const recoveredBody = await recovered.text();
    // Cumulative failure count is retained; the timestamp gauge resets to 0.
    expect(recoveredBody).toContain('kookr_hung_suspect_ttl_sweep_failures_total 1');
    expect(recoveredBody).toContain('kookr_hung_suspect_ttl_sweep_last_failure_timestamp_seconds 0');
  });

  test('builds the capacity gauges from the non-cloning task view, never a deep copy of every task', async () => {
    const now = Date.now();
    const listTasks = vi.fn(() => []);
    const viewTasks = vi.fn(() => [
      { id: 'working-1', status: 'inProgress', createdAt: new Date(now - 120_000), sessions: [{ tmuxSession: 'agent-working' }] },
    ]);
    const res = await mkApp({
      getMaxActiveTasks: () => 10,
      taskStore: { listTasks, viewTasks, hasFreshActiveLaunchReservation: () => false } as never,
    }).request('/metrics');

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('kookr_capacity_active 1');
    expect(viewTasks).toHaveBeenCalled();
    expect(listTasks).not.toHaveBeenCalled();
  });
});
