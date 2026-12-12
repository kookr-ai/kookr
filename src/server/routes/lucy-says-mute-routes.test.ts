import { Hono } from 'hono';
import { describe, expect, test, vi } from 'vitest';
import { validateSettings, type KookrSettings } from '../../core/settings-store.js';
import { LUCY_SAYS_MUTE_PATH } from '../../shared/contracts/lucy-says.js';
import { createApiAuthMiddleware, type ApiAuthConfig } from '../auth.js';
import { registerLucySaysMuteRoutes } from './lucy-says-mute-routes.js';

function harness() {
  let settings: KookrSettings = validateSettings({});
  const app = new Hono();
  registerLucySaysMuteRoutes(app, {
    settings: {
      get: () => settings,
      // Slow, like a write to disk, so two requests at once would interleave without the queue.
      update: async (next) => { await new Promise((r) => setTimeout(r, 5)); settings = next; return []; },
    },
  });
  const post = (body: unknown) => app.request(LUCY_SAYS_MUTE_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { post, get: () => settings };
}

describe(`POST ${LUCY_SAYS_MUTE_PATH}`, () => {
  test('mutes one kind, then another, and unmutes one, answering the whole list', async () => {
    const h = harness();
    expect(await (await h.post({ kind: 'task_stalled', muted: true })).json()).toEqual({ mutedKinds: ['task_stalled'] });
    expect(await (await h.post({ kind: 'task_failed', muted: true })).json()).toEqual({ mutedKinds: ['task_stalled', 'task_failed'] });
    expect(await (await h.post({ kind: 'task_stalled', muted: false })).json()).toEqual({ mutedKinds: ['task_failed'] });
    expect(h.get().lucySaysMutedKinds).toEqual(['task_failed']);
    await h.post({ kind: 'task_failed', muted: false });
    expect('lucySaysMutedKinds' in h.get()).toBe(false);
  });

  test('two presses at once both land', async () => {
    const h = harness();
    await Promise.all([h.post({ kind: 'task_stalled', muted: true }), h.post({ kind: 'task_lost_contact', muted: true })]);
    expect([...h.get().lucySaysMutedKinds!].sort()).toEqual(['task_lost_contact', 'task_stalled']);
  });

  test.each([{ kind: 'several', muted: true }, { kind: 'nope', muted: true }, { kind: 'task_failed' }, { kind: 'task_failed', muted: 'yes' }, 'x'])('refuses %j with 400 and changes nothing', async (body) => {
    const h = harness();
    expect((await h.post(body)).status).toBe(400);
    expect('lucySaysMutedKinds' in h.get()).toBe(false);
  });

  test('a failed save answers 500 and leaves the next request able to go through', async () => {
    let fail = true;
    let settings: KookrSettings = validateSettings({});
    const app = new Hono();
    registerLucySaysMuteRoutes(app, {
      settings: { get: () => settings, update: async (next) => { if (fail) throw new Error('disk full'); settings = next; return []; } },
    });
    const post = () => app.request(LUCY_SAYS_MUTE_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind: 'task_failed', muted: true }) });
    expect((await post()).status).toBe(500);
    fail = false;
    expect(await (await post()).json()).toEqual({ mutedKinds: ['task_failed'] });
  });

  test('is denied to a read-only viewer and to a caller with no credential, and changes nothing for them', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config: ApiAuthConfig = {
      required: true,
      token: 'owner-secret',
      resolveViewer: (t) => (t === 'viewer-tok' ? { kind: 'valid', grantId: 'g1', scope: { kind: 'all' } } : { kind: 'not-found' }),
    };
    let settings: KookrSettings = validateSettings({});
    const app = new Hono();
    app.use('*', createApiAuthMiddleware(config));
    registerLucySaysMuteRoutes(app, { settings: { get: () => settings, update: async (next) => { settings = next; return []; } } });
    const as = (token?: string): Promise<Response> => app.request(`http://lan.example${LUCY_SAYS_MUTE_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ kind: 'task_failed', muted: true }),
    });
    expect((await as()).status).toBe(401);
    expect((await as('viewer-tok')).status).toBe(403);
    expect('lucySaysMutedKinds' in settings).toBe(false);
    expect((await as('owner-secret')).status).toBe(200);
    expect(settings.lucySaysMutedKinds).toEqual(['task_failed']);
  });
});
