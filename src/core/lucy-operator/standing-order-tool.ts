/**
 * `propose_standing_order`: how Lucy offers to remember a lasting preference the operator just stated
 * ("from now on use Codex for research tasks"). A signal and nothing more, like `propose_launch`: it has
 * no arguments, the server takes the order from the operator's own sentence, and only a click on the card
 * saves it. Whatever the model puts in the call is never read, so text an agent wrote cannot become a
 * standing order through her.
 */

import type { LlmFunctionTool } from '../llm-types.js';
import { LUCY_PROPOSE_STANDING_ORDER_TOOL } from '../../shared/contracts/lucy-turn.js';
import type { LucyStandingOrderProposalView } from '../../shared/contracts/lucy-standing-order.js';

export const LUCY_PROPOSE_STANDING_ORDER: LlmFunctionTool = {
  type: 'function',
  function: {
    name: LUCY_PROPOSE_STANDING_ORDER_TOOL,
    description:
      'Call this when the operator tells you something to always do from now on, a lasting preference about how you work with them ("always", "from now on", "remember that"). It takes no arguments: Kookr takes their own sentence and shows them a card; nothing is saved until they press Remember. Do not call it for a one-off request.',
    parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
};

export type LucyStandingOrderProposeResult =
  | { ok: true; proposal: LucyStandingOrderProposalView; say: string }
  | { ok: false; say: string; why: string };

export interface LucyStandingOrderPort {
  /** `operatorWords` are the operator's own messages of this conversation, oldest first, ending with the current one. */
  propose(input: { conversationId: string; operatorWords: readonly string[] }): Promise<LucyStandingOrderProposeResult>;
}
