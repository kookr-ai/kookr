/**
 * The server boot wiring of interrupted tasks (issues #4215, #4293). Each piece is unit-tested on
 * its own; this boots the real server and checks the lines in `index.ts` and `routes.ts` that
 * connect them:
 *  - startup recovery's `parked` tasks are parked in a batch, which raises Kookr's own question;
 *  - that question reaches Telegram as "Kookr asks", with no "Open task" button (there is no task);
 *  - the dashboard's question list marks it as Kookr's own (`system`), which the card labels "Kookr asks";
 *  - answering the question on Telegram decides the batch (the ask-answer listener);
 *  - a decision relaunches through the task lifecycle's Reopen (`bindReopen` in `routes.ts`).
 *  - the service's `liveDuplicateOf` finds a live twin of a parked task, and its `onDecided`
 *    records the decision on the task's receipt and in the disposition ledger (issue #4308).
 * Hermetic: the fake Telegram server stands in for the Bot API and the terminal backend is a fake.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { FakeTerminalBackend } from '../adapters/fake-terminal-backend.js';
import { readDispositionEntries } from '../core/disposition-ledger.js';
import { TASK_LAUNCH_INTENT_SCHEMA } from '../core/task-launch-intent.js';
import type { TelegramUpdate } from '../integrations/telegram/api-client.js';
import { startFakeTelegram, type FakeTelegramServer } from '../integrations/telegram/fake-telegram-server.js';
import { createKookrServerInternal } from './index.js';
import type { InterruptedBatch } from './interrupted-tasks/interrupted-tasks-service.js';
import type { KookrServerInternal } from './server-test-helpers.js';

const USER = 4242;
const DASHBOARD = 'https://kookr.example.com';

const ENV_KEYS = [
  'KOOKR_TELEGRAM_BOT_TOKEN', 'KOOKR_TELEGRAM_ALLOWED_USERS', 'KOOKR_REMOTE_CHAT_PROJECTS',
  'KOOKR_TELEGRAM_API_URL', 'KOOKR_REMOTE_CHAT_DISABLED', 'KOOKR_REMOTE_CHAT_DASHBOARD_URL',
  'KOOKR_SUPERVISOR_TOKEN', 'KOOKR_INTERRUPTED_TASKS', 'KOOKR_INTERRUPTED_TASKS_TIMEOUT_MIN', 'KOOKR_AUTO_RELAUNCH',
] as const;

type Button = { text: string; callback_data?: string; url?: string };
type Sent = { chat_id: number; text: string; reply_markup?: { inline_keyboard?: Button[][] } };

describe('server boot: interrupted-tasks wiring', () => {
  let tempDir: string;
  let fake: FakeTelegramServer;
  let server: KookrServerInternal | null = null;
  let ws: WebSocket | null = null;
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-it-interrupted-'));
    fake = await startFakeTelegram();
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.KOOKR_TELEGRAM_BOT_TOKEN = 'test-token';
    process.env.KOOKR_TELEGRAM_ALLOWED_USERS = String(USER);
    process.env.KOOKR_REMOTE_CHAT_PROJECTS = tempDir;
    process.env.KOOKR_TELEGRAM_API_URL = fake.baseUrl;
    // With a dashboard URL a task's question carries an "Open task" button; Kookr's own must not.
    process.env.KOOKR_REMOTE_CHAT_DASHBOARD_URL = DASHBOARD;
  });

  afterEach(async () => {
    ws?.close();
    ws = null;
    await server?.close();
    server = null;
    await fake.stop();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('a task a restart interrupted is parked, asked about as Kookr, and the answer decides it; a decision relaunches through Reopen', { timeout: 30_000 }, async () => {
    // A task whose agent was running when the previous process died: its session is gone at boot,
    // its cwd still exists, so crash recovery would relaunch it, and parks it for the operator instead.
    const crashedCwd = join(tempDir, 'project-crashed');
    const stoppedCwd = join(tempDir, 'project-stopped');
    mkdirSync(crashedCwd, { recursive: true });
    mkdirSync(stoppedCwd, { recursive: true });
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
        // Crash recovery relaunches (and so parks) only a task that persisted how it was launched.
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

    // Startup `parked` → `park`: the boot's crash recovery left the task stopped, in a pending batch.
    await expect.poll(async () => (await batches()).find((b) => b.state === 'pending')?.source, { timeout: 10_000 }).toBe('restart');
    const restartBatch = (await batches()).find((b) => b.state === 'pending')!;
    expect(restartBatch.tasks.map((t) => t.taskId)).toEqual(['crashed-task']);
    expect(restartBatch.askId).toEqual(expect.any(String));
    expect(server.taskStore.getTask('crashed-task')!.status).toBe('terminated');

    // Telegram: "Kookr asks", and no "Open task" button, since no task is asking.
    const kookrMessages = () => (fake.outbound.sendMessage as Sent[]).filter((m) => m.text.includes('interrupted task'));
    await expect.poll(() => kookrMessages().length, { timeout: 10_000 }).toBe(1);
    const question = kookrMessages()[0]!;
    expect(question.text.startsWith('❓ Kookr asks:')).toBe(true);
    const buttons = (question.reply_markup?.inline_keyboard ?? []).flat();
    expect(buttons.map((b) => b.text)).toContain('Leave stopped');
    expect(buttons.some((b) => b.url !== undefined)).toBe(false);

    // Control: a task's own question does carry "Open task" with this configuration, so the
    // absence above is the system-ask rule, not a missing dashboard URL.
    const asker = server.taskStore.createTask('Ship the release', stoppedCwd);
    const taskAsk = await fetch(`${base}/api/asks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: asker.id, question: 'Ship it?', options: ['Yes', 'No'] }),
    });
    expect(taskAsk.status).toBe(201);
    await expect.poll(() => (fake.outbound.sendMessage as Sent[]).some((m) => m.text.includes('Ship it?'))).toBe(true);
    const taskQuestion = (fake.outbound.sendMessage as Sent[]).find((m) => m.text.includes('Ship it?'))!;
    expect(taskQuestion.text.startsWith(`❓ Task ${asker.id} asks:`)).toBe(true);
    expect((taskQuestion.reply_markup?.inline_keyboard ?? []).flat())
      .toContainEqual({ text: 'Open task', url: `${DASHBOARD}/?task=${asker.id}` });

    // The dashboard's question list marks it as Kookr's own, which the card labels "Kookr asks".
    const received: Array<Record<string, unknown>> = [];
    ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    ws.on('message', (data) => {
      try { received.push(JSON.parse(String(data)) as Record<string, unknown>); } catch { /* not JSON */ }
    });
    await new Promise<void>((resolve, reject) => { ws!.once('open', () => resolve()); ws!.once('error', reject); });
    const askLists = () => received.filter((m) => m.type === 'operatorAsks') as Array<{ asks: Array<Record<string, unknown>> }>;
    await expect.poll(() => askLists().length).toBeGreaterThanOrEqual(1);
    expect(askLists()[0]!.asks.find((a) => a.id === restartBatch.askId)).toMatchObject({ system: 'interrupted-tasks' });
    expect(askLists()[0]!.asks.find((a) => a.question === 'Ship it?')?.system).toBeUndefined();

    // Ask-answer listener: tapping "Leave stopped" on Telegram decides the batch.
    const messageIndex = (fake.outbound.sendMessage as Sent[]).indexOf(question);
    fake.queueUpdates([{
      update_id: 1,
      callback_query: {
        id: 'cb-1',
        from: { id: USER },
        data: buttons.find((b) => b.text === 'Leave stopped')!.callback_data,
        // The fake numbers sent messages from 100 upward, in order.
        message: { message_id: 100 + messageIndex, chat: { id: USER, type: 'private' } },
      },
    } as unknown as TelegramUpdate]);
    await expect.poll(async () => (await batches()).find((b) => b.id === restartBatch.id)?.state, { timeout: 10_000 }).toBe('decided');
    // The batch is persisted `decided` before its outcomes are applied; on a loaded host the first read can land
    // in between, so wait for the outcome too rather than asserting on the first `decided` snapshot.
    await expect.poll(async () => (await batches()).find((b) => b.id === restartBatch.id)?.decision?.outcomes?.length ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);
    const decided = (await batches()).find((b) => b.id === restartBatch.id)!;
    expect(decided.decision).toMatchObject({ choice: 'leave', outcomes: [{ taskId: 'crashed-task', outcome: 'left_stopped' }] });
    expect(server.taskStore.getTask('crashed-task')!.status).toBe('terminated');

    // `bindReopen`: a decision relaunches through the task lifecycle's Reopen, which the routes bind.
    const stopped = server.taskStore.createTask('Write the migration guide', stoppedCwd);
    server.taskStore.startTask(stopped.id);
    server.taskStore.terminateTask(stopped.id);
    const asked = await fetch(`${base}/api/interrupted-tasks/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskIds: [stopped.id] }),
    });
    expect(asked.status).toBe(200);
    const { batch: operatorBatch } = (await asked.json()) as { batch: InterruptedBatch };
    expect(operatorBatch.tasks).toMatchObject([{ taskId: stopped.id, mode: 'fresh' }]);
    const decide = await fetch(`${base}/api/interrupted-tasks/${operatorBatch.id}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ choice: 'resume_all' }),
    });
    expect(decide.status).toBe(200);
    const { batch: relaunched } = (await decide.json()) as { batch: InterruptedBatch };
    expect(relaunched.decision?.outcomes).toMatchObject([{ taskId: stopped.id, outcome: 'restarted' }]);
    expect(server.taskStore.getTask(stopped.id)!.status).not.toBe('terminated');
    // Resuming an interrupted task asks no new work of it, so the delivered-
    // completion sweep keeps counting its merged PR (recordNewWork: false).
    expect(server.taskStore.getTask(stopped.id)!.newWorkRequestedAt).toBeUndefined();
  });
  test('a parked task with a live twin is skipped by the decision, and the decision is recorded as superseded', { timeout: 30_000 }, async () => {
    const crashedCwd = join(tempDir, 'project-crashed');
    mkdirSync(crashedCwd, { recursive: true });
    const recent = new Date(Date.now() - 60_000).toISOString();
    const launchIntent = { schemaVersion: TASK_LAUNCH_INTENT_SCHEMA, agentType: 'claude-code' };
    const tasksFile = join(tempDir, 'tasks.json');
    writeFileSync(tasksFile, JSON.stringify([
      {
        id: 'crashed-task',
        name: 'Crashed task',
        prompt: 'Refactor the auth module',
        cwd: crashedCwd,
        status: 'inProgress',
        agentType: 'claude-code',
        launchIntent,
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
    await expect.poll(async () => (await batches()).find((b) => b.state === 'pending')?.source, { timeout: 10_000 }).toBe('restart');
    const restartBatch = (await batches()).find((b) => b.state === 'pending')!;
    expect(server.taskStore.getTask('crashed-task')!.terminalReceipt?.workDisposition).toBe('unknown');

    // A twin with the same prompt started while the batch waited (a schedule tick, say).
    const twin = server.taskStore.createTask({ prompt: 'Refactor the auth module', cwd: crashedCwd, agentType: 'claude-code', launchIntent });
    // `resume_all`: `resume` could leave the task stopped before the duplicate check (fresh mode, canResume).
    const decide = await fetch(`${base}/api/interrupted-tasks/${restartBatch.id}/decide`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ choice: 'resume_all' }),
    });
    expect(decide.status).toBe(200);
    const { batch: decided } = (await decide.json()) as { batch: InterruptedBatch };
    // `liveDuplicateOf`: the twin is found, so the parked task is not relaunched alongside it.
    expect(decided.decision?.outcomes).toEqual([{
      taskId: 'crashed-task', outcome: 'skipped', detail: `a task with the same prompt is already running or queued (${twin.id})`,
    }]);
    expect(server.taskStore.getTask('crashed-task')!.status).toBe('terminated');

    // `onDecided`: the decision is recorded on the receipt and in the server's disposition ledger.
    await expect.poll(() => server!.taskStore.getTask('crashed-task')!.terminalReceipt?.workDisposition, { timeout: 10_000 }).toBe('superseded');
    await expect.poll(async () => (await readDispositionEntries(join(tempDir, 'disposition.jsonl')))
      .filter((e) => e.taskId === 'crashed-task' && e.source === 'interrupted-tasks')
      .map((e) => e.disposition), { timeout: 10_000 }).toEqual(['obsolete']);
  });
});
