/**
 * Holds the standing orders Lucy has proposed until the operator confirms or declines them (issue #4394).
 *
 * The text of a proposal is the operator's own latest message, never anything the model wrote. Secret-looking
 * tokens are hidden before the card is built, so what the card shows is what is saved and raw secrets never
 * reach the proposal stream or browser storage. One proposal waits per conversation (a new one replaces it)
 * and lives two minutes. Confirming goes through the store, which hides secrets and enforces the limits again.
 */

import { randomUUID } from 'node:crypto';
import type { LucyStandingOrderPort, LucyStandingOrderProposeResult } from '../../core/lucy-operator/standing-order-tool.js';
import { redactSpeechSecrets } from '../../core/task-speech-summary.js';
import type { LucyStandingOrderOutcome, LucyStandingOrderProposalView } from '../../shared/contracts/lucy-standing-order.js';
import { MAX_STANDING_ORDER_CHARS, MAX_STANDING_ORDERS, type LucyStandingOrdersStore } from './standing-orders-store.js';

export const STANDING_ORDER_PROPOSAL_TTL_MS = 2 * 60 * 1000;

export interface LucyStandingOrderProposals extends LucyStandingOrderPort {
  confirm(conversationId: string, proposalId: string): Promise<LucyStandingOrderOutcome>;
  decline(conversationId: string, proposalId: string): LucyStandingOrderOutcome;
}

export function createStandingOrderProposals(deps: { store: LucyStandingOrdersStore; now?: () => number; newId?: () => string }): LucyStandingOrderProposals {
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? randomUUID;
  const held = new Map<string, LucyStandingOrderProposalView>();

  const live = (conversationId: string, proposalId: string): LucyStandingOrderProposalView | 'expired' | undefined => {
    const proposal = held.get(conversationId);
    if (!proposal || proposal.id !== proposalId) return undefined;
    if (now() > proposal.expiresAt) {
      held.delete(conversationId);
      return 'expired';
    }
    return proposal;
  };

  return {
    async propose({ conversationId, operatorWords }): Promise<LucyStandingOrderProposeResult> {
      const text = redactSpeechSecrets(operatorWords.at(-1) ?? '').replace(/\s+/g, ' ').trim();
      if (!text) return { ok: false, say: 'I did not catch what to remember. Tell me the preference in one sentence.', why: 'empty' };
      if (text.length > MAX_STANDING_ORDER_CHARS) {
        return { ok: false, say: `That is too long for a standing order (the limit is ${MAX_STANDING_ORDER_CHARS} characters). Say it again in a shorter sentence.`, why: 'too_long' };
      }
      if (deps.store.list().length >= MAX_STANDING_ORDERS) {
        return { ok: false, say: `You already have ${MAX_STANDING_ORDERS} standing orders, the most I keep. Remove one in Settings first.`, why: 'full' };
      }
      const proposal: LucyStandingOrderProposalView = { id: newId(), text, expiresAt: now() + STANDING_ORDER_PROPOSAL_TTL_MS };
      held.set(conversationId, proposal);
      return { ok: true, proposal, say: 'I can remember that as a standing order. The card shows the words I would keep; press Remember to save it.' };
    },

    async confirm(conversationId, proposalId) {
      const proposal = live(conversationId, proposalId);
      if (proposal === undefined) return { outcome: 'unknown', proposalId };
      if (proposal === 'expired') return { outcome: 'expired', proposalId };
      // Used once: taken before the save, so a second click cannot save it twice.
      held.delete(conversationId);
      const added = await deps.store.add(proposal.text);
      if (added.ok) return { outcome: 'saved', proposalId, text: added.order.text };
      const reason = added.reason === 'full'
        ? `You already have ${MAX_STANDING_ORDERS} standing orders. Remove one in Settings first.`
        : 'That sentence cannot be saved as a standing order.';
      return { outcome: 'refused', proposalId, reason };
    },

    decline(conversationId, proposalId) {
      const proposal = live(conversationId, proposalId);
      if (proposal === undefined) return { outcome: 'unknown', proposalId };
      if (proposal === 'expired') return { outcome: 'expired', proposalId };
      held.delete(conversationId);
      return { outcome: 'declined', proposalId };
    },
  };
}
