import { describe, expect, it } from 'vitest';

import type { TranscriptMessage } from '../shared/contracts/transcript.js';
import {
  capKeepingTail,
  deriveRunState,
  extractLastMessageView,
  parsePeekArgs,
  PEEK_HELP_TEXT,
  runPeekCli,
} from './kookr-peek.js';
import { matchTaskRef } from './task-ref-match.js';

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

interface FakeRequest {
  url: string;
  method: string;
}

/**
 * A fetch double serving `/api/health` (port probe), `/api/snapshot`
 * (`agents`), and `/api/tasks/:id/transcript` (`transcript` or `transcriptStatus`).
 */
function fakeFetch({
  port = 4800,
  healthyPorts,
  agents = [] as unknown[],
  snapshotStatus = 200,
  transcript = { taskId: 't1', source: 'stored', messages: [] as TranscriptMessage[] } as unknown,
  transcriptStatus = 200,
  prompt,
}: {
  prompt?: unknown;
  port?: number;
  healthyPorts?: number[];
  agents?: unknown;
  snapshotStatus?: number;
  transcript?: unknown;
  transcriptStatus?: number;
} = {}) {
  const requests: FakeRequest[] = [];
  const up = healthyPorts ?? [port];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, method: init?.method ?? 'GET' });
    const portMatch = url.match(/127\.0\.0\.1:(\d+)/);
    const reqPort = portMatch ? Number(portMatch[1]) : NaN;
    if (url.includes('/api/health')) {
      if (up.includes(reqPort)) return { ok: true } as Response;
      throw new Error('ECONNREFUSED');
    }
    if (url.includes('/api/snapshot')) {
      return {
        ok: snapshotStatus >= 200 && snapshotStatus < 300,
        status: snapshotStatus,
        json: async () => agents,
      } as unknown as Response;
    }
    if (url.includes('/prompt')) {
      return { ok: prompt !== undefined, status: prompt === undefined ? 409 : 200, json: async () => ({ prompt }) } as unknown as Response;
    }
    if (url.includes('/transcript')) {
      return {
        ok: transcriptStatus >= 200 && transcriptStatus < 300,
        status: transcriptStatus,
        json: async () => transcript,
      } as unknown as Response;
    }
    throw new Error(`unexpected url: ${url}`);
  }) as unknown as typeof fetch;
  return { impl, requests };
}

const BASE_ENV = { KOOKR_API_BASE_URL: 'http://127.0.0.1:4800' } as NodeJS.ProcessEnv;

describe('parsePeekArgs', () => {
  it('reads taskRef, --json, --max-chars, --session in any order', () => {
    expect(parsePeekArgs(['t1', '--json'])).toMatchObject({ taskRef: 't1', json: true });
    expect(parsePeekArgs(['--max-chars', '500', 't1'])).toMatchObject({ taskRef: 't1', maxChars: 500 });
    expect(parsePeekArgs(['t1', '--session', 'kookr-abc'])).toMatchObject({ taskRef: 't1', session: 'kookr-abc' });
    expect(parsePeekArgs(['--help'])).toMatchObject({ help: true });
  });

  it('rejects a non-positive --max-chars', () => {
    expect(parsePeekArgs(['t1', '--max-chars', '0']).error).toContain('--max-chars');
    expect(parsePeekArgs(['t1', '--max-chars', 'x']).error).toContain('--max-chars');
  });

  it('accepts --flag=value forms', () => {
    expect(parsePeekArgs(['t1', '--max-chars=500'])).toMatchObject({ taskRef: 't1', maxChars: 500 });
    expect(parsePeekArgs(['t1', '--session=kookr-abc'])).toMatchObject({ taskRef: 't1', session: 'kookr-abc' });
    // Only the first `=` splits, so a value containing `=` is preserved.
    expect(parsePeekArgs(['t1', '--session=a=b'])).toMatchObject({ taskRef: 't1', session: 'a=b' });
  });

  it('rejects malformed --flag=value forms', () => {
    expect(parsePeekArgs(['t1', '--max-chars=0']).error).toContain('--max-chars');
    expect(parsePeekArgs(['t1', '--max-chars=x']).error).toContain('--max-chars');
    expect(parsePeekArgs(['t1', '--session=']).error).toContain('--session');
    expect(parsePeekArgs(['t1', '--json=x']).error).toContain('Unknown option');
  });

  it('flags unknown options and extra positionals', () => {
    expect(parsePeekArgs(['--bogus']).error).toContain('Unknown option');
    expect(parsePeekArgs(['t1', 't2']).error).toContain('exactly one');
  });

  it('requires a taskRef', () => {
    expect(parsePeekArgs([]).error).toContain('taskId|name');
  });
});

describe('deriveRunState', () => {
  it('reports a completed turn as awaiting-operator, NOT a stall (the false-idle bug)', () => {
    const v = deriveRunState({ turnState: 'completed_turn', classification: 'healthy-idle' });
    expect(v.state).toBe('awaiting-operator');
    expect(v.headline).toMatch(/AWAITING OPERATOR/);
  });

  it('reports needs_input/ask_user_question as an asked question', () => {
    const v = deriveRunState({ anomalyType: 'needs_input', anomalySubType: 'ask_user_question' });
    expect(v.state).toBe('awaiting-operator');
    expect(v.headline).toMatch(/asked a question/);
  });

  it('reports a running turn as working', () => {
    expect(deriveRunState({ turnState: 'running', classification: 'healthy-working' }).state).toBe('working');
    const waiting = deriveRunState({
      turnState: 'running', classification: 'healthy-working', waitingOn: 'own-background-work',
    });
    expect(waiting.state).toBe('working');
    expect(waiting.headline).toContain('waiting on background work');
  });

  it('reports a stalled session as possibly-hung', () => {
    expect(deriveRunState({ turnState: 'running', classification: 'provider-or-agent-stalled' }).state).toBe('possibly-hung');
  });

  it('keeps browser-bridge-stalled as working when waiting on own background work (R10-F8)', () => {
    const waiting = deriveRunState({
      turnState: 'running',
      classification: 'browser-bridge-stalled',
      waitingOn: 'own-background-work',
    });
    expect(waiting.state).toBe('working');
    expect(waiting.headline).toBe(
      'WORKING — waiting on background work it started itself (browser terminal bridge stalled)',
    );
    expect(waiting.headline).not.toContain('POSSIBLY HUNG');

    const stalled = deriveRunState({
      turnState: 'running',
      classification: 'browser-bridge-stalled',
    });
    expect(stalled.state).toBe('possibly-hung');
    expect(stalled.headline).toContain('POSSIBLY HUNG');
  });

  it('lets a needs_input anomaly override a stale provider-or-agent-stalled classification', () => {
    // The headline promise: a task parked at the prompt (needs_input) is never
    // mislabeled as hung just because the freshness classifier went stale.
    expect(deriveRunState({ anomalyType: 'needs_input', classification: 'provider-or-agent-stalled' }).state).toBe('awaiting-operator');
  });

  it('prioritizes a hard block over an idle turn state', () => {
    expect(deriveRunState({ anomalyType: 'permission_blocked', turnState: 'completed_turn' }).state).toBe('blocked');
    expect(deriveRunState({ turnState: 'blocked' }).state).toBe('blocked');
  });

  it('reports a terminal task status as terminal', () => {
    expect(deriveRunState({ taskStatus: 'completed', turnState: 'running' }).state).toBe('terminal');
  });

  it('falls back to unknown with no usable signals', () => {
    expect(deriveRunState({}).state).toBe('unknown');
    expect(deriveRunState({ turnState: 'unknown' }).state).toBe('unknown');
  });
});

describe('extractLastMessageView', () => {
  it('joins the final assistant turn across tool-call-separated text blocks', () => {
    const messages: TranscriptMessage[] = [
      { kind: 'text', role: 'user', text: 'go' },
      { kind: 'text', role: 'assistant', text: 'working on it' },
      { kind: 'tool_call', name: 'Bash' },
      { kind: 'tool_result', name: 'Bash', text: 'out' },
      { kind: 'text', role: 'assistant', text: 'pausing here, say the word' },
    ];
    const v = extractLastMessageView(messages);
    expect(v.lastAssistant).toBe('working on it\n\npausing here, say the word');
    expect(v.repliesAfter).toEqual([]);
  });

  it('stops at the previous turn boundary (a user message) and lists replies after', () => {
    const messages: TranscriptMessage[] = [
      { kind: 'text', role: 'assistant', text: 'old turn — do NOT include' },
      { kind: 'text', role: 'user', text: 'new instruction' },
      { kind: 'text', role: 'assistant', text: 'final words' },
      { kind: 'text', role: 'user', text: 'operator reply after' },
      { kind: 'tool_result', name: 'Bash', text: 'out' },
    ];
    const v = extractLastMessageView(messages);
    expect(v.lastAssistant).toBe('final words');
    expect(v.lastAssistant).not.toContain('old turn');
    expect(v.repliesAfter).toEqual(['operator reply after']);
  });

  it('returns undefined when there is no assistant text message', () => {
    expect(extractLastMessageView([{ kind: 'tool_call', name: 'Bash' }]).lastAssistant).toBeUndefined();
  });
});

describe('capKeepingTail', () => {
  it('returns the full text when under the cap or uncapped', () => {
    expect(capKeepingTail('hello', 100)).toBe('hello');
    expect(capKeepingTail('hello')).toBe('hello');
  });

  it('keeps the TAIL (operative conclusion), not the head', () => {
    const text = 'HEAD'.repeat(10) + 'PAUSING HERE';
    const out = capKeepingTail(text, 12);
    expect(out).toContain('PAUSING HERE');
    expect(out).toMatch(/earlier char\(s\) omitted/);
    expect(out).not.toMatch(/HEADHEADHEAD/);
  });
});

describe('runPeekCli', () => {
  it('prints help and exits 0', async () => {
    const io = captureIo();
    const code = await runPeekCli(['--help'], { env: {}, out: io.out, err: io.err });
    expect(code).toBe(0);
    expect(io.logs).toEqual([PEEK_HELP_TEXT]);
  });

  it('says that a quiet agent is waiting on its own background work', async () => {
    const agent = {
      agentId: 'kookr-1', taskId: 'f8862dd9', taskName: 'delivery', taskStatus: 'inProgress',
      turnState: 'running', anomaly: null,
      sessionHealth: { classification: 'healthy-working', waitingOn: 'own-background-work' },
    };
    const peek = async (snapshotAgent: unknown) => {
      const io = captureIo();
      const { impl } = fakeFetch({ agents: [snapshotAgent] });
      expect(await runPeekCli(['f8862dd9'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl })).toBe(0);
      return io.logs.join('\n');
    };

    expect(await peek(agent)).toContain('WORKING — waiting on background work');
    expect(await peek({ ...agent, anomaly: { type: 'needs_input', subType: 'stop' } })).toContain('AWAITING OPERATOR');
  });

  it('reproduces the scenario: a paused agent reads as awaiting-operator with its full last words', async () => {
    const io = captureIo();
    const longPause =
      'Stage 0 underway with verified progress.\n' +
      'X'.repeat(2000) +
      "\nI'm pausing at this clean slice boundary. Say the word if you want me to reprioritize R-S1.";
    const { impl } = fakeFetch({
      agents: [
        {
          agentId: 'kookr-1',
          taskId: 'f8862dd9',
          taskName: 'binaural',
          taskStatus: 'inProgress',
          turnState: 'completed_turn',
          anomaly: { type: 'needs_input', subType: 'stop', explanation: 'Agent is waiting for input.' },
          sessionHealth: { classification: 'healthy-idle' },
        },
      ],
      transcript: {
        taskId: 'f8862dd9',
        source: 'stored',
        messages: [{ kind: 'text', role: 'assistant', text: longPause }],
      },
    });
    const code = await runPeekCli(['f8862dd9', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(0);
    const env = JSON.parse(io.logs[0]);
    expect(env.ok).toBe(true);
    expect(env.details.runState).toBe('awaiting-operator');
    // The operative conclusion at the END of the message is present in full.
    expect(env.details.lastAssistantMessage).toContain('Say the word if you want me to reprioritize');
    expect(env.details.signals.turnState).toBe('completed_turn');
  });

  it('applies --max-chars (tail-kept) in --json output too', async () => {
    const io = captureIo();
    const longMsg = 'HEAD'.repeat(500) + ' TAIL-CONCLUSION';
    const longReply = 'PAD'.repeat(500) + ' REPLY-TAIL';
    const { impl } = fakeFetch({
      agents: [{ agentId: 'a1', taskId: 't1', turnState: 'running' }],
      transcript: {
        taskId: 't1',
        source: 'stored',
        messages: [
          { kind: 'text', role: 'assistant', text: longMsg },
          { kind: 'text', role: 'user', text: longReply },
        ],
      },
    });
    const code = await runPeekCli(['t1', '--json', '--max-chars=40'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(0);
    const env = JSON.parse(io.logs[0]);
    expect(env.details.lastAssistantMessage).toContain('TAIL-CONCLUSION');
    expect(env.details.lastAssistantMessage).toMatch(/earlier char\(s\) omitted/);
    expect(env.details.lastAssistantMessage.length).toBeLessThan(longMsg.length);
    // The cap applies to replies-after too.
    expect(env.details.repliesAfter[0]).toContain('REPLY-TAIL');
    expect(env.details.repliesAfter[0].length).toBeLessThan(longReply.length);
  });

  it('human output surfaces run-state and the full last message, with a not-a-heartbeat note', async () => {
    const io = captureIo();
    const { impl } = fakeFetch({
      agents: [
        {
          agentId: 'kookr-1',
          taskId: 't1',
          turnState: 'completed_turn',
          sessionHealth: { classification: 'healthy-idle' },
        },
      ],
      transcript: { taskId: 't1', source: 'stored', messages: [{ kind: 'text', role: 'assistant', text: 'paused and waiting' }] },
    });
    const code = await runPeekCli(['t1'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(0);
    const text = io.logs.join('\n');
    expect(text).toMatch(/AWAITING OPERATOR/);
    expect(text).toMatch(/not a heartbeat/);
    expect(text).toContain('paused and waiting');
  });

  it('works on a task absent from the live snapshot (terminal/aged) via the transcript', async () => {
    const io = captureIo();
    const { impl, requests } = fakeFetch({
      agents: [],
      transcript: { taskId: 'gone', source: 'stored', messages: [{ kind: 'text', role: 'assistant', text: 'final answer' }] },
    });
    const code = await runPeekCli(['gone', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(0);
    const env = JSON.parse(io.logs[0]);
    expect(env.details.lastAssistantMessage).toBe('final answer');
    expect(env.details.runState).toBe('unknown');
    // The transcript was queried by the ref itself when no snapshot match.
    expect(requests.some((r) => r.url.includes('/api/tasks/gone/transcript'))).toBe(true);
  });

  it('returns NO_TASK (exit 2) for a 404 transcript', async () => {
    const io = captureIo();
    const { impl } = fakeFetch({ agents: [], transcriptStatus: 404 });
    const code = await runPeekCli(['nope', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(2);
    expect(JSON.parse(io.logs[0])).toMatchObject({ ok: false, code: 'NO_TASK' });
  });

  it('names the session in a 404 when --session was given', async () => {
    const io = captureIo();
    const { impl } = fakeFetch({ agents: [], transcriptStatus: 404 });
    const code = await runPeekCli(['t1', '--session', 'bogus', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(2);
    const env = JSON.parse(io.logs[0]);
    expect(env).toMatchObject({ ok: false, code: 'NO_TASK' });
    expect(env.message).toContain("session 'bogus'");
  });

  it('prefers the live task when a name is shared with a terminal one', async () => {
    const io = captureIo();
    const { impl } = fakeFetch({
      agents: [
        { agentId: 'a1', taskId: 't-live', taskName: 'dup', taskStatus: 'inProgress', turnState: 'running' },
        { agentId: 'a2', taskId: 't-old', taskName: 'dup', taskStatus: 'completed' },
      ],
      transcript: { taskId: 't-live', source: 'stored', messages: [{ kind: 'text', role: 'assistant', text: 'live work' }] },
    });
    const code = await runPeekCli(['dup', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(0);
    const env = JSON.parse(io.logs[0]);
    expect(env.details.taskId).toBe('t-live');
    expect(env.details.runState).toBe('working');
  });

  it('reports a non-ok snapshot as a server error (exit 4)', async () => {
    const io = captureIo();
    const { impl } = fakeFetch({ snapshotStatus: 500 });
    const code = await runPeekCli(['t1', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(4);
    expect(JSON.parse(io.logs[0])).toMatchObject({ ok: false, code: 'SERVER_ERROR' });
  });

  it('reports a non-array snapshot body as a server error (exit 4)', async () => {
    const io = captureIo();
    const { impl } = fakeFetch({ agents: { not: 'an array' } });
    const code = await runPeekCli(['t1', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(4);
    expect(JSON.parse(io.logs[0])).toMatchObject({ ok: false, code: 'SERVER_ERROR' });
  });

  it('reports a 500 transcript as a server error (exit 4)', async () => {
    const io = captureIo();
    const { impl } = fakeFetch({ agents: [], transcriptStatus: 500 });
    const code = await runPeekCli(['t1', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(4);
    expect(JSON.parse(io.logs[0])).toMatchObject({ ok: false, code: 'SERVER_ERROR' });
  });

  it('reports a non-object transcript body (HTTP 200) as a server error, not a crash', async () => {
    const io = captureIo();
    const { impl } = fakeFetch({ agents: [], transcript: null });
    const code = await runPeekCli(['t1', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(4);
    expect(JSON.parse(io.logs[0])).toMatchObject({ ok: false, code: 'SERVER_ERROR' });
  });

  it('handles an unavailable transcript (aged-out task) without an assistant message', async () => {
    const io = captureIo();
    const { impl } = fakeFetch({ agents: [], transcript: { taskId: 'gone', unavailable: { reason: 'aged_out' } } });
    const code = await runPeekCli(['gone', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(0);
    const env = JSON.parse(io.logs[0]);
    expect(env.details.transcriptUnavailable).toBe('aged_out');
    expect(env.details.lastAssistantMessage).toBeUndefined();
  });

  it('auto-detects the port (health probe) when no base URL is set', async () => {
    const io = captureIo();
    // Only :4800 answers health; :4801 refuses — exercises the probe path.
    const { impl, requests } = fakeFetch({
      healthyPorts: [4800],
      agents: [{ agentId: 'a1', taskId: 't1', turnState: 'running' }],
      transcript: { taskId: 't1', source: 'stored', messages: [{ kind: 'text', role: 'assistant', text: 'hi' }] },
    });
    const code = await runPeekCli(['t1', '--json'], { env: {}, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(0);
    expect(requests.some((r) => r.url.includes('/api/health'))).toBe(true);
  });

  it('reports ambiguous ports (exit 5) when both default instances answer', async () => {
    const io = captureIo();
    const { impl } = fakeFetch({ healthyPorts: [4800, 4801] });
    const code = await runPeekCli(['t1', '--json'], { env: {}, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(5);
    expect(JSON.parse(io.logs[0])).toMatchObject({ ok: false, code: 'AMBIGUOUS_PORT' });
  });

  it('disambiguates when a name matches more than one live task', async () => {
    const io = captureIo();
    const { impl } = fakeFetch({
      agents: [
        { agentId: 'a1', taskId: 't1', taskName: 'dup', taskStatus: 'inProgress' },
        { agentId: 'a2', taskId: 't2', taskName: 'dup', taskStatus: 'inProgress' },
      ],
    });
    const code = await runPeekCli(['dup', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(code).toBe(5);
    expect(JSON.parse(io.logs[0])).toMatchObject({ ok: false, code: 'AMBIGUOUS_TASK' });
  });

  describe('task-id prefix (issue #4112)', () => {
    const ID_A = 'e468f92d-1111-4aaa-8aaa-000000000001';
    const ID_B = 'e468f92d-2222-4bbb-8bbb-000000000002';
    const ID_C = '7c0ffee0-3333-4ccc-8ccc-000000000003';

    it('shows the one task whose id starts with the first 8 characters', async () => {
      const io = captureIo();
      const { impl, requests } = fakeFetch({
        agents: [
          { agentId: 'a1', taskId: ID_A, taskName: 'Alpha', taskStatus: 'inProgress', turnState: 'running' },
          { agentId: 'a3', taskId: ID_C, taskName: 'Gamma', taskStatus: 'inProgress' },
        ],
        transcript: { taskId: ID_A, source: 'stored', messages: [{ kind: 'text', role: 'assistant', text: 'alpha says hi' }] },
      });
      const code = await runPeekCli(['e468f92d', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
      expect(code).toBe(0);
      const env = JSON.parse(io.logs[0]);
      expect(env.details.taskId).toBe(ID_A);
      expect(env.details.lastAssistantMessage).toBe('alpha says hi');
      expect(requests.some((r) => r.url.includes(`/api/tasks/${ID_A}/transcript`))).toBe(true);
    });

    it('fails AMBIGUOUS_TASK (exit 5) when the prefix matches several task ids, naming them, and reads no transcript', async () => {
      const io = captureIo();
      const { impl, requests } = fakeFetch({
        agents: [
          { agentId: 'a1', taskId: ID_A, taskName: 'Alpha', taskStatus: 'inProgress' },
          { agentId: 'a2', taskId: ID_B, taskName: 'Beta', taskStatus: 'completed' },
          { agentId: 'a3', taskId: ID_C, taskName: 'Gamma', taskStatus: 'inProgress' },
        ],
      });
      const code = await runPeekCli(['e468f92d'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
      expect(code).toBe(5);
      const text = io.errors.join('\n');
      expect(text).toContain('matches 2 tasks');
      expect(text).toContain(ID_A);
      expect(text).toContain(ID_B);
      expect(text).not.toContain(ID_C);
      expect(requests.some((r) => r.url.includes('/transcript'))).toBe(false);
    });

    it('lists the prefix candidates in the --json envelope', async () => {
      const io = captureIo();
      const { impl } = fakeFetch({
        agents: [
          { agentId: 'a1', taskId: ID_A, taskName: 'Alpha', taskStatus: 'inProgress' },
          { agentId: 'a2', taskId: ID_B, taskName: 'Beta', taskStatus: 'inProgress' },
        ],
      });
      const code = await runPeekCli(['e468f92d', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
      expect(code).toBe(5);
      const env = JSON.parse(io.logs[0]);
      expect(env).toMatchObject({ ok: false, code: 'AMBIGUOUS_TASK', details: { taskRef: 'e468f92d', matchedBy: 'prefix' } });
      expect(env.details.candidates.map((c: { taskId: string }) => c.taskId)).toEqual([ID_A, ID_B]);
    });

    it('still resolves a full id and a task name exactly', async () => {
      for (const ref of [ID_A, 'Alpha']) {
        const io = captureIo();
        const { impl } = fakeFetch({
          agents: [
            { agentId: 'a1', taskId: ID_A, taskName: 'Alpha', taskStatus: 'inProgress' },
            { agentId: 'a2', taskId: ID_B, taskName: 'Beta', taskStatus: 'inProgress' },
          ],
          transcript: { taskId: ID_A, source: 'stored', messages: [] },
        });
        const code = await runPeekCli([ref, '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
        expect(code).toBe(0);
        expect(JSON.parse(io.logs[0]).details.taskId).toBe(ID_A);
      }
    });

    it('does not prefix-match a reference shorter than 8 characters', async () => {
      const io = captureIo();
      const { impl, requests } = fakeFetch({
        agents: [{ agentId: 'a1', taskId: ID_A, taskName: 'Alpha', taskStatus: 'inProgress' }],
        transcriptStatus: 404,
      });
      const code = await runPeekCli(['e468f92', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
      expect(code).toBe(2);
      expect(JSON.parse(io.logs[0])).toMatchObject({ code: 'NO_TASK' });
      expect(requests.some((r) => r.url.includes('/api/tasks/e468f92/transcript'))).toBe(true);
    });

    it('documents prefix matching in the help text', () => {
      expect(PEEK_HELP_TEXT).toMatch(/PREFIX/);
      expect(PEEK_HELP_TEXT).toContain('first 8 characters');
    });
  });

  it('reports no server reachable (exit 3)', async () => {
    const io = captureIo();
    const code = await runPeekCli(['t1', '--json'], { env: {}, out: io.out, err: io.err, fetchImpl: (async () => { throw new Error('down'); }) as unknown as typeof fetch });
    expect(code).toBe(3);
    expect(JSON.parse(io.logs[0])).toMatchObject({ ok: false, code: 'NO_SERVER' });
  });
});

describe('matchTaskRef (shared by kookr peek and kookr reply)', () => {
  const agents = [
    { taskId: 'aaaaaaaa-1', taskName: 'one' },
    { taskId: 'aaaaaaaa-2', taskName: 'two' },
    { taskId: 'bbbbbbbb-1', taskName: 'aaaaaaaa' },
    { taskName: 'no-id' },
  ];

  it('matches a task name exactly before trying a prefix', () => {
    expect(matchTaskRef(agents, 'aaaaaaaa')).toEqual({ kind: 'exact', agents: [agents[2]] });
  });

  it('resolves a unique prefix of 8+ characters', () => {
    expect(matchTaskRef(agents, 'bbbbbbbb')).toEqual({ kind: 'prefix', taskId: 'bbbbbbbb-1', agents: [agents[2]] });
    expect(matchTaskRef(agents, 'aaaaaaaa-2')).toEqual({ kind: 'exact', agents: [agents[1]] });
  });

  it('reports a shared prefix as ambiguous with every matching id', () => {
    const m = matchTaskRef(agents, 'aaaaaaaa-');
    expect(m).toEqual({ kind: 'ambiguous-prefix', taskIds: ['aaaaaaaa-1', 'aaaaaaaa-2'], agents: [agents[0], agents[1]] });
  });

  it('dedupes several agents of one task into a single prefix match', () => {
    const twoSessions = [{ taskId: 'cccccccc-1' }, { taskId: 'cccccccc-1' }];
    expect(matchTaskRef(twoSessions, 'cccccccc')).toMatchObject({ kind: 'prefix', taskId: 'cccccccc-1' });
  });

  it('ignores references shorter than 8 characters and unmatched prefixes', () => {
    expect(matchTaskRef(agents, 'bbbbbbb')).toEqual({ kind: 'none' });
    expect(matchTaskRef(agents, 'zzzzzzzz')).toEqual({ kind: 'none' });
  });
});

describe('formatPeekReapWarning (issue #4241)', () => {
  it('shows the pending close and who kept the task alive', async () => {
    const { formatPeekReapWarning } = await import('./kookr-peek.js');
    expect(formatPeekReapWarning(undefined)).toBeUndefined();
    expect(formatPeekReapWarning({ kind: 'hung_suspect_ttl', remainingMs: 4 * 60_000 })).toBe('closing in 4m (hung_suspect_ttl)');
    const until = new Date(2026, 7, 3, 14, 30).getTime();
    expect(formatPeekReapWarning({
      kind: 'hung_suspect_ttl',
      remainingMs: 30 * 60_000,
      keptAliveBy: { actorName: 'the lead', reason: 'waiting on CI', untilMs: until },
    })).toBe('closing in 30m (hung_suspect_ttl) · kept alive by the lead until 14:30: waiting on CI');
  });
});

describe('runPeekCli: pending question', () => {
  const waiting = [{ agentId: 'kookr-w1', taskId: 't1', taskName: 'worker', taskStatus: 'inProgress', turnState: 'waiting_for_input' }];
  const prompt = { promptId: 'abc123def456', question: 'Which color?', options: [{ label: 'Red', description: 'warm' }, { label: 'Green' }] };

  it('prints the question, its options and the answer command when the worker waits on a menu', async () => {
    const { impl } = fakeFetch({ agents: waiting, prompt });
    const io = captureIo();
    expect(await runPeekCli(['t1'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl })).toBe(0);
    const text = io.logs.join('\n');
    expect(text).toContain('Which color?');
    expect(text).toContain('1. Red — warm');
    expect(text).toContain('2. Green');
    expect(text).toContain('kookr answer t1 --option <n> --prompt abc123def456');
  });

  it('includes pendingPrompt in the JSON envelope', async () => {
    const { impl } = fakeFetch({ agents: waiting, prompt });
    const io = captureIo();
    await runPeekCli(['t1', '--json'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(JSON.parse(io.logs[0]).details.pendingPrompt).toMatchObject({ promptId: 'abc123def456' });
  });

  it('does not ask for a prompt unless the worker is waiting for input', async () => {
    const { impl, requests } = fakeFetch({ agents: [{ ...waiting[0], turnState: 'running' }], prompt });
    const io = captureIo();
    await runPeekCli(['t1'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl });
    expect(requests.some((r) => r.url.includes('/prompt'))).toBe(false);
  });

  it('leaves the question out when the server refuses it (a tool-approval prompt)', async () => {
    const { impl } = fakeFetch({ agents: waiting });
    const io = captureIo();
    expect(await runPeekCli(['t1'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl })).toBe(0);
    expect(io.logs.join('\n')).not.toContain('Pending question');
  });
});

describe('deriveRunState for a booting task', () => {
  it('says it is starting, so nobody launches it twice', () => {
    const verdict = deriveRunState({ taskStatus: 'open', launchStartedAt: '2026-12-29T11:00:00.000Z' });

    expect(verdict.state).toBe('working');
    expect(verdict.headline).toContain('STARTING');
  });

  it('is what kookr peek prints for it', async () => {
    const { impl } = fakeFetch({
      agents: [{
        agentId: 'pending-t1', taskId: 't1', taskName: 'fix', taskStatus: 'open', anomaly: null,
        launchStartedAt: '2026-12-29T11:00:00.000Z',
      }],
    });
    const io = captureIo();
    expect(await runPeekCli(['t1'], { env: BASE_ENV, out: io.out, err: io.err, fetchImpl: impl })).toBe(0);
    expect(io.logs.join('\n')).toContain('STARTING');
  });
});
