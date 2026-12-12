import { describe, expect, it, vi } from 'vitest';
import { MAX_LUCY_TURN_TEXT_CHARS, type LucyTurnEvent } from '../shared/contracts/lucy-turn.js';
import type { LucyOperatorService } from './lucy-operator/service.js';
import { createTelegramLucyPort } from './telegram-lucy-port.js';

const SCOPE = { allowedCwds: ['/repo/a'] };
const DONE = { type: 'done', end: 'answered', firstTextMs: 1, totalMs: 2, steps: 1, inputTokens: 0, outputTokens: 0, costUsd: null } as const;

function service(events: LucyTurnEvent[], opts: { busy?: boolean; capacity?: boolean } = {}) {
  const runTurn = vi.fn(async function* () { for (const event of events) yield event; });
  const fake = { isBusy: () => opts.busy === true, atCapacity: () => opts.capacity === true, runTurn } as unknown as LucyOperatorService;
  return { fake, runTurn };
}

describe('createTelegramLucyPort', () => {
  it('runs a look-only typed turn and joins her words', async () => {
    const { fake, runTurn } = service([{ type: 'text', delta: 'Two tasks ' }, { type: 'text', delta: 'failed.' }, DONE]);
    const port = createTelegramLucyPort(() => fake);
    await expect(port.ask('what failed?', 'tg-1', SCOPE)).resolves.toEqual({ kind: 'reply', text: 'Two tasks failed.' });
    expect(runTurn).toHaveBeenCalledWith({ text: 'what failed?', conversationId: 'tg-1', input: 'typed' }, undefined, { lookOnly: true, scope: { allowedCwds: ['/repo/a'] } });
  });

  it('cuts a message longer than the route accepts instead of refusing it', async () => {
    const { fake, runTurn } = service([{ type: 'text', delta: 'ok' }, DONE]);
    await createTelegramLucyPort(() => fake).ask('x'.repeat(MAX_LUCY_TURN_TEXT_CHARS + 500), 'tg-1', SCOPE);
    expect((runTurn.mock.calls[0] as unknown[])[0]).toMatchObject({ text: 'x'.repeat(MAX_LUCY_TURN_TEXT_CHARS) });
  });

  it('is unavailable until the service exists', async () => {
    await expect(createTelegramLucyPort(() => undefined).ask('hi', 'tg-1', SCOPE)).resolves.toEqual({ kind: 'unavailable' });
  });

  it('is busy when the conversation or the server is', async () => {
    await expect(createTelegramLucyPort(() => service([], { busy: true }).fake).ask('hi', 'tg-1', SCOPE)).resolves.toEqual({ kind: 'busy' });
    await expect(createTelegramLucyPort(() => service([], { capacity: true }).fake).ask('hi', 'tg-1', SCOPE)).resolves.toEqual({ kind: 'busy' });
  });

  it('reports a turn that ended in error, was aborted, or said nothing', async () => {
    const failed = createTelegramLucyPort(() => service([{ ...DONE, end: 'error', reason: 'The model failed.' }]).fake);
    await expect(failed.ask('hi', 'tg-1', SCOPE)).resolves.toEqual({ kind: 'failed', reason: 'The model failed.' });
    const aborted = createTelegramLucyPort(() => service([{ ...DONE, end: 'aborted' }]).fake);
    expect((await aborted.ask('hi', 'tg-1', SCOPE)).kind).toBe('failed');
    const silent = createTelegramLucyPort(() => service([DONE]).fake);
    expect((await silent.ask('hi', 'tg-1', SCOPE)).kind).toBe('failed');
  });

  it('turns a thrown error into a failure', async () => {
    const fake = { isBusy: () => false, atCapacity: () => false, runTurn: async function* () { throw new Error('boom'); } } as unknown as LucyOperatorService;
    await expect(createTelegramLucyPort(() => fake).ask('hi', 'tg-1', SCOPE)).resolves.toEqual({ kind: 'failed', reason: 'boom' });
  });
});
