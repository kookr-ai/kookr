import { afterEach, describe, expect, test, vi } from 'vitest';
import { GEMINI_API_VERSION, GoogleLlmClient } from './google-client.js';

function stubGenerateContent(text: string): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn().mockImplementation(
    async () =>
      new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function requestUrl(fetchMock: ReturnType<typeof vi.fn>): URL {
  const [input] = fetchMock.mock.calls[0] as [string | URL | Request];
  return new URL(input instanceof Request ? input.url : String(input));
}

describe('GoogleLlmClient', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  test('calls the default preview model on the v1beta API, not the SDK default version', async () => {
    const fetchMock = stubGenerateContent('  ok  ');
    const client = new GoogleLlmClient('test-key');

    const reply = await client.complete({ userMessage: 'Say ok.', maxTokens: 16 });

    expect(reply).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(GEMINI_API_VERSION).toBe('v1beta');
    expect(requestUrl(fetchMock).pathname).toBe('/v1beta/models/gemini-3-flash-preview:generateContent');
  });

  test('stays on v1beta when GOOGLE_GENAI_API_VERSION asks for another version', async () => {
    vi.stubEnv('GOOGLE_GENAI_API_VERSION', 'v1');
    const fetchMock = stubGenerateContent('ok');
    const client = new GoogleLlmClient('test-key');

    await client.complete({ userMessage: 'Say ok.', maxTokens: 16 });

    expect(requestUrl(fetchMock).pathname).toBe('/v1beta/models/gemini-3-flash-preview:generateContent');
  });

  test('handles pre-aborted DOMException signal without throwing TypeError or leaking timer (#4683)', async () => {
    vi.useFakeTimers();
    try {
      const client = new GoogleLlmClient('test-key');
      const internalClient = (client as unknown as {
        client: { models: { generateContent: (args: { config?: { abortSignal?: AbortSignal } }) => Promise<unknown> } };
      }).client;
      let capturedSignal: AbortSignal | undefined;
      vi.spyOn(internalClient.models, 'generateContent').mockImplementation(async ({ config }) => {
        capturedSignal = config?.abortSignal;
        throw config?.abortSignal?.reason;
      });
      const timeoutReason = new DOMException('timed out', 'TimeoutError');
      const signal = AbortSignal.abort(timeoutReason);

      const err = await client.complete({ userMessage: 'Say ok.', maxTokens: 16, timeoutMs: 30_000, signal }).catch((e: unknown) => e);
      expect(capturedSignal?.aborted).toBe(true);
      expect(err).not.toBeInstanceOf(TypeError);
      expect(err).toMatchObject({ name: 'AbortError', message: 'timed out', cause: timeoutReason });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test('propagates in-flight DOMException abort through the SDK fetch path and clears timer (#4683)', async () => {
    vi.useFakeTimers();
    try {
      let seenSignal: AbortSignal | undefined;
      let fetchStarted!: () => void;
      const started = new Promise<void>((resolve) => { fetchStarted = resolve; });
      const fetchMock = vi.fn().mockImplementation(
        (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            seenSignal = init?.signal ?? undefined;
            if (init?.signal?.aborted) {
              reject(init.signal.reason);
              return;
            }
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
            fetchStarted();
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const client = new GoogleLlmClient('test-key');
      const upstream = new AbortController();

      const pending = client.complete({
        userMessage: 'Say ok.',
        maxTokens: 16,
        timeoutMs: 30_000,
        signal: upstream.signal,
      });
      await started;
      upstream.abort(new DOMException('upstream timed out', 'TimeoutError'));

      const err = await pending.catch((e: unknown) => e);
      expect(seenSignal?.aborted).toBe(true);
      expect(err).not.toBeInstanceOf(TypeError);
      expect(err).toMatchObject({ name: 'AbortError' });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
