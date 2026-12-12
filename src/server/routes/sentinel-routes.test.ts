import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sentinelFacts } from '../../core/__fixtures__/sentinel-builders.js';
import { SentinelService } from '../sentinel/sentinel-service.js';
import { registerSentinelRoutes } from './sentinel-routes.js';

let dataDir: string;
let disabled: boolean;
let live: boolean;
let ticks: number;

let service: SentinelService;

function app(withService = true): Hono {
  service = new SentinelService({
    dataDir,
    isDisabled: () => disabled,
    findLead: (id) => (id === 'lead-1' ? { id, name: 'LFM3 lead', live } : undefined),
    facts: async () => {
      ticks += 1;
      return sentinelFacts();
    },
  });
  const a = new Hono();
  registerSentinelRoutes(a, withService ? { sentinelService: service } : {});
  return a;
}

const post = (a: Hono, body: unknown) =>
  a.request('/api/sentinels', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sentinel-routes-'));
  disabled = false;
  live = true;
  ticks = 0;
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe('sentinel routes', () => {
  it('POST starts a dry-run sentinel (201), GET lists and reads it, DELETE stops it', async () => {
    const a = app();
    const created = await post(a, { target: 'lead-1', forMs: 3 * 3_600_000, noTelegram: true });
    expect(created.status).toBe(201);
    const { sentinel } = (await created.json()) as { sentinel: { sentinelId: string; dryRun: boolean; liveDuties: string[] } };
    expect(sentinel).toMatchObject({ dryRun: true, liveDuties: [], leadTaskId: 'lead-1' });

    const list = (await (await a.request('/api/sentinels')).json()) as { sentinels: unknown[]; disabled: boolean };
    expect(list.sentinels).toHaveLength(1);
    expect(list.disabled).toBe(false);
    const one = await a.request(`/api/sentinels/${sentinel.sentinelId}`);
    expect(one.status).toBe(200);

    const del = await a.request(`/api/sentinels/${sentinel.sentinelId}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect(await del.json()).toMatchObject({ ok: true, sentinel: { status: 'stopped' } });
  });

  it('refuses a start with the right status and code: missing target 404, not live 409, covered 409, bad duration 400', async () => {
    const a = app();
    expect((await post(a, { target: 'ghost' })).status).toBe(404);
    live = false;
    const notLive = await post(a, { target: 'lead-1' });
    expect(notLive.status).toBe(409);
    expect(await notLive.json()).toMatchObject({ code: 'target_not_live' });
    live = true;
    expect((await post(a, { target: 'lead-1', forMs: 60_000 })).status).toBe(400);
    const first = await post(a, { target: 'lead-1' });
    const { sentinel } = (await first.json()) as { sentinel: { sentinelId: string } };
    const again = await post(a, { target: 'lead-1' });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ code: 'already_covered', sentinelId: sentinel.sentinelId });
  });

  it('rejects a malformed body (400)', async () => {
    const a = app();
    expect((await post(a, {})).status).toBe(400);
    expect((await post(a, { target: 'lead-1', forMs: '1h' })).status).toBe(400);
    expect((await post(a, { target: 'lead-1', noTelegram: 'yes' })).status).toBe(400);
    const notJson = await a.request('/api/sentinels', { method: 'POST', body: 'x' });
    expect(notJson.status).toBe(400);
  });

  it('404 for an unknown id on GET and DELETE; without a service GET is empty and POST is 503', async () => {
    const a = app();
    expect((await a.request('/api/sentinels/nope')).status).toBe(404);
    expect((await a.request('/api/sentinels/nope', { method: 'DELETE' })).status).toBe(404);
    const bare = app(false);
    expect(await (await bare.request('/api/sentinels')).json()).toEqual({ sentinels: [], disabled: false });
    expect((await post(bare, { target: 'lead-1' })).status).toBe(503);
  });

  it('KOOKR_SENTINEL_DISABLED: no start (503, code disabled), GET reports disabled, and no tick runs', async () => {
    const a = app();
    await post(a, { target: 'lead-1' });
    disabled = true;
    await service.tick();
    expect(ticks).toBe(0);
    const refused = await post(a, { target: 'lead-1' });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({ code: 'disabled' });
    expect(((await (await a.request('/api/sentinels')).json()) as { disabled: boolean }).disabled).toBe(true);
  });
});
