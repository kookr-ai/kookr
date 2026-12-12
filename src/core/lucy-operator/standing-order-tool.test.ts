import { describe, expect, test } from 'vitest';
import { LUCY_PROPOSE_STANDING_ORDER_TOOL } from '../../shared/contracts/lucy-turn.js';
import { LUCY_PROPOSE_STANDING_ORDER } from './standing-order-tool.js';

describe('propose_standing_order', () => {
  test('takes no arguments at all, so nothing the model writes can become the order', () => {
    expect(LUCY_PROPOSE_STANDING_ORDER.function.name).toBe(LUCY_PROPOSE_STANDING_ORDER_TOOL);
    expect(LUCY_PROPOSE_STANDING_ORDER.function.parameters).toEqual({ type: 'object', properties: {}, required: [], additionalProperties: false });
  });

  test('says the operator must confirm a card and when not to call it', () => {
    const description = LUCY_PROPOSE_STANDING_ORDER.function.description ?? '';
    expect(description).toMatch(/nothing is saved until they press Remember/);
    expect(description).toMatch(/one-off/);
  });
});
