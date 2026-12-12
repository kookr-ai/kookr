import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { STANDING_ORDER_PROPOSAL_TTL_MS, createStandingOrderProposals } from './standing-order-proposals.js';
import { MAX_STANDING_ORDER_CHARS, MAX_STANDING_ORDERS, createStandingOrdersStore } from './standing-orders-store.js';

const SECRET = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_'); // pragma: allowlist secret

let dir: string;
let clock: number;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lucy-proposals-')); clock = 1_000_000; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup() {
  const store = createStandingOrdersStore({ filePath: join(dir, 'o.json'), warn: () => {} });
  let n = 0;
  const proposals = createStandingOrderProposals({ store, now: () => clock, newId: () => `p${++n}` });
  return { store, proposals };
}
const words = ['What is running?', 'From now on, use Codex for research tasks.'];

describe('standing order proposals', () => {
  test('the proposal is the operator\'s latest sentence, and nothing is saved until confirmed', async () => {
    const { store, proposals } = setup();
    const result = await proposals.propose({ conversationId: 'typed-a', operatorWords: words });
    expect(result).toMatchObject({ ok: true, proposal: { id: 'p1', text: 'From now on, use Codex for research tasks.' } });
    expect(store.list()).toEqual([]);
    expect(await proposals.confirm('typed-a', 'p1')).toMatchObject({ outcome: 'saved', text: 'From now on, use Codex for research tasks.' });
    expect(store.list().map((o) => o.text)).toEqual(['From now on, use Codex for research tasks.']);
  });

  test('a proposal is used once, and only in the conversation that made it', async () => {
    const { store, proposals } = setup();
    await proposals.propose({ conversationId: 'typed-a', operatorWords: words });
    expect(await proposals.confirm('typed-b', 'p1')).toEqual({ outcome: 'unknown', proposalId: 'p1' });
    expect(await proposals.confirm('typed-a', 'p1')).toMatchObject({ outcome: 'saved' });
    expect(await proposals.confirm('typed-a', 'p1')).toEqual({ outcome: 'unknown', proposalId: 'p1' });
    expect(store.list()).toHaveLength(1);
  });

  test('a new proposal replaces the old one, and declining saves nothing', async () => {
    const { store, proposals } = setup();
    await proposals.propose({ conversationId: 'typed-a', operatorWords: words });
    await proposals.propose({ conversationId: 'typed-a', operatorWords: ['Always answer in one sentence'] });
    expect(await proposals.confirm('typed-a', 'p1')).toEqual({ outcome: 'unknown', proposalId: 'p1' });
    expect(proposals.decline('typed-a', 'p2')).toEqual({ outcome: 'declined', proposalId: 'p2' });
    expect(store.list()).toEqual([]);
  });

  test('a proposal that waited too long expires and saves nothing', async () => {
    const { store, proposals } = setup();
    await proposals.propose({ conversationId: 'typed-a', operatorWords: words });
    clock += STANDING_ORDER_PROPOSAL_TTL_MS + 1;
    expect(await proposals.confirm('typed-a', 'p1')).toEqual({ outcome: 'expired', proposalId: 'p1' });
    expect(store.list()).toEqual([]);
  });

  test('an empty or too long sentence and a full list make no proposal', async () => {
    const { store, proposals } = setup();
    expect(await proposals.propose({ conversationId: 'c', operatorWords: ['   '] })).toMatchObject({ ok: false, why: 'empty' });
    expect(await proposals.propose({ conversationId: 'c', operatorWords: ['word '.repeat(60)] })).toMatchObject({ ok: false, why: 'too_long' });
    for (let i = 0; i < MAX_STANDING_ORDERS; i += 1) await store.add(`order ${i}`);
    expect(await proposals.propose({ conversationId: 'c', operatorWords: words })).toMatchObject({ ok: false, why: 'full' });
  });

  test('a list that filled up after the card was shown refuses with a reason', async () => {
    const { store, proposals } = setup();
    await proposals.propose({ conversationId: 'c', operatorWords: words });
    for (let i = 0; i < MAX_STANDING_ORDERS; i += 1) await store.add(`order ${i}`);
    expect(await proposals.confirm('c', 'p1')).toMatchObject({ outcome: 'refused' });
  });

  test('hides secrets before building the proposal card and counts the 200-char limit after redaction', async () => {
    const { store, proposals } = setup();
    const withSecret = `${SECRET} ${'word '.repeat(37)}`;
    expect(withSecret.length).toBeGreaterThan(MAX_STANDING_ORDER_CHARS);
    const result = await proposals.propose({ conversationId: 'typed-a', operatorWords: [withSecret] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.proposal.text).not.toContain(SECRET);
    expect(result.proposal.text.length).toBeLessThanOrEqual(MAX_STANDING_ORDER_CHARS);
    const saved = await proposals.confirm('typed-a', result.proposal.id);
    expect(saved).toMatchObject({ outcome: 'saved', text: result.proposal.text });
    expect(store.list().map((o) => o.text)).toEqual([result.proposal.text]);
  });
});
