import { describe, expect, it } from 'vitest';

import { SUPERVISOR_ACTOR_HEADER } from '../shared/contracts/supervisor-actions.js';
import { ANSWER_HELP_TEXT, parseAnswerArgs, runAnswerCli } from './kookr-answer.js';

function captureIo() {
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    logs,
    errors,
    out: { log: (m: unknown) => logs.push(String(m)) },
    err: { error: (m: unknown) => errors.push(String(m)) },
  };
}

interface FakeRequest { url: string; method: string; headers: Record<string, string>; body?: unknown }

function fakeFetch({
  agents = [{ agentId: 'kookr-w1', taskId: 't1', taskName: 'worker', taskStatus: 'inProgress' }] as Array<Record<string, unknown>>,
  answerStatus = 200,
  answerBody = { ok: true, agentId: 'kookr-w1', promptId: 'p1', option: { number: 2, label: 'Green' } } as unknown,
  answerThrows = false,
} = {}) {
  const requests: FakeRequest[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({
      url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body !== undefined ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.includes('/api/health')) return { ok: true } as Response;
    if (url.includes('/api/snapshot')) return { ok: true, json: async () => agents } as unknown as Response;
    if (url.includes('/answer')) {
      if (answerThrows) throw new Error('socket hang up');
      const text = JSON.stringify(answerBody);
      return { ok: answerStatus < 300, status: answerStatus, text: async () => text } as unknown as Response;
    }
    throw new Error(`unexpected url: ${url}`);
  }) as unknown as typeof fetch;
  return { impl, requests };
}

const ENV = { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' } as NodeJS.ProcessEnv;

async function run(argv: string[], fetchOpts: Parameters<typeof fakeFetch>[0] = {}) {
  const io = captureIo();
  const f = fakeFetch(fetchOpts);
  const code = await runAnswerCli(argv, { env: ENV, out: io.out, err: io.err, fetchImpl: f.impl });
  return { code, io, ...f };
}

describe('parseAnswerArgs', () => {
  it('reads the task, option, text, prompt and json in any order, including --flag=value', () => {
    expect(parseAnswerArgs(['t1', '--option', '2', '--prompt', 'abc', '--json'])).toMatchObject({ taskRef: 't1', option: 2, promptId: 'abc', json: true });
    expect(parseAnswerArgs(['--text=use staging', 't1'])).toMatchObject({ taskRef: 't1', text: 'use staging' });
    expect(parseAnswerArgs(['t1', '--option=3'])).toMatchObject({ option: 3 });
  });

  it.each([['--option', '0'], ['--option', 'x'], ['--option', '1.5'], ['--option', '-2']])('rejects %s %s', (flag, value) => {
    expect(parseAnswerArgs(['t1', flag, value]).error).toContain('--option');
  });

  it('rejects unknown options and extra positionals', () => {
    expect(parseAnswerArgs(['t1', '--bogus']).error).toContain('unknown option');
    expect(parseAnswerArgs(['t1', 't2']).error).toContain('unexpected extra argument');
  });
});

describe('runAnswerCli: arguments', () => {
  it('prints help', async () => {
    const r = await run(['--help']);
    expect(r.code).toBe(0);
    expect(r.io.logs.join('\n')).toBe(ANSWER_HELP_TEXT);
  });

  it.each([
    ['no task', ['--option', '1', '--prompt', 'p1']],
    ['neither option nor text', ['t1', '--prompt', 'p1']],
    ['both option and text', ['t1', '--option', '1', '--text', 'x', '--prompt', 'p1']],
    ['blank text', ['t1', '--text', '  ', '--prompt', 'p1']],
    ['no prompt id', ['t1', '--option', '1']],
  ])('is a user error with %s and contacts no server', async (_n, argv) => {
    const r = await run(argv);
    expect(r.code).toBe(2);
    expect(r.requests).toEqual([]);
  });
});

describe('runAnswerCli: delivery', () => {
  it('posts the option and prompt id to the task agent as the cli actor, and reports it', async () => {
    const r = await run(['t1', '--option', '2', '--prompt', 'p1']);
    expect(r.code).toBe(0);
    const post = r.requests.find((q) => q.url.endsWith('/api/agents/kookr-w1/answer'))!;
    expect(post.method).toBe('POST');
    expect(post.headers[SUPERVISOR_ACTOR_HEADER]).toBe('cli');
    expect(post.body).toEqual({ option: 2, promptId: 'p1' });
    expect(r.io.logs.join('\n')).toBe('Answered option 2 (Green) for task t1.');
  });

  it('posts free text without an option', async () => {
    const r = await run(['t1', '--text', 'use staging', '--prompt', 'p1'], { answerBody: { ok: true, promptId: 'p1', text: 'use staging' } });
    expect(r.code).toBe(0);
    expect(r.requests.find((q) => q.url.endsWith('/answer'))!.body).toEqual({ text: 'use staging', promptId: 'p1' });
    expect(r.io.logs.join('\n')).toBe('Answered with text for task t1.');
  });

  it('emits one JSON envelope with --json', async () => {
    const r = await run(['t1', '--option', '2', '--prompt', 'p1', '--json']);
    expect(JSON.parse(r.io.logs[0])).toMatchObject({ ok: true, code: 'OK', details: { taskId: 't1', agentId: 'kookr-w1', option: { number: 2, label: 'Green' } } });
  });

  it('a refusal (409) is a user error carrying the reason, not a server error', async () => {
    const r = await run(['t1', '--option', '1', '--prompt', 'p1', '--json'], { answerStatus: 409, answerBody: { error: 'tool approval', code: 'tool_approval' } });
    expect(r.code).toBe(2);
    expect(JSON.parse(r.io.logs[0])).toMatchObject({ ok: false, code: 'ANSWER_REFUSED', details: { status: 409, reason: 'tool_approval' } });
  });

  it('a 5xx is a server error', async () => {
    expect((await run(['t1', '--option', '1', '--prompt', 'p1'], { answerStatus: 502, answerBody: { error: 'keys failed', code: 'send_failed' } })).code).toBe(4);
  });

  it('a lost connection says the answer may have been sent', async () => {
    const r = await run(['t1', '--option', '1', '--prompt', 'p1'], { answerThrows: true });
    expect(r.code).toBe(4);
    expect(r.io.errors.join('\n')).toContain('may or may not have been sent');
  });

  it('sends nothing when no live agent matches', async () => {
    const r = await run(['nope', '--option', '1', '--prompt', 'p1']);
    expect(r.code).toBe(2);
    expect(r.requests.some((q) => q.url.includes('/answer'))).toBe(false);
  });

  it('sends nothing when a task has two live agents', async () => {
    const r = await run(['t1', '--option', '1', '--prompt', 'p1'], {
      agents: [
        { agentId: 'a1', taskId: 't1', taskStatus: 'inProgress' },
        { agentId: 'a2', taskId: 't1', taskStatus: 'inProgress' },
      ],
    });
    expect(r.code).toBe(5);
    expect(r.requests.some((q) => q.url.includes('/answer'))).toBe(false);
  });

  it('ignores a terminal agent of the task', async () => {
    const r = await run(['t1', '--option', '1', '--prompt', 'p1'], { agents: [{ agentId: 'a1', taskId: 't1', taskStatus: 'completed' }] });
    expect(r.code).toBe(2);
  });
});
