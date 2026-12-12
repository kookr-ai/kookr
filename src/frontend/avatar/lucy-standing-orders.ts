/**
 * The dashboard side of Lucy's standing orders (issue #4394): the list in Settings, and the Remember /
 * Not now buttons on the card she shows when she offers to keep a preference. Every call returns
 * `undefined` or `null` instead of throwing, so a failed request leaves the screen as it was.
 */
import {
  LUCY_STANDING_ORDER_CONFIRM_PATH,
  LUCY_STANDING_ORDER_DECLINE_PATH,
  type LucyStandingOrderOutcome,
} from '../../shared/contracts/lucy-standing-order.js';

type Fetcher = typeof fetch;
const LIST_PATH = '/api/lucy/standing-orders';

export interface StandingOrderItem { id: string; text: string; createdAt: number }
export interface StandingOrderList { orders: StandingOrderItem[]; maxOrders: number; maxChars: number }

const call = (fetcher: Fetcher | undefined): Fetcher => fetcher ?? ((input, init) => fetch(input, init));

export async function loadStandingOrders(fetcher?: Fetcher): Promise<StandingOrderList | undefined> {
  try {
    const response = await call(fetcher)(LIST_PATH, { headers: { Accept: 'application/json' } });
    if (!response.ok) return undefined;
    const body = (await response.json()) as Partial<StandingOrderList>;
    return Array.isArray(body.orders) ? { orders: body.orders, maxOrders: body.maxOrders ?? 25, maxChars: body.maxChars ?? 200 } : undefined;
  } catch {
    return undefined;
  }
}

/** The list after the change, or the server's one-sentence reason it was refused. */
export async function addStandingOrder(text: string, fetcher?: Fetcher): Promise<{ orders: StandingOrderItem[] } | { error: string }> {
  try {
    const response = await call(fetcher)(LIST_PATH, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
    const body = (await response.json().catch(() => null)) as { orders?: StandingOrderItem[]; message?: string } | null;
    if (response.ok && Array.isArray(body?.orders)) return { orders: body.orders };
    return { error: typeof body?.message === 'string' ? body.message : 'Could not save that. Try again.' };
  } catch {
    return { error: 'Could not save that. Try again.' };
  }
}

export async function removeStandingOrder(id: string, fetcher?: Fetcher): Promise<StandingOrderItem[] | undefined> {
  try {
    const response = await call(fetcher)(`${LIST_PATH}/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { orders?: StandingOrderItem[] };
    return Array.isArray(body.orders) ? body.orders : undefined;
  } catch {
    return undefined;
  }
}

/** Press Remember (`confirm`) or Not now (`decline`) on the card. `null` when the server could not be reached. */
export async function answerStandingOrderCard(verb: 'confirm' | 'decline', conversationId: string, proposalId: string, fetcher?: Fetcher): Promise<LucyStandingOrderOutcome | null> {
  try {
    const response = await call(fetcher)(verb === 'confirm' ? LUCY_STANDING_ORDER_CONFIRM_PATH : LUCY_STANDING_ORDER_DECLINE_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ conversationId, proposalId }),
    });
    if (!response.ok) return null;
    return (await response.json()) as LucyStandingOrderOutcome;
  } catch {
    return null;
  }
}
