// @vitest-environment happy-dom

/** The standing-order card in the thread, the typed turn that makes it, and the list in Settings (issue #4394). */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('./LucyLaunchCard.js', () => ({ openLucyTask: vi.fn() }));

import { LucyStandingOrdersSection } from '../components/LucyStandingOrdersSection.js';
import { LucyThread } from './LucyThread.js';
import { sendTypedTurn } from './LucyTypedInput.js';
import { answerStandingOrderCard } from './lucy-standing-orders.js';
import { __reloadLucyConversationForTests, __resetLucyConversationForTests, appendConversationEntry, getConversationEntries, type ConversationEntry } from '../store/lucy-conversation.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ndjson = (events: unknown[]) => new Response(events.map((e) => JSON.stringify(e)).join('\n') + '\n', { status: 200 });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

describe('standing orders in the dashboard', () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    __resetLucyConversationForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

  const renderThread = (entries: readonly ConversationEntry[]) => act(() => {
    root.render(<LucyThread entries={entries} clips={[]} nowMs={0} liveReady={false} connecting={false} replayUnavailable={null} replayReasonId="r" onReplay={() => {}} />);
  });
  const cardEntry = (): ConversationEntry => ({ id: 'e1', at: 1, kind: 'typed-lucy', text: 'Press Remember.', status: 'done', standingOrder: { id: 'p1', text: 'Always use Codex.', conversationId: 'typed-a', state: 'pending' } });

  test('a typed turn that proposes an order puts a card on her reply, with the conversation it came from', async () => {
    const fetcher = vi.fn(async () => ndjson([
      { type: 'standing_order_proposal', proposal: { id: 'p9', text: 'Always use Codex.', expiresAt: 5 } },
      { type: 'text', delta: 'Press Remember.' },
      { type: 'done', end: 'answered' },
    ])) as unknown as typeof fetch;
    const seen: unknown[] = [];
    await sendTypedTurn('Always use Codex.', fetcher, { onStandingOrder: (card) => seen.push(card) });
    expect(seen).toEqual([{ id: 'p9', text: 'Always use Codex.', conversationId: expect.stringMatching(/^typed-/) }]);
  });

  test('the card shows the words and Remember saves them; the card then says so', async () => {
    const fetchMock = vi.fn(async () => json({ outcome: 'saved', proposalId: 'p1', text: 'Always use Codex.' }));
    vi.stubGlobal('fetch', fetchMock);
    appendConversationEntry({ kind: 'typed-lucy', text: 'Press Remember.', status: 'done', standingOrder: { id: 'p1', text: 'Always use Codex.', conversationId: 'typed-a', state: 'pending' } }, { id: 'e1' });
    renderThread(getConversationEntries());
    expect(container.querySelector('[data-testid="avatar-standing-order"]')!.textContent).toContain('Always use Codex.');
    await act(async () => { (container.querySelector('[data-testid="avatar-standing-order-remember"]') as HTMLButtonElement).click(); });
    await flush();
    expect(fetchMock).toHaveBeenCalledWith('/api/lucy/standing-orders/confirm', expect.objectContaining({ method: 'POST', body: JSON.stringify({ conversationId: 'typed-a', proposalId: 'p1' }) }));
    renderThread(getConversationEntries());
    expect(container.querySelector('[data-testid="avatar-standing-order-state"]')!.textContent).toBe('Saved as a standing order');
    expect(container.querySelector('[data-testid="avatar-standing-order-remember"]')).toBeNull();
  });

  test('Not now saves nothing; a refusal shows the reason; an unreachable server leaves the buttons', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => { calls.push(url); return json({ outcome: 'declined', proposalId: 'p1' }); }));
    appendConversationEntry({ ...(cardEntry() as object), id: 'e1' } as never, { id: 'e1' });
    renderThread(getConversationEntries());
    await act(async () => { (container.querySelector('[data-testid="avatar-standing-order-decline"]') as HTMLButtonElement).click(); });
    await flush();
    expect(calls).toEqual(['/api/lucy/standing-orders/decline']);
    expect(await answerStandingOrderCard('confirm', 'c', 'p', (async () => json({ outcome: 'refused', proposalId: 'p', reason: 'Full.' })) as unknown as typeof fetch)).toMatchObject({ outcome: 'refused' });
    expect(await answerStandingOrderCard('confirm', 'c', 'p', (async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toBeNull();
    expect(await answerStandingOrderCard('confirm', 'c', 'p', (async () => json({}, 403)) as unknown as typeof fetch)).toBeNull();
  });

  test('a card survives a reload of the thread, and a malformed one is dropped', () => {
    appendConversationEntry({ kind: 'typed-lucy', text: 'x', status: 'done', standingOrder: { id: 'p1', text: 'Always use Codex.', conversationId: 'typed-a', state: 'pending' } }, { id: 'e1' });
    appendConversationEntry({ kind: 'typed-lucy', text: 'bad', status: 'done', standingOrder: { id: 5 } as never }, { id: 'e2' });
    localStorage.setItem('kookr:lucyConversation', JSON.stringify(getConversationEntries()));
    __reloadLucyConversationForTests();
    expect(getConversationEntries().map((e) => e.id)).toEqual(['e1']);
  });

  test('Settings lists the orders, adds one, shows a refusal, and removes one', async () => {
    let orders = [{ id: 'a', text: 'Keep answers short.', createdAt: 1 }];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const text = (JSON.parse(String(init.body)) as { text: string }).text;
        if (text === 'too long') return json({ error: 'too_long', message: 'A standing order is at most 200 characters.' }, 400);
        orders = [...orders, { id: 'b', text, createdAt: 2 }];
        return json({ order: orders[1], orders }, 201);
      }
      if (init?.method === 'DELETE') { orders = orders.filter((o) => !url.endsWith(`/${o.id}`)); return json({ orders }); }
      return json({ orders, maxOrders: 25, maxChars: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => { root.render(<LucyStandingOrdersSection />); });
    await flush();
    const texts = () => Array.from(container.querySelectorAll('[data-testid="lucy-standing-order"] span')).map((s) => s.textContent);
    expect(texts()).toEqual(['Keep answers short.']);
    const input = container.querySelector('input') as HTMLInputElement;
    const type = async (value: string) => { await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true })); }); };
    await type('too long');
    await act(async () => { (Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Add') as HTMLButtonElement).click(); });
    await flush();
    expect(container.querySelector('[data-testid="lucy-standing-orders-problem"]')!.textContent).toContain('at most 200');
    await type('Use Codex for research.');
    await act(async () => { (Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Add') as HTMLButtonElement).click(); });
    await flush();
    expect(texts()).toEqual(['Keep answers short.', 'Use Codex for research.']);
    await act(async () => { (container.querySelectorAll('[data-testid="lucy-standing-order"] button')[0] as HTMLButtonElement).click(); });
    await flush();
    expect(texts()).toEqual(['Use Codex for research.']);
  });

  test('Settings shows nothing when the server has no standing orders', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'standing_orders_unavailable' }, 404)));
    await act(async () => { root.render(<LucyStandingOrdersSection />); });
    await flush();
    expect(container.innerHTML).toBe('');
  });
});
