import { Hono } from 'hono';
import { describe, expect, test, vi } from 'vitest';
import type { OperatorBriefingInput } from '../../core/lucy-operator/operator-briefing.js';
import { LUCY_BRIEFING_PATH } from '../../shared/contracts/lucy-briefing.js';
import { createApiAuthMiddleware, type ApiAuthConfig } from '../auth.js';
import type { LucyOperatorService } from '../lucy-operator/service.js';
import { mergedPrsIn, operatorBriefingInput } from '../lucy-operator/briefing-source.js';
import { registerLucyBriefingRoutes, type LucyBriefingRouteDeps } from './lucy-briefing-routes.js';

const NOW = 2_000_000_000_000;
const service = {} as LucyOperatorService;
const waiting: OperatorBriefingInput = {
  tasks: [
    { id: 't1', name: 'Docs link audit', status: 'inProgress', attention: 'wants_review' },
    { id: 't2', name: 'Billing migration', status: 'inProgress' },
  ],
};

function appWith(deps: LucyBriefingRouteDeps): Hono {
  const app = new Hono();
  registerLucyBriefingRoutes(app, deps);
  return app;
}
const get = (app: Hono, headers: Record<string, string> = {}): Promise<Response> => app.request(`http://localhost${LUCY_BRIEFING_PATH}`, { headers });

describe('GET /api/lucy/briefing', () => {
  test('returns the briefing built from the current state, with no model call to make', async () => {
    const getInput = vi.fn(() => waiting);
    const res = await get(appWith({ lucyOperator: { service }, getInput, now: () => NOW }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({
      text: 'Docs link audit says it is finished and wants your review. One more is working.',
      chips: [],
      signature: expect.stringMatching(/^[0-9a-f]{16}$/),
      at: NOW,
    });
    expect(getInput).toHaveBeenCalledTimes(1);
  });

  test('reads the state again on every request', async () => {
    let input = waiting;
    const app = appWith({ lucyOperator: { service }, getInput: () => input, now: () => NOW });
    const first = await (await get(app)).json() as { signature: string };
    input = { tasks: [] };
    const second = await (await get(app)).json() as { text: string; signature: string };
    expect(second.text).toBe('');
    expect(second.signature).not.toBe(first.signature);
  });

  test('with nothing waiting it answers 200 with an empty text, no chips and a signature, so the panel writes nothing', async () => {
    const res = await get(appWith({ lucyOperator: { service }, getInput: () => ({ tasks: [{ id: 'w1', name: 'Billing migration', status: 'inProgress' }] }), now: () => NOW }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: '', chips: [], signature: expect.stringMatching(/^[0-9a-f]{16}$/), at: NOW });
  });

  test('names the task that waits on a question and the time it has left, never the question', async () => {
    const input: OperatorBriefingInput = {
      tasks: [{ id: 't1', name: 'Test Inkling 2 Mini Unsloth Context Throughput', status: 'inProgress' }],
      asks: [{ id: 'a1', taskId: 't1', question: 'Run rm -rf /srv now?', options: ['Yes', 'No'], allowText: false, state: 'pending', createdAt: NOW - 60_000, expiresAt: NOW + 117 * 60_000, taskEnded: false }],
    };
    const body = await (await get(appWith({ lucyOperator: { service }, getInput: () => input, now: () => NOW }))).json() as { text: string; chips: string[] };
    expect(body.text).toBe('Test Inkling 2 Mini is stopped on a question, 117 minutes left. Nothing else is running.');
    expect(body.chips).toEqual(['Walk me through the question']);
    expect(body.text).not.toContain('rm -rf');
  });

  test('a return (since and awayMs) hands the window to the input and starts with what happened meanwhile', async () => {
    const getInput = vi.fn((window?: { sinceMs: number; awayMs: number }) => ({
      tasks: [{ id: 't9', name: 'Docs link audit', status: 'completed' as const, endedAt: NOW - 3_600_000, costUsd: 2 }],
      ...(window ? { away: { ...window, mergedPrs: ['kookr-ai/kookr#1', 'kookr-ai/kookr#2'] } } : {}),
    }));
    const app = appWith({ lucyOperator: { service }, getInput, now: () => NOW });
    const body = await (await app.request(`http://localhost${LUCY_BRIEFING_PATH}?since=${NOW - 8 * 3_600_000}&awayMs=${8 * 3_600_000}`)).json() as { text: string };
    expect(getInput).toHaveBeenCalledWith({ sinceMs: NOW - 8 * 3_600_000, awayMs: 8 * 3_600_000 });
    expect(body.text).toBe('While you were away, about 8 hours: one task finished, two pull requests merged. The tasks that ended cost $2.00.');
    // Without the query nothing is asked of the window, and nothing is written about it.
    const plain = await (await get(app)).json() as { text: string };
    expect(getInput).toHaveBeenLastCalledWith(undefined);
    expect(plain.text).toBe('');
  });

  test.each([
    ['not numbers', 'since=a&awayMs=b'],
    ['only one of them', 'awayMs=3600000'],
    ['a start in the future', `since=${NOW + 1000}&awayMs=3600000`],
    ['no time away', `since=${NOW - 1000}&awayMs=0`],
    ['empty values', 'since=&awayMs=3600000'],
  ])('a query with %s is ignored', async (_label, query) => {
    const getInput = vi.fn(() => waiting);
    await appWith({ lucyOperator: { service }, getInput, now: () => NOW }).request(`http://localhost${LUCY_BRIEFING_PATH}?${query}`);
    expect(getInput).toHaveBeenCalledWith(undefined);
  });

  test('a time away longer than a week is read as a week', async () => {
    const getInput = vi.fn(() => waiting);
    await appWith({ lucyOperator: { service }, getInput, now: () => NOW }).request(`http://localhost${LUCY_BRIEFING_PATH}?since=${NOW - 90 * 86_400_000}&awayMs=${90 * 86_400_000}`);
    expect(getInput).toHaveBeenCalledWith({ sinceMs: NOW - 7 * 86_400_000, awayMs: 7 * 86_400_000 });
  });

  test('with Lucy\'s conversation off it answers 404 and reads nothing', async () => {
    const getInput = vi.fn(() => waiting);
    const res = await get(appWith({ getInput }));
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'lucy_operator_disabled' });
    expect(getInput).not.toHaveBeenCalled();
  });

  test('switched on but unusable: 503 with the reason, like the turn route', async () => {
    const res = await get(appWith({ lucyOperator: { unavailableReason: 'Lucy\'s conversation needs an OpenRouter key.' }, getInput: () => waiting }));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'lucy_operator_unavailable', message: 'Lucy\'s conversation needs an OpenRouter key.' });
  });

  test('is denied to a read-only viewer and to a caller with no credential, like the other Lucy routes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config: ApiAuthConfig = {
      required: true,
      token: 'owner-secret',
      resolveViewer: (t) => (t === 'viewer-tok' ? { kind: 'valid', grantId: 'g1', scope: { kind: 'all' } } : { kind: 'not-found' }),
    };
    const getInput = vi.fn(() => waiting);
    const app = new Hono();
    app.use('*', createApiAuthMiddleware(config));
    registerLucyBriefingRoutes(app, { lucyOperator: { service }, getInput });
    const as = (token?: string): Promise<Response> =>
      app.request(`http://lan.example${LUCY_BRIEFING_PATH}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    expect((await as()).status).toBe(401);
    expect((await as('viewer-tok')).status).toBe(403);
    expect(getInput).not.toHaveBeenCalled();
    expect((await as('owner-secret')).status).toBe(200);
  });
});

describe('mergedPrsIn', () => {
  const ref = (number: number, repo = 'kookr') => ({ owner: 'kookr-ai', repo, number });
  test('lists each pull request merged in the window once, however many tasks cite it', () => {
    expect(mergedPrsIn([
      { ref: ref(1), mergedAt: new Date(NOW - 1000) },
      { ref: ref(1), mergedAt: new Date(NOW - 1000) },
      { ref: { owner: 'Kookr-AI', repo: 'KOOKR', number: 1 }, mergedAt: new Date(NOW - 1000) },
      { ref: ref(2), mergedAt: new Date(NOW - 99_000_000) },
      { ref: ref(3) },
      { ref: ref(4), mergedAt: new Date(NOW + 5000) },
      { ref: ref(5, 'other'), mergedAt: new Date(NOW - 5000) },
      { ref: ref(6), mergedAt: new Date(NOW - 3_600_000) },
    ], NOW - 3_600_000, NOW)).toEqual(['kookr-ai/kookr#1', 'kookr-ai/kookr#6', 'kookr-ai/other#5']);
  });
});

describe('operatorBriefingInput', () => {
  test('maps the task list, the findings and the review signal onto what the briefing reads', () => {
    const input = operatorBriefingInput(
      [
        { id: 't1', name: 'Fix login', status: 'inProgress', updatedAt: NOW, sessions: [{ tmuxSession: 's1' }] },
        { id: 't2', name: 'Docs link audit', status: 'inProgress', updatedAt: NOW, sessions: [{ tmuxSession: 's2' }], pendingSignal: { kind: 'completion_ready' } },
        { id: 't3', status: 'completed', updatedAt: NOW, finishedAt: new Date(NOW - 5_000), sessions: [] },
        { id: 't4', name: 'Worker', status: 'inProgress', updatedAt: NOW, sessions: [{ tmuxSession: 's4' }], prompt: 'secret prompt', cwd: '/srv/app' },
      ],
      [{ agentId: 's1', anomaly: { type: 'permission_blocked', explanation: 'Agent is blocked on permission for tool: Bash' } }],
      [],
    );
    expect(input).toEqual({
      tasks: [
        { id: 't1', name: 'Fix login', status: 'inProgress', attention: 'permission_blocked' },
        { id: 't2', name: 'Docs link audit', status: 'inProgress', attention: 'wants_review' },
        { id: 't3', status: 'completed', endedAt: NOW - 5_000 },
        { id: 't4', name: 'Worker', status: 'inProgress' },
      ],
      asks: [],
    });
  });

  test('carries what each task cost, when its chain ended, and the time away, and nothing of its prompt', () => {
    const input = operatorBriefingInput(
      [{ id: 't5', name: 'Nightly chain', status: 'completed', updatedAt: NOW, finishedAt: new Date(NOW - 5_000), tokenUsage: { costUsd: 3.25 }, chain: { ended: { at: new Date(NOW - 4_000).toISOString() } }, sessions: [], prompt: 'secret prompt' }],
      [],
      [],
      { sinceMs: NOW - 3_600_000, awayMs: 3_600_000, mergedPrs: ['kookr-ai/kookr#2'] },
    );
    expect(input).toEqual({
      away: { sinceMs: NOW - 3_600_000, awayMs: 3_600_000, mergedPrs: ['kookr-ai/kookr#2'] },
      tasks: [{ id: 't5', name: 'Nightly chain', status: 'completed', endedAt: NOW - 5_000, costUsd: 3.25, chainEndedAt: NOW - 4_000 }],
      asks: [],
    });
  });
});
