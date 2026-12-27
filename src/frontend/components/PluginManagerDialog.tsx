import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  pluginNameFromId,
  pluginMarketplaceFromId,
  OWN_SESSION_BLAST_RADIUS,
  type ManagedPlugin,
  type PluginEnablement,
  type PluginStaleness,
  type ConfigDriftSurface,
  type OwnSessionScope,
  AUTO_UPDATE_POLICIES,
  type AutoUpdatePolicy,
  type AutoUpdateSurface,
  type AutoUpdatePluginView,
  type AutoUpdateDecision,
} from '../../shared/contracts/plugins.js';
import {
  getPlugins,
  updatePlugin,
  getConfigDrift,
  ownSessionSetEnablement,
  ownSessionInstall,
  getAutoUpdateSurface,
  setAutoUpdatePolicy,
  rollbackAutoUpdate,
  dismissAutoUpdateBanner,
} from '../api/index.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';

interface PluginManagerDialogProps {
  isOpen: boolean;
  onClose: () => void;
  /**
   * Restart a drifted Kookr-managed session (RFC "Surfacing reload drift").
   * Wired by the parent to the existing relaunch flow; when absent, the drift
   * panel lists stale sessions without a restart button.
   */
  onRestartSession?: (taskId: string) => void;
  /** Open the Open Artifacts detection and setup wizard. */
  onOpenOpenArtifacts?: () => void;
}

const ENABLEMENT_LABEL: Record<PluginEnablement, string> = {
  enabled: 'Enabled',
  disabled: 'Disabled',
  default: 'Default',
};

function enablementTitle(state: PluginEnablement): string {
  switch (state) {
    case 'enabled':
      return 'Explicitly enabled in your Claude settings';
    case 'disabled':
      return 'Explicitly disabled in your Claude settings';
    case 'default':
      return 'No explicit setting — Claude Code applies its native default';
  }
}

function stalenessLabel(s: PluginStaleness): string {
  if (s.state === 'behind') return 'Update available';
  if (s.state === 'current') return 'Up to date';
  return 'Unknown';
}

function decisionSummary(d: AutoUpdateDecision): string {
  let out = d.state as string;
  if (d.reason) {
    out += ` · ${d.reason}`;
    if (d.reason === 'busy' && d.busyTaskIds) {
      const n = d.busyTaskIds.length;
      out += `: ${n} task${n === 1 ? '' : 's'}`;
    }
  }
  if (d.fromVersion || d.toVersion) out += ` · v${d.fromVersion ?? '—'} → v${d.toVersion ?? '—'}`;
  return out;
}

/** A mutating own-session action staged behind the blast-radius disclosure (R4). */
interface PendingAction {
  title: string;
  /** Extra confirmation note, e.g. for `uninstallGuard` plugins (never one-click). */
  extraNote?: string;
  run: () => Promise<{ error?: string } | void>;
}

/**
 * Plugin Manager (RFC Layer 1 read model + Layer "Own-session assist (G3)/R4").
 * Lists every installed plugin with tri-state enablement, staleness, token cost,
 * and per-plugin update. P3 adds own-session mutations — enable/disable (inverse
 * single-key settings edit) and install — each gated behind the blast-radius +
 * `/reload-plugins` disclosure, plus the config-epoch reload-drift surface. No
 * per-skill toggles ship (R3a): the skills panel stays read-only elsewhere.
 */
export function PluginManagerDialog({ isOpen, onClose, onRestartSession, onOpenOpenArtifacts }: PluginManagerDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  useEscapeToClose(onClose);
  useDialogFocus({ dialogRef, initialFocusRef: closeButtonRef });

  const [plugins, setPlugins] = useState<ManagedPlugin[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [drift, setDrift] = useState<ConfigDriftSurface | null>(null);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [autoUpdate, setAutoUpdate] = useState<AutoUpdateSurface | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const { ok, body } = await getPlugins();
      if (!ok) {
        setLoadError('Could not load plugins.');
        return;
      }
      setPlugins(body.plugins);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDrift = useCallback(async () => {
    try {
      setDrift(await getConfigDrift());
    } catch {
      setDrift(null); // drift is advisory — never block the dialog on it
    }
  }, []);

  const loadAutoUpdate = useCallback(async () => {
    try {
      const surface = await getAutoUpdateSurface();
      setAutoUpdate({
        plugins: Array.isArray(surface?.plugins) ? surface.plugins : [],
        recentDecisions: Array.isArray(surface?.recentDecisions) ? surface.recentDecisions : [],
        applyEnabled: Boolean(surface?.applyEnabled),
      });
    } catch {
      setAutoUpdate(null); // advisory — never block the dialog on it
    }
  }, []);

  useEffect(() => {
    void load();
    void loadDrift();
    void loadAutoUpdate();
  }, [load, loadDrift, loadAutoUpdate]);

  const autoUpdateViews = new Map<string, AutoUpdatePluginView>(
    (autoUpdate?.plugins ?? []).map((v) => [v.pluginId, v]),
  );

  function applyAutoUpdateView(view: AutoUpdatePluginView) {
    setAutoUpdate((prev) => {
      const base = prev ?? { plugins: [], recentDecisions: [], applyEnabled: false };
      const exists = base.plugins.some((v) => v.pluginId === view.pluginId);
      return {
        ...base,
        plugins: exists
          ? base.plugins.map((v) => (v.pluginId === view.pluginId ? view : v))
          : [...base.plugins, view],
      };
    });
  }

  /** Run an auto-update route and fold the returned view into state. Returns an error message on failure. */
  async function runAutoUpdate(
    id: string,
    call: Promise<{ ok: boolean; body: unknown }>,
    fallback: string,
  ): Promise<string | null> {
    clearRowError(id);
    try {
      const { ok, body } = await call;
      const b = body as { status?: string; plugin?: AutoUpdatePluginView; error?: string } | null;
      if (ok && b && b.status === 'ok' && b.plugin) {
        applyAutoUpdateView(b.plugin);
        return null;
      }
      const message = b?.error ?? fallback;
      setRowError((prev) => ({ ...prev, [id]: message }));
      return message;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setRowError((prev) => ({ ...prev, [id]: message }));
      return message;
    }
  }

  function stageRollback(id: string) {
    setPending({
      title: `Roll back ${pluginNameFromId(id)} to its pre-update snapshot`,
      extraNote:
        'Sessions started after the update keep running the newer version — rolling back after new sessions started needs a restart of those sessions.',
      run: async () => {
        const error = await runAutoUpdate(id, rollbackAutoUpdate(id), 'Rollback failed.');
        void loadDrift(); // a rollback bumps the config epoch
        if (error) return { error };
      },
    });
  }

  function clearRowError(id: string) {
    setRowError((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }

  async function onUpdate(id: string) {
    if (busyId) return;
    setBusyId(id);
    clearRowError(id);
    try {
      const { ok, body } = await updatePlugin(id);
      if (ok && body && 'status' in body && body.status === 'updated') {
        setPlugins((prev) => (prev ? prev.map((p) => (p.id === id ? body.plugin : p)) : prev));
        void loadDrift(); // an update bumps the epoch
      } else {
        const err = body as { error?: string } | null;
        setRowError((prev) => ({ ...prev, [id]: err?.error ?? 'Update failed.' }));
      }
    } catch (err) {
      setRowError((prev) => ({ ...prev, [id]: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusyId(null);
    }
  }

  /** Stage an own-session enable/disable/reset behind the disclosure. */
  function stageEnablement(p: ManagedPlugin, value: boolean | null) {
    const name = pluginNameFromId(p.id);
    const verb = value === null ? 'Reset to default' : value ? 'Enable' : 'Disable';
    setPending({
      title: `${verb} ${name} for your own sessions`,
      ...(p.uninstallGuard
        ? { extraNote: `Kookr depends on ${name}. Disabling it removes capabilities Kookr relies on — confirm you intend this.` }
        : {}),
      run: async () => {
        clearRowError(p.id);
        const scope: OwnSessionScope = 'user';
        try {
          const { ok, body } = await ownSessionSetEnablement({ pluginId: p.id, value, scope });
          if (ok && body && 'status' in body && body.status === 'applied') {
            setPlugins((prev) =>
              prev ? prev.map((x) => (x.id === p.id ? { ...x, enablement: body.enablement } : x)) : prev,
            );
            void loadDrift();
            return;
          }
          const err = body as { error?: string } | null;
          const message = err?.error ?? 'Change failed.';
          setRowError((prev) => ({ ...prev, [p.id]: message }));
          return { error: message };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          setRowError((prev) => ({ ...prev, [p.id]: message }));
          return { error: message };
        }
      },
    });
  }

  async function confirmPending() {
    if (!pending || confirming) return;
    setConfirming(true);
    try {
      await pending.run();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setLoadError((prev) => prev ?? message);
    } finally {
      setConfirming(false);
      setPending(null);
    }
  }

  // --- Add-a-plugin form state ---
  const [showInstall, setShowInstall] = useState(false);
  const [installId, setInstallId] = useState('');
  const [installSource, setInstallSource] = useState('');
  const [installEnable, setInstallEnable] = useState(true);
  const [installError, setInstallError] = useState<string | null>(null);

  function stageInstall() {
    const pluginId = installId.trim();
    if (!pluginId.includes('@')) {
      setInstallError('Enter a full plugin id: <name>@<marketplace>.');
      return;
    }
    setInstallError(null);
    const source = installSource.trim();
    setPending({
      title: `Install ${pluginNameFromId(pluginId)} for your own sessions`,
      run: async () => {
        try {
          const { ok, body } = await ownSessionInstall({
            pluginId,
            ...(source ? { marketplaceSource: source } : {}),
            enableAfterInstall: installEnable,
            scope: 'user',
          });
          if (ok && body && 'status' in body && body.status === 'applied') {
            setInstallId('');
            setInstallSource('');
            setShowInstall(false);
            void load();
            void loadDrift();
            return;
          }
          const err = body as { error?: string } | null;
          const message = err?.error ?? 'Install failed.';
          setInstallError(message);
          return { error: message };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          setInstallError(message);
          return { error: message };
        }
      },
    });
  }

  return (
    <div
      className="dialog-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="dialog plugin-manager-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="plugin-manager-dialog-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="dialog-header">
          <h3 id="plugin-manager-dialog-title">Plugins &amp; skills</h3>
          <button
            ref={closeButtonRef}
            className="dialog-close"
            onClick={onClose}
            aria-label="Close plugin manager"
          >
            &times;
          </button>
        </div>

        <p style={{ marginTop: 8, color: 'var(--text-secondary)', fontSize: 13 }}>
          Every Claude Code plugin installed on this machine. Changes here affect your own sessions.
        </p>

        {onOpenOpenArtifacts && (
          <div style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn-secondary"
              onClick={onOpenOpenArtifacts}
              data-testid="open-artifacts-wizard-trigger"
            >
              Open Artifacts setup wizard
            </button>
          </div>
        )}

        {/* Reload-drift surface (RFC "Surfacing reload drift"). */}
        {drift && drift.staleCount > 0 && (
          <div
            className="plugin-drift-panel"
            role="status"
            style={{
              marginTop: 10,
              padding: '8px 10px',
              borderRadius: 6,
              background: 'var(--surface-2, #2a2a2a)',
              fontSize: 13,
            }}
          >
            <div style={{ fontWeight: 600 }}>
              {drift.staleCount} session{drift.staleCount === 1 ? '' : 's'} started before your last change
            </div>
            <ul style={{ listStyle: 'none', padding: 0, margin: '6px 0 0' }}>
              {drift.staleSessions.map((s) => (
                <li key={s.taskId} style={{ display: 'flex', justifyContent: 'space-between', gap: 8, padding: '2px 0' }}>
                  <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {s.title ?? s.taskId}{' '}
                    <span style={{ color: 'var(--text-secondary)' }}>(epoch {s.startedEpoch})</span>
                  </span>
                  {onRestartSession && (
                    <button className="linkish" onClick={() => onRestartSession(s.taskId)}>
                      Restart
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <div style={{ marginTop: 6, color: 'var(--text-secondary)', fontSize: 12 }}>
              {drift.externalCoverageNote}
            </div>
          </div>
        )}

        {/* Blast-radius disclosure, shown BEFORE any own-session mutation applies (R4). */}
        {pending && (
          <div
            className="plugin-confirm-panel"
            role="alertdialog"
            aria-label="Confirm change"
            style={{
              marginTop: 10,
              padding: '10px 12px',
              borderRadius: 6,
              border: '1px solid var(--border, #444)',
              background: 'var(--surface-2, #2a2a2a)',
              fontSize: 13,
            }}
          >
            <div style={{ fontWeight: 600 }}>{pending.title}</div>
            <div style={{ marginTop: 6 }}>{OWN_SESSION_BLAST_RADIUS}</div>
            {pending.extraNote && (
              <div style={{ marginTop: 6, color: 'var(--yellow, #e0b000)' }}>{pending.extraNote}</div>
            )}
            <div style={{ marginTop: 10, display: 'flex', gap: 8 }}>
              <button className="btn-primary" onClick={() => void confirmPending()} disabled={confirming}>
                {confirming ? 'Applying…' : 'Apply'}
              </button>
              <button className="btn-secondary" onClick={() => setPending(null)} disabled={confirming}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {loading && <p style={{ color: 'var(--text-secondary)' }}>Loading plugins…</p>}

        {loadError && (
          <div style={{ marginTop: 12, color: 'var(--red)', fontSize: 13 }} role="alert">
            {loadError}{' '}
            <button className="linkish" onClick={() => void load()}>
              Retry
            </button>
          </div>
        )}

        {!loading && !loadError && plugins && plugins.length === 0 && (
          <p style={{ color: 'var(--text-secondary)' }}>
            No plugins installed. Add one below or from Claude Code&rsquo;s <code>/plugin</code> menu.
          </p>
        )}

        {!loading && !loadError && plugins && plugins.length > 0 && (
          <ul className="plugin-manager-list" style={{ listStyle: 'none', padding: 0, margin: '12px 0 0' }}>
            {plugins.map((p) => {
              const name = pluginNameFromId(p.id);
              const marketplace = pluginMarketplaceFromId(p.id);
              const behind = p.staleness.state === 'behind';
              const isBusy = busyId === p.id;
              const auView = autoUpdateViews.get(p.id);
              const auPolicy: AutoUpdatePolicy = auView?.policy ?? 'off';
              const auLast = auView?.lastDecision ?? null;
              const auBanner = auView?.banner ?? null;
              return (
                <li
                  key={p.id}
                  className="plugin-manager-row"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    gap: 12,
                    padding: '10px 0',
                    borderTop: '1px solid var(--border, #333)',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>
                      {name}
                      {p.uninstallGuard && (
                        <span title="Kookr depends on this plugin — it won't offer a one-click uninstall" style={{ marginLeft: 6 }}>
                          🛡
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      {marketplace ? <span>{marketplace}</span> : <span title="This plugin's marketplace is not registered in known_marketplaces.json">marketplace unknown</span>}
                      {' · '}
                      <span>v{p.installedVersion ?? '—'}</span>
                      {p.availableVersion && p.availableVersion !== p.installedVersion && (
                        <span> → v{p.availableVersion}</span>
                      )}
                      {typeof p.alwaysOnTokens === 'number' && (
                        <span> · ~{p.alwaysOnTokens.toLocaleString()} always-on tok</span>
                      )}
                    </div>
                    <div style={{ fontSize: 12, marginTop: 2 }}>
                      <span className={`plugin-enablement plugin-enablement-${p.enablement}`} title={enablementTitle(p.enablement)}>
                        {ENABLEMENT_LABEL[p.enablement]}
                      </span>
                      {' · '}
                      <span
                        className={`plugin-staleness plugin-staleness-${p.staleness.state}`}
                        title={`${p.staleness.reason ?? ''} (source: ${p.staleness.source}, checked ${p.staleness.observedAt})`.trim()}
                      >
                        {stalenessLabel(p.staleness)}
                      </span>
                    </div>
                    {p.marketplaceRegistered && (
                      <div className="plugin-auto-update" style={{ marginTop: 6, fontSize: 12 }}>
                        <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                          <span style={{ color: 'var(--text-secondary)' }}>Auto-update</span>
                          <select
                            aria-label={`Auto-update policy for ${name}`}
                            value={auPolicy}
                            disabled={Boolean(busyId) || Boolean(pending)}
                            onChange={(e) =>
                              void runAutoUpdate(p.id, setAutoUpdatePolicy(p.id, e.target.value as AutoUpdatePolicy), 'Could not change auto-update policy.')
                            }
                          >
                            {AUTO_UPDATE_POLICIES.map((pol) => (
                              <option key={pol} value={pol}>
                                {pol}
                              </option>
                            ))}
                          </select>
                        </label>
                        {auView && (
                          <span
                            style={{ marginLeft: 8, color: 'var(--text-secondary)' }}
                            title="Whether Claude Code's own updater is active for this plugin's marketplace (Kookr pins it off while it manages the plugin)"
                          >
                            · Claude&rsquo;s updater: {auView.nativeAutoUpdate ? 'on' : 'off'}
                          </span>
                        )}
                        {auView?.rollbackAvailable && (
                          <button
                            className="linkish"
                            style={{ marginLeft: 8 }}
                            disabled={Boolean(busyId) || Boolean(pending)}
                            onClick={() => stageRollback(p.id)}
                            title="Restore the snapshot taken before the last auto-update"
                          >
                            Rollback
                          </button>
                        )}
                        {auLast && (
                          <div style={{ marginTop: 2, color: 'var(--text-secondary)' }} title={`Evaluated ${auLast.evaluatedAt}`}>
                            Last: {decisionSummary(auLast)}
                          </div>
                        )}
                        {auBanner && (
                          <div
                            className="plugin-auto-update-banner"
                            role={auBanner.kind === 'post-session' ? 'status' : 'alert'}
                            style={{
                              marginTop: 4,
                              padding: '6px 8px',
                              borderRadius: 6,
                              border: `1px solid ${auBanner.kind === 'post-session' ? 'var(--yellow, #e0b000)' : 'var(--red)'}`,
                              color: auBanner.kind === 'post-session' ? 'var(--yellow, #e0b000)' : 'var(--red)',
                            }}
                          >
                            <div>{auBanner.message}</div>
                            {auBanner.kind === 'post-session' && (
                              <div style={{ marginTop: 2 }}>
                                Sessions on the newer version need a restart — see the panel above.
                              </div>
                            )}
                            <button
                              className="linkish"
                              style={{ marginTop: 2 }}
                              onClick={() => void runAutoUpdate(p.id, dismissAutoUpdateBanner(p.id), 'Could not dismiss banner.')}
                            >
                              Dismiss
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                    {rowError[p.id] && (
                      <div style={{ fontSize: 12, color: 'var(--red)', marginTop: 4 }} role="alert">
                        {rowError[p.id]}
                      </div>
                    )}
                  </div>
                  <div style={{ flexShrink: 0, display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-end' }}>
                    {/* Own-session enable/disable (settings edit — works even when the marketplace is unregistered). */}
                    <div style={{ display: 'flex', gap: 6 }}>
                      {p.enablement !== 'enabled' && (
                        <button className="btn-secondary" disabled={Boolean(busyId) || Boolean(pending)} onClick={() => stageEnablement(p, true)}>
                          Enable
                        </button>
                      )}
                      {p.enablement !== 'disabled' && (
                        <button className="btn-secondary" disabled={Boolean(busyId) || Boolean(pending)} onClick={() => stageEnablement(p, false)}>
                          Disable
                        </button>
                      )}
                      {p.enablement !== 'default' && (
                        <button className="linkish" disabled={Boolean(busyId) || Boolean(pending)} onClick={() => stageEnablement(p, null)} title="Remove the explicit setting (native default)">
                          Reset
                        </button>
                      )}
                    </div>
                    {/* Update — a marketplace-scoped action; degrade to /plugin when the marketplace is unregistered (R: degrade, don't error). */}
                    {p.marketplaceRegistered ? (
                      <button
                        className="btn-secondary"
                        onClick={() => void onUpdate(p.id)}
                        disabled={!behind || isBusy || Boolean(busyId) || Boolean(pending)}
                        title={behind ? 'Update this plugin' : 'No update available'}
                      >
                        {isBusy ? 'Updating…' : 'Update'}
                      </button>
                    ) : (
                      <span
                        className="plugin-degraded"
                        style={{ fontSize: 12, color: 'var(--text-secondary)' }}
                        title="This plugin's marketplace is not registered with Kookr — manage updates from Claude Code's /plugin menu"
                      >
                        Open in <code>/plugin</code>
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}

        {/* Read-only auto-update audit trail. */}
        {!loading && !loadError && autoUpdate && (
          <div className="plugin-auto-update-activity" style={{ marginTop: 14, borderTop: '1px solid var(--border, #333)', paddingTop: 10, fontSize: 12 }}>
            <div style={{ fontWeight: 600 }}>Recent auto-update activity</div>
            {!autoUpdate.applyEnabled && (
              <div role="status" style={{ marginTop: 4, color: 'var(--text-secondary)' }}>
                Automatic applying is disabled (KOOKR_PLUGIN_AUTO_UPDATE is off) — policies are advisory / notify-only.
              </div>
            )}
            {autoUpdate.recentDecisions.length === 0 ? (
              <div style={{ marginTop: 4, color: 'var(--text-secondary)' }}>No recent activity.</div>
            ) : (
              <ul style={{ listStyle: 'none', padding: 0, margin: '4px 0 0', color: 'var(--text-secondary)' }}>
                {autoUpdate.recentDecisions.slice(0, 10).map((d, i) => (
                  <li key={`${d.pluginId}-${d.evaluatedAt}-${i}`}>
                    {d.pluginId} · {d.state}
                    {d.reason ? ` · ${d.reason}` : ''} · {d.evaluatedAt}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* Add a plugin for your own sessions (own-session install). */}
        {!loading && !loadError && (
          <div style={{ marginTop: 14, borderTop: '1px solid var(--border, #333)', paddingTop: 10 }}>
            {!showInstall ? (
              <button className="linkish" onClick={() => setShowInstall(true)}>
                + Add a plugin
              </button>
            ) : (
              <div className="plugin-install-form" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <input
                  aria-label="Plugin id"
                  placeholder="plugin id, e.g. stripe@anthropic-plugin-directory"
                  value={installId}
                  onChange={(e) => setInstallId(e.target.value)}
                />
                <input
                  aria-label="Marketplace source (optional)"
                  placeholder="marketplace source (optional), e.g. owner/repo"
                  value={installSource}
                  onChange={(e) => setInstallSource(e.target.value)}
                />
                <label style={{ fontSize: 12, display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input type="checkbox" checked={installEnable} onChange={(e) => setInstallEnable(e.target.checked)} />
                  Enable after installing
                </label>
                {installError && (
                  <div style={{ fontSize: 12, color: 'var(--red)' }} role="alert">
                    {installError}
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8 }}>
                  <button className="btn-secondary" disabled={Boolean(pending)} onClick={stageInstall}>
                    Install
                  </button>
                  <button className="linkish" onClick={() => { setShowInstall(false); setInstallError(null); }}>
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
