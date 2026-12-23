import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ScheduleStore, type ScheduleListResponse } from '../../core/schedule.js';
import { SCHEDULE_LIST_LEDGER_ENTRIES } from '../../shared/schedule-list-ledger.js';
import { ScheduleService } from '../schedule-service.js';
import { ScheduleValidator } from '../schedule-validator.js';
import { registerScheduleRoutes } from './schedule-routes.js';
import type { RouteDeps } from './shared.js';

const INVALID_PLAYBOOK_PATH_ERROR = 'Playbook path must stay inside the selected playbooks directory';

function mkApp(deps: Partial<RouteDeps>): Hono {
  const app = new Hono();
  registerScheduleRoutes(app, deps as unknown as RouteDeps);
  return app;
}

async function seedSchedule(service: ScheduleService, cwd: string, name = 'Daily review') {
  return service.createDefinition({
    name,
    cron: '0 9 * * *',
    cwd,
    playbook: { path: 'daily.md', parameters: {} },
  });
}

function writePlaybook(cwd: string): void {
  mkdirSync(join(cwd, '.kookr', 'playbooks'), { recursive: true });
  writeFileSync(join(cwd, '.kookr', 'playbooks', 'daily.md'), `---
name: Daily review
parameters: []
---
Do the daily review.
`);
}

describe('schedule routes', () => {
  let tempDir: string;
  let store: ScheduleStore;
  let service: ScheduleService;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sched-routes-test-'));
    store = new ScheduleStore(tempDir);
    service = new ScheduleService({ store, validator: new ScheduleValidator() });
    writePlaybook(tempDir);
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('GET /api/schedules', () => {
    test('returns persisted execution ledger entries', async () => {
      const schedule = await seedSchedule(service, tempDir);
      const evaluatedAt = '2026-01-01T09:00:00.000Z';
      store.replace({
        ...store.get(schedule.id)!,
        executionLedger: [
          {
            id: `${schedule.id}:cron:${evaluatedAt}`,
            scheduleId: schedule.id,
            trigger: 'cron',
            decision: 'stale_catch_up',
            scheduledFor: evaluatedAt,
            evaluatedAt,
            completedAt: '2026-01-02T09:00:00.000Z',
            outcome: 'skipped_stale',
            reasonCode: 'stale_catch_up',
            message: 'Due run is outside the catch-up window',
          },
        ],
      });

      const res = await mkApp({ scheduleService: service }).request('/api/schedules');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.schedules[0].executionLedger).toEqual([
        expect.objectContaining({
          decision: 'stale_catch_up',
          outcome: 'skipped_stale',
          reasonCode: 'stale_catch_up',
        }),
      ]);
    });

    test('lists only the newest runs of a long ledger, and all of them on request', async () => {
      const schedule = await seedSchedule(service, tempDir);
      const ids = Array.from({ length: SCHEDULE_LIST_LEDGER_ENTRIES + 5 }, (_, i) => `${schedule.id}:cron:${i}`);
      store.replace({
        ...store.get(schedule.id)!,
        executionLedger: ids.map((id, i) => ({
          id, scheduleId: schedule.id, trigger: 'cron' as const, decision: 'cron_due' as const,
          evaluatedAt: `2026-01-01T0${i}:00:00.000Z`, outcome: 'completed' as const,
        })),
      });
      const app = mkApp({ scheduleService: service });
      const listed = async (path: string) =>
        (await (await app.request(path)).json()).schedules[0].executionLedger.map((e: { id: string }) => e.id);

      expect(await listed('/api/schedules')).toEqual(ids.slice(-3));
      expect(await listed('/api/schedules?ledger=full')).toEqual(ids);
      expect(store.get(schedule.id)!.executionLedger).toHaveLength(ids.length);
    });

    test('pushes only the newest runs when a schedule changes', async () => {
      const broadcast = vi.fn<(payload: ScheduleListResponse) => void>();
      const pushing = new ScheduleService({ store, validator: new ScheduleValidator(), broadcast });
      const schedule = await seedSchedule(pushing, tempDir);
      const ids = Array.from({ length: SCHEDULE_LIST_LEDGER_ENTRIES + 5 }, (_, i) => `${schedule.id}:cron:${i}`);
      store.replace({
        ...store.get(schedule.id)!,
        executionLedger: ids.map((id, i) => ({
          id, scheduleId: schedule.id, trigger: 'cron' as const, decision: 'cron_due' as const,
          evaluatedAt: `2026-01-01T0${i}:00:00.000Z`, outcome: 'completed' as const,
        })),
      });
      broadcast.mockClear();

      const res = await mkApp({ scheduleService: pushing }).request(`/api/schedules/${schedule.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Renamed' }),
      });

      expect(res.status).toBe(200);
      const pushed = broadcast.mock.lastCall?.[0].schedules[0];
      expect(pushed?.name).toBe('Renamed');
      expect(pushed?.executionLedger.map((entry) => entry.id)).toEqual(ids.slice(-3));
    });
  });

  // ---------------------------------------------------------------------------
  // GET /api/schedules/:id/rollup + /api/schedules/rollups (issue #1584)
  // ---------------------------------------------------------------------------
  describe('rollup endpoints', () => {
    function seedLedger(scheduleId: string) {
      store.replace({
        ...store.get(scheduleId)!,
        executionLedger: [
          {
            id: `${scheduleId}:cron:a`, scheduleId, trigger: 'cron', decision: 'cron_due',
            evaluatedAt: '2026-02-01T09:00:00.000Z', completedAt: '2026-02-01T09:05:00.000Z',
            outcome: 'completed',
            tokenUsage: { inputTokens: 100, outputTokens: 40, cacheReadTokens: 10, cacheWriteTokens: 0, costUsd: 0.25 },
            artifacts: ['https://github.com/o/r/pull/1'],
          },
          {
            id: `${scheduleId}:cron:b`, scheduleId, trigger: 'cron', decision: 'cron_due',
            evaluatedAt: '2026-02-01T10:00:00.000Z', completedAt: '2026-02-01T10:02:00.000Z',
            outcome: 'dispatch_failed',
          },
        ],
      });
    }

    test('GET /api/schedules/:id/rollup matches a manual recount of the ledger', async () => {
      const schedule = await seedSchedule(service, tempDir);
      seedLedger(schedule.id);

      const res = await mkApp({ scheduleService: service }).request(`/api/schedules/${schedule.id}/rollup`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        scheduleId: schedule.id,
        fires: 2,
        outcomes: { completed: 1, dispatch_failed: 1 },
        measuredFires: 1,
        costUsd: 0.25,
        tokens: 150,
        artifacts: 1,
        windowStart: '2026-02-01T09:00:00.000Z',
        windowEnd: '2026-02-01T10:02:00.000Z',
      });
    });

    test('performs NO on-request scan — responds with taskStore/hookWatcher absent from deps', async () => {
      const schedule = await seedSchedule(service, tempDir);
      seedLedger(schedule.id);

      // The app is built with ONLY scheduleService wired — no taskStore, no
      // hookWatcher, no tasksFile. A handler that scanned tasks.json/hook logs
      // would need one of those; this proves the rollup path reads only the
      // materialized store.
      const start = Date.now();
      const res = await mkApp({ scheduleService: service }).request(`/api/schedules/${schedule.id}/rollup`);
      const elapsed = Date.now() - start;
      expect(res.status).toBe(200);
      expect(elapsed).toBeLessThan(500);
    });

    test('GET /api/schedules/:id/rollup returns 404 for an unknown schedule', async () => {
      const res = await mkApp({ scheduleService: service }).request('/api/schedules/does-not-exist/rollup');
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Schedule not found' });
    });

    test('GET /api/schedules/:id/rollup returns 500 when scheduling is not configured', async () => {
      const res = await mkApp({}).request('/api/schedules/x/rollup');
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Scheduling not configured' });
    });

    test('GET /api/schedules/rollups returns the fleet-wide list', async () => {
      const a = await seedSchedule(service, tempDir, 'A');
      const b = await seedSchedule(service, tempDir, 'B');
      seedLedger(a.id);

      const res = await mkApp({ scheduleService: service }).request('/api/schedules/rollups');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.rollups).toHaveLength(2);
      const byId = new Map<string, { scheduleId: string; fires: number }>(
        body.rollups.map((r: { scheduleId: string; fires: number }) => [r.scheduleId, r]),
      );
      expect(byId.get(a.id)!.fires).toBe(2);
      expect(byId.get(b.id)!.fires).toBe(0);
    });

    test('rollup endpoints carry the read-time low-yield flag (issue #4187)', async () => {
      const a = await seedSchedule(service, tempDir, 'A');
      const res = await mkApp({ scheduleService: service }).request('/api/schedules/rollups');
      const row = (await res.json()).rollups.find((r: { scheduleId: string }) => r.scheduleId === a.id);
      expect(row.lowYield).toBe(false);
      expect(row).not.toHaveProperty('lowYieldHint');
      const one = await mkApp({ scheduleService: service }).request(`/api/schedules/${a.id}/rollup`);
      expect((await one.json()).lowYield).toBe(false);
    });

    test('rollup endpoints flag >= 20 measured zero-output fires as low-yield (issue #4187)', async () => {
      const schedule = await seedSchedule(service, tempDir);
      const id = schedule.id;
      store.replace({
        ...store.get(id)!,
        executionLedger: Array.from({ length: 20 }, (_, i) => {
          const at = `2026-02-01T${String(i).padStart(2, '0')}:00:00.000Z`;
          return {
            id: `${id}:cron:${i}`, scheduleId: id, trigger: 'cron' as const, decision: 'cron_due' as const,
            evaluatedAt: at, completedAt: at, outcome: 'completed' as const,
            tokenUsage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 },
          };
        }),
      });
      const app = mkApp({ scheduleService: service });
      const row = (await (await app.request('/api/schedules/rollups')).json()).rollups
        .find((r: { scheduleId: string }) => r.scheduleId === id);
      const one = await (await app.request(`/api/schedules/${id}/rollup`)).json();
      for (const body of [row, one]) {
        expect(body).toMatchObject({ measuredFires: 20, merged: 0, artifacts: 0, lowYield: true, lowYieldHint: 'consider slowing or disabling' });
      }
    });

    test('GET /api/schedules/rollups returns empty when scheduling is not configured', async () => {
      const res = await mkApp({}).request('/api/schedules/rollups');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ rollups: [] });
    });
  });

  // ---------------------------------------------------------------------------
  // POST /api/schedules
  // ---------------------------------------------------------------------------
  describe('POST /api/schedules', () => {
    test('persists portable small-model intent without pinning an agent', async () => {
      const res = await mkApp({ scheduleService: service }).request(
        '/api/schedules',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Small sentinel',
            cron: '*/30 * * * *',
            cwd: tempDir,
            modelTier: 'small',
            playbook: { path: 'daily.md', parameters: {} },
          }),
        },
      );

      expect(res.status).toBe(201);
      const schedule = await res.json();
      expect(schedule.modelTier).toBe('small');
      expect(schedule.agentType).toBeUndefined();
      expect(store.get(schedule.id)?.modelTier).toBe('small');
    });

    test.each([
      [{ modelTier: 'tiny' }, 'Must be one of: small'],
      [{ modelTier: 'small', model: 'claude-fable-5' }, 'Cannot be combined with model or effort pins'],
      [{ modelTier: 'small', effort: 'high' }, 'Cannot be combined with model or effort pins'],
    ])('rejects invalid portable-tier policy without creating a schedule', async (policy, message) => {
      const res = await mkApp({ scheduleService: service }).request('/api/schedules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Invalid small sentinel',
          cron: '*/30 * * * *',
          cwd: tempDir,
          playbook: { path: 'daily.md', parameters: {} },
          ...policy,
        }),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ fieldErrors: { modelTier: message } });
      expect(store.list()).toHaveLength(0);
    });

    test('creates a recovery_critical sentinel via the create route (issue #3085)', async () => {
      const res = await mkApp({ scheduleService: service }).request(
        '/api/schedules',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Earnings Watch Supervisor',
            cron: '11,41 * * * *',
            cwd: tempDir,
            agentType: 'round-robin',
            failurePolicy: 'recovery_critical',
            playbook: { path: 'daily.md', parameters: {} },
          }),
        },
      );
      expect(res.status).toBe(201);
      const schedule = await res.json();
      expect(schedule.failurePolicy).toBe('recovery_critical');
      expect(store.get(schedule.id)?.failurePolicy).toBe('recovery_critical');
    });

    test('rejects an invalid failure policy on create without creating a schedule (issue #3085)', async () => {
      const res = await mkApp({ scheduleService: service }).request('/api/schedules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Bad policy sentinel',
          cron: '*/30 * * * *',
          cwd: tempDir,
          failurePolicy: 'nope',
          playbook: { path: 'daily.md', parameters: {} },
        }),
      });
      expect(res.status).toBe(400);
      expect(store.list()).toHaveLength(0);
    });

    test('rejects cron expressions that fire more often than every five minutes', async () => {
      const res = await mkApp({ scheduleService: service }).request(
        '/api/schedules',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Too fast',
            cron: '* * * * *',
            cwd: tempDir,
            playbook: { path: 'daily.md', parameters: {} },
          }),
        },
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid schedule definition',
        fieldErrors: {
          cron: 'Cron expression must not fire more often than every 5 minutes',
        },
      });
    });

    test('rejects traversal playbook paths without creating a schedule', async () => {
      writeFileSync(join(tempDir, 'escape.md'), `---
name: Escape
parameters: []
---
Do not schedule.
`);

      const res = await mkApp({ scheduleService: service }).request(
        '/api/schedules',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'Traversal',
            cron: '0 9 * * *',
            cwd: tempDir,
            playbook: { path: '../../escape.md', parameters: {} },
          }),
        },
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid schedule definition',
        fieldErrors: { playbook: INVALID_PLAYBOOK_PATH_ERROR },
      });
      expect(store.list()).toHaveLength(0);
    });
  });

  // ---------------------------------------------------------------------------
  // PATCH /api/schedules/:id
  // ---------------------------------------------------------------------------
  describe('PATCH /api/schedules/:id', () => {
    test('sets a portable tier while clearing a legacy agent pin', async () => {
      const schedule = await seedSchedule(service, tempDir);
      store.updateDefinition(schedule.id, { agentType: 'claude-code' });

      const res = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ modelTier: 'small', agentType: null }),
        },
      );

      expect(res.status).toBe(200);
      const updated = await res.json();
      expect(updated.modelTier).toBe('small');
      expect(updated.agentType).toBeUndefined();
    });

    test.each([
      [{ modelTier: 'tiny' }, 'Must be one of: small'],
      [{ modelTier: 'small', model: 'claude-fable-5' }, 'Cannot be combined with model or effort pins'],
      [{ modelTier: 'small', effort: 'high' }, 'Cannot be combined with model or effort pins'],
    ])('rejects invalid portable-tier patch without mutating the schedule', async (policy, message) => {
      const schedule = await seedSchedule(service, tempDir);
      const before = structuredClone(store.get(schedule.id));
      const res = await mkApp({ scheduleService: service }).request(`/api/schedules/${schedule.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(policy),
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ fieldErrors: { modelTier: message } });
      expect(store.get(schedule.id)).toEqual(before);
    });

    test('rejects cron expressions that fire more often than every five minutes', async () => {
      const schedule = await seedSchedule(service, tempDir);
      const res = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cron: '0,1 * * * *' }),
        },
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid schedule definition',
        fieldErrors: {
          cron: 'Cron expression must not fire more often than every 5 minutes',
        },
      });
    });

    test('rejects absolute playbook paths without mutating the schedule', async () => {
      const schedule = await seedSchedule(service, tempDir);
      const escaped = join(tempDir, 'absolute.md');
      writeFileSync(escaped, `---
name: Absolute
parameters: []
---
Do not schedule.
`);

      const res = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            playbook: { path: escaped, parameters: {} },
          }),
        },
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid schedule definition',
        fieldErrors: { playbook: INVALID_PLAYBOOK_PATH_ERROR },
      });
      expect(store.get(schedule.id)?.playbook.path).toBe('daily.md');
    });

    test('persists failOnPlaybookDrift and clears it on null (issue #2945)', async () => {
      const schedule = await seedSchedule(service, tempDir);
      expect(store.get(schedule.id)?.failOnPlaybookDrift).toBeUndefined();

      const arm = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ failOnPlaybookDrift: true }),
        },
      );
      expect(arm.status).toBe(200);
      expect((await arm.json()).failOnPlaybookDrift).toBe(true);
      expect(store.get(schedule.id)?.failOnPlaybookDrift).toBe(true);

      const clear = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ failOnPlaybookDrift: null }),
        },
      );
      expect(clear.status).toBe(200);
      expect((await clear.json()).failOnPlaybookDrift).toBeUndefined();
      expect(store.get(schedule.id)?.failOnPlaybookDrift).toBeUndefined();
    });

    test('sets and clears the recovery_critical failure policy (issue #3085)', async () => {
      const schedule = await seedSchedule(service, tempDir);
      expect(store.get(schedule.id)?.failurePolicy).toBeUndefined();

      const arm = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ failurePolicy: 'recovery_critical' }),
        },
      );
      expect(arm.status).toBe(200);
      expect((await arm.json()).failurePolicy).toBe('recovery_critical');
      expect(store.get(schedule.id)?.failurePolicy).toBe('recovery_critical');

      const clear = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ failurePolicy: null }),
        },
      );
      expect(clear.status).toBe(200);
      expect((await clear.json()).failurePolicy).toBeUndefined();
      expect(store.get(schedule.id)?.failurePolicy).toBeUndefined();
    });

    test('rejects an invalid failure policy with 400 (issue #3085)', async () => {
      const schedule = await seedSchedule(service, tempDir);
      const res = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ failurePolicy: 'nope' }),
        },
      );
      expect(res.status).toBe(400);
    });

    // issue #2193 gap 2: loop must not be silently dropped by the PATCH allowlist.
    test('persists top-level loop: {} so fire routes through launchLoopedPlaybook', async () => {
      const schedule = await seedSchedule(service, tempDir);
      expect(store.get(schedule.id)?.loop).toBeUndefined();

      const res = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ loop: {} }),
        },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.loop).toEqual({});
      expect(store.get(schedule.id)?.loop).toEqual({});
    });

    test('persists loop fields and clears loop on null', async () => {
      const schedule = await seedSchedule(service, tempDir);

      const arm = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ loop: { iterationCap: 8, costCapUsd: 2.5 } }),
        },
      );
      expect(arm.status).toBe(200);
      expect((await arm.json()).loop).toEqual({ iterationCap: 8, costCapUsd: 2.5 });

      const clear = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ loop: null }),
        },
      );
      expect(clear.status).toBe(200);
      expect((await clear.json()).loop).toBeUndefined();
      expect(store.get(schedule.id)?.loop).toBeUndefined();
    });

    test('rejects malformed loop with fieldErrors instead of silently dropping', async () => {
      const schedule = await seedSchedule(service, tempDir);
      const res = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ loop: 'yes' }),
        },
      );

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe('Invalid schedule definition');
      expect(body.fieldErrors?.loop).toMatch(/object/i);
      expect(store.get(schedule.id)?.loop).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // DELETE /api/schedules/:id
  // ---------------------------------------------------------------------------
  describe('DELETE /api/schedules/:id', () => {
    test('deletes an existing schedule and returns {ok:true}', async () => {
      const schedule = await seedSchedule(service, tempDir);
      expect(store.list()).toHaveLength(1);

      const res = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}`,
        { method: 'DELETE' },
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(store.list()).toHaveLength(0);
    });

    test('returns 404 when the schedule id is unknown', async () => {
      const res = await mkApp({ scheduleService: service }).request(
        '/api/schedules/does-not-exist',
        { method: 'DELETE' },
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Schedule not found' });
    });

    test('returns 500 when scheduling is not configured', async () => {
      const res = await mkApp({}).request('/api/schedules/anything', { method: 'DELETE' });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Scheduling not configured' });
    });
  });

  // ---------------------------------------------------------------------------
  // Archive management (issue #2981)
  // ---------------------------------------------------------------------------
  describe('archive routes (issue #2981)', () => {
    test('POST /:id/archive archives and returns the schedule, dropping it from the list', async () => {
      const schedule = await seedSchedule(service, tempDir);

      const res = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}/archive`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reason: 'no live supply or demand' }),
        },
      );
      expect(res.status).toBe(200);
      const body = await res.json() as { archived?: boolean; archivedReason?: string };
      expect(body.archived).toBe(true);
      expect(body.archivedReason).toBe('no live supply or demand');
      expect(store.list()).toHaveLength(0);
      expect(store.listArchived()).toHaveLength(1);
    });

    test('POST /:id/archive works with no body', async () => {
      const schedule = await seedSchedule(service, tempDir);
      const res = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}/archive`,
        { method: 'POST' },
      );
      expect(res.status).toBe(200);
      expect(store.listArchived()).toHaveLength(1);
    });

    test('POST /:id/unarchive returns the schedule to the active fleet', async () => {
      const schedule = await seedSchedule(service, tempDir);
      await service.archive(schedule.id);
      expect(store.list()).toHaveLength(0);

      const res = await mkApp({ scheduleService: service }).request(
        `/api/schedules/${schedule.id}/unarchive`,
        { method: 'POST' },
      );
      expect(res.status).toBe(200);
      const body = await res.json() as { archived?: boolean };
      expect(body.archived).toBeUndefined();
      expect(store.list()).toHaveLength(1);
    });

    test('GET /api/schedules/archived lists only archived schedules', async () => {
      const live = await seedSchedule(service, tempDir, 'Live Loop');
      const dead = await seedSchedule(service, tempDir, 'Dead Loop');
      await service.archive(dead.id);

      const res = await mkApp({ scheduleService: service }).request('/api/schedules/archived');
      expect(res.status).toBe(200);
      const body = await res.json() as { schedules: Array<{ id: string }> };
      expect(body.schedules.map((s) => s.id)).toEqual([dead.id]);
      expect(body.schedules.map((s) => s.id)).not.toContain(live.id);

      // And the archived row is absent from the active list.
      const activeRes = await mkApp({ scheduleService: service }).request('/api/schedules');
      const active = await activeRes.json() as { schedules: Array<{ id: string }> };
      expect(active.schedules.map((s) => s.id)).toEqual([live.id]);
    });

    test('POST /:id/archive returns 404 for an unknown id', async () => {
      const res = await mkApp({ scheduleService: service }).request(
        '/api/schedules/does-not-exist/archive',
        { method: 'POST' },
      );
      expect(res.status).toBe(404);
    });

    test('archive/unarchive routes return 500 when scheduling is not configured', async () => {
      for (const verb of ['archive', 'unarchive']) {
        const res = await mkApp({}).request(`/api/schedules/anything/${verb}`, { method: 'POST' });
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ error: 'Scheduling not configured' });
      }
    });

    test('GET /api/schedules/archived returns an empty list when scheduling is not configured', async () => {
      const res = await mkApp({}).request('/api/schedules/archived');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ schedules: [] });
    });
  });

  // ---------------------------------------------------------------------------
  // POST /api/schedules/:id/run
  // ---------------------------------------------------------------------------
  describe('POST /api/schedules/:id/run', () => {
    test('returns {ok:true, taskId} when the runner fires the schedule', async () => {
      const scheduleRunner = {
        runNow: async (id: string) => ({ taskId: `task-for-${id}` }),
      };
      const res = await mkApp({ scheduleRunner: scheduleRunner as never })
        .request('/api/schedules/sched-1/run', { method: 'POST' });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, taskId: 'task-for-sched-1' });
    });

    test('surfaces runner queued flag', async () => {
      const scheduleRunner = {
        runNow: async () => ({ taskId: 'task-q', queued: true }),
      };
      const res = await mkApp({ scheduleRunner: scheduleRunner as never })
        .request('/api/schedules/sched-1/run', { method: 'POST' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.queued).toBe(true);
    });

    test('surfaces dependency parking separately from capacity queueing', async () => {
      const scheduleRunner = {
        runNow: async () => ({
          taskId: 'task-parked',
          queued: true,
          parked: true,
          outcome: 'parked_dependency',
          reasonCode: 'dependency_degraded',
        }),
      };
      const res = await mkApp({ scheduleRunner: scheduleRunner as never })
        .request('/api/schedules/sched-1/run', { method: 'POST' });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        taskId: 'task-parked',
        queued: true,
        parked: true,
        outcome: 'parked_dependency',
        reasonCode: 'dependency_degraded',
      });
    });

    test('returns 400 when the runner reports an error', async () => {
      const scheduleRunner = {
        runNow: async () => ({ error: 'Schedule not found' }),
      };
      const res = await mkApp({ scheduleRunner: scheduleRunner as never })
        .request('/api/schedules/missing/run', { method: 'POST' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Schedule not found', code: 'validation' });
    });

    test('returns 500 when the runner is not wired', async () => {
      const res = await mkApp({}).request('/api/schedules/x/run', { method: 'POST' });
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Scheduling not configured' });
    });
  });

  // ---------------------------------------------------------------------------
  // POST /api/schedules/recover (issue #2520)
  // ---------------------------------------------------------------------------
  describe('POST /api/schedules/recover', () => {
    async function seedDaemonHold(name: string, heldAt: string): Promise<string> {
      const schedule = await seedSchedule(service, tempDir, name);
      store.replace({
        ...store.get(schedule.id)!,
        enabled: false,
        stopReason: 'consecutive_failures',
        operatorHold: true,
        holdSource: 'daemon',
        heldAt,
        consecutiveFailures: 3,
      });
      return schedule.id;
    }

    test('bulk-recovers consecutive_failures holds', async () => {
      const id = await seedDaemonHold('Queue Feeder', '2026-08-14T00:10:00.000Z');
      const res = await mkApp({ scheduleService: service }).request('/api/schedules/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stopReason: 'consecutive_failures' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.recovered.map((r: { id: string }) => r.id)).toEqual([id]);
      expect(store.get(id)!.enabled).toBe(true);
    });

    test('honors a heldBefore watermark', async () => {
      const before = await seedDaemonHold('Before', '2026-08-14T02:00:00.000Z');
      const after = await seedDaemonHold('After', '2026-08-14T05:00:00.000Z');
      const res = await mkApp({ scheduleService: service }).request('/api/schedules/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stopReason: 'consecutive_failures', heldBefore: '2026-08-14T02:16:00.000Z' }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.recovered.map((r: { id: string }) => r.id)).toEqual([before]);
      expect(store.get(after)!.enabled).toBe(false);
    });

    test('rejects an unsupported stopReason', async () => {
      const res = await mkApp({ scheduleService: service }).request('/api/schedules/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stopReason: 'trigger_limit_reached' }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('validation');
    });

    test('rejects a malformed heldBefore', async () => {
      const res = await mkApp({ scheduleService: service }).request('/api/schedules/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stopReason: 'consecutive_failures', heldBefore: 'not-a-date' }),
      });
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('validation');
    });

    test('returns 500 when scheduling is not configured', async () => {
      const res = await mkApp({}).request('/api/schedules/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stopReason: 'consecutive_failures' }),
      });
      expect(res.status).toBe(500);
    });
  });

  // ---------------------------------------------------------------------------
  // POST /api/schedules/preview
  // ---------------------------------------------------------------------------
  describe('POST /api/schedules/preview', () => {
    test('returns the next-run preview for a valid cron', async () => {
      const res = await mkApp({ scheduleService: service }).request(
        '/api/schedules/preview',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cron: '0 9 * * *' }),
        },
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.cronDescription).toEqual(expect.any(String));
      expect(Array.isArray(body.nextRuns)).toBe(true);
      expect(body.nextRuns.length).toBeGreaterThan(0);
      expect(body.timezone).toEqual(expect.any(String));
    });

    test('returns 400 when the cron field is missing', async () => {
      const res = await mkApp({ scheduleService: service }).request(
        '/api/schedules/preview',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'cron is required' });
    });

    test('returns 400 when the cron expression is invalid', async () => {
      const res = await mkApp({ scheduleService: service }).request(
        '/api/schedules/preview',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cron: 'not a cron' }),
        },
      );
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain('Invalid');
    });

    test('returns 400 when the cron expression fires too often', async () => {
      const res = await mkApp({ scheduleService: service }).request(
        '/api/schedules/preview',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cron: '* * * * *' }),
        },
      );

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Invalid cron expression',
        fieldErrors: {
          cron: 'Cron expression must not fire more often than every 5 minutes',
        },
      });
    });

    test('returns 500 when scheduling is not configured', async () => {
      const res = await mkApp({}).request('/api/schedules/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cron: '0 9 * * *' }),
      });
      expect(res.status).toBe(500);
    });
  });

  describe('non-object JSON bodies (issue #4358)', () => {
    const bodies = ['null', '[]', '{"a":'];
    const routes: Array<[string, string, string]> = [
      ['POST', '/api/schedules', 'create'],
      ['PATCH', '/api/schedules/sched-1', 'patch'],
      ['POST', '/api/schedules/preview', 'preview'],
    ];
    const cases = routes.flatMap(([method, path]) => bodies.map((raw) => [method, path, raw] as const));

    test.each(cases)('%s %s with body %s returns 400', async (method, path, raw) => {
      const res = await mkApp({ scheduleService: service }).request(path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: raw,
      });
      expect(res.status).toBe(400);
    });

    test.each(['null', '', '{"a":'])('POST /api/schedules/recover tolerates body %j (validation 400, not 500)', async (raw) => {
      const res = await mkApp({ scheduleService: service }).request('/api/schedules/recover', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        ...(raw === '' ? {} : { body: raw }),
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'validation' });
    });
  });
});
