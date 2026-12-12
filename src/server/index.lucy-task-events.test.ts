/**
 * The server boot connects the task-event notifier and the briefing route (issue #4149): the lines in
 * `index.ts` that feed Lucy's "a task failed / went quiet" lines from the attention queue and from task
 * outcomes, the guards on them, and the closure in `routes.ts` that gives the briefing route its input.
 * Their own tests inject their dependencies, so none of them would notice a wire cut here.
 *
 * Boots the real server. Two things are replaced, both only to look inside: the notifier and the
 * launch controller are subclassed/wrapped to record what the server gave them and what it asked of
 * them, and the launch controller's model-dependent inputs (the spec writer and the project list) and
 * its launch step (the real launch service waits for an agent that is not there) are scripted. Lines are read from a real dashboard connection.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { LucyLaunchController, LucyLaunchControllerDeps } from './lucy-operator/launch-controller.js';
import type { LucySaysNotifierDeps, LucyTaskEvent } from './lucy-says.js';

const seen = vi.hoisted(() => ({
  notes: [] as unknown[],
  saysDeps: undefined as unknown,
  launch: undefined as unknown,
  cwd: '',
  /** What the launch controller's launch does: the test makes the task in the real store (the real launch service waits for an agent that is not there). */
  launchTask: undefined as unknown as (() => { task: { id: string } }),
}));

vi.mock('./lucy-says.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lucy-says.js')>();
  class RecordingNotifier extends actual.LucySaysNotifier {
    constructor(deps: LucySaysNotifierDeps) {
      super(deps);
      seen.saysDeps = deps;
    }
    override note(event: LucyTaskEvent): void {
      seen.notes.push(event);
      super.note(event);
    }
  }
  return { ...actual, LucySaysNotifier: RecordingNotifier };
});

vi.mock('./lucy-operator/launch-controller.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./lucy-operator/launch-controller.js')>();
  return {
    ...actual,
    createLucyLaunchController: (deps: LucyLaunchControllerDeps) => {
      const controller = actual.createLucyLaunchController({
        ...deps,
        getProjects: () => [{ name: 'proj', cwd: seen.cwd }],
        writeSpec: async () => JSON.stringify({ kind: 'investigation', project: 'proj', description: 'Find out why the build is slow.' }),
        checkRoom: () => null,
        launch: async () => seen.launchTask(),
      });
      seen.launch = controller;
      return controller;
    },
  };
});

import { FakeTerminalBackend } from '../adapters/fake-terminal-backend.js';
import { TASK_LAUNCH_INTENT_SCHEMA } from '../core/task-launch-intent.js';
import { startFakeTelegram } from '../integrations/telegram/fake-telegram-server.js';
import { createKookrServerInternal } from './index.js';
import type { KookrServerInternal } from './server-test-helpers.js';

type Message = Record<string, unknown>;

describe('server boot: Lucy\'s lines about tasks and the briefing route', () => {
  let tempDir: string;
  let backend: FakeTerminalBackend;
  let server: KookrServerInternal | null = null;
  let ws: WebSocket | null = null;
  let received: Message[];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-it-task-events-'));
    seen.notes = [];
    seen.saysDeps = undefined;
    seen.launch = undefined;
    seen.cwd = tempDir;
    received = [];
    // Nothing from the host's own configuration may switch a model on or off under the test.
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('KOOKR_') || /API_KEY/.test(key)) vi.stubEnv(key, '');
    }
    vi.stubEnv('KOOKR_TELEGRAM_BOT_TOKEN', '');
  });

  afterEach(async () => {
    ws?.close();
    ws = null;
    await server?.close();
    server = null;
    vi.unstubAllEnvs();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function boot(livenessIntervalMs = 600_000): Promise<string> {
    backend = new FakeTerminalBackend();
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
      livenessIntervalMs,
      terminalBackend: backend,
      claudeDir: join(tempDir, 'claude'),
      lucyOperatorConfig: { enabled: true, ok: true, warnings: [], launch: true, model: { apiKey: 'k', model: 'm', baseUrl: 'http://127.0.0.1:9', providers: [], reasoning: 'medium' } },
    });
    return `http://127.0.0.1:${(server.httpServer.address() as { port: number }).port}`;
  }

  /** An open owner dashboard: what it is sent lands in `received`. */
  async function connect(base: string): Promise<void> {
    ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    ws.on('message', (data) => {
      try { received.push(JSON.parse(String(data)) as Message); } catch { /* not JSON */ }
    });
    await new Promise<void>((resolve, reject) => { ws!.once('open', () => resolve()); ws!.once('error', reject); });
    await expect.poll(() => received.some((m) => m.type === 'operatorAsks')).toBe(true);
  }

  const lines = (): unknown[] => received.filter((m) => m.type === 'lucy_says').map((m) => m.text);
  const reports = (): Array<{ kind: string; text: string; taskId: string }> => received.flatMap((m) => (
    m.type === 'lucy_launch' && m.report ? [m.report as { kind: string; text: string; taskId: string }] : []));

  function runningTask(name: string, session: string): { id: string } {
    const task = server!.taskStore.createTask(name, tempDir);
    server!.taskStore.startTask(task.id);
    server!.taskStore.addSession(task.id, { tmuxSession: session, agentType: 'claude-code', cwd: tempDir, createdAt: new Date(Date.now() - 120_000) });
    return task;
  }
  const finding = (agentId: string, type: 'stale_agent' | 'hook_disconnected') => server!.queue.enqueue(agentId, {
    agentId, type, severity: 'warning', explanation: 'no output for a while', detectedAt: new Date(),
  });

  test('a finding on a task that has already ended is no news; the same finding on a running task is', { timeout: 30_000 }, async () => {
    const base = await boot();
    await connect(base);
    const ended = runningTask('Old build', 'kookr-ended');
    server!.taskStore.terminateTask(ended.id, { reason: 'unknown' } as never);
    const live = runningTask('Docs link audit', 'kookr-live');

    finding('kookr-ended', 'stale_agent');
    finding('kookr-live', 'stale_agent');

    await expect.poll(lines).toEqual(['Docs link audit has gone quiet.']);
    expect(seen.notes).toEqual([expect.objectContaining({ taskId: live.id, kind: 'stalled' })]);
  });

  test('a task that fails while the server runs is a line; one that failed before the start-up is not written about', { timeout: 30_000 }, async () => {
    // A task whose session died while the server was down: boot reconciliation ends it as failed.
    const recent = new Date(Date.now() - 60_000).toISOString();
    writeFileSync(join(tempDir, 'tasks.json'), JSON.stringify([{
      id: 'died-while-down', name: 'Nightly export', prompt: 'export', cwd: tempDir, status: 'inProgress', agentType: 'claude-code',
      sessions: [{ tmuxSession: 'kookr-died', agentType: 'claude-code', cwd: tempDir, createdAt: recent, lastStatus: 'running' }],
      createdAt: recent, updatedAt: recent,
    }]));
    const base = await boot(300);
    expect(server!.taskStore.getTask('died-while-down')?.status).toBe('terminated');
    // The replay went through the outcome hook, and the notifier was not told.
    expect(seen.notes).toEqual([]);
    await connect(base);

    // Later, a task's session dies under the running server: the liveness tick ends it, and that is news.
    const task = server!.taskStore.createTask('Billing migration', tempDir);
    server!.taskStore.startTask(task.id);
    await backend.createSession('kookr-dies', 'claude');
    server!.taskStore.addSession(task.id, { tmuxSession: 'kookr-dies', agentType: 'claude-code', cwd: tempDir, createdAt: new Date(Date.now() - 120_000) });
    await backend.killSession('kookr-dies');

    await expect.poll(lines, { timeout: 15_000 }).toEqual(['Billing migration failed.']);
    expect(seen.notes).toEqual([expect.objectContaining({ taskId: task.id, kind: 'failed' })]);
  });

  test('the notifier is given the real task store: a held event is still true only while the task is in the state it names', { timeout: 30_000 }, async () => {
    await boot();
    const deps = seen.saysDeps as LucySaysNotifierDeps;
    const failed = runningTask('Failed one', 'kookr-failed');
    server!.taskStore.terminateTask(failed.id, { reason: 'unknown' } as never);
    const running = runningTask('Running one', 'kookr-running');
    expect(deps.stillTrue?.({ taskId: failed.id, kind: 'failed' })).toBe(true);
    expect(deps.stillTrue?.({ taskId: running.id, kind: 'failed' })).toBe(false);
    expect(deps.stillTrue?.({ taskId: 'no-such-task', kind: 'failed' })).toBe(false);
    // A finding on a session is read from the attention queue.
    expect(deps.stillTrue?.({ taskId: running.id, kind: 'stalled' })).toBe(false);
    finding('kookr-running', 'stale_agent');
    expect(deps.stillTrue?.({ taskId: running.id, kind: 'stalled' })).toBe(true);
  });

  test('the notifier\'s describe says a quiet task waits for its open question, and says nothing for a quiet task with none', { timeout: 30_000 }, async () => {
    // A question from a task is taken only on a server with Telegram: the fake Bot API stands in for it.
    const fake = await startFakeTelegram();
    try {
      vi.stubEnv('KOOKR_TELEGRAM_BOT_TOKEN', 'test-token');
      vi.stubEnv('KOOKR_TELEGRAM_ALLOWED_USERS', '4242');
      vi.stubEnv('KOOKR_REMOTE_CHAT_PROJECTS', tempDir);
      vi.stubEnv('KOOKR_TELEGRAM_API_URL', fake.baseUrl);
      vi.stubEnv('KOOKR_REMOTE_CHAT_DISABLED', '');
      const base = await boot();
      const deps = seen.saysDeps as LucySaysNotifierDeps;
      const asking = runningTask('Fix login', 'kookr-asking');
      const silent = runningTask('Docs link audit', 'kookr-silent');
      expect(deps.describe?.({ taskId: asking.id, kind: 'stalled' } as LucyTaskEvent)).toBeUndefined();
      const created = await fetch(`${base}/api/asks`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ taskId: asking.id, question: 'Ship it?', options: ['Yes', 'No'] }),
      });
      expect(created.status).toBe(201);
      expect(deps.describe?.({ taskId: asking.id, kind: 'stalled' } as LucyTaskEvent)).toEqual({ waitingOn: 'question' });
      expect(deps.describe?.({ taskId: silent.id, kind: 'stalled' } as LucyTaskEvent)).toBeUndefined();
      // The question explains a quiet task, not a failed one.
      expect(deps.describe?.({ taskId: asking.id, kind: 'failed' } as LucyTaskEvent)).toBeUndefined();
      expect(deps.describe?.({ taskId: 'no-such-task', kind: 'stalled' } as LucyTaskEvent)).toBeUndefined();
    } finally {
      await server?.close();
      server = null;
      await fake.stop();
    }
  });

  describe('a task Lucy launched', () => {
    /** She proposes and the operator confirms, through the real controller; the task is made in the real store. */
    async function launchOne(): Promise<{ id: string; session: string }> {
      seen.launchTask = () => {
        const task = runningTask('Build investigation', 'kookr-mine');
        return { task: { id: task.id } };
      };
      const controller = seen.launch as LucyLaunchController;
      const proposed = await controller.propose({ conversationId: 'c1', operatorWords: ['investigate why the build is slow'] });
      if (!proposed.ok) throw new Error(`no proposal: ${JSON.stringify(proposed)}`);
      const outcome = await controller.confirm('c1', proposed.proposal.id, 'click');
      if (outcome.outcome !== 'launched') throw new Error(`not launched: ${JSON.stringify(outcome)}`);
      const task = server!.taskStore.getTask(outcome.taskId)!;
      return { id: task.id, session: task.sessions[0]!.tmuxSession };
    }

    test('going quiet or losing contact is reported in her conversation, not written as one of her own lines', { timeout: 30_000 }, async () => {
      const base = await boot();
      await connect(base);
      const mine = await launchOne();
      runningTask('Docs link audit', 'kookr-other');

      finding(mine.session, 'stale_agent');
      finding(mine.session, 'hook_disconnected');
      finding('kookr-other', 'hook_disconnected');

      await expect.poll(lines).toEqual(['Kookr lost contact with Docs link audit.']);
      expect(reports().map((r) => [r.taskId, r.kind])).toEqual([[mine.id, 'stalled'], [mine.id, 'lost_contact']]);
      expect(reports()[0]!.text).toMatch(/^The task I started.* has gone quiet\.$/);
    });

    test('a conflict on it is still a line of her own: the launch controller does not report that kind', { timeout: 30_000 }, async () => {
      const base = await boot();
      await connect(base);
      const mine = await launchOne();
      server!.queue.enqueue(mine.session, { agentId: mine.session, type: 'merge_conflict', severity: 'warning', explanation: 'conflict', detectedAt: new Date() });
      await expect.poll(lines).toEqual(['Build investigation has hit a merge conflict.']);
      expect(reports()).toEqual([]);
    });

    test('its failure is reported once, in her conversation, and not again as one of her own lines', { timeout: 30_000 }, async () => {
      const base = await boot(300);
      await connect(base);
      const mine = await launchOne();
      // Its session dies: the liveness tick ends the task as failed.
      await backend.createSession(mine.session, 'claude');
      await backend.killSession(mine.session);

      await expect.poll(() => reports().map((r) => r.kind), { timeout: 15_000 }).toEqual(['finished']);
      expect(reports()[0]!.text).toMatch(/failed\.$/);
      // The line writer was asked, and left it to the controller (its own line would have been written at once).
      expect(seen.notes).toEqual([expect.objectContaining({ taskId: mine.id, kind: 'failed' })]);
      expect(lines()).toEqual([]);
    });
  });
  describe('the briefing route', () => {
    const briefing = async (base: string, query = ''): Promise<{ text: string; chips: string[]; signature: string }> => {
      const res = await fetch(`${base}/api/lucy/briefing${query}`);
      expect(res.status).toBe(200);
      return res.json() as Promise<{ text: string; chips: string[]; signature: string }>;
    };

    test('is written from the server\'s own tasks, findings and questions', { timeout: 30_000 }, async () => {
      // A question from a task is taken only on a server with Telegram: the fake Bot API stands in for it.
      const fake = await startFakeTelegram();
      try {
        vi.stubEnv('KOOKR_TELEGRAM_BOT_TOKEN', 'test-token');
        vi.stubEnv('KOOKR_TELEGRAM_ALLOWED_USERS', '4242');
        vi.stubEnv('KOOKR_REMOTE_CHAT_PROJECTS', tempDir);
        vi.stubEnv('KOOKR_TELEGRAM_API_URL', fake.baseUrl);
        vi.stubEnv('KOOKR_REMOTE_CHAT_DISABLED', '');
        await questionAndFinding();
      } finally {
        await server?.close();
        server = null;
        await fake.stop();
      }
    });

    async function questionAndFinding(): Promise<void> {
      const base = await boot();
      expect((await briefing(base)).text).toBe('');
      const waiting = runningTask('Billing migration', 'kookr-waiting');
      server!.queue.enqueue('kookr-waiting', { agentId: 'kookr-waiting', type: 'needs_input', severity: 'warning', explanation: 'asked something', detectedAt: new Date() });
      const asking = runningTask('Fix login', 'kookr-asking');
      const created = await fetch(`${base}/api/asks`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ taskId: asking.id, question: 'Ship it?', options: ['Yes', 'No'] }),
      });
      expect(created.status).toBe(201);

      const text = (await briefing(base)).text;
      // The finding on one task, and the question another task asked: both reach the input.
      expect(text).toContain('Billing migration');
      expect(text).toContain('Fix login');
      expect(waiting.id).not.toBe(asking.id);
    }

    test('with a time away it starts with what the tasks did meanwhile; without one it does not', { timeout: 30_000 }, async () => {
      const base = await boot();
      const done = runningTask('Docs link audit', 'kookr-done');
      server!.taskStore.completeTask(done.id);
      const sinceMs = Date.now() - 30 * 60_000;

      const away = await briefing(base, `?since=${sinceMs}&awayMs=${30 * 60_000}`);
      expect(away.text).toContain('While you were away, 30 minutes: one task finished.');
      expect((await briefing(base)).text).not.toContain('While you were away');
    });
  });
});
