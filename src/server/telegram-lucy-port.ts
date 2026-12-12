/**
 * Lucy's operator conversation as a Telegram port (issue #4393).
 *
 * Runs a turn of the same service as `POST /api/lucy/turn`, in look-only mode, and returns her words
 * as one string, seeing only the projects the bot may touch. Every turn of one Telegram user shares a conversation id, so she remembers what was
 * just said. The service is read when the message arrives, because it is built after the Telegram
 * integration starts.
 */
import { MAX_LUCY_TURN_TEXT_CHARS } from '../shared/contracts/lucy-turn.js';
import type { TelegramLucyPort } from '../shared/contracts/telegram.js';
import type { LucyOperatorService } from './lucy-operator/service.js';

export function createTelegramLucyPort(getService: () => LucyOperatorService | undefined): TelegramLucyPort {
  return {
    async ask(text, conversationId, { allowedCwds, signal }) {
      const service = getService();
      if (!service) return { kind: 'unavailable' };
      // The route refuses a longer sentence; here it is cut, so a long message still gets an answer.
      const asked = text.length > MAX_LUCY_TURN_TEXT_CHARS ? text.slice(0, MAX_LUCY_TURN_TEXT_CHARS) : text;
      if (service.isBusy(conversationId) || service.atCapacity()) return { kind: 'busy' };
      let reply = '';
      try {
        for await (const event of service.runTurn({ text: asked, conversationId, input: 'typed' }, signal, { lookOnly: true, scope: { allowedCwds } })) {
          if (event.type === 'text') reply += event.delta;
          if (event.type === 'done') {
            if (event.end === 'error') return { kind: 'failed', reason: event.reason ?? 'Lucy could not answer.' };
            if (event.end === 'aborted') return { kind: 'failed', reason: 'Lucy was stopped before she answered.' };
          }
        }
      } catch (err) {
        return { kind: 'failed', reason: err instanceof Error ? err.message : String(err) };
      }
      const trimmed = reply.trim();
      return trimmed ? { kind: 'reply', text: trimmed } : { kind: 'failed', reason: 'Lucy had nothing to say.' };
    },
  };
}
