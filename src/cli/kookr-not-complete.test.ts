import { describe, expect, test, vi } from 'vitest';
import {
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USER_ERROR,
  parseNotCompleteArgs,
  runNotCompleteCli,
} from './kookr-not-complete.js';

describe('kookr-not-complete CLI', () => {
  test('parseNotCompleteArgs parses task ref, --for duration, --reason, and --json', () => {
    expect(parseNotCompleteArgs(['task-1234', '--for', '2h', '--reason=waiting on CI', '--json'])).toEqual({
      taskRef: 'task-1234',
      holdForMs: 2 * 60 * 60 * 1000,
      reason: 'waiting on CI',
      json: true,
      help: false,
    });
    expect(parseNotCompleteArgs(['task-1234', '--for', 'bad']).error).toMatch(/duration/);
    expect(parseNotCompleteArgs(['a', 'b']).error).toMatch(/exactly one/);
  });

  test('runNotCompleteCli posts to /api/tasks/:id/not-complete with auth headers and reports JSON', async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith('/api/tasks?view=compact')) {
        return new Response(JSON.stringify([{ id: 'abcd1234567890ef' }]), { status: 200 });
      }
      expect(target).toContain('/api/tasks/abcd1234567890ef/not-complete');
      expect((init?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
      expect((init?.headers as Record<string, string>)['X-Kookr-Supervisor-Token']).toBe('sup');
      expect((init?.headers as Record<string, string>)['X-Kookr-Actor']).toBe('cli-test');
      expect(JSON.parse(String(init?.body))).toEqual({ reason: 'hold please', holdForMs: 3600_000 });
      return new Response(JSON.stringify({
        ok: true,
        hold: { effectiveExpiresAt: '2026-12-29T22:00:00.000Z' },
        revertCount: 2,
      }), { status: 200 });
    });
    const out = { log: vi.fn() };
    const err = { error: vi.fn() };
    const code = await runNotCompleteCli(['abcd1234', '--for', '1h', '--reason', 'hold please', '--json'], {
      env: {
        KOOKR_API_BASE_URL: 'http://127.0.0.1:4801',
        KOOKR_API_TOKEN: 'tok',
        KOOKR_SUPERVISOR_TOKEN: 'sup',
        KOOKR_ACTOR: 'cli-test',
      },
      out,
      err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_OK);
    expect(JSON.parse(out.log.mock.calls[0]![0] as string)).toMatchObject({
      ok: true,
      code: 'HELD',
      details: { taskId: 'abcd1234567890ef', revertCount: 2 },
    });
  });

  test('maps 409 refusal to EXIT_REFUSED and missing task arg to EXIT_USER_ERROR', async () => {
    const out = { log: vi.fn() };
    const err = { error: vi.fn() };
    expect(await runNotCompleteCli([], { env: {}, out, err })).toBe(EXIT_USER_ERROR);

    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      code: 'task_not_active',
      error: 'only inProgress tasks can be marked not complete',
    }), { status: 409 }));
    const code = await runNotCompleteCli(['0123456789abcdef', '--json'], {
      env: { KOOKR_API_BASE_URL: 'http://127.0.0.1:4801' },
      out,
      err,
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(code).toBe(EXIT_REFUSED);
  });
});
