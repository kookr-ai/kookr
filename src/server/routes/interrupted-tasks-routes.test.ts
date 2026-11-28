/**
 * `POST /api/interrupted-tasks/ask` (issue #4215): what the route hands the service when the
 * operator asks about already-stopped tasks. The service is a stub on purpose: the real one fills
 * a missing `parkedAs` from the task store when it parks, which would hide a route that forgot to
 * record it (issue #4293).
 */
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { Task } from '../../core/tasks.js';
import { SUPERVISOR_TOKEN_ENV } from '../supervisor-auth.js';
import type { InterruptedBatch, InterruptedTaskEntry } from '../interrupted-tasks/interrupted-tasks-service.js';
import { registerInterruptedTasksRoutes } from './interrupted-tasks-routes.js';

function stoppedTask(id: string, status: Task['status'], sessions: number): Task {
  return {
    id,
    name: `task ${id}`,
    prompt: 'do the thing',
    cwd: '/nonexistent/kookr-interrupted-routes-test',
    status,
    sessions: Array.from({ length: sessions }, (_, i) => ({
      tmuxSession: `kookr-${id}-${i}`,
      agentType: 'claude-code',
      cwd: '/nonexistent/kookr-interrupted-routes-test',
      createdAt: new Date('2026-11-01T00:00:00.000Z'),
      lastStatus: 'completed',
    })),
    createdAt: new Date('2026-11-01T00:00:00.000Z'),
    updatedAt: new Date('2026-11-01T00:00:00.000Z'),
  } as unknown as Task;
}

describe('POST /api/interrupted-tasks/ask', () => {
  const savedToken = process.env[SUPERVISOR_TOKEN_ENV];
  beforeEach(() => { delete process.env[SUPERVISOR_TOKEN_ENV]; });
  afterEach(() => {
    if (savedToken === undefined) delete process.env[SUPERVISOR_TOKEN_ENV];
    else process.env[SUPERVISOR_TOKEN_ENV] = savedToken;
  });

  test('records each parked task as it was when asked about, the baseline a later decision compares against', async () => {
    const tasks = new Map([
      ['t-terminated', stoppedTask('t-terminated', 'terminated', 2)],
      ['t-completed', stoppedTask('t-completed', 'completed', 1)],
      ['t-running', stoppedTask('t-running', 'inProgress', 1)],
    ]);
    const parkCalls: Array<{ entries: InterruptedTaskEntry[]; source: string }> = [];
    const app = new Hono();
    registerInterruptedTasksRoutes(app, {
      taskStore: { getTask: (id: string) => tasks.get(id) },
      service: {
        list: () => [],
        decide: async () => undefined,
        park: async (entries, source) => {
          parkCalls.push({ entries, source });
          return { id: 'b1', source, tasks: entries } as unknown as InterruptedBatch;
        },
      },
    });

    const res = await app.request('/api/interrupted-tasks/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskIds: ['t-terminated', 't-completed', 't-running', 'missing'] }),
    });

    expect(res.status).toBe(200);
    expect(parkCalls).toHaveLength(1);
    expect(parkCalls[0]!.source).toBe('operator');
    expect(parkCalls[0]!.entries.map((e) => [e.taskId, e.parkedAs])).toEqual([
      ['t-terminated', { status: 'terminated', sessions: 2 }],
      ['t-completed', { status: 'completed', sessions: 1 }],
    ]);
    const body = (await res.json()) as { refused: Array<{ taskId: string }> };
    expect(body.refused.map((r) => r.taskId).sort()).toEqual(['missing', 't-running']);
  });
});
