import { describe, expect, it, vi } from 'vitest';
import {
  BasetenStreamError,
  readBasetenStreamConfig,
  SseDeltaParser,
  streamBasetenChat,
  type BasetenStreamConfig,
} from './baseten-stream.js';
import { DEFAULT_MODEL } from './baseten-client.js';

const CONFIG: BasetenStreamConfig = { apiKey: 'k', model: 'm', baseUrl: 'https://example.test/v1/' };

function sse(...payloads: string[]): string {
  return payloads.map((p) => `data: ${p}\n\n`).join('');
}
function delta(content: string): string {
  return JSON.stringify({ choices: [{ delta: { content } }] });
}
function streamOf(chunks: string[], signal?: AbortSignal): Response {
  const enc = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (signal?.aborted) { controller.error(new Error('aborted')); return; }
      if (i < chunks.length) controller.enqueue(enc.encode(chunks[i++]));
      else controller.close();
    },
  });
  return new Response(body, { status: 200 });
}
async function collect(gen: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const d of gen) out.push(d);
  return out;
}

describe('SseDeltaParser', () => {
  it('reassembles lines split across chunks and stops at [DONE]', () => {
    const p = new SseDeltaParser();
    const text = sse(delta('Hel'), delta('lo'), '[DONE]', delta('ignored'));
    const out: string[] = [];
    for (let i = 0; i < text.length; i += 7) out.push(...p.push(text.slice(i, i + 7)));
    expect(out).toEqual(['Hel', 'lo']);
    expect(p.done).toBe(true);
  });

  it('ignores comments, role-only deltas, empty choices and non-JSON data', () => {
    const p = new SseDeltaParser();
    const out = p.push([
      ': keep-alive',
      'event: message',
      `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] })}`,
      `data: ${JSON.stringify({ choices: [] })}`,
      'data: not json',
      `data: ${delta('ok')}`,
      '',
    ].join('\r\n'));
    expect(out).toEqual(['ok']);
  });

  it('end() flushes a final line without newline', () => {
    const p = new SseDeltaParser();
    expect(p.push(`data: ${delta('tail')}`)).toEqual([]);
    expect(p.end()).toEqual(['tail']);
  });

  it('ignores negative token counts and cost without clobbering prior usage (#4683)', () => {
    const p = new SseDeltaParser();
    p.push(sse(JSON.stringify({ choices: [], usage: { prompt_tokens: -10, completion_tokens: -5, prompt_tokens_details: { cached_tokens: -2 }, cost: -9.9 } })));
    expect(p.usage).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: null });
    p.push(sse(JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 3 }, cost: 0.02 } })));
    p.push(sse(JSON.stringify({ choices: [], usage: { prompt_tokens: -1, completion_tokens: -2, prompt_cache_hit_tokens: -3, cost: -4 } })));
    expect(p.usage).toEqual({ inputTokens: 10, cachedInputTokens: 3, outputTokens: 5, costUsd: 0.02 });
  });
});

describe('streamBasetenChat', () => {
  it('posts a streaming request with reasoning off and yields deltas', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = { url, init };
      return streamOf([sse(delta('Hi '), delta('there')), sse('[DONE]')]);
    }) as unknown as typeof fetch;
    const out = await collect(streamBasetenChat(CONFIG, { messages: [{ role: 'user', content: 'yo' }] }, fetchImpl));
    expect(out).toEqual(['Hi ', 'there']);
    expect(seen?.url).toBe('https://example.test/v1/chat/completions');
    const body = JSON.parse(String(seen?.init.body));
    expect(body).toMatchObject({
      model: 'm',
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 200,
      temperature: 0.3,
      reasoning_effort: 'none',
    });
    expect(new Headers(seen?.init.headers).get('authorization')).toBe('Bearer k');
  });

  it('captures token usage, cached tokens, and cost via onUsage', async () => {
    const usages: unknown[] = [];
    const fetchImpl = (async () => streamOf([
      sse(delta('Hi')),
      sse(JSON.stringify({
        choices: [],
        usage: { prompt_tokens: 120, completion_tokens: 18, prompt_tokens_details: { cached_tokens: 40 }, cost: 0.00025 },
      })),
      sse('[DONE]'),
    ])) as unknown as typeof fetch;
    const out = await collect(streamBasetenChat(CONFIG, { messages: [], onUsage: (u) => usages.push(u) }, fetchImpl));
    expect(out).toEqual(['Hi']);
    expect(usages).toEqual([{ inputTokens: 120, cachedInputTokens: 40, outputTokens: 18, costUsd: 0.00025 }]);
  });

  it('sends the extra headers of the service, which cannot replace the key', async () => {
    let headers = new Headers();
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      headers = new Headers(init.headers);
      return streamOf([sse(delta('Hi')), sse('[DONE]')]);
    }) as unknown as typeof fetch;
    const config = { ...CONFIG, extraHeaders: { 'X-Title': 'T', Authorization: 'other', 'Content-Type': 'text/plain' } };
    await collect(streamBasetenChat(config, { messages: [] }, fetchImpl));
    expect(Object.fromEntries(headers)).toEqual({ 'x-title': 'T', authorization: 'Bearer k', 'content-type': 'application/json' });
  });

  it('throws an http error without leaking the key', async () => {
    const fetchImpl = (async () => new Response('nope', { status: 401 })) as unknown as typeof fetch;
    const err = await collect(streamBasetenChat(CONFIG, { messages: [] }, fetchImpl)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BasetenStreamError);
    expect((err as BasetenStreamError).kind).toBe('http');
    expect((err as Error).message).not.toContain('Bearer');
    expect((err as BasetenStreamError).status).toBe(401);
  });

  it.each([
    [undefined, { enabled: false }],
    ['none', { enabled: false }],
    ['low', { effort: 'low' }],
    [null, undefined],
  ] as const)('sends OpenRouter its own reasoning field (%s)', async (reasoningEffort, expected) => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response('data: [DONE]\n\n', { status: 200 }));
    await collect(streamBasetenChat({ ...CONFIG, reasoningField: 'object' }, { messages: [], reasoningEffort }, fetchImpl));
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body.reasoning).toEqual(expected);
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('leaves reasoning_effort out of the request when asked to (null)', async () => {
    let body: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      body = JSON.parse(String(init.body)) as Record<string, unknown>;
      return streamOf([sse(delta('ok')), sse('[DONE]')]);
    }) as unknown as typeof fetch;
    await collect(streamBasetenChat(CONFIG, { messages: [], reasoningEffort: null }, fetchImpl));
    expect(body).toBeDefined();
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('aborts mid-stream when the caller aborts', async () => {
    const ac = new AbortController();
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      const enc = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(sse(delta('first'))));
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    const got: string[] = [];
    const run = (async () => {
      for await (const d of streamBasetenChat(CONFIG, { messages: [], signal: ac.signal }, fetchImpl)) {
        got.push(d);
        ac.abort();
      }
    })();
    await expect(run).rejects.toMatchObject({ kind: 'aborted' });
    expect(got).toEqual(['first']);
  });

  it('refuses to start when already aborted', async () => {
    const ac = new AbortController();
    ac.abort();
    const fetchImpl = (async () => { throw new Error('should not fetch'); }) as unknown as typeof fetch;
    await expect(collect(streamBasetenChat(CONFIG, { messages: [], signal: ac.signal }, fetchImpl)))
      .rejects.toMatchObject({ kind: 'aborted' });
  });

  /** Sends `chunk` every 10 ms, `count` times, then ends the stream; stops when the request is aborted. */
  const ticking = (chunk: string, count: number): typeof fetch => (async (_url: string, init: RequestInit) =>
    new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        let sent = 0;
        const timer = setInterval(() => {
          controller.enqueue(new TextEncoder().encode(chunk));
          if (++sent === count) { clearInterval(timer); controller.close(); }
        }, 10);
        init.signal?.addEventListener('abort', () => { clearInterval(timer); controller.error(new Error('aborted')); });
      },
    }))) as unknown as typeof fetch;

  it('times out when only keep-alives arrive', async () => {
    vi.useFakeTimers();
    try {
      const run = expect(collect(streamBasetenChat(CONFIG, { messages: [], timeoutMs: 50 }, ticking(': OPENROUTER PROCESSING\n\n', 20))))
        .rejects.toMatchObject({ kind: 'timeout' });
      await vi.advanceTimersByTimeAsync(400);
      await run;
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['reasoning', 'reasoning_content'])('keeps waiting while the model sends %s', async (field) => {
    vi.useFakeTimers();
    try {
      const thinking = `data: ${JSON.stringify({ choices: [{ delta: { [field]: 'hm' } }] })}\n\n`;
      const run = expect(collect(streamBasetenChat(CONFIG, { messages: [], timeoutMs: 50 }, ticking(thinking, 20)))).resolves.toEqual([]);
      await vi.advanceTimersByTimeAsync(400);
      await run;
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a stalled stream', async () => {
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) { init.signal?.addEventListener('abort', () => controller.error(new Error('x'))); },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    await expect(collect(streamBasetenChat(CONFIG, { messages: [], timeoutMs: 20 }, fetchImpl)))
      .rejects.toMatchObject({ kind: 'timeout' });
  });

  it('classifies a stalled or aborted error-body read as timeout/aborted instead of http (#4683)', async () => {
    const stalledFetch = (async (_u: string, init: RequestInit) => ({
      ok: false,
      status: 500,
      text: () => new Promise<string>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    })) as unknown as typeof fetch;
    await expect(collect(streamBasetenChat(CONFIG, { messages: [], timeoutMs: 20 }, stalledFetch)))
      .rejects.toMatchObject({ kind: 'timeout' });

    const ac = new AbortController();
    const abortedFetch = (async (_u: string, init: RequestInit) => ({
      ok: false,
      status: 500,
      text: () => {
        queueMicrotask(() => ac.abort());
        return new Promise<string>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    })) as unknown as typeof fetch;
    await expect(collect(streamBasetenChat(CONFIG, { messages: [], signal: ac.signal }, abortedFetch)))
      .rejects.toMatchObject({ kind: 'aborted' });
  });
});

describe('serviceName', () => {
  it('names the configured service in errors', async () => {
    const fetchImpl = (async () => new Response('down', { status: 500 })) as unknown as typeof fetch;
    const run = async (config: BasetenStreamConfig): Promise<void> => {
      for await (const _ of streamBasetenChat(config, { messages: [] }, fetchImpl)) void _;
    };
    await expect(run({ ...CONFIG, serviceName: 'OpenRouter' })).rejects.toThrow('OpenRouter returned HTTP 500');
    await expect(run(CONFIG)).rejects.toThrow('Baseten returned HTTP 500');
  });
});

describe('an error reported inside the stream', () => {
  it.each([
    ['before any text', [], ''],
    ['after some text', [delta('Two tasks ')], 'Two tasks '],
  ])('fails the reply %s instead of ending it as complete', async (_when, before, spoken) => {
    const body = sse(...before, JSON.stringify({ error: { code: 429, message: 'secret prompt text' }, choices: [] }));
    let text = '';
    const run = (async () => {
      const fetchImpl = (async () => streamOf([body])) as unknown as typeof fetch;
      for await (const d of streamBasetenChat({ ...CONFIG, serviceName: 'OpenRouter' }, { messages: [] }, fetchImpl)) text += d;
    })();
    await expect(run).rejects.toMatchObject({ kind: 'bad-response', message: 'OpenRouter reported an error during the reply (code 429)' });
    expect(text).toBe(spoken);
  });
});

describe('readBasetenStreamConfig', () => {
  it('returns null without a key and prefers the Kookr-scoped key', () => {
    expect(readBasetenStreamConfig({})).toBeNull();
    const cfg = readBasetenStreamConfig({ KOOKR_BASETEN_API_KEY: 'a', BASETEN_API_KEY: 'b' });
    expect(cfg).toMatchObject({ apiKey: 'a', model: DEFAULT_MODEL });
    expect(readBasetenStreamConfig({ BASETEN_API_KEY: 'b', KOOKR_BASETEN_MODEL: 'x' })).toMatchObject({ apiKey: 'b', model: 'x' });
  });
});
