/**
 * Wire contract for remembering a standing order from the conversation (issue #4394).
 *
 * Like a launch, it is never done on her own reading of a conversation: she *proposes* it with
 * `propose_standing_order`, the server holds the proposal (the order is the operator's own sentence, never
 * words the model wrote), the dashboard shows a card, and only the operator's click saves it.
 */

export const LUCY_STANDING_ORDER_CONFIRM_PATH = '/api/lucy/standing-orders/confirm';
export const LUCY_STANDING_ORDER_DECLINE_PATH = '/api/lucy/standing-orders/decline';

/** The card: exactly the text that will be saved. */
export interface LucyStandingOrderProposalView {
  id: string;
  text: string;
  /** Epoch milliseconds after which the proposal can no longer be confirmed. */
  expiresAt: number;
}

export type LucyStandingOrderOutcome =
  | { outcome: 'saved'; proposalId: string; text: string }
  /** Not saved; `reason` is one sentence for the operator (the list is full, the text is too long). */
  | { outcome: 'refused'; proposalId: string; reason: string }
  | { outcome: 'declined'; proposalId: string }
  | { outcome: 'expired'; proposalId: string }
  /** No pending proposal with that id (already used, replaced, or never made). */
  | { outcome: 'unknown'; proposalId: string };

export interface LucyStandingOrderRouteBody {
  conversationId: string;
  proposalId: string;
}

export function describeStandingOrderOutcome(outcome: LucyStandingOrderOutcome): string {
  switch (outcome.outcome) {
    case 'saved':
      return 'Saved as a standing order';
    case 'refused':
      return outcome.reason;
    case 'declined':
      return 'Not saved';
    case 'expired':
      return 'That request timed out';
    case 'unknown':
      return 'That request is no longer waiting';
  }
}
