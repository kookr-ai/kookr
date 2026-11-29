// Tests for the production blind checker of the weekly wisdom distillation
// (issue #4316, slice M3): which model it picks, that it fails closed, and that
// the HTTP request carries only the four fields of the entry. No network: the
// OpenRouter client runs against a stubbed fetch.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlindChecker } from '../core/wisdom-distill/gate.js';
import { CHECKER_MODELS, openRouterChecker } from './kookr-wisdom-distill.js';

const PAYLOAD = { claim: 'c', applies_when: 'a', fails_when: 'f', opposite: { text: 't', cue: 'q' } };

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(respond: (body: unknown) => Response): Array<{ url: string; body: Record<string, unknown> }> {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url: String(url), body });
    return respond(body);
  }));
  return calls;
}

const ok = (content: string) => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }), { status: 200, headers: { 'content-type': 'application/json' } });

describe('openRouterChecker', () => {
  it('is unavailable without a key', () => {
    expect(openRouterChecker({})('anthropic')).toEqual({ unavailable: expect.stringContaining('no OpenRouter key') });
  });

  it('picks DeepSeek, is unavailable for a DeepSeek drafter, and ignores KOOKR_LLM_MODEL', () => {
    const env = { OPENROUTER_API_KEY: 'k', KOOKR_LLM_MODEL: 'anthropic/claude-sonnet-5-5' };
    expect((openRouterChecker(env)('anthropic') as BlindChecker).model).toBe('deepseek/deepseek-v4.1-flash-1017');
    expect((openRouterChecker(env)('openai') as BlindChecker).model).toBe('deepseek/deepseek-v4.1-flash-1017');
    expect(openRouterChecker(env)('deepseek')).toEqual({ unavailable: 'no checker model of a family other than deepseek' });
    for (const c of CHECKER_MODELS) expect(c.family).not.toBe('anthropic');
  });

  it('sends only claim, applies_when, fails_when and opposite, to the fixed model', async () => {
    const calls = stubFetch(() => ok('{"verdict":"keep","reason":"general"}'));
    const checker = openRouterChecker({ OPENROUTER_API_KEY: 'k', KOOKR_LLM_MODEL: 'other/model' })('anthropic') as BlindChecker;
    expect(await checker.check(PAYLOAD)).toEqual({ verdict: 'keep', reason: 'general' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.model).toBe('deepseek/deepseek-v4.1-flash-1017');
    const messages = calls[0]!.body.messages as Array<{ role: string; content: string }>;
    const user = messages.find((m) => m.role === 'user')!;
    const sent = JSON.parse(user.content) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(['applies_when', 'claim', 'fails_when', 'opposite']);
    expect(Object.keys(sent.opposite as object).sort()).toEqual(['cue', 'text']);
  });

  it('a refused key or a missing model is "unavailable"; a server error is transient', async () => {
    stubFetch(() => new Response('{"error":"no"}', { status: 401 }));
    let checker = openRouterChecker({ OPENROUTER_API_KEY: 'k' })('anthropic') as BlindChecker;
    expect(await checker.check(PAYLOAD)).toEqual({ error: 'unavailable', detail: 'auth' });

    stubFetch(() => new Response('{"error":"bad model"}', { status: 400 }));
    checker = openRouterChecker({ OPENROUTER_API_KEY: 'k' })('anthropic') as BlindChecker;
    expect(await checker.check(PAYLOAD)).toEqual({ error: 'unavailable', detail: 'client_4xx' });

    stubFetch(() => new Response('{"error":"busy"}', { status: 503 }));
    checker = openRouterChecker({ OPENROUTER_API_KEY: 'k' })('anthropic') as BlindChecker;
    expect(await checker.check(PAYLOAD)).toMatchObject({ error: 'transient' });
  });
});
