import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ScheduleStore } from '../../core/schedule.js';
import { createApiAuthMiddleware, type ApiAuthConfig } from '../auth.js';
import { createDetectorQuarantineStore } from '../detector-quarantine-store.js';
import { createGuardedEventsStore } from '../guarded-events-store.js';
import { createRuntimeBreakersStore } from '../runtime-breakers-store.js';
import { ScheduleService } from '../schedule-service.js';
import { ScheduleValidator } from '../schedule-validator.js';
import { registerDetectorQuarantineRoutes } from './detector-quarantine-routes.js';
import { registerGitHubPrRoutes, type ExecGhFn } from './github-pr-routes.js';
import { registerGuardedEventsRoutes } from './guarded-events-routes.js';
import { registerRuntimeBreakersRoutes } from './runtime-breakers-routes.js';
import { registerScheduleRoutes } from './schedule-routes.js';
import type { RouteDeps } from './shared.js';

const DASH = { 'sec-fetch-site': 'same-origin' };

const req = (app: Hono, method: string, path: string, body?: unknown, headers: Record<string, string> = DASH) =>
  app.request(`http://localhost${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wave3-persist-routes-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function buildApp(opts?: { execGh?: ExecGhFn; auth?: ApiAuthConfig }) {
  const guardedEventsStore = createGuardedEventsStore({ filePath: join(dir, 'guarded-events.json'), warn: () => {} });
  const detectorQuarantineStore = createDetectorQuarantineStore({
    filePath: join(dir, 'detector-quarantine.json'),
    guardedEvents: guardedEventsStore,
    warn: () => {},
  });
  const runtimeBreakersStore = createRuntimeBreakersStore({
    filePath: join(dir, 'runtime-breakers.json'),
    guardedEvents: guardedEventsStore,
    warn: () => {},
  });
  const pauseAllEnabled = vi.fn().mockResolvedValue({ pausedIds: ['s1', 's2'], failedIds: [] });
  const scheduleService = {
    listResponse: () => ({
      revision: 1,
      schedules: [
        { id: 's1', enabled: true },
        { id: 's2', enabled: true },
        { id: 's3', enabled: false },
      ],
      status: { timezone: 'UTC', catchUpMode: 'off', catchUpEnabled: false, schedulerHealthy: true },
    }),
    pauseAllEnabled,
  };
  const app = new Hono();
  if (opts?.auth) {
    app.use('*', createApiAuthMiddleware(opts.auth));
  }
  registerGuardedEventsRoutes(app, { store: guardedEventsStore });
  registerDetectorQuarantineRoutes(app, { store: detectorQuarantineStore });
  registerRuntimeBreakersRoutes(app, { store: runtimeBreakersStore });
  registerGitHubPrRoutes(app, { guardedEventsStore, execGh: opts?.execGh });
  registerScheduleRoutes(app, {
    scheduleService: scheduleService as unknown as RouteDeps['scheduleService'],
    guardedEventsStore,
  } as RouteDeps);
  return { app, guardedEventsStore, detectorQuarantineStore, runtimeBreakersStore, pauseAllEnabled };
}

describe('wave3 persistence routes', () => {
  test('enforces owner-only auth against viewers and fromDashboard CSRF headers against plain curl', async () => {
    const auth: ApiAuthConfig = {
      required: true,
      token: 'owner-tok',
      resolveViewer: (t) => (t === 'viewer-tok' ? { kind: 'valid', grantId: 'g', scope: { kind: 'all' } } : { kind: 'not-found' }),
    };
    const { app } = buildApp({ auth, execGh: vi.fn() });
    const viewerHeaders = { authorization: 'Bearer viewer-tok', ...DASH };
    const ownerNoBrowser = { authorization: 'Bearer owner-tok' };

    // Viewer gets 403 on all reads and writes.
    expect((await req(app, 'GET', '/api/audit-events', undefined, viewerHeaders)).status).toBe(403);
    expect((await req(app, 'GET', '/api/detector-quarantine', undefined, viewerHeaders)).status).toBe(403);
    expect((await req(app, 'GET', '/api/runtime-breakers', undefined, viewerHeaders)).status).toBe(403);
    expect((await req(app, 'POST', '/api/github/pr/close', { owner: 'a', repo: 'b', number: 1, idempotencyKey: 'k' }, viewerHeaders)).status).toBe(403);

    // Owner without browser same-origin headers gets 403 dashboard_only on all mutations.
    expect((await req(app, 'POST', '/api/audit-events', { idempotencyKey: 'k1', source: 'policy', summary: 'x' }, ownerNoBrowser)).status).toBe(403);
    expect((await req(app, 'PATCH', '/api/audit-events/k1', { state: 'committed' }, ownerNoBrowser)).status).toBe(403);
    expect((await req(app, 'PATCH', '/api/detector-quarantine/api_error', { ttlDays: 14 }, ownerNoBrowser)).status).toBe(403);
    expect((await req(app, 'POST', '/api/detector-quarantine/api_error/restore', {}, ownerNoBrowser)).status).toBe(403);
    expect((await req(app, 'PATCH', '/api/runtime-breakers/mode', { dryRun: false }, ownerNoBrowser)).status).toBe(403);
    expect((await req(app, 'POST', '/api/runtime-breakers/incidents', {}, ownerNoBrowser)).status).toBe(403);
    expect((await req(app, 'POST', '/api/runtime-breakers/incidents/inc-1/preview', {}, ownerNoBrowser)).status).toBe(403);
    expect((await req(app, 'POST', '/api/runtime-breakers/targets/s1/resume', {}, ownerNoBrowser)).status).toBe(403);
    expect((await req(app, 'POST', '/api/schedules/pause-all', { dryRun: false }, ownerNoBrowser)).status).toBe(403);
    expect((await req(app, 'POST', '/api/github/pr/close', { owner: 'a', repo: 'b', number: 1, idempotencyKey: 'k' }, ownerNoBrowser)).status).toBe(403);
  });

  test('audit-events routes support idempotent POST, filtered GET, PATCH validation, and 409 terminal rejection', async () => {
    const { app } = buildApp();
    const bad = await req(app, 'POST', '/api/audit-events', { source: 'invalid', summary: '' });
    expect(bad.status).toBe(400);

    const created = await req(app, 'POST', '/api/audit-events', {
      idempotencyKey: 'ev-1',
      source: 'pr',
      state: 'held',
      summary: 'Holding PR close',
    });
    expect(created.status).toBe(201);

    const dup = await req(app, 'POST', '/api/audit-events', {
      idempotencyKey: 'ev-1',
      source: 'pr',
      state: 'committed',
      summary: 'Duplicate',
    });
    expect(dup.status).toBe(200);
    expect((await dup.json() as { duplicate: boolean }).duplicate).toBe(true);

    const patched = await req(app, 'PATCH', '/api/audit-events/ev-1', { state: 'committed', summary: 'Committed' });
    expect(patched.status).toBe(200);
    expect((await req(app, 'PATCH', '/api/audit-events/ev-1', { state: 'cancelled' })).status).toBe(409);

    const filtered = await (await req(app, 'GET', '/api/audit-events?source=pr&audit=ev-1')).json() as { events: Array<{ state: string }> };
    expect(filtered.events).toHaveLength(1);
    expect(filtered.events[0]?.state).toBe('committed');
  });

  test('detector-quarantine routes persist TTL + restore and emit policy audit events', async () => {
    const { app } = buildApp();
    expect((await req(app, 'PATCH', '/api/detector-quarantine/api_error', { ttlDays: 99 })).status).toBe(400);
    expect((await req(app, 'PATCH', '/api/detector-quarantine/api_error', { ttlDays: 14 })).status).toBe(404);

    const seeded = await req(app, 'PATCH', '/api/detector-quarantine/api_error', {
      ttlDays: 14,
      fireRate: 0.75,
      fires: 150,
      checks: 200,
    });
    expect(seeded.status).toBe(200);
    const restored = await req(app, 'POST', '/api/detector-quarantine/api_error/restore', {});
    expect(restored.status).toBe(200);

    const list = await (await req(app, 'GET', '/api/detector-quarantine')).json() as { entries: Record<string, { ttlDays: number; restoredAtIso?: string }> };
    expect(list.entries.api_error?.ttlDays).toBe(14);
    expect(list.entries.api_error?.restoredAtIso).toBeTruthy();

    const audit = await (await req(app, 'GET', '/api/audit-events?source=policy')).json() as { events: unknown[] };
    expect(audit.events).toHaveLength(2);

    // Inherited Object.prototype keys must be rejected cleanly without corrupting JSON or logging NaN%.
    for (const key of ['toString', 'hasOwnProperty']) {
      expect((await req(app, 'PATCH', `/api/detector-quarantine/${key}`, { ttlDays: 14, fireRate: 0.5, fires: 5, checks: 10 })).status).toBe(400);
      expect((await req(app, 'POST', `/api/detector-quarantine/${key}/restore`, {})).status).toBe(400);
    }
    const afterProto = await (await req(app, 'GET', '/api/detector-quarantine')).json() as { entries: Record<string, unknown> };
    expect(Object.keys(afterProto.entries)).toEqual(['api_error']);
    expect((await (await req(app, 'GET', '/api/audit-events?source=policy')).json() as { events: unknown[] }).events).toHaveLength(2);
  });

  test('runtime-breakers routes gate resume behind preview and persist capOverridesUsd', async () => {
    const { app } = buildApp();
    expect((await req(app, 'PATCH', '/api/runtime-breakers/mode', { dryRun: false })).status).toBe(200);
    const inc = await req(app, 'POST', '/api/runtime-breakers/incidents', {
      id: 'inc-r1',
      targetId: 'sched-r1',
      targetName: 'Runner sk-1234567890abcdef',
      reason: 'hard_cap_usd',
      softWarning: true,
      dryRun: false,
      enforcedPause: true,
      spendUsd: 12,
      p90Usd: 6,
      hardCapUsd: 12,
      identicalErrorCount: 0,
      cpuPercent: 20,
      auditRef: 'audit-r1',
      trippedAtIso: '2026-12-30T00:00:00.000Z',
      timeline: [{
        id: 't1',
        timestampIso: '2026-12-30T00:00:00.000Z',
        label: 'Hit cap',
        detail: 'password=topsecret',
        severity: 'critical',
      }],
    });
    expect(inc.status).toBe(201);
    // Prototype-chain incident.id must be rejected with 400.
    expect((await req(app, 'POST', '/api/runtime-breakers/incidents', {
      id: 'toString',
      targetId: 'sched-r1',
      targetName: 'Bad',
      reason: 'hard_cap_usd',
      softWarning: false,
      dryRun: false,
      enforcedPause: true,
      spendUsd: 12,
      p90Usd: null,
      hardCapUsd: 10,
      identicalErrorCount: 0,
      cpuPercent: 20,
      auditRef: 'audit-bad',
      trippedAtIso: '2026-12-30T00:00:00.000Z',
      timeline: [],
    })).status).toBe(400);
    expect((await req(app, 'POST', '/api/runtime-breakers/targets/sched-r1/resume', { capBumpUsd: 5 })).status).toBe(409);
    // Prototype-chain incidentId must never bypass the preview gate.
    expect((await req(app, 'POST', '/api/runtime-breakers/targets/sched-r1/resume', { incidentId: 'toString' })).status).toBe(400);
    expect((await req(app, 'POST', '/api/runtime-breakers/targets/sched-r1/resume', { incidentId: 'hasOwnProperty' })).status).toBe(400);
    expect((await req(app, 'POST', '/api/runtime-breakers/incidents/inc-r1/preview', { capBumpUsd: 5 })).status).toBe(200);
    const resumed = await req(app, 'POST', '/api/runtime-breakers/targets/sched-r1/resume', { capBumpUsd: 5, incidentId: 'inc-r1' });
    expect(resumed.status).toBe(200);
    const body = await resumed.json() as { capOverridesUsd: Record<string, number>; incidents: Array<{ targetName: string }> };
    expect(body.capOverridesUsd['sched-r1']).toBe(5);
    expect(body.incidents[0]?.targetName).not.toContain('1234567890abcdef');

    // Race regression: an eager POST /api/audit-events landing BEFORE POST /api/runtime-breakers/incidents
    // must NOT suppress persisting the incident or parking pausedScheduleIds[targetId].
    const raceKey = 'breaker-incident:sched-race:hard_cap_usd:live';
    expect((await req(app, 'POST', '/api/audit-events', {
      idempotencyKey: raceKey,
      source: 'breaker',
      state: 'held',
      summary: 'Pre-inserted by client',
    })).status).toBe(201);
    const raceInc = await req(app, 'POST', '/api/runtime-breakers/incidents', {
      id: 'inc-race',
      idempotencyKey: raceKey,
      targetId: 'sched-race',
      targetName: 'Race Target',
      reason: 'hard_cap_usd',
      softWarning: false,
      dryRun: false,
      enforcedPause: true,
      spendUsd: 15,
      p90Usd: null,
      hardCapUsd: 10,
      identicalErrorCount: 0,
      cpuPercent: 20,
      auditRef: 'audit-race',
      trippedAtIso: '2026-12-30T00:01:00.000Z',
      timeline: [],
    });
    expect(raceInc.status).toBe(201);
    const raceBody = await raceInc.json() as {
      duplicate: boolean;
      incident: { id: string } | null;
      pausedScheduleIds: Record<string, { reason: string }>;
    };
    expect(raceBody.duplicate).toBe(false);
    expect(raceBody.incident?.id).toBe('inc-race');
    expect(raceBody.pausedScheduleIds['sched-race']?.reason).toBe('hard_cap_usd');

    // Rotate inc-race off the 50-item ring, then retry with raceKey -> duplicate: true, incident: null, no re-insert.
    for (let i = 0; i < 50; i += 1) {
      await req(app, 'POST', '/api/runtime-breakers/incidents', {
        id: `inc-rot-fill-${i}`,
        idempotencyKey: `rot-fill-${i}`,
        targetId: `sched-rot-fill-${i}`,
        targetName: `Fill ${i}`,
        reason: null,
        softWarning: false,
        dryRun: true,
        enforcedPause: false,
        spendUsd: 1,
        p90Usd: null,
        hardCapUsd: null,
        identicalErrorCount: 0,
        cpuPercent: 10,
        auditRef: `audit-rf-${i}`,
        trippedAtIso: '2026-12-30T00:02:00.000Z',
        timeline: [],
      });
    }
    const retryAfterRotate = await req(app, 'POST', '/api/runtime-breakers/incidents', {
      id: 'inc-race',
      idempotencyKey: raceKey,
      targetId: 'sched-race',
      targetName: 'Race Target',
      reason: 'hard_cap_usd',
      softWarning: false,
      dryRun: false,
      enforcedPause: true,
      spendUsd: 15,
      p90Usd: null,
      hardCapUsd: 10,
      identicalErrorCount: 0,
      cpuPercent: 20,
      auditRef: 'audit-race',
      trippedAtIso: '2026-12-30T00:01:00.000Z',
      timeline: [],
    });
    expect(retryAfterRotate.status).toBe(200);
    const retryBody = await retryAfterRotate.json() as {
      duplicate: boolean;
      incident: unknown;
      incidents: Array<{ id: string }>;
    };
    expect(retryBody.duplicate).toBe(true);
    expect(retryBody.incident).toBeNull();
    expect(retryBody.incidents.some((item) => item.id === 'inc-race')).toBe(false);
  });

  test('POST /api/schedules/pause-all defaults to dryRun=true and pauses atomically when dryRun=false', async () => {
    const { app, pauseAllEnabled, guardedEventsStore } = buildApp();
    const malformedRes = await app.request('http://localhost/api/schedules/pause-all', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...DASH },
      body: '{invalid-json',
    });
    expect(malformedRes.status).toBe(400);
    expect(pauseAllEnabled).not.toHaveBeenCalled();

    const dryRes = await req(app, 'POST', '/api/schedules/pause-all', {});
    expect(dryRes.status).toBe(200);
    expect(await dryRes.json()).toMatchObject({ ok: true, dryRun: true, wouldPauseIds: ['s1', 's2'], pausedIds: [] });
    expect(pauseAllEnabled).not.toHaveBeenCalled();

    const liveRes = await req(app, 'POST', '/api/schedules/pause-all', { dryRun: false });
    expect(liveRes.status).toBe(200);
    expect(await liveRes.json()).toMatchObject({ ok: true, dryRun: false, pausedIds: ['s1', 's2'] });
    expect(pauseAllEnabled).toHaveBeenCalledTimes(1);
    expect(guardedEventsStore.list({ source: 'breaker' })).toHaveLength(2);
  });

  test('POST /api/github/pr/close validates slugs, uses argv array with --comment=, promotes held events, and prevents double gh calls', async () => {
    const execGh = vi.fn<ExecGhFn>().mockResolvedValue({ stdout: '', stderr: '' });
    const { app, guardedEventsStore } = buildApp({ execGh });

    // Reject shell/path injection and leading-hyphen flags in owner/repo, and non-positive PR numbers.
    expect((await req(app, 'POST', '/api/github/pr/close', { owner: 'a;rm -rf /', repo: 'r', number: 1, idempotencyKey: 'bad-1' })).status).toBe(400);
    expect((await req(app, 'POST', '/api/github/pr/close', { owner: '..', repo: 'r', number: 1, idempotencyKey: 'bad-2' })).status).toBe(400);
    expect((await req(app, 'POST', '/api/github/pr/close', { owner: '-bad', repo: 'r', number: 1, idempotencyKey: 'bad-4' })).status).toBe(400);
    expect((await req(app, 'POST', '/api/github/pr/close', { owner: 'org', repo: '-repo', number: 1, idempotencyKey: 'bad-5' })).status).toBe(400);
    expect((await req(app, 'POST', '/api/github/pr/close', { owner: 'org', repo: 'repo', number: 0, idempotencyKey: 'bad-3' })).status).toBe(400);
    expect(execGh).not.toHaveBeenCalled();

    // Simulate UnifiedInboxView's 5s client hold persisting a `source: 'pr', state: 'held'` row first.
    await guardedEventsStore.append({
      idempotencyKey: 'pr-close:org/repo#42',
      source: 'pr',
      state: 'held',
      summary: 'Close repo #42',
    });

    const [first, concurrent] = await Promise.all([
      req(app, 'POST', '/api/github/pr/close', {
        owner: 'org',
        repo: 'repo',
        number: 42,
        idempotencyKey: 'pr-close:org/repo#42',
        reason: '-not-a-flag',
      }),
      req(app, 'POST', '/api/github/pr/close', {
        owner: 'org',
        repo: 'repo',
        number: 42,
        idempotencyKey: 'pr-close:org/repo#42',
      }),
    ]);

    expect(execGh).toHaveBeenCalledTimes(1);
    expect(execGh).toHaveBeenCalledWith(
      ['pr', 'close', '42', '--repo=org/repo', '--comment=-not-a-flag'],
      { timeout: 30_000 },
    );
    expect(first.status).toBe(200);
    expect((await first.json() as { ok: boolean; event: { state: string } }).event.state).toBe('committed');
    expect((await concurrent.json() as { duplicate: boolean }).duplicate).toBe(true);

    // Subsequent retry returns duplicate without calling gh again.
    const retry = await req(app, 'POST', '/api/github/pr/close', {
      owner: 'org',
      repo: 'repo',
      number: 42,
      idempotencyKey: 'pr-close:org/repo#42',
    });
    expect(await retry.json()).toMatchObject({ ok: true, duplicate: true });
    expect(execGh).toHaveBeenCalledTimes(1);
  });

  test('POST /api/github/pr/close records failed event and scrubs stderr on gh failure', async () => {
    const token = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'); // pragma: allowlist secret
    const execGh = vi.fn<ExecGhFn>().mockRejectedValue({ stderr: `HTTP 401 token=${token}` });
    const { app, guardedEventsStore } = buildApp({ execGh });

    const res = await req(app, 'POST', '/api/github/pr/close', {
      owner: 'org',
      repo: 'repo',
      number: 7,
      idempotencyKey: 'pr-close:fail-7',
    });
    expect(res.status).toBe(502);
    const body = await res.json() as { ok: boolean; error: string; event: { state: string } };
    expect(body.ok).toBe(false);
    expect(body.event.state).toBe('failed');
    expect(body.error).not.toContain(token);
    expect(guardedEventsStore.findByIdOrKey('pr-close:fail-7')?.state).toBe('failed');

    // Retrying a failed idempotency key does NOT re-invoke gh.
    await req(app, 'POST', '/api/github/pr/close', {
      owner: 'org',
      repo: 'repo',
      number: 7,
      idempotencyKey: 'pr-close:fail-7',
    });
    expect(execGh).toHaveBeenCalledTimes(1);
  });

  test('ScheduleService.pauseAllEnabled rolls back in-memory state when persist fails', async () => {
    const schedDir = join(dir, 'sched-rollback');
    mkdirSync(join(schedDir, '.kookr', 'playbooks'), { recursive: true });
    writeFileSync(join(schedDir, '.kookr', 'playbooks', 'daily.md'), '---\nname: Daily\nparameters: []\n---\nRun.\n');
    const store = new ScheduleStore(schedDir);
    const service = new ScheduleService({ store, validator: new ScheduleValidator() });
    const s1 = await service.createDefinition({
      name: 'S1',
      cron: '0 9 * * *',
      cwd: schedDir,
      enabled: true,
      playbook: { path: 'daily.md', parameters: {} },
    });
    const s2 = await service.createDefinition({
      name: 'S2',
      cron: '0 10 * * *',
      cwd: schedDir,
      enabled: true,
      playbook: { path: 'daily.md', parameters: {} },
    });

    vi.spyOn(store, 'persist').mockRejectedValueOnce(new Error('disk full'));
    await expect(service.pauseAllEnabled()).rejects.toThrow('disk full');
    expect(store.get(s1.id)?.enabled).toBe(true);
    expect(store.get(s2.id)?.enabled).toBe(true);
    expect(store.get(s1.id)?.operatorHold).toBeUndefined();
    expect(store.get(s2.id)?.operatorHold).toBeUndefined();
  });
});
