/**
 * The monthly wisdom review wired into a real server boot (issue #4316, M4).
 * Temp directories only: the reports directory and a synthetic store, never
 * ~/.kookr/wisdom or the operator's reports. No Telegram is configured, so
 * nothing is sent anywhere. The server reads the store through this checkout's
 * bin/wisdom, whose committed core pin refuses the synthetic store: that is the
 * "store error" the start reports at the end.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';

import { FakeTerminalBackend } from '../adapters/fake-terminal-backend.js';
import { PROVERB_CONTROLS } from '../core/wisdom-review/controls.js';
import type { WisdomReviewRecord } from '../core/wisdom-review/record.js';
import { createKookrServerInternal } from './index.js';
import type { KookrServerInternal } from './server-test-helpers.js';

const ENV_KEYS = [
  'KOOKR_TELEGRAM_BOT_TOKEN', 'KOOKR_TELEGRAM_ALLOWED_USERS', 'KOOKR_REMOTE_CHAT_PROJECTS', 'KOOKR_TELEGRAM_API_URL',
  'KOOKR_REMOTE_CHAT_DISABLED', 'KOOKR_SUPERVISOR_TOKEN', 'KOOKR_WISDOM_REVIEW', 'KOOKR_WISDOM_REPORTS_DIR', 'KOOKR_WISDOM_DIR',
] as const;

describe('server boot: the wisdom review', () => {
  let tempDir: string;
  let server: KookrServerInternal | null = null;
  let ws: WebSocket | null = null;
  const savedEnv = new Map<string, string | undefined>();

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-it-wisdom-review-'));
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

  test('pushes the blind review to the dashboard, records a rating over the socket, and reports a refused store', { timeout: 60_000 }, async () => {
    const reports = join(tempDir, 'reports');
    const store = join(tempDir, 'store');
    mkdirSync(join(store, 'techniques'), { recursive: true });
    process.env.KOOKR_WISDOM_REVIEW = '1';
    process.env.KOOKR_WISDOM_REPORTS_DIR = reports;
    process.env.KOOKR_WISDOM_DIR = store;

    // Last month's review, still open on the dashboard (no Telegram here).
    const now = new Date();
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString().slice(0, 7);
    const record: WisdomReviewRecord = {
      schema: 1, month: lastMonth, createdAt: new Date(now.getTime() - 86_400_000).toISOString(), state: 'open', finishToken: 'f'.repeat(16),
      deliveredAt: new Date(now.getTime() - 86_400_000).toISOString(), deadline: new Date(now.getTime() + 5 * 86_400_000).toISOString(),
      telegram: { status: 'unavailable', error: 'the Telegram bot is not running' },
      items: [
        { token: 'a'.repeat(16), origin: { type: 'entry', id: 'w-synthetic', layer: 'techniques', status: 'active' }, claim: 'Synthetic claim', applies_when: 'x', fails_when: 'y' },
        { token: 'c'.repeat(16), origin: { type: 'control', index: 0 }, ...PROVERB_CONTROLS[0]! },
      ],
    };
    mkdirSync(join(reports, 'reviews'), { recursive: true });
    writeFileSync(join(reports, 'reviews', `${lastMonth}.json`), JSON.stringify(record));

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

    const status = await (await fetch(`${base}/api/wisdom-review`)).json() as Record<string, unknown>;
    expect(status).toMatchObject({ reportsDir: reports, review: { month: lastMonth, state: 'open', rated: 0, total: 2 } });
    expect(JSON.stringify(status)).not.toContain('Synthetic claim');

    const received: Array<Record<string, unknown>> = [];
    ws = new WebSocket(`${base.replace('http', 'ws')}/ws`);
    ws.on('message', (data) => {
      try { received.push(JSON.parse(String(data)) as Record<string, unknown>); } catch { /* not JSON */ }
    });
    await new Promise<void>((resolve, reject) => { ws!.once('open', () => resolve()); ws!.once('error', reject); });
    const views = () => received.filter((m) => m.type === 'wisdomReview') as Array<{ review: { items: Array<Record<string, unknown>> } | null }>;
    await expect.poll(() => views().length).toBeGreaterThanOrEqual(1);
    const first = views()[0]!.review!;
    expect(first.items.map((i) => i.claim)).toEqual(['Synthetic claim', PROVERB_CONTROLS[0]!.claim]);
    expect(JSON.stringify(first)).not.toMatch(/w-synthetic|origin|control|technique/);

    ws.send(JSON.stringify({ type: 'wisdomReviewRate', item: 'a'.repeat(16), rating: 'helpful' }));
    await expect.poll(() => received.some((m) => m.type === 'wisdomReviewResult' && m.ok === true)).toBe(true);
    const onDisk = JSON.parse(readFileSync(join(reports, 'reviews', `${lastMonth}.json`), 'utf8')) as WisdomReviewRecord;
    expect(onDisk.items[0]!.rating).toMatchObject({ value: 'helpful', via: 'dashboard' });

    // While last month's review is open, this month's does not start.
    const blocked = await (await fetch(`${base}/api/wisdom-review/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    expect(blocked).toMatchObject({ status: 'review_open', month: lastMonth });

    ws.send(JSON.stringify({ type: 'wisdomReviewSubmit', comment: 'fine' }));
    await expect.poll(() => (JSON.parse(readFileSync(join(reports, 'reviews', `${lastMonth}.json`), 'utf8')) as WisdomReviewRecord).state).toBe('submitted');

    // This month: the committed pin refuses the synthetic store, which is an error, not "nothing to review".
    const refused = await (await fetch(`${base}/api/wisdom-review/start`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json();
    expect(refused).toMatchObject({ status: 'store_error', error: expect.stringMatching(/^wisdom exited 1: .*core/i) });
    expect(JSON.parse(readFileSync(join(reports, 'review-start.json'), 'utf8'))).toMatchObject({ status: 'store_error' });
  });
});
