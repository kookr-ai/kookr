import { describe, test, expect, vi } from 'vitest';
import { Hono } from 'hono';
import type { AgentRouteDeps } from './shared.js';
import { registerAgentRoutes } from './agent-routes.js';

function mkApp(deps: Partial<AgentRouteDeps>): Hono {
  const app = new Hono();
  registerAgentRoutes(app, deps as unknown as AgentRouteDeps);
  return app;
}

describe('GET /api/sessions/:sessionId/effective-hook-settings', () => {
  function mkAdapterReturning(effective: unknown) {
    return {
      agentType: 'claude-code' as const,
      launch: vi.fn(),
      sendInput: vi.fn(),
      sendKeystroke: vi.fn(),
      stop: vi.fn(),
      captureDisplay: vi.fn(),
      onEvent: vi.fn(),
      onRefreshNeeded: vi.fn(),
      injectHookEvent: vi.fn(),
      getEffectiveHookSettings: vi.fn(() => effective as ReturnType<typeof vi.fn>['_type']),
    };
  }

  test('returns 200 with adapter payload for a known session id', async () => {
    const payload = {
      content: { hooks: { SessionStart: [{ matcher: '*', hooks: [{ type: 'command', command: 'x' }] }] } },
      agentType: 'claude-code',
      settingsPath: '/home/u/.kookr/settings/kookr-abc.json',
    };
    const adapter = mkAdapterReturning(payload);
    const res = await mkApp({ adapter: adapter as never }).request(
      '/api/sessions/kookr-abc/effective-hook-settings',
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(payload);
    expect(adapter.getEffectiveHookSettings).toHaveBeenCalledWith('kookr-abc');
  });

  test('returns 404 for an unknown session id', async () => {
    const adapter = mkAdapterReturning(undefined);
    const res = await mkApp({ adapter: adapter as never }).request(
      '/api/sessions/kookr-nope/effective-hook-settings',
    );
    expect(res.status).toBe(404);
  });

  test.each([
    { label: 'space (decoded)', id: 'has%20space' },
    { label: 'encoded traversal', id: '..%2F..%2Fetc%2Fpasswd' },
    { label: 'null byte', id: 'good%00' },
    { label: 'tilde', id: '~root' },
  ])('rejects invalid session id without calling the adapter: $label', async ({ id }) => {
    const adapter = mkAdapterReturning(undefined);
    const res = await mkApp({ adapter: adapter as never }).request(
      `/api/sessions/${id}/effective-hook-settings`,
    );
    // 400 when the regex rejects the decoded id; 404 when the URL router
    // normalizes/strips the path before the handler matches. Either is a
    // safe outcome — the adapter must never be consulted.
    expect([400, 404]).toContain(res.status);
    expect(adapter.getEffectiveHookSettings).not.toHaveBeenCalled();
  });

  test('returns 400 for session ids that exceed the length cap', async () => {
    const adapter = mkAdapterReturning(undefined);
    const long = 'a'.repeat(129);
    const res = await mkApp({ adapter: adapter as never }).request(
      `/api/sessions/${long}/effective-hook-settings`,
    );
    expect(res.status).toBe(400);
    expect(adapter.getEffectiveHookSettings).not.toHaveBeenCalled();
  });
});

describe('POST /api/agents/:id/message (issue #1526 Phase B actor attribution)', () => {
  function mkMessageDeps(): { deps: Partial<AgentRouteDeps>; interactionLog: { append: ReturnType<typeof vi.fn> } } {
    const interactionLog = { append: vi.fn().mockResolvedValue(undefined) };
    const monitor = {
      getSnapshot: vi.fn(() => [{ agentId: 'agent-1', events: [], anomaly: null }]),
      isAwaitingChoice: vi.fn(() => false),
    };
    const adapter = { sendInput: vi.fn().mockResolvedValue(undefined) };
    const deps: Partial<AgentRouteDeps> = {
      monitor: monitor as never,
      adapter: adapter as never,
      interactionLog: interactionLog as never,
      broadcastToAll: vi.fn(),
      serverCwd: '/repo',
    };
    return { deps, interactionLog };
  }

  test('a supplied X-Kookr-Actor header flows into the logged user_input event', async () => {
    const { deps, interactionLog } = mkMessageDeps();
    const res = await mkApp(deps).request('/api/agents/agent-1/message', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-kookr-actor': 'lucy-supervisor' },
      body: JSON.stringify({ input: 'keep going' }),
    });

    expect(res.status).toBe(200);
    expect(interactionLog.append).toHaveBeenCalledWith(expect.objectContaining({
      type: 'user_input',
      agentId: 'agent-1',
      content: 'keep going',
      actor: 'lucy-supervisor',
    }));
  });

  test('an omitted header records the actor as unattributed', async () => {
    const { deps, interactionLog } = mkMessageDeps();
    const res = await mkApp(deps).request('/api/agents/agent-1/message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'keep going' }),
    });

    expect(res.status).toBe(200);
    expect(interactionLog.append).toHaveBeenCalledWith(expect.objectContaining({
      actor: 'unattributed',
    }));
  });
});

describe('POST /api/agents/:id/message — choice-dialog guard (issue #3513)', () => {
  function mkGuardedDeps(awaitingChoice: boolean) {
    const adapter = { sendInput: vi.fn().mockResolvedValue(undefined) };
    const monitor = {
      getSnapshot: vi.fn(() => [{ agentId: 'agent-1', events: [], anomaly: null }]),
      isAwaitingChoice: vi.fn(() => awaitingChoice),
    };
    const deps: Partial<AgentRouteDeps> = {
      monitor: monitor as never,
      adapter: adapter as never,
      interactionLog: { append: vi.fn().mockResolvedValue(undefined) } as never,
      broadcastToAll: vi.fn(),
      serverCwd: '/repo',
    };
    return { deps, adapter, monitor };
  }

  test('answers 409 awaiting_choice instead of pressing Enter on a choice dialog', async () => {
    const { deps, adapter, monitor } = mkGuardedDeps(true);
    const res = await mkApp(deps).request('/api/agents/agent-1/message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'please continue' }),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'awaiting_choice' });
    expect(monitor.isAwaitingChoice).toHaveBeenCalledWith('agent-1');
    expect(adapter.sendInput).not.toHaveBeenCalled();
  });

  test('delivers normally when the agent is not on a choice dialog', async () => {
    const { deps, adapter } = mkGuardedDeps(false);
    const res = await mkApp(deps).request('/api/agents/agent-1/message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: 'next slice' }),
    });

    expect(res.status).toBe(200);
    expect(adapter.sendInput).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/agents/:id/message — non-object JSON bodies (#4358)', () => {
  test.each([['null', 'null'], ['an array', '[]'], ['malformed JSON', '{"a":']])('%s answers 400, not 500', async (_name, raw) => {
    const res = await mkApp({ broadcastToAll: vi.fn(), serverCwd: '/repo' }).request('/api/agents/agent-1/message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: raw,
    });
    expect(res.status).toBe(400);
  });
});

describe('answering a worker menu: GET /api/agents/:id/prompt and POST /api/agents/:id/answer (RFC P3a)', () => {
  const QUESTION = {
    questions: [{ question: 'Which color?', multiSelect: false, options: [{ label: 'Red' }, { label: 'Green' }] }],
  };
  const PANE = ['  Which color?', '  ❯ 1. Red', '    2. Green', '    3. Type something else'].join('\n');

  function mkAnswerDeps(opts: { event?: unknown; known?: boolean; pane?: string } = {}) {
    const event = 'event' in opts
      ? opts.event
      : { type: 'permission_request', sessionId: 'agent-1', toolName: 'AskUserQuestion', toolInput: QUESTION };
    const adapter = {
      captureDisplay: vi.fn(async () => opts.pane ?? PANE),
      sendKeystroke: vi.fn().mockResolvedValue(undefined),
      sendInput: vi.fn().mockResolvedValue(undefined),
    };
    const monitor = {
      getSnapshot: vi.fn(() => (opts.known === false ? [] : [{ agentId: 'agent-1', events: [], anomaly: null }])),
      getLiveChoiceEvent: vi.fn(() => event),
      markInputReceived: vi.fn(() => true),
    };
    const interactionLog = { append: vi.fn().mockResolvedValue(undefined) };
    const broadcastToAll = vi.fn();
    const deps: Partial<AgentRouteDeps> = {
      monitor: monitor as never,
      adapter: adapter as never,
      interactionLog: interactionLog as never,
      broadcastToAll,
      serverCwd: '/repo',
    };
    return { deps, adapter, interactionLog, broadcastToAll };
  }

  const post = (app: Hono, body: unknown, headers: Record<string, string> = {}) =>
    app.request('/api/agents/agent-1/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  test('GET returns the live question with a prompt id', async () => {
    const res = await mkApp(mkAnswerDeps().deps).request('/api/agents/agent-1/prompt');
    expect(res.status).toBe(200);
    const body = await res.json() as { prompt: { promptId: string; question: string; options: Array<{ label: string }> } };
    expect(body.prompt.question).toBe('Which color?');
    expect(body.prompt.options.map((o) => o.label)).toEqual(['Red', 'Green']);
    expect(body.prompt.promptId).toMatch(/^[0-9a-f]{12}$/);
  });

  test('GET is 409 for a tool-approval prompt and 404 for an unknown agent', async () => {
    const approval = mkAnswerDeps({ event: { type: 'permission_request', sessionId: 'agent-1', toolName: 'Bash', toolInput: {} } });
    const res = await mkApp(approval.deps).request('/api/agents/agent-1/prompt');
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'tool_approval' });
    const missing = await mkApp(mkAnswerDeps({ known: false }).deps).request('/api/agents/agent-1/prompt');
    expect(missing.status).toBe(404);
  });

  test('POST presses the option key, logs the actor, and broadcasts a snapshot', async () => {
    const d = mkAnswerDeps();
    const app = mkApp(d.deps);
    const { prompt } = await (await app.request('/api/agents/agent-1/prompt')).json() as { prompt: { promptId: string } };
    const res = await post(app, { option: 2, promptId: prompt.promptId }, { 'x-kookr-actor': 'cli' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, agentId: 'agent-1', option: { number: 2, label: 'Green' } });
    expect(d.adapter.sendKeystroke).toHaveBeenCalledWith('agent-1', '2');
    expect(d.adapter.sendInput).not.toHaveBeenCalled();
    expect(d.interactionLog.append).toHaveBeenCalledWith(expect.objectContaining({ actor: 'cli', content: '[answer: option 2 Green]' }));
    expect(d.broadcastToAll).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a stale prompt id', { option: 1, promptId: 'deadbeef0000' }, 409, 'stale_prompt'],
    ['an option out of range', { option: 9 }, 400, 'invalid_option'],
    ['neither option nor text', {}, 400, 'invalid_option'],
  ])('POST refuses %s and presses nothing', async (_n, body, status, code) => {
    const d = mkAnswerDeps();
    const res = await post(mkApp(d.deps), body);
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject({ code });
    expect(d.adapter.sendKeystroke).not.toHaveBeenCalled();
  });

  test('POST refuses a screen it does not recognise', async () => {
    const d = mkAnswerDeps({ pane: 'Thinking…' });
    const res = await post(mkApp(d.deps), { option: 1 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'screen_not_recognised' });
    expect(d.adapter.sendKeystroke).not.toHaveBeenCalled();
  });

  test('POST validates field types and the agent', async () => {
    expect((await post(mkApp(mkAnswerDeps().deps), { option: '2' })).status).toBe(400);
    expect((await post(mkApp(mkAnswerDeps().deps), { text: 5 })).status).toBe(400);
    expect((await post(mkApp(mkAnswerDeps({ known: false }).deps), { option: 1 })).status).toBe(404);
  });
});
