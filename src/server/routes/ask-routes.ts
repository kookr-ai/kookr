import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { synthesize as synthesizeSpeech, TTSClientError } from '../../adapters/tts-client.js';
import { askTaskName, buildAskSpeech, type TaskNameLookup, type TaskStatusLookup } from '../../core/operator-asks.js';
import { isTerminalStatus } from '../../shared/contracts/task-status.js';
import { ASK_LIMITS, type AskRecord, type AskState, type AskView, type CreateAskError } from '../../shared/contracts/asks.js';
import type { SpeakAudioResponse } from '../../shared/contracts/speech.js';
import { toAskView, type AskService } from '../asks/ask-service.js';
import { countSpokenWords, type LucyInteractionLog } from '../lucy-interaction-log.js';
import type { LucyUnpromptedLog } from '../lucy-unprompted.js';

/**
 * How long one attempt at speaking a question may take, twice the speech client's usual limit. A
 * question waits for the operator for many minutes, so hearing it half a minute late is far better
 * than not hearing it; the speaker buttons keep the short limit because someone is waiting on a click.
 */
export const ASK_SPEECH_TIMEOUT_MS = 30_000;

/** What `POST /api/asks/:id/speak` needs to turn a question into Lucy's voice. */
export interface AskSpeechDeps {
  /** The speech service; undefined when it is not configured (the route then answers 503). */
  ttsUrl?: string;
  /** Voice resolved per request, like the other speech routes (settings first, then the install default). */
  getVoice: () => string;
  taskName: TaskNameLookup;
  lucyLog?: LucyInteractionLog;
  /**
   * The record of what Lucy said unprompted (issue #4143). A question whose clip a dashboard asks for
   * is one of those: it is recorded when the request arrives, because the dashboard writes the words
   * in her thread when no clip can be made.
   */
  unprompted?: Pick<LucyUnpromptedLog, 'record'>;
  /** Test seam; production calls the speech service. */
  synthesize?: typeof synthesizeSpeech;
}

export interface AskRouteDeps {
  /** Undefined when Telegram is not configured: POST then 503s and reads are empty (flag-off behaviour). */
  service?: AskService;
  speech?: AskSpeechDeps;
  /** Task title and status, so a listed ask can say which task asked and whether it has ended. Absent: those fields are left out. */
  taskName?: TaskNameLookup;
  taskStatus?: TaskStatusLookup;
  /** Task's playbook chain id, so another run of the same chain may withdraw an earlier question. */
  taskChainId?: (taskId: string) => string | undefined;
}

const ASK_STATES: readonly AskState[] = ['pending', 'answered', 'expired', 'cancelled'];

function errorResponse(error: CreateAskError): { status: 400 | 404 | 409 | 422 | 429 | 502 | 503; body: Record<string, unknown> } {
  switch (error.code) {
    case 'not_configured':
      return { status: 503, body: { error: 'Telegram is not configured; `kookr ask` is unavailable.', code: 'not_configured' } };
    case 'unknown_task':
      return { status: 404, body: { error: 'unknown taskId', code: 'unknown_task' } };
    case 'terminal_task':
      return { status: 409, body: { error: 'task is already terminal', code: 'terminal_task' } };
    case 'invalid':
      return { status: 400, body: { error: error.message, code: 'invalid' } };
    case 'redacted_option':
      return { status: 422, body: { error: 'an option label looks like a credential and was refused', code: 'redacted_option' } };
    case 'rate_limited':
      return { status: 429, body: { error: `ask rate limit reached (${error.scope})`, code: 'rate_limited', scope: error.scope } };
    case 'delivery_failed':
      return { status: 502, body: { error: `could not deliver the question: ${error.message}`, code: 'delivery_failed' } };
  }
}

/**
 * `kookr ask` routes. Deliberately no route that records an answer, so an agent
 * cannot answer its own question over HTTP. The operator answers on Telegram, or
 * in the dashboard through the owner's socket (`answerAsk`, see
 * `ws-connection-handler.ts`); both end in the same ask service.
 */
export function registerAskRoutes(app: Hono, deps: AskRouteDeps): void {
  // A read adds which task asked (its redacted short title, when it has one) and whether that task has
  // ended. A task that no longer exists counts as ended, the same rule the dashboard list uses.
  const withTask = (ask: AskRecord): AskView & { taskName?: string; taskEnded?: boolean } => {
    const view = toAskView(ask);
    if (!deps.taskName && !deps.taskStatus) return view;
    const name = askTaskName(deps.taskName?.(ask.taskId));
    const status = deps.taskStatus?.(ask.taskId);
    return {
      ...view,
      ...(name !== undefined ? { taskName: name } : {}),
      ...(deps.taskStatus ? { taskEnded: status === undefined || isTerminalStatus(status) } : {}),
    };
  };

  const { service } = deps;

  app.post('/api/asks', async (c) => {
    if (!service) {
      const { status, body } = errorResponse({ code: 'not_configured' });
      return c.json(body, status);
    }
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: 'invalid JSON body', code: 'invalid' }, 400);
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return c.json({ error: 'body must be a JSON object', code: 'invalid' }, 400);
    }
    const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
    const taskId = str(body.taskId);
    const question = str(body.question);
    const options = body.options;
    if (!taskId) return c.json({ error: 'taskId is required', code: 'invalid' }, 400);
    if (question === undefined) return c.json({ error: 'question is required', code: 'invalid' }, 400);
    if (!Array.isArray(options) || !options.every((o) => typeof o === 'string')) {
      return c.json({ error: 'options must be an array of strings', code: 'invalid' }, 400);
    }
    if (body.context !== undefined && typeof body.context !== 'string') {
      return c.json({ error: 'context must be a string', code: 'invalid' }, 400);
    }
    if (body.timeoutSec !== undefined && typeof body.timeoutSec !== 'number') {
      return c.json({ error: 'timeoutSec must be a number', code: 'invalid' }, 400);
    }
    if (body.idempotencyKey !== undefined && typeof body.idempotencyKey !== 'string') {
      return c.json({ error: 'idempotencyKey must be a string', code: 'invalid' }, 400);
    }
    const links = body.links;
    if (links !== undefined && !(Array.isArray(links) && links.every((l) => l !== null && typeof l === 'object'
      && typeof (l as Record<string, unknown>).url === 'string'
      && ((l as Record<string, unknown>).label === undefined || typeof (l as Record<string, unknown>).label === 'string')))) {
      return c.json({ error: 'links must be an array of {url, label?} objects', code: 'invalid' }, 400);
    }
    if (body.allowText !== undefined && typeof body.allowText !== 'boolean') {
      return c.json({ error: 'allowText must be a boolean', code: 'invalid' }, 400);
    }

    const result = await service.create({
      taskId,
      question,
      options: options as string[],
      ...(Array.isArray(links) ? { links: (links as Array<{ url: string; label?: string }>).map((l) => ({ url: l.url, ...(l.label !== undefined ? { label: l.label } : {}) })) } : {}),
      ...(str(body.context) !== undefined ? { context: str(body.context) } : {}),
      ...(typeof body.timeoutSec === 'number' ? { timeoutSec: body.timeoutSec } : {}),
      ...(str(body.idempotencyKey) !== undefined ? { idempotencyKey: str(body.idempotencyKey) } : {}),
      ...(typeof body.allowText === 'boolean' ? { allowText: body.allowText } : {}),
    });
    if (!result.ok) {
      const { status, body: errBody } = errorResponse(result.error);
      return c.json(errBody, status);
    }
    return c.json(
      { ask: toAskView(result.ask), deduped: result.deduped, redacted: result.redacted },
      result.deduped ? 200 : 201,
    );
  });

  app.get('/api/asks', async (c) => {
    if (!service) return c.json({ asks: [], limits: ASK_LIMITS });
    const state = c.req.query('state');
    if (state !== undefined && !ASK_STATES.includes(state as AskState)) {
      return c.json({ error: `state must be one of ${ASK_STATES.join(', ')}`, code: 'invalid' }, 400);
    }
    const asks = await service.list({
      ...(c.req.query('taskId') ? { taskId: c.req.query('taskId') } : {}),
      ...(state ? { state: state as AskState } : {}),
    });
    return c.json({ asks: asks.map(withTask), limits: ASK_LIMITS });
  });

  app.get('/api/asks/:id', async (c) => {
    if (!service) return c.json({ error: 'ask not found', code: 'not_found' }, 404);
    // `?wait=1` marks a `kookr ask --wait` poll: the answer is then left for it to print, not also typed.
    const ask = c.req.query('wait') === '1'
      ? await service.pollForWaiter(c.req.param('id'))
      : await service.get(c.req.param('id'));
    if (!ask) return c.json({ error: 'ask not found', code: 'not_found' }, 404);
    return c.json({ ask: withTask(ask) });
  });

  // Withdraw a pending question (issue #4295). Body: `{ callerTaskId? }`. The asking task (its own
  // `KOOKR_TASK_ID`), another run in the same playbook chain, or the operator (no `callerTaskId`) may
  // withdraw a task's question; any other task gets 403. Kookr's own questions (`ask.system`) are
  // never withdrawn over HTTP: Kookr closes them itself once they are settled, so whatever id a caller
  // sends, or omits, it gets 403. The server has no per-task credential, so the caller id is taken on
  // trust (like keep-alive, #4241): this stops a task from withdrawing another task's question by
  // mistake, not one that lies about who it is.
  const sameChain = (a: string, b: string): boolean => {
    const ca = deps.taskChainId?.(a);
    return ca !== undefined && ca === deps.taskChainId?.(b);
  };
  app.post('/api/asks/:id/cancel', async (c) => {
    if (!service) return c.json({ error: 'ask not found', code: 'not_found' }, 404);
    const raw = await c.req.text().catch(() => '');
    let callerTaskId: string | undefined;
    if (raw.trim().length > 0) {
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        return c.json({ error: 'invalid JSON body', code: 'invalid' }, 400);
      }
      const value = body !== null && typeof body === 'object' ? (body as Record<string, unknown>).callerTaskId : undefined;
      if (value !== undefined && typeof value !== 'string') return c.json({ error: 'callerTaskId must be a string', code: 'invalid' }, 400);
      callerTaskId = value?.trim() || undefined;
    }
    const existing = await service.get(c.req.param('id'));
    if (!existing) return c.json({ error: 'ask not found', code: 'not_found' }, 404);
    if (existing.system !== undefined) {
      return c.json({ error: 'this question was asked by Kookr itself; answer it instead of withdrawing it', code: 'system_ask' }, 403);
    }
    const callerIsAsker = callerTaskId === undefined || callerTaskId === existing.taskId;
    const callerInSameChain = callerTaskId !== undefined
      && callerTaskId !== existing.taskId
      && sameChain(callerTaskId, existing.taskId);
    if (!callerIsAsker && !callerInSameChain) {
      return c.json({ error: `only the task that asked (${existing.taskId}), another run in its chain, or the operator can withdraw this question`, code: 'not_asker' }, 403);
    }
    const result = await service.cancel(
      existing.id,
      callerInSameChain ? '🚫 Cancelled by a later run of the same chain.' : undefined,
    );
    if (!result.ok) {
      return result.reason === 'not_found'
        ? c.json({ error: 'ask not found', code: 'not_found' }, 404)
        : c.json({ error: 'ask is no longer pending', code: 'not_pending' }, 409);
    }
    return c.json({ ask: toAskView(result.ask) });
  });

  // Lucy's voice for a pending question: who is asking, the question (cut when
  // it is long) and that the choices are on her card. The dashboard calls this
  // when a question arrives and plays the clip in the avatar panel. Read-only
  // for the ask itself.
  app.post('/api/asks/:id/speak', async (c) => {
    const speech = deps.speech;
    if (!service) return c.json({ error: 'ask not found', code: 'not_found' }, 404);
    const ask = await service.get(c.req.param('id'));
    if (!ask) return c.json({ error: 'ask not found', code: 'not_found' }, 404);
    if (ask.state !== 'pending') return c.json({ error: 'ask is no longer pending', code: 'not_pending' }, 409);
    // A dashboard asks for this clip only when it is about to say the question, and it writes the same
    // words in her thread when no clip comes back. So she has said it from here on, whatever follows.
    const taskName = speech ? askTaskName(speech.taskName(ask.taskId)) : undefined;
    const text = buildAskSpeech(ask, taskName);
    speech?.unprompted?.record({
      key: `ask:${ask.id}`,
      sameSaying: true,
      text,
      tasks: [{ id: ask.taskId, ...(taskName ? { name: taskName } : {}) }],
      stillOpen: () => service.all().some((other) => other.id === ask.id && other.state === 'pending'),
    });
    if (!speech?.ttsUrl) return c.json({ error: 'the speech service is not configured', code: 'tts_not_configured' }, 503);

    const voice = speech.getVoice();
    const startedAt = Date.now();
    const synthesize = speech.synthesize ?? synthesizeSpeech;
    const request = { ttsUrl: speech.ttsUrl, text, voice, timeoutMs: ASK_SPEECH_TIMEOUT_MS, signal: c.req.raw.signal };
    try {
      // The speech service loads a voice the first time it is used (measured: 13 s), and on a busy
      // machine a sentence that normally takes 3 s was seen to take more than 15 s twice in a row.
      // Questions are rare, so that first use is often a question. One more try then finds the voice loaded.
      const audio = await synthesize(request).catch((err: unknown) => {
        if (err instanceof TTSClientError && err.kind === 'timeout' && !c.req.raw.signal.aborted) return synthesize(request);
        throw err;
      });
      const ttsMs = Date.now() - startedAt;
      const clipId = randomUUID();
      try {
        speech.lucyLog?.recordSaid({
          clipId, source: 'operator_ask', taskId: ask.taskId, taskName, text,
          usedFallback: false, cached: false, voice, llmMs: 0, ttsMs,
          durationMs: audio.durationMs, words: countSpokenWords(text),
        });
      } catch (err) {
        console.warn(`[lucy-log] recordSaid threw: ${err instanceof Error ? err.message : String(err)}`);
      }
      const response: SpeakAudioResponse = {
        text, audioBase64: audio.audioBase64, mimeType: 'audio/wav', durationMs: audio.durationMs,
        usedFallback: false, llmMs: 0, ttsMs, cached: false, clipId,
        ...(taskName !== undefined ? { subject: taskName } : {}),
      };
      return c.json(response);
    } catch (err) {
      const kind = err instanceof TTSClientError ? err.kind : 'unknown';
      console.warn(`[asks] speak failed ask=${ask.id} kind=${kind}: ${err instanceof Error ? err.message : String(err)}`);
      return c.json({ error: 'the speech service failed', code: 'tts_failed' }, 502);
    }
  });
}
