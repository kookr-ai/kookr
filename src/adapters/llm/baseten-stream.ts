/**
 * Streaming chat completion against Baseten's OpenAI-compatible endpoint. OpenRouter accepts the
 * same request except for the reasoning setting (see `reasoningField`), so Lucy live uses this for both.
 *
 * The regular Baseten client (`baseten-client.ts`) waits for the whole reply. Lucy live
 * speaks while the model is still writing, so it needs each piece of text as soon as
 * the server sends it. This module reads the server-sent-events stream (lines starting
 * `data: `, ended by `data: [DONE]`) and yields the text pieces ("deltas") one by one.
 *
 * Configuration is read exactly like the regular client: `KOOKR_BASETEN_API_KEY` (or
 * `BASETEN_API_KEY`), `KOOKR_BASETEN_MODEL` and `KOOKR_BASETEN_BASE_URL`.
 */

import { DEFAULT_BASE_URL, DEFAULT_MODEL, type BasetenEnv, type BasetenReasoningEffort } from './baseten-client.js';

export interface BasetenStreamConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  /** Name used in error messages when the endpoint is not Baseten. */
  serviceName?: string;
  /** How the service takes the reasoning setting. Default `effort` (Baseten); OpenRouter uses `object`. */
  reasoningField?: 'effort' | 'object';
  /** Extra request headers, such as OpenRouter's app attribution. */
  extraHeaders?: Record<string, string>;
}

/** Same environment lookup as `createBasetenLlmClientFromEnv`; null when no key is set. */
export function readBasetenStreamConfig(env: BasetenEnv = process.env): BasetenStreamConfig | null {
  const apiKey = env.KOOKR_BASETEN_API_KEY?.trim() || env.BASETEN_API_KEY?.trim();
  if (!apiKey) return null;
  return {
    apiKey,
    model: env.KOOKR_BASETEN_MODEL?.trim() || DEFAULT_MODEL,
    baseUrl: env.KOOKR_BASETEN_BASE_URL?.trim() || DEFAULT_BASE_URL,
  };
}

export interface StreamChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface StreamChatUsage {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  /** Provider-reported cost in USD when present (e.g. OpenRouter); null otherwise (e.g. Baseten). */
  costUsd: number | null;
}

export interface StreamChatRequest {
  messages: readonly StreamChatMessage[];
  signal?: AbortSignal;
  maxTokens?: number;
  temperature?: number;
  /**
   * Default `none`: a spoken answer cannot wait for the model to think first. `null` leaves the
   * field out of the request, for a model that refuses it.
   */
  reasoningEffort?: BasetenReasoningEffort | null;
  /** Cuts the request when the model sends no text or reasoning for this long, in ms. Default 15 s. */
  timeoutMs?: number;
  /** Called once when the stream ends if the provider sent token usage. */
  onUsage?: (usage: StreamChatUsage) => void;
}

export class BasetenStreamError extends Error {
  constructor(
    public readonly kind: 'http' | 'network' | 'timeout' | 'aborted' | 'bad-response',
    message: string,
    /** The HTTP status, for `kind: 'http'` only. */
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'BasetenStreamError';
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;

function reasoningSetting(config: BasetenStreamConfig, effort: BasetenReasoningEffort | null = 'none'): Record<string, unknown> {
  if (effort === null) return {};
  if (config.reasoningField !== 'object') return { reasoning_effort: effort };
  return { reasoning: effort === 'none' ? { enabled: false } : { effort } };
}

/**
 * Pulls complete lines out of a byte stream that may split them anywhere, and turns
 * `data:` lines into text deltas. Lines that are not `data:` (comments, `event:`) and
 * `data:` payloads that are not JSON are ignored: a proxy may inject keep-alives.
 */
export class SseDeltaParser {
  private buffer = '';
  done = false;
  /** Set when the service reports a failure inside a stream it had already accepted. */
  error: string | undefined;
  /** Latest token/cost usage reported by the stream, if any. */
  usage: StreamChatUsage | null = null;
  /**
   * Goes up when the model sends text or reasoning. Keep-alives do not count: OpenRouter sends
   * `: OPENROUTER PROCESSING` for as long as the model behind it has not started.
   */
  activity = 0;

  /** Feed decoded text; returns the deltas completed by it, in order. */
  push(chunk: string): string[] {
    this.buffer += chunk;
    const out: string[] = [];
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      this.consumeLine(line, out);
    }
    return out;
  }

  /** Call at end of stream: a final line without a newline still counts. */
  end(): string[] {
    const out: string[] = [];
    if (this.buffer) this.consumeLine(this.buffer.replace(/\r$/, ''), out);
    this.buffer = '';
    return out;
  }

  private consumeLine(line: string, out: string[]): void {
    if (this.done || !line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') {
      this.done = true;
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(payload);
    } catch {
      return;
    }
    const error = extractError(json);
    if (error) {
      this.error = error;
      this.done = true;
      return;
    }
    const usage = extractUsage(json, this.usage);
    if (usage) this.usage = usage;
    const { content, reasoning } = extractDelta(json);
    if (content || reasoning) this.activity += 1;
    if (content) out.push(content);
  }
}

/** The error code only: the provider's own text may repeat what was sent to it. */
function extractError(json: unknown): string | undefined {
  if (typeof json !== 'object' || json === null) return undefined;
  const error = (json as { error?: unknown }).error;
  if (error === undefined || error === null) return undefined;
  const code = typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'number' || typeof code === 'string' ? `code ${String(code).slice(0, 40)}` : 'no code given';
}

function nonNegativeUsageNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function extractUsage(json: unknown, previous: StreamChatUsage | null): StreamChatUsage | null {
  if (typeof json !== 'object' || json === null) return null;
  const raw = (json as { usage?: unknown }).usage;
  if (typeof raw !== 'object' || raw === null) return null;
  const u = raw as {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown };
    prompt_cache_hit_tokens?: unknown;
    cost?: unknown;
  };
  const cachedInputTokens = nonNegativeUsageNumber(u.prompt_tokens_details?.cached_tokens)
    ?? nonNegativeUsageNumber(u.prompt_cache_hit_tokens)
    ?? previous?.cachedInputTokens;
  return {
    inputTokens: nonNegativeUsageNumber(u.prompt_tokens) ?? previous?.inputTokens ?? 0,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    outputTokens: nonNegativeUsageNumber(u.completion_tokens) ?? previous?.outputTokens ?? 0,
    costUsd: nonNegativeUsageNumber(u.cost) ?? previous?.costUsd ?? null,
  };
}

/** `reasoning` only says whether the model is thinking; that text is never used. */
function extractDelta(json: unknown): { content?: string; reasoning?: boolean } {
  if (typeof json !== 'object' || json === null) return {};
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return {};
  const delta = (choices[0] as { delta?: { content?: unknown; reasoning?: unknown; reasoning_content?: unknown } } | null)?.delta;
  return {
    content: typeof delta?.content === 'string' ? delta.content : undefined,
    reasoning: Boolean(delta?.reasoning || delta?.reasoning_content),
  };
}

/**
 * Stream the model's reply as text deltas. Throws {@link BasetenStreamError} on HTTP
 * errors, network failures, a stalled stream or abort. Aborting `req.signal` closes the
 * connection at once.
 */
export async function* streamBasetenChat(
  config: BasetenStreamConfig,
  req: StreamChatRequest,
  fetchImpl: typeof fetch = fetch,
): AsyncGenerator<string, void, void> {
  const service = config.serviceName ?? 'Baseten';
  const controller = new AbortController();
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  };
  const onCallerAbort = (): void => controller.abort();
  if (req.signal?.aborted) throw new BasetenStreamError('aborted', `${service} stream aborted by caller`);
  req.signal?.addEventListener('abort', onCallerAbort, { once: true });

  const failure = (err: unknown): BasetenStreamError => {
    if (timedOut) return new BasetenStreamError('timeout', `${service} stream stalled for ${timeoutMs}ms`);
    if (req.signal?.aborted) return new BasetenStreamError('aborted', `${service} stream aborted by caller`);
    const reason = err instanceof Error ? err.message : String(err);
    return new BasetenStreamError('network', `${service} stream failed: ${reason}`);
  };

  // Set last, and through Headers: whatever its letter case, an extra header cannot replace the key.
  const headers = new Headers(config.extraHeaders);
  headers.set('content-type', 'application/json');
  headers.set('authorization', `Bearer ${config.apiKey}`);

  try {
    arm();
    let res: Response;
    try {
      res = await fetchImpl(`${config.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.model,
          messages: req.messages,
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: req.maxTokens ?? 200,
          temperature: req.temperature ?? 0.3,
          ...reasoningSetting(config, req.reasoningEffort),
        }),
        signal: controller.signal,
      });
    } catch (err) {
      throw failure(err);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      // Re-check timeout/abort after reading the error body: res.text() rejections are
      // swallowed above, so a stalled/aborted error response would otherwise look like HTTP (#4683).
      if (timedOut || req.signal?.aborted) throw failure(undefined);
      // The key is in a header, never the body, so echoing a short body is safe.
      throw new BasetenStreamError('http', `${service} returned HTTP ${res.status}: ${body.slice(0, 200)}`, res.status);
    }
    if (!res.body) throw new BasetenStreamError('bad-response', `${service} response has no body`);

    const parser = new SseDeltaParser();
    const failOnStreamError = (): void => {
      if (parser.error) throw new BasetenStreamError('bad-response', `${service} reported an error during the reply (${parser.error})`);
    };
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    try {
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch (err) {
          throw failure(err);
        }
        if (chunk.done) break;
        const seen = parser.activity;
        const deltas = parser.push(decoder.decode(chunk.value, { stream: true }));
        if (parser.activity > seen) arm();
        for (const delta of deltas) yield delta;
        failOnStreamError();
        if (parser.done) return;
      }
      for (const delta of parser.push(decoder.decode())) yield delta;
      for (const delta of parser.end()) yield delta;
      failOnStreamError();
    } finally {
      if (parser.usage && req.onUsage) {
        try {
          req.onUsage(parser.usage);
        } catch {
          // Spend accounting must never interrupt a live voice reply.
        }
      }
      // Stop reading and drop the connection; ignore errors from an already-closed body.
      reader.cancel().catch(() => {});
    }
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener('abort', onCallerAbort);
  }
}
