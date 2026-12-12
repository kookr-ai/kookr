import { Hono } from 'hono';
import { describe, expect, test } from 'vitest';
import { validateSettings, type KookrSettings } from '../../core/settings-store.js';
import { LUCY_SAYS_MUTE_PATH } from '../../shared/contracts/lucy-says.js';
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
});
