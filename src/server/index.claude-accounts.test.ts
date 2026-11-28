/**
 * The server boot wiring of the named Claude account registry (issue #4309). `index.ts` hands the
 * registry loader to the task routes (through `launchServiceDeps.loadClaudeAccounts`) and to the
 * dashboard socket (`wsConnectionDeps.loadClaudeAccounts`); without either line, every "Move this
 * task to…" to a named account is refused as `invalid_claude_account`. This boots the real server
 * on a registry of its own (`KOOKR_CLAUDE_ACCOUNTS_FILE`, the seam that lets a test wire the loader
 * under Vitest without reading the operator's real registry) and moves a stopped task both ways.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import { FakeTerminalBackend } from '../adapters/fake-terminal-backend.js';
import { CLAUDE_ACCOUNTS_FILE_ENV, saveClaudeAccounts } from '../core/claude-accounts.js';
import { createKookrServerInternal } from './index.js';
import type { KookrServerInternal } from './server-test-helpers.js';

const ENV_KEYS = [CLAUDE_ACCOUNTS_FILE_ENV, 'KOOKR_TELEGRAM_BOT_TOKEN', 'KOOKR_SUPERVISOR_TOKEN'] as const;

describe('server boot: Claude account registry wiring', () => {
  let tempDir: string;
  let server: KookrServerInternal | null = null;
  let ws: WebSocket | null = null;
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-it-claude-accounts-'));
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    const registryFile = join(tempDir, 'claude-accounts.json');
    saveClaudeAccounts({ version: 1, accounts: { work: { token: `sk-ant-oat01-${'x'.repeat(40)}` } } }, registryFile);
    process.env[CLAUDE_ACCOUNTS_FILE_ENV] = registryFile;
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

  test('the HTTP route and the dashboard socket both know a named account from the registry', { timeout: 30_000 }, async () => {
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
      livenessIntervalMs: 600_000,
      terminalBackend: new FakeTerminalBackend(),
      claudeDir: join(tempDir, 'claude'),
    });
    const base = `http://127.0.0.1:${(server.httpServer.address() as { port: number }).port}`;
    // Not running, so a move only records the new account for the next launch (no relaunch).
    const viaHttp = server.taskStore.createTask({ prompt: 'Write the guide', cwd: tempDir, agentType: 'claude-code' });
    const viaWs = server.taskStore.createTask({ prompt: 'Fix the build', cwd: tempDir, agentType: 'claude-code' });

    // HTTP: `launchServiceDeps.loadClaudeAccounts`, read by the task routes.
    const move = (taskId: string, account: string) => fetch(`${base}/api/tasks/${taskId}/claude-account`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account }),
    });
    const unknown = await move(viaHttp.id, 'nope');
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { code: string }).code).toBe('invalid_claude_account');
    const moved = await move(viaHttp.id, 'work');
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({ ok: true, outcome: 'pinned', to: 'work' });
    expect(server.taskStore.getTask(viaHttp.id)?.metadata?.claudeAccount).toBe('work');

    // Dashboard socket: `wsConnectionDeps.loadClaudeAccounts`.
    const received: Array<Record<string, unknown>> = [];
    ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    ws.on('message', (data) => {
      try { received.push(JSON.parse(String(data)) as Record<string, unknown>); } catch { /* not JSON */ }
    });
    await new Promise<void>((resolve, reject) => { ws!.once('open', () => resolve()); ws!.once('error', reject); });
    const result = (requestId: string) => received.find((m) => m.type === 'claudeAccountSwitchResult' && m.requestId === requestId);
    ws.send(JSON.stringify({ type: 'switchClaudeAccount', requestId: 'r-work', taskId: viaWs.id, account: 'work' }));
    await expect.poll(() => result('r-work'), { timeout: 10_000 }).toBeDefined();
    expect(result('r-work')).toMatchObject({ ok: true, outcome: 'pinned', to: 'work' });
    expect(server.taskStore.getTask(viaWs.id)?.metadata?.claudeAccount).toBe('work');
  });
});
