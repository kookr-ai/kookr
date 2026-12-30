import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  pluginNameFromId,
  pluginMarketplaceFromId,
  OWN_SESSION_BLAST_RADIUS,
  type ManagedPlugin,
  type PluginsReadModel,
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
  apiFetch,
  getJson,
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
import { Icon, Switch } from './ui/index.js';
import '../styles/features-r3-plugins.css';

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

type PluginCategory = 'toolkit' | 'marketplace' | 'builtin';
type PluginFilter = 'all' | 'toolkit' | 'marketplace' | 'builtin' | 'updates' | 'disabled';

interface CachedPluginsSnapshot {
  plugins: ManagedPlugin[];
  fetchedAt: string | null;
}

interface PluginsFetchResult {
  ok: boolean;
  status: number;
  body: PluginsReadModel;
  fetchedAt: string | null;
}

// Module-level SWR cache so repeat opens render instantly while revalidating in background.
let pluginsClientCache: CachedPluginsSnapshot | null = null;
let autoUpdateClientCache: AutoUpdateSurface | null = null;
let driftClientCache: ConfigDriftSurface | null = null;
let inFlightPluginsRequest: Promise<PluginsFetchResult> | null = null;
let cacheEpoch = 0;

/**
 * Clear the dialog's module-level SWR cache and any shared in-flight request.
 * Exported so unit tests stay isolated between cases.
 */
export function __resetPluginsClientCacheForTests(): void {
  pluginsClientCache = null;
  autoUpdateClientCache = null;
  driftClientCache = null;
  inFlightPluginsRequest = null;
  cacheEpoch = 0;
}

function invalidatePluginsClientCache(): void {
  cacheEpoch += 1;
  pluginsClientCache = null;
  autoUpdateClientCache = null;
  driftClientCache = null;
  inFlightPluginsRequest = null;
}

function fetchPluginsWithMeta(fresh: boolean): Promise<PluginsFetchResult> {
  if (!fresh && inFlightPluginsRequest) return inFlightPluginsRequest;
  const path = fresh ? '/api/plugins?fresh=1' : '/api/plugins';
  const promise = (async (): Promise<PluginsFetchResult> => {
    const res = await apiFetch(path);
    const body = (await res.json()) as PluginsReadModel;
    const fetchedAt = res.headers?.get?.('X-Kookr-Fetched-At') ?? null;
    return { ok: res.ok, status: res.status, body, fetchedAt };
  })();
  if (fresh) return promise;
  const tracked = promise.finally(() => {
    if (inFlightPluginsRequest === tracked) {
      inFlightPluginsRequest = null;
    }
  });
  inFlightPluginsRequest = tracked;
  return tracked;
}

const BUILTIN_MARKETPLACES = new Set([
  'builtin',
  'built-in',
  'bundled',
  'claude-builtin',
  'claude-code-builtin',
  'anthropic-builtin',
]);

const ENABLEMENT_LABEL: Record<PluginEnablement, string> = {
  enabled: 'Enabled',
  disabled: 'Disabled',
  default: 'Default',
};

const ENABLEMENT_TONE: Record<PluginEnablement, string> = {
  enabled: 'pm-pill--ok',
  disabled: 'pm-pill--muted',
  default: 'pm-pill--info',
};

const SKELETON_ROWS = [0, 1, 2, 3] as const;

const FILTER_OPTIONS: ReadonlyArray<{ id: PluginFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'toolkit', label: 'Toolkit' },
  { id: 'marketplace', label: 'Marketplace' },
  { id: 'builtin', label: 'Built-in' },
  { id: 'updates', label: 'Updates' },
  { id: 'disabled', label: 'Disabled' },
];

function isUnknownVersion(version: string | null | undefined): boolean {
  if (typeof version !== 'string') return true;
  const normalized = version.trim().toLowerCase();
  return normalized === '' || normalized === 'unknown' || normalized === 'vunknown';
}

function classifyPlugin(p: ManagedPlugin): PluginCategory {
  const name = pluginNameFromId(p.id);
  const marketplace = pluginMarketplaceFromId(p.id)?.toLowerCase() ?? null;
  if (p.uninstallGuard || name === 'kookr-toolkit' || marketplace === 'kookr') {
    return 'toolkit';
  }
  if (marketplace !== null && BUILTIN_MARKETPLACES.has(marketplace)) {
    return 'builtin';
  }
  return 'marketplace';
}

function categoryLabel(category: PluginCategory): string {
  switch (category) {
    case 'toolkit':
      return 'Toolkit';
    case 'builtin':
      return 'Built-in';
    case 'marketplace':
      return 'Marketplace';
  }
}

function formatVersion(version: string | null | undefined, category: PluginCategory): string {
  if (isUnknownVersion(version)) {
    return category === 'builtin' ? 'bundled (no version)' : 'version unknown';
  }
  const trimmed = version!.trim();
  return trimmed.startsWith('v') ? trimmed : `v${trimmed}`;
}

function isMeasuredTokenCount(tokens: number | null | undefined, installedVersion: string | null | undefined): tokens is number {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return false;
  if (tokens === 0 && isUnknownVersion(installedVersion)) return false;
  return true;
}

function formatAlwaysOnTokens(tokens: number | null | undefined, installedVersion: string | null | undefined): string {
  if (!isMeasuredTokenCount(tokens, installedVersion)) return 'unmeasured';
  return `~${tokens.toLocaleString()} tok`;
}

function formatFetchedTime(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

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
  return 'probe unchecked';
}

function stalenessTone(s: PluginStaleness): string {
  if (s.state === 'behind') return 'pm-pill--degraded';
  if (s.state === 'current') return 'pm-pill--ok';
  return 'pm-pill--muted';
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
  if (d.fromVersion || d.toVersion) {
    const from = isUnknownVersion(d.fromVersion) ? '—' : formatVersion(d.fromVersion, 'marketplace');
    const to = isUnknownVersion(d.toVersion) ? '—' : formatVersion(d.toVersion, 'marketplace');
    out += ` · ${from} → ${to}`;
  }
  return out;
}

function RefreshGlyph({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={spinning ? 'ui-icon pm-refresh-icon--spin' : 'ui-icon'}
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
      <path d="M21 3v5h-5" />
    </svg>
  );
}

/** A mutating own-session action staged behind the blast-radius disclosure (R4). */
interface PendingAction {
  title: string;
  /** Extra confirmation note, e.g. for `uninstallGuard` plugins (never one-click). */
  extraNote?: string;
  run: () => Promise<{ error?: string } | void>;
}

/**
 * Plugin Manager v2 (RFC Layer 1 read model + Layer "Own-session assist (G3)/R4").
 * Lists every installed plugin grouped into Toolkit & Marketplace vs Built-in,
 * with instant search/filter, SWR caching + `?fresh=1` refresh, single accessible
 * enable/disable switch, measured always-on token budget, and sticky chrome.
 * All own-session mutations stay gated behind the blast-radius + `/reload-plugins`
 * disclosure and config-epoch reload-drift surface.
 */
export function PluginManagerDialog({ isOpen, onClose, onRestartSession, onOpenOpenArtifacts }: PluginManagerDialogProps) {
  if (!isOpen) return null;
  return (
    <PluginManagerDialogBody
      onClose={onClose}
      onRestartSession={onRestartSession}
      onOpenOpenArtifacts={onOpenOpenArtifacts}
    />
  );
}

function PluginManagerDialogBody({
  onClose,
  onRestartSession,
  onOpenOpenArtifacts,
}: Omit<PluginManagerDialogProps, 'isOpen'>) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);
  const pluginsSeqRef = useRef(0);
  const driftSeqRef = useRef(0);
  const autoUpdateSeqRef = useRef(0);
  const hasPluginsRef = useRef(pluginsClientCache !== null);

  useEscapeToClose(onClose);
  useDialogFocus({ dialogRef, initialFocusRef: closeButtonRef });

  const [plugins, setPlugins] = useState<ManagedPlugin[] | null>(() => pluginsClientCache?.plugins ?? null);
  const [fetchedAt, setFetchedAt] = useState<string | null>(() => pluginsClientCache?.fetchedAt ?? null);
  const [loading, setLoading] = useState(() => pluginsClientCache === null);
  const [revalidating, setRevalidating] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [drift, setDrift] = useState<ConfigDriftSurface | null>(() => driftClientCache);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [autoUpdate, setAutoUpdate] = useState<AutoUpdateSurface | null>(() => autoUpdateClientCache);

  const [searchQuery, setSearchQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<PluginFilter>('all');
  const [builtinExpanded, setBuiltinExpanded] = useState(true);

  const load = useCallback(async (opts?: { fresh?: boolean }) => {
    const fresh = Boolean(opts?.fresh);
    const seq = ++pluginsSeqRef.current;
    const epoch = cacheEpoch;
    const hasRows = hasPluginsRef.current || pluginsClientCache !== null;
    if (hasRows) {
      setRevalidating(true);
    } else {
      setLoading(true);
    }
    setLoadError(null);
    try {
      const result = await fetchPluginsWithMeta(fresh);
      if (!mountedRef.current || seq !== pluginsSeqRef.current || epoch !== cacheEpoch) return;
      if (!result.ok) {
        setLoadError('Could not load plugins.');
        return;
      }
      const nextPlugins = Array.isArray(result.body?.plugins) ? result.body.plugins : [];
      hasPluginsRef.current = true;
      pluginsClientCache = { plugins: nextPlugins, fetchedAt: result.fetchedAt };
      setPlugins(nextPlugins);
      setFetchedAt(result.fetchedAt);
    } catch (err) {
      if (!mountedRef.current || seq !== pluginsSeqRef.current || epoch !== cacheEpoch) return;
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && seq === pluginsSeqRef.current) {
        setLoading(false);
        setRevalidating(false);
      }
    }
  }, []);

  const loadDrift = useCallback(async () => {
    const seq = ++driftSeqRef.current;
    const epoch = cacheEpoch;
    try {
      const surface = await getConfigDrift();
      if (!mountedRef.current || seq !== driftSeqRef.current || epoch !== cacheEpoch) return;
      driftClientCache = surface;
      setDrift(surface);
    } catch {
      if (!mountedRef.current || seq !== driftSeqRef.current || epoch !== cacheEpoch) return;
      driftClientCache = null;
      setDrift(null); // drift is advisory — never block the dialog on it
    }
  }, []);

  const loadAutoUpdate = useCallback(async (opts?: { fresh?: boolean }) => {
    const seq = ++autoUpdateSeqRef.current;
    const epoch = cacheEpoch;
    try {
      const surface = opts?.fresh
        ? await getJson<AutoUpdateSurface>('/api/plugins/auto-update?fresh=1')
        : await getAutoUpdateSurface();
      if (!mountedRef.current || seq !== autoUpdateSeqRef.current || epoch !== cacheEpoch) return;
      const normalized: AutoUpdateSurface = {
        plugins: Array.isArray(surface?.plugins) ? surface.plugins : [],
        recentDecisions: Array.isArray(surface?.recentDecisions) ? surface.recentDecisions : [],
        applyEnabled: Boolean(surface?.applyEnabled),
      };
      autoUpdateClientCache = normalized;
      setAutoUpdate(normalized);
    } catch {
      if (!mountedRef.current || seq !== autoUpdateSeqRef.current || epoch !== cacheEpoch) return;
      autoUpdateClientCache = null;
      setAutoUpdate(null); // advisory — never block the dialog on it
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    void loadDrift();
    void loadAutoUpdate();
    return () => {
      mountedRef.current = false;
      pluginsSeqRef.current += 1;
      driftSeqRef.current += 1;
      autoUpdateSeqRef.current += 1;
    };
  }, [load, loadDrift, loadAutoUpdate]);

  function handleRefresh() {
    if (loading || revalidating || confirming || busyId) return;
    invalidatePluginsClientCache();
    void load({ fresh: true });
    void loadDrift();
    void loadAutoUpdate({ fresh: true });
  }

  const autoUpdateViews = useMemo(
    () => new Map<string, AutoUpdatePluginView>((autoUpdate?.plugins ?? []).map((v) => [v.pluginId, v])),
    [autoUpdate],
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

  /** Run an auto-update route, invalidate SWR cache, and fold the returned view into state. */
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
        invalidatePluginsClientCache();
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
        invalidatePluginsClientCache();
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
    const extraNote = !p.uninstallGuard
      ? undefined
      : value === false
        ? `Kookr depends on ${name}. Disabling it removes capabilities Kookr relies on — confirm you intend this.`
        : value === null
          ? `Kookr depends on ${name}. Resetting it to the native default may change capabilities Kookr relies on — confirm you intend this.`
          : undefined;
    setPending({
      title: `${verb} ${name} for your own sessions`,
      ...(extraNote ? { extraNote } : {}),
      run: async () => {
        clearRowError(p.id);
        const scope: OwnSessionScope = 'user';
        try {
          const { ok, body } = await ownSessionSetEnablement({ pluginId: p.id, value, scope });
          if (ok && body && 'status' in body && body.status === 'applied') {
            invalidatePluginsClientCache();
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
            invalidatePluginsClientCache();
            setInstallId('');
            setInstallSource('');
            setShowInstall(false);
            void load({ fresh: true });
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

  // --- Derived summaries, counts, search, and grouping ---
  const classified = useMemo(() => {
    const list = plugins ?? [];
    return list.map((plugin) => ({ plugin, category: classifyPlugin(plugin) }));
  }, [plugins]);

  const counts = useMemo<Record<PluginFilter, number>>(() => {
    const c: Record<PluginFilter, number> = {
      all: classified.length,
      toolkit: 0,
      marketplace: 0,
      builtin: 0,
      updates: 0,
      disabled: 0,
    };
    for (const { plugin, category } of classified) {
      c[category] += 1;
      if (plugin.staleness.state === 'behind') c.updates += 1;
      if (plugin.enablement === 'disabled') c.disabled += 1;
    }
    return c;
  }, [classified]);

  const tokenBudget = useMemo(() => {
    let total = 0;
    let measured = 0;
    let unmeasured = 0;
    for (const { plugin } of classified) {
      if (isMeasuredTokenCount(plugin.alwaysOnTokens, plugin.installedVersion)) {
        total += plugin.alwaysOnTokens;
        measured += 1;
      } else {
        unmeasured += 1;
      }
    }
    return { total, measured, unmeasured };
  }, [classified]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filtered = useMemo(() => {
    return classified.filter(({ plugin, category }) => {
      if (activeFilter === 'toolkit' && category !== 'toolkit') return false;
      if (activeFilter === 'marketplace' && category !== 'marketplace') return false;
      if (activeFilter === 'builtin' && category !== 'builtin') return false;
      if (activeFilter === 'updates' && plugin.staleness.state !== 'behind') return false;
      if (activeFilter === 'disabled' && plugin.enablement !== 'disabled') return false;
      if (!normalizedQuery) return true;
      const name = pluginNameFromId(plugin.id).toLowerCase();
      const marketplace = (pluginMarketplaceFromId(plugin.id) ?? '').toLowerCase();
      const haystack = [
        plugin.id.toLowerCase(),
        name,
        marketplace,
        categoryLabel(category).toLowerCase(),
        ENABLEMENT_LABEL[plugin.enablement].toLowerCase(),
        stalenessLabel(plugin.staleness).toLowerCase(),
      ].join(' ');
      return haystack.includes(normalizedQuery);
    });
  }, [classified, activeFilter, normalizedQuery]);

  const primaryGroup = useMemo(() => {
    const items = filtered.filter((entry) => entry.category !== 'builtin');
    return items.sort((a, b) => {
      if (a.category !== b.category) return a.category === 'toolkit' ? -1 : 1;
      return a.plugin.id.localeCompare(b.plugin.id);
    });
  }, [filtered]);

  const builtinGroup = useMemo(
    () =>
      filtered
        .filter((entry) => entry.category === 'builtin')
        .sort((a, b) => a.plugin.id.localeCompare(b.plugin.id)),
    [filtered],
  );

  const forceShowBuiltin = activeFilter === 'builtin' || normalizedQuery.length > 0;
  const builtinVisible = forceShowBuiltin || builtinExpanded;
  const fetchedLabel = formatFetchedTime(fetchedAt);

  function renderPluginRow(p: ManagedPlugin, category: PluginCategory) {
    const name = pluginNameFromId(p.id);
    const marketplace = pluginMarketplaceFromId(p.id);
    const behind = p.staleness.state === 'behind';
    const isBusy = busyId === p.id;
    const isEnabled = p.enablement === 'enabled';
    const auView = autoUpdateViews.get(p.id);
    const auPolicy: AutoUpdatePolicy = auView?.policy ?? 'off';
    const auLast = auView?.lastDecision ?? null;
    const auBanner = auView?.banner ?? null;
    const showAvailable =
      Boolean(p.availableVersion) &&
      !isUnknownVersion(p.availableVersion) &&
      p.availableVersion !== p.installedVersion;

    return (
      <li key={p.id} className="plugin-manager-row pm-row">
        <div className="pm-row__main">
          <div className="pm-row__title-line">
            <span className="pm-row__name">{name}</span>
            {p.uninstallGuard && (
              <span
                className="pm-guard-tag"
                title="Kookr depends on this plugin — disabling requires confirmation"
              >
                <Icon name="shield" size={16} />
                Protected
              </span>
            )}
            {category !== 'marketplace' && (
              <span className={category === 'toolkit' ? 'pm-pill pm-pill--info' : 'pm-pill pm-pill--muted'}>
                {categoryLabel(category)}
              </span>
            )}
          </div>

          <div className="pm-row__meta tnum">
            {marketplace ? (
              <span>{marketplace}</span>
            ) : (
              <span title="This plugin's marketplace is not registered in known_marketplaces.json">
                marketplace unknown
              </span>
            )}
            <span aria-hidden="true">·</span>
            <span>{formatVersion(p.installedVersion, category)}</span>
            {showAvailable && <span>→ {formatVersion(p.availableVersion, category)}</span>}
            <span aria-hidden="true">·</span>
            <span>{formatAlwaysOnTokens(p.alwaysOnTokens, p.installedVersion)}</span>
          </div>

          <div className="pm-row__badges">
            <span
              className={`pm-pill plugin-enablement plugin-enablement-${p.enablement} ${ENABLEMENT_TONE[p.enablement]}`}
              title={enablementTitle(p.enablement)}
            >
              {ENABLEMENT_LABEL[p.enablement]}
            </span>
            <span
              className={`pm-pill plugin-staleness plugin-staleness-${p.staleness.state} ${stalenessTone(p.staleness)}`}
              title={`${p.staleness.reason ?? ''} (source: ${p.staleness.source}, checked ${p.staleness.observedAt})`.trim()}
            >
              {stalenessLabel(p.staleness)}
            </span>
          </div>

          {p.marketplaceRegistered && (
            <div className="plugin-auto-update pm-auto-update">
              <div className="pm-auto-update__row">
                <label className="pm-auto-update__label">
                  <span>Auto-update</span>
                  <select
                    className="pm-select"
                    aria-label={`Auto-update policy for ${name}`}
                    value={auPolicy}
                    disabled={Boolean(busyId) || Boolean(pending)}
                    onChange={(e) =>
                      void runAutoUpdate(
                        p.id,
                        setAutoUpdatePolicy(p.id, e.target.value as AutoUpdatePolicy),
                        'Could not change auto-update policy.',
                      )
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
                    className="pm-auto-update__note"
                    title="Whether Claude Code's own updater is active for this plugin's marketplace (Kookr pins it off while it manages the plugin)"
                  >
                    Claude&rsquo;s updater: {auView.nativeAutoUpdate ? 'on' : 'off'}
                  </span>
                )}
                {auView?.rollbackAvailable && (
                  <button
                    type="button"
                    className="pm-link-btn"
                    disabled={Boolean(busyId) || Boolean(pending)}
                    onClick={() => stageRollback(p.id)}
                    title="Restore the snapshot taken before the last auto-update"
                  >
                    Rollback
                  </button>
                )}
              </div>
              {auLast && (
                <div className="pm-auto-update__note" title={`Evaluated ${auLast.evaluatedAt}`}>
                  Last: {decisionSummary(auLast)}
                </div>
              )}
              {auBanner && (
                <div
                  className={
                    auBanner.kind === 'post-session'
                      ? 'plugin-auto-update-banner pm-auto-update-banner pm-auto-update-banner--post-session'
                      : 'plugin-auto-update-banner pm-auto-update-banner'
                  }
                  role={auBanner.kind === 'post-session' ? 'status' : 'alert'}
                >
                  <div>{auBanner.message}</div>
                  {auBanner.kind === 'post-session' && (
                    <div>Sessions on the newer version need a restart — see the panel above.</div>
                  )}
                  <div>
                    <button
                      type="button"
                      className="pm-link-btn"
                      onClick={() =>
                        void runAutoUpdate(p.id, dismissAutoUpdateBanner(p.id), 'Could not dismiss banner.')
                      }
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {rowError[p.id] && (
            <div className="pm-row__error" role="alert">
              {rowError[p.id]}
            </div>
          )}
        </div>

        <div className="pm-row__actions">
          {/* Accessible switch; default-state plugins also expose a direct Disable button. */}
          <div className="pm-switch-group">
            <Switch
              checked={isEnabled}
              ariaLabel={
                p.enablement === 'default'
                  ? `Enable ${name} explicitly`
                  : `${isEnabled ? 'Disable' : 'Enable'} ${name}`
              }
              disabled={Boolean(busyId) || Boolean(pending)}
              className={p.enablement === 'default' ? 'pm-switch--default' : undefined}
              onChange={(nextChecked) => stageEnablement(p, nextChecked)}
            />
            {p.enablement === 'default' ? (
              <button
                type="button"
                className="pm-link-btn"
                disabled={Boolean(busyId) || Boolean(pending)}
                onClick={() => stageEnablement(p, false)}
                title="Explicitly disable this plugin in your Claude settings"
              >
                Disable
              </button>
            ) : (
              <button
                type="button"
                className="pm-link-btn"
                disabled={Boolean(busyId) || Boolean(pending)}
                onClick={() => stageEnablement(p, null)}
                title="Remove the explicit setting (native default)"
              >
                Reset
              </button>
            )}
          </div>

          {p.marketplaceRegistered ? (
            <button
              type="button"
              className="pm-btn pm-btn--secondary pm-btn--sm"
              onClick={() => void onUpdate(p.id)}
              disabled={!behind || isBusy || Boolean(busyId) || Boolean(pending)}
              title={behind ? 'Update this plugin' : 'No update available'}
            >
              {isBusy ? 'Updating…' : 'Update'}
            </button>
          ) : (
            <span
              className="plugin-degraded pm-degraded-note"
              title="This plugin's marketplace is not registered with Kookr — manage updates from Claude Code's /plugin menu"
            >
              Open in <code>/plugin</code>
            </span>
          )}
        </div>
      </li>
    );
  }

  return (
    <div
      className="dialog-overlay pm-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="dialog plugin-manager-dialog pm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="plugin-manager-dialog-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Sticky opaque header */}
        <header className="pm-header">
          <div className="pm-header__top">
            <div className="pm-header__heading">
              <h3 id="plugin-manager-dialog-title" className="pm-header__title">
                Plugins &amp; skills
              </h3>
              <p className="pm-header__subtitle">
                Installed Claude Code plugins on this machine. Changes here affect your own sessions.
              </p>
            </div>
            <div className="pm-header__actions">
              <button
                type="button"
                className="pm-btn pm-btn--secondary pm-btn--sm"
                onClick={handleRefresh}
                disabled={loading || revalidating || confirming || Boolean(busyId)}
                aria-label="Refresh plugins"
              >
                <RefreshGlyph spinning={revalidating} />
                {revalidating ? 'Refreshing…' : 'Refresh'}
              </button>
              <button
                ref={closeButtonRef}
                type="button"
                className="pm-close"
                onClick={onClose}
                aria-label="Close plugin manager"
              >
                <Icon name="close" size={16} />
              </button>
            </div>
          </div>

          <div className="pm-header__meta">
            <span
              className="pm-pill pm-pill--budget tnum"
              data-testid="plugin-token-budget"
              title={
                tokenBudget.measured === 0
                  ? 'No plugin reported an always-on token cost yet'
                  : tokenBudget.unmeasured > 0
                    ? `Measured sum across ${tokenBudget.measured} plugin${tokenBudget.measured === 1 ? '' : 's'} (${tokenBudget.unmeasured} unmeasured)`
                    : `Measured sum across all ${tokenBudget.measured} plugin${tokenBudget.measured === 1 ? '' : 's'}`
              }
            >
              {tokenBudget.measured > 0
                ? `Always-on tokens: ~${tokenBudget.total.toLocaleString()} tok`
                : 'Always-on tokens: unmeasured'}
            </span>
            {plugins && (
              <span className="pm-pill tnum">
                {plugins.length} installed
              </span>
            )}
            {counts.updates > 0 && (
              <span className="pm-pill pm-pill--degraded tnum">
                {counts.updates} update{counts.updates === 1 ? '' : 's'}
              </span>
            )}
            {(revalidating || fetchedLabel) && (
              <span
                className="pm-pill pm-pill--muted tnum"
                title={fetchedAt ? `Server snapshot fetched at ${fetchedAt}` : undefined}
              >
                {revalidating ? 'Refreshing…' : `Fetched ${fetchedLabel}`}
              </span>
            )}
          </div>
        </header>

        {/* Search & filter toolbar */}
        {plugins && plugins.length > 0 && (
          <div className="pm-toolbar">
            <div className="pm-search-wrap">
              <span className="pm-search-icon">
                <Icon name="search" size={16} />
              </span>
              <input
                type="search"
                className="pm-search-input"
                aria-label="Search plugins"
                placeholder="Search plugins or marketplaces…"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="pm-search-clear"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery('')}
                >
                  <Icon name="close" size={16} />
                </button>
              )}
            </div>

            <div className="pm-filters" role="group" aria-label="Filter plugins">
              {FILTER_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className="pm-filter-pill"
                  aria-pressed={activeFilter === opt.id}
                  onClick={() => setActiveFilter(opt.id)}
                >
                  <span>{opt.label}</span>
                  <span className="pm-filter-count tnum">{counts[opt.id]}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Scrollable body */}
        <div className="pm-body" aria-busy={loading || revalidating}>
          {/* Reload-drift surface (RFC "Surfacing reload drift"). */}
          {drift && drift.staleCount > 0 && (
            <div className="plugin-drift-panel pm-drift-panel" role="status">
              <div className="pm-drift-panel__title">
                {drift.staleCount} session{drift.staleCount === 1 ? '' : 's'} started before your last change
              </div>
              <ul className="pm-drift-panel__list">
                {drift.staleSessions.map((s) => (
                  <li key={s.taskId} className="pm-drift-panel__row">
                    <span className="pm-drift-panel__session">
                      {s.title ?? s.taskId}{' '}
                      <span className="pm-drift-panel__epoch tnum">(epoch {s.startedEpoch})</span>
                    </span>
                    {onRestartSession && (
                      <button
                        type="button"
                        className="pm-link-btn"
                        onClick={() => onRestartSession(s.taskId)}
                      >
                        Restart
                      </button>
                    )}
                  </li>
                ))}
              </ul>
              <div className="pm-drift-panel__note">{drift.externalCoverageNote}</div>
            </div>
          )}

          {loadError && (
            <div className="pm-alert" role="alert">
              <span>{loadError}</span>
              <button type="button" className="pm-link-btn" onClick={() => void load({ fresh: true })}>
                Retry
              </button>
            </div>
          )}

          {loading && plugins === null && (
            <div className="pm-skeleton" role="status" aria-live="polite" data-testid="plugins-loading-skeleton">
              <p className="pm-skeleton__status">Checking installed Claude Code plugins…</p>
              {SKELETON_ROWS.map((idx) => (
                <div key={idx} className="pm-skeleton__card" aria-hidden="true">
                  <div className="pm-skeleton__lines">
                    <div className="pm-skeleton__bar pm-skeleton__bar--title" />
                    <div className="pm-skeleton__bar pm-skeleton__bar--meta" />
                    <div className="pm-skeleton__bar pm-skeleton__bar--badges" />
                  </div>
                  <div className="pm-skeleton__controls">
                    <div className="pm-skeleton__bar pm-skeleton__bar--switch" />
                    <div className="pm-skeleton__bar pm-skeleton__bar--btn" />
                  </div>
                </div>
              ))}
            </div>
          )}

          {!loading && !loadError && plugins && plugins.length === 0 && (
            <div className="pm-empty">
              <span>
                No plugins installed. Add one below or from Claude Code&rsquo;s <code>/plugin</code> menu.
              </span>
            </div>
          )}

          {plugins && plugins.length > 0 && filtered.length === 0 && (
            <div className="pm-empty">
              <span>No plugins match the current search or filter.</span>
              <button
                type="button"
                className="pm-btn pm-btn--secondary pm-btn--sm"
                onClick={() => {
                  setSearchQuery('');
                  setActiveFilter('all');
                }}
              >
                Clear filters
              </button>
            </div>
          )}

          {primaryGroup.length > 0 && (
            <section className="pm-group" aria-labelledby="pm-group-primary-title">
              <div className="pm-group__header">
                <h4 id="pm-group-primary-title" className="pm-group__title">
                  <span>Kookr Toolkit &amp; Marketplace</span>
                  <span className="pm-filter-count tnum">{primaryGroup.length}</span>
                </h4>
              </div>
              <ul className="plugin-manager-list pm-list">
                {primaryGroup.map(({ plugin, category }) => renderPluginRow(plugin, category))}
              </ul>
            </section>
          )}

          {builtinGroup.length > 0 && (
            <section className="pm-group" aria-label="Built-in Claude Code Plugins">
              <button
                type="button"
                className="pm-group__toggle"
                aria-expanded={builtinVisible}
                onClick={() => setBuiltinExpanded((prev) => !prev)}
                disabled={forceShowBuiltin}
              >
                <span className="pm-group__toggle-left">
                  <Icon name={builtinVisible ? 'chevron-down' : 'chevron-right'} size={16} />
                  <span>Built-in Claude Code Plugins</span>
                  <span className="pm-filter-count tnum">{builtinGroup.length}</span>
                </span>
                <span className="pm-group__hint">
                  {forceShowBuiltin ? 'Filtered' : builtinVisible ? 'Collapse' : 'Expand'}
                </span>
              </button>
              {builtinVisible && (
                <ul className="plugin-manager-list pm-list">
                  {builtinGroup.map(({ plugin, category }) => renderPluginRow(plugin, category))}
                </ul>
              )}
            </section>
          )}

          {/* Read-only auto-update audit trail. */}
          {!loading && !loadError && autoUpdate && (
            <div className="plugin-auto-update-activity pm-activity">
              <div className="pm-activity__title">Recent auto-update activity</div>
              {!autoUpdate.applyEnabled && (
                <div role="status">
                  Automatic applying is disabled (KOOKR_PLUGIN_AUTO_UPDATE is off) — policies are advisory / notify-only.
                </div>
              )}
              {autoUpdate.recentDecisions.length === 0 ? (
                <div>No recent activity.</div>
              ) : (
                <ul className="pm-activity__list">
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
            <div className="pm-install-section">
              {!showInstall ? (
                <button type="button" className="pm-link-btn" onClick={() => setShowInstall(true)}>
                  + Add a plugin
                </button>
              ) : (
                <div className="plugin-install-form pm-install-form">
                  <input
                    className="pm-install-input"
                    aria-label="Plugin id"
                    placeholder="plugin id, e.g. stripe@anthropic-plugin-directory"
                    value={installId}
                    onChange={(e) => setInstallId(e.target.value)}
                  />
                  <input
                    className="pm-install-input"
                    aria-label="Marketplace source (optional)"
                    placeholder="marketplace source (optional), e.g. owner/repo"
                    value={installSource}
                    onChange={(e) => setInstallSource(e.target.value)}
                  />
                  <label className="pm-install-check">
                    <input
                      type="checkbox"
                      checked={installEnable}
                      onChange={(e) => setInstallEnable(e.target.checked)}
                    />
                    Enable after installing
                  </label>
                  {installError && (
                    <div className="pm-row__error" role="alert">
                      {installError}
                    </div>
                  )}
                  <div className="pm-install-actions">
                    <button
                      type="button"
                      className="pm-btn pm-btn--secondary pm-btn--sm"
                      disabled={Boolean(pending)}
                      onClick={stageInstall}
                    >
                      Install
                    </button>
                    <button
                      type="button"
                      className="pm-link-btn"
                      onClick={() => {
                        setShowInstall(false);
                        setInstallError(null);
                      }}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Pinned blast-radius disclosure, shown BEFORE any own-session mutation applies (R4). */}
        {pending && (
          <div
            className="plugin-confirm-panel pm-confirm-panel"
            role="alertdialog"
            aria-label="Confirm change"
          >
            <div className="pm-confirm-panel__title">{pending.title}</div>
            <div>{OWN_SESSION_BLAST_RADIUS}</div>
            {pending.extraNote && <div className="pm-confirm-panel__note">{pending.extraNote}</div>}
            <div className="pm-confirm-panel__actions">
              <button
                type="button"
                className="pm-btn pm-btn--primary pm-btn--sm"
                onClick={() => void confirmPending()}
                disabled={confirming}
              >
                {confirming ? 'Applying…' : 'Apply'}
              </button>
              <button
                type="button"
                className="pm-btn pm-btn--secondary pm-btn--sm"
                onClick={() => setPending(null)}
                disabled={confirming}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* Sticky opaque footer */}
        <footer className="pm-footer">
          <div className="pm-footer__left">
            {drift && (
              <span
                className={drift.staleCount > 0 ? 'pm-footer__drift pm-footer__drift--warn' : 'pm-footer__drift'}
                title={drift.externalCoverageNote}
              >
                {drift.staleCount > 0
                  ? drift.staleCount === 1
                    ? '1 session needs restart (/reload-plugins)'
                    : `${drift.staleCount} sessions need restart (/reload-plugins)`
                  : 'All tracked sessions current'}
              </span>
            )}
            {onOpenOpenArtifacts && (
              <button
                type="button"
                className="pm-link-btn"
                onClick={onOpenOpenArtifacts}
                data-testid="open-artifacts-wizard-trigger"
              >
                Open Artifacts wizard →
              </button>
            )}
          </div>
          <button type="button" className="pm-btn pm-btn--secondary pm-btn--sm" onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    </div>
  );
}
