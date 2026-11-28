/**
 * Kookr's own question on a server without Telegram (issue #4309). The ask service is built on every
 * boot: a task's `kookr ask` is still refused (503, `not_configured`), but the interrupted-tasks
 * question reaches the dashboard and Lucy, and answering it there decides the batch, instead of the
 * batch resuming silently at its deadline. Boots the real server with no Telegram configured.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { FakeTerminalBackend } from '../adapters/fake-terminal-backend.js';
import { TASK_LAUNCH_INTENT_SCHEMA } from '../core/task-launch-intent.js';
import { createKookrServerInternal } from './index.js';
import type { InterruptedBatch } from './interrupted-tasks/interrupted-tasks-service.js';
import type { KookrServerInternal } from './server-test-helpers.js';

const ENV_KEYS = [
  'KOOKR_TELEGRAM_BOT_TOKEN', 'KOOKR_TELEGRAM_ALLOWED_USERS', 'KOOKR_REMOTE_CHAT_PROJECTS', 'KOOKR_TELEGRAM_API_URL',
  'KOOKR_REMOTE_CHAT_DISABLED', 'KOOKR_SUPERVISOR_TOKEN', 'KOOKR_INTERRUPTED_TASKS', 'KOOKR_INTERRUPTED_TASKS_TIMEOUT_MIN', 'KOOKR_AUTO_RELAUNCH',
] as const;

describe('server boot without Telegram: Kookr asks in the dashboard', () => {
  let tempDir: string;
  let server: KookrServerInternal | null = null;
  let ws: WebSocket | null = null;
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-it-asks-no-telegram-'));
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(async () => {
    ws?.close();
    ws = null;
    await server?.close();
    server = null;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("the interrupted-tasks question is listed for the dashboard and answered there; a task's ask still 503s", { timeout: 30_000 }, async () => {
    const crashedCwd = join(tempDir, 'project-crashed');
    mkdirSync(crashedCwd, { recursive: true });
    const recent = new Date(Date.now() - 60_000).toISOString();
    const tasksFile = join(tempDir, 'tasks.json');
    writeFileSync(tasksFile, JSON.stringify([
      {
        id: 'crashed-task',
        name: 'Crashed task',
        prompt: 'Refactor the auth module',
        cwd: crashedCwd,
        status: 'inProgress',
        agentType: 'claude-code',
        launchIntent: { schemaVersion: TASK_LAUNCH_INTENT_SCHEMA, agentType: 'claude-code' },
        sessions: [{ tmuxSession: 'kookr-dead-crashed', agentType: 'claude-code', cwd: crashedCwd, createdAt: recent, lastStatus: 'running' }],
        createdAt: recent,
        updatedAt: recent,
      },
    ]));

    server = await createKookrServerInternal({
      port: 0,
      host: '127.0.0.1',
      kookrDir: tempDir,
      tasksFile,
      hooksDir: join(tempDir, 'hooks'),
      settingsDir: join(tempDir, 'settings'),
      serverCwd: '/test/cwd',
      frontendDir: join(tempDir, 'frontend'),
      saveIntervalMs: 600_000,
      livenessIntervalMs: 600_000,
      terminalBackend: new FakeTerminalBackend(),
      claudeDir: join(tempDir, 'claude'),
    });
    const base = `http://127.0.0.1:${(server.httpServer.address() as { port: number }).port}`;
    const batches = async (): Promise<InterruptedBatch[]> =>
      ((await (await fetch(`${base}/api/interrupted-tasks`)).json()) as { batches: InterruptedBatch[] }).batches;

    // The batch raised its question even with no Telegram to carry it.
    await expect.poll(async () => (await batches()).find((b) => b.state === 'pending')?.askId, { timeout: 10_000 }).toEqual(expect.any(String));
    const batch = (await batches()).find((b) => b.state === 'pending')!;

    // A task's own question still needs Telegram.
    const asker = server.taskStore.createTask('Ship the release', crashedCwd);
    const taskAsk = await fetch(`${base}/api/asks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: asker.id, question: 'Ship it?', options: ['Yes', 'No'] }),
    });
    expect(taskAsk.status).toBe(503);
    expect(((await taskAsk.json()) as { code: string }).code).toBe('not_configured');

    // The dashboard lists Kookr's question, and answering it there decides the batch.
    const received: Array<Record<string, unknown>> = [];
    ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    ws.on('message', (data) => {
      try { received.push(JSON.parse(String(data)) as Record<string, unknown>); } catch { /* not JSON */ }
    });
    await new Promise<void>((resolve, reject) => { ws!.once('open', () => resolve()); ws!.once('error', reject); });
    const askLists = () => received.filter((m) => m.type === 'operatorAsks') as Array<{ asks: Array<{ id: string; system?: string; options: string[] }> }>;
    await expect.poll(() => askLists().length).toBeGreaterThanOrEqual(1);
    const card = askLists()[0]!.asks.find((a) => a.id === batch.askId);
    expect(card).toMatchObject({ system: 'interrupted-tasks' });

    ws.send(JSON.stringify({ type: 'answerAsk', askId: batch.askId, optionIndex: card!.options.indexOf('Leave stopped') }));
    // Decided first, then each outcome lands: wait for the last one.
    await expect.poll(async () => (await batches()).find((b) => b.id === batch.id)?.decision?.outcomes.length, { timeout: 10_000 }).toBe(1);
    const decided = (await batches()).find((b) => b.id === batch.id)!;
    expect(decided.decision).toMatchObject({ choice: 'leave', by: 'operator', outcomes: [{ taskId: 'crashed-task', outcome: 'left_stopped' }] });
  });
});
