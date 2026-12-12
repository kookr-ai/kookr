import React, { useEffect, useState } from 'react';
import { getSettings, saveSettings } from '../api/settings.js';

/**
 * Settings → Accounts: the ordered list behind automatic account failover
 * (`claudeAccountFailoverOrder`, issue #4240). Empty means off. Only accounts
 * in the list are ever used, in this order.
 */

type SettingsBody = { claudeAccountFailoverOrder?: string[]; error?: string } & Record<string, unknown>;

export function ClaudeFailoverOrder({
  accountNames,
  onSaved,
}: {
  accountNames: string[];
  /** Called with the persisted list after a save succeeds so a hosting settings form stays in sync. */
  onSaved?: (order: string[]) => void;
}): React.ReactElement {
  const [order, setOrder] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    getSettings<SettingsBody>()
      .then((settings) => { if (!cancelled) setOrder(settings.claudeAccountFailoverOrder ?? []); })
      .catch(() => { if (!cancelled) setError('Could not load the failover list.'); });
    return () => { cancelled = true; };
  }, []);

  async function save(next: string[]) {
    setBusy(true);
    setError(null);
    try {
      // Save the whole settings document with only this field changed, as the
      // settings dialog does, so nothing else is overwritten.
      const current = await getSettings<SettingsBody>();
      const result = await saveSettings<SettingsBody>({ ...current, claudeAccountFailoverOrder: next });
      if (!result.ok) setError(result.body?.error ?? 'Could not save the failover list.');
      else {
        const savedOrder = result.body.claudeAccountFailoverOrder ?? [];
        setOrder(savedOrder);
        onSaved?.(savedOrder);
        window.dispatchEvent(new CustomEvent('kookr:settings-updated', { detail: result.body }));
      }
    } catch {
      setError('Could not save the failover list.');
    } finally {
      setBusy(false);
    }
  }

  function move(index: number, by: -1 | 1) {
    if (!order) return;
    const next = [...order];
    const target = index + by;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target]!, next[index]!];
    void save(next);
  }

  const listed = order ?? [];
  const unlisted = accountNames.filter((name) => !listed.includes(name));

  return (
    <div className="settings-section" data-testid="claude-failover-order">
      <div className="settings-section-title">Switch to the next account automatically</div>
      <div className="settings-desc">
        Off while this list is empty. When the account a running task is on hits its usage limit, Kookr moves the
        task to the first account below that it has not run on yet, and moves it back once the first account has reset.
        Only accounts in this list are used.
      </div>
      {order === null && !error && <div className="settings-loading">Loading...</div>}
      {error && <div className="settings-error" role="alert">{error}</div>}
      {order !== null && (
        <>
          <ol className="claude-failover-list" aria-label="Failover order">
            {listed.map((name, index) => (
              <li key={name} className="settings-row" data-testid={`claude-failover-item-${name}`}>
                <span className="claude-account-name">{name}</span>
                <button type="button" className="settings-button secondary" disabled={busy || index === 0} onClick={() => move(index, -1)} aria-label={`Move ${name} up`}>Up</button>
                <button type="button" className="settings-button secondary" disabled={busy || index === listed.length - 1} onClick={() => move(index, 1)} aria-label={`Move ${name} down`}>Down</button>
                <button type="button" className="settings-button secondary" disabled={busy} onClick={() => { void save(listed.filter((n) => n !== name)); }} aria-label={`Remove ${name} from the list`}>Remove</button>
              </li>
            ))}
          </ol>
          {listed.length === 0 && <div className="settings-desc">Automatic failover is off.</div>}
          {unlisted.map((name) => (
            <button
              key={name}
              type="button"
              className="settings-button"
              disabled={busy}
              onClick={() => { void save([...listed, name]); }}
            >
              Add {name}
            </button>
          ))}
        </>
      )}
    </div>
  );
}
