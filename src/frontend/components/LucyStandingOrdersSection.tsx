import React, { useEffect, useState } from 'react';
import { addStandingOrder, loadStandingOrders, removeStandingOrder, type StandingOrderItem } from '../avatar/lucy-standing-orders.js';

/**
 * Settings: the standing orders Lucy reads before every answer (issue #4394). Only written here, or from
 * a card she shows when you tell her to always do something; she has no way to add one by herself.
 */
export function LucyStandingOrdersSection(): React.ReactElement | null {
  const [orders, setOrders] = useState<StandingOrderItem[] | null>(null);
  const [limits, setLimits] = useState({ maxOrders: 25, maxChars: 200 });
  const [draft, setDraft] = useState('');
  const [problem, setProblem] = useState('');
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    let live = true;
    void loadStandingOrders().then((list) => {
      if (!live || !list) return;
      setOrders(list.orders);
      setLimits({ maxOrders: list.maxOrders, maxChars: list.maxChars });
    });
    return () => { live = false; };
  }, []);

  // Not available (her conversation is off, or an older server): nothing to show.
  if (orders === null) return null;

  async function add() {
    // One request at a time, so a double click cannot add the same order twice.
    if (adding) return;
    setAdding(true);
    const result = await addStandingOrder(draft);
    setAdding(false);
    if ('error' in result) { setProblem(result.error); return; }
    setProblem('');
    setDraft('');
    setOrders(result.orders);
  }

  async function remove(id: string) {
    const next = await removeStandingOrder(id);
    if (next) { setOrders(next); setProblem(''); }
    else setProblem('Could not remove that. Try again.');
  }

  return (
    <div className="settings-row settings-row-fieldset" data-testid="lucy-standing-orders">
      <div className="settings-row-info">
        <span className="settings-label">Lucy standing orders</span>
        <span className="settings-desc">
          Lasting preferences she reads before every answer, for example &ldquo;Use Codex for research tasks&rdquo;. They never let her do more than you allow above.
          Up to {limits.maxOrders}, each at most {limits.maxChars} characters.
        </span>
      </div>
      {orders.map((order) => (
        <div key={order.id} className="settings-quiet-hours-times" data-testid="lucy-standing-order">
          <span className="settings-desc">{order.text}</span>
          <button type="button" className="settings-button secondary" onClick={() => void remove(order.id)}>Remove</button>
        </div>
      ))}
      <div className="settings-quiet-hours-times">
        <input
          type="text"
          className="settings-input"
          aria-label="New standing order"
          value={draft}
          maxLength={limits.maxChars}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button type="button" className="settings-button" disabled={!draft.trim() || adding} onClick={() => void add()}>Add</button>
      </div>
      {problem && <span className="settings-desc" role="alert" data-testid="lucy-standing-orders-problem">{problem}</span>}
    </div>
  );
}
