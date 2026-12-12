/**
 * The operator's standing orders to Lucy (issue #4394): short, lasting preferences such as "use Codex for
 * research tasks" or "keep answers to one sentence", kept in `lucy-standing-orders.json` in the data
 * directory and read into her instructions on every turn.
 *
 * Only the operator writes them, through the owner-only routes (`routes/lucy-standing-orders-routes.ts`,
 * which also refuse a write that does not look like the dashboard in a browser); Lucy has no tool that
 * adds, changes or removes one, so the words of a task do not reach this store. The
 * list is small on purpose ({@link MAX_STANDING_ORDERS} orders of at most {@link MAX_STANDING_ORDER_CHARS}
 * characters), and each order is passed through the same secret hiding as her history before it is kept.
 *
 * The file is owner-only and written atomically. A missing or damaged file reads as no orders.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFile } from '../../core/persistence-utils.js';
import { redactSpeechSecrets } from '../../core/task-speech-summary.js';

export const MAX_STANDING_ORDERS = 25;
export const MAX_STANDING_ORDER_CHARS = 200;
export const STANDING_ORDERS_FILE = 'lucy-standing-orders.json';

export interface LucyStandingOrder {
  id: string;
  text: string;
  createdAt: number;
}

export type AddStandingOrderResult =
  | { ok: true; order: LucyStandingOrder }
  | { ok: false; reason: 'empty' | 'too_long' | 'full' };

export interface LucyStandingOrdersStore {
  list(): LucyStandingOrder[];
  add(text: string): Promise<AddStandingOrderResult>;
  /** False when there is no order with that id. */
  remove(id: string): Promise<boolean>;
}

export const defaultStandingOrdersPath = (kookrDir: string): string => join(kookrDir, STANDING_ORDERS_FILE);

function readOrders(filePath: string, warn: (m: string) => void): LucyStandingOrder[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') warn(`could not read ${filePath}`);
    return [];
  }
  try {
    const data = JSON.parse(raw) as { orders?: unknown };
    if (!Array.isArray(data.orders)) return [];
    return data.orders
      .filter((o): o is LucyStandingOrder => typeof o === 'object' && o !== null && typeof (o as LucyStandingOrder).id === 'string' && typeof (o as LucyStandingOrder).text === 'string' && typeof (o as LucyStandingOrder).createdAt === 'number')
      .map((o) => ({ id: o.id, text: redactSpeechSecrets(o.text).replace(/\s+/g, ' ').trim().slice(0, MAX_STANDING_ORDER_CHARS), createdAt: o.createdAt }))
      .filter((o) => o.text.length > 0)
      .slice(0, MAX_STANDING_ORDERS);
  } catch {
    warn(`${filePath} is damaged; starting with no standing orders`);
    return [];
  }
}

export function createStandingOrdersStore(options: { filePath: string; now?: () => number; newId?: () => string; warn?: (m: string) => void }): LucyStandingOrdersStore {
  const now = options.now ?? Date.now;
  const newId = options.newId ?? randomUUID;
  const warn = options.warn ?? ((m: string) => console.warn(`[lucy-standing-orders] ${m}`));
  let orders = readOrders(options.filePath, warn);
  // One write at a time, so two requests cannot save over each other.
  let chain: Promise<unknown> = Promise.resolve();

  const save = async (next: LucyStandingOrder[]): Promise<void> => {
    mkdirSync(dirname(options.filePath), { recursive: true });
    await atomicWriteFile(options.filePath, JSON.stringify({ version: 1, orders: next }), { mode: 0o600 });
    orders = next;
  };
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work, work);
    chain = run.catch(() => undefined);
    return run;
  };

  return {
    list: () => orders.map((o) => ({ ...o })),
    add: (text) => serial(async () => {
      // One line: a line break could pose as the start of another section of her instructions.
      const clean = redactSpeechSecrets(text).replace(/\s+/g, ' ').trim();
      if (!clean) return { ok: false, reason: 'empty' } as const;
      if (clean.length > MAX_STANDING_ORDER_CHARS) return { ok: false, reason: 'too_long' } as const;
      if (orders.length >= MAX_STANDING_ORDERS) return { ok: false, reason: 'full' } as const;
      const order = { id: newId(), text: clean, createdAt: now() };
      await save([...orders, order]);
      return { ok: true, order } as const;
    }),
    remove: (id) => serial(async () => {
      if (!orders.some((o) => o.id === id)) return false;
      await save(orders.filter((o) => o.id !== id));
      return true;
    }),
  };
}
