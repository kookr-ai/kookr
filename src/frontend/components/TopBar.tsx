import React, { useState, useRef, useEffect, useCallback } from 'react';
import { useKookrStore } from '../store/useStore.js';
import { useShallow } from 'zustand/react/shallow';
import { DndPill } from './DndPill.js';
import { FollowPill } from './FollowPill.js';
import {
  TOOLKIT_MARKETPLACE_SLUG,
  marketplaceNameFromPluginId,
  pluginUpdateCommands,
} from '../../shared/contracts/plugin-version.js';
import {
  commandPaletteHint,
  detectShortcutPlatform,
  getDefaultShortcutBindings,
  type ShortcutBindingMap,
} from '../../shared/contracts/shortcut-bindings.js';
import {
  getDeployStatus,
  getToolkitStatus,
  triggerDeploy as requestDeploy,
  refreshToolkitLinks as requestToolkitRefresh,
  updateToolkitPlugin as requestPluginUpdate,
  apiBlackoutTier,
  formatBlackoutSeconds,
  type DeployStatus,
} from '../api/index.js';
import { loadDeployIntent } from '../store/deploy-intent-storage.js';
import {
  SystemStatusDetails,
  useResourceStatusStale,
  useSystemAttentionReasons,
  useSystemQuietNotes,
} from './SystemStatusDetails.js';
import { FleetVitalsBlock, FleetVitalsStrip, useFleetVitalsStale } from './FleetVitals.js';

export type WorstOfHealthTier = 'ok' | 'degraded' | 'critical';

export interface WorstOfHealthInput {
  connected: boolean;
  attentionReasons: readonly string[];
  circuitBreakers?: ReadonlyArray<{ state: string; name?: string }>;
  watchdogPressure?: boolean;
  /** Fresh host CPU percent; pass null when unavailable or stale. */
  cpuPercent?: number | null;
  /** Fresh GPU VRAM percent; pass null when unavailable or stale. */
  vramPercent?: number | null;
  /** Optional relay transport status when surfaced by host/API. */
  relayStatus?: 'ok' | 'error' | 'unknown' | 'disabled';
  /** True when a noisy detector exceeds the 20% fire-rate threshold. */
  detectorFireRateHigh?: boolean;
}

export interface WorstOfHealthResult {
  tier: WorstOfHealthTier;
  /** Single unambiguous label for the TopBar pill and System banner. */
  label: string;
  /** Longer plain-language summary for accessible names and titles. */
  detail: string;
  /** Short ordered list of active causes. */
  causes: string[];
}

/**
 * Single worst-of health arbiter shared by TopBar and SystemRouteView.
 * Never reports "Healthy" while disconnected, Relay fails, a breaker is open,
 * watchdog pressure is raised, CPU/VRAM >= 90%, or attention reasons exist.
 */
export function computeWorstOfHealth(input: WorstOfHealthInput): WorstOfHealthResult {
  const causes: string[] = [];
  if (!input.connected) {
    causes.push('Disconnected');
  }
  if (input.relayStatus === 'error') {
    causes.push('Relay error');
  }
  const openBreaker = input.circuitBreakers?.find((breaker) => breaker.state !== 'closed');
  if (openBreaker) {
    causes.push(openBreaker.name ? `Breaker open (${openBreaker.name})` : 'Breaker open');
  }
  if (input.watchdogPressure) {
    causes.push('Watchdog pressure');
  }
  if (input.cpuPercent != null && Number.isFinite(input.cpuPercent) && input.cpuPercent >= 90) {
    causes.push(`CPU ${Math.round(input.cpuPercent)}%`);
  }
  if (input.vramPercent != null && Number.isFinite(input.vramPercent) && input.vramPercent >= 90) {
    causes.push(`VRAM ${Math.round(input.vramPercent)}%`);
  }
  if (input.detectorFireRateHigh) {
    causes.push('Detector >20%');
  }
  for (const reason of input.attentionReasons) {
    const normalized = reason.toLowerCase();
    // Avoid repeating CPU/VRAM/watchdog lines already promoted with exact readings.
    if (normalized.includes('cpu high') && causes.some((c) => c.startsWith('CPU '))) continue;
    if (normalized.includes('gpu memory') && causes.some((c) => c.startsWith('VRAM '))) continue;
    if (normalized.includes('watchdog') && causes.includes('Watchdog pressure')) continue;
    if (!causes.includes(reason)) causes.push(reason);
  }

  if (!input.connected) {
    return {
      tier: 'critical',
      label: 'Critical · Disconnected',
      detail: causes.join(', '),
      causes,
    };
  }

  if (causes.length > 0) {
    return {
      tier: 'degraded',
      label: `Degraded · ${causes[0]}`,
      detail: causes.join(', '),
      causes,
    };
  }

  return {
    tier: 'ok',
    label: 'Healthy',
    detail: 'All tracked systems nominal',
    causes: [],
  };
}

export interface TopBarProps {
  findings: number;
  currentIndex: number;
  totalFindings: number;
  /** Focus the finding the queue indicator currently names. */
  onFocusQueue?: () => void;
  compact?: boolean;
  onLaunch: () => void;
  /** Open the scoped Ctrl+K Command Bus. */
  onCommandPalette: () => void;
  /** Open the Plugin Manager dialog (rendered inside the System popover Quick Controls). */
  onOpenPluginManager?: () => void;
  onOperations: () => void;
  operationsOpen?: boolean;
  onCoordinatorFindings: () => void;
  coordinatorFindingsOpen?: boolean;
  terminalFocusMode?: boolean;
  terminalFocusAvailable?: boolean;
  terminalFocusTriggerRef?: React.RefObject<HTMLButtonElement | null>;
  onTerminalFocusToggle: () => void;
  readOnly?: boolean;
  scheduleHintActive?: boolean;
  shortcutBindings?: ShortcutBindingMap;
  usage?: React.ReactNode;
  onShowShortcuts?: () => void;
  onOpenCapacity?: () => void;
  onOpenLiveFriction?: () => void;
  onOpenDiagnostics?: () => void;
  onOpenSchedules?: () => void;
  /** Active route breadcrumb label shown beside the logo (defaults to "Tasks"). */
  routeLabel?: string;
  /** Active project/repo scope shown after the route breadcrumb. */
  projectLabel?: string | null;
  /** Optional relay health passed into the worst-of health pill. */
  relayStatus?: 'ok' | 'error' | 'unknown' | 'disabled';
  /** Optional detector fire-rate flag passed into the worst-of health pill. */
  detectorFireRateHigh?: boolean;
  /** Optional scope label for the single Autonomy/Bypass pill (default: "Bypass: Global"). */
  bypassScopeLabel?: string;
  /** Optional handler for the Pause All action inside the Bypass pill popover. */
  onPauseAll?: () => void;
  /** Optional single Quota Pill rendered in Zone 3 on desktop (Wave 3, I-06). */
  quotaPill?: React.ReactNode;
  /** Optional route-contextual action rendered in Zone 3 on desktop (e.g. Global Pause All on /schedules). */
  routeActions?: React.ReactNode;
}

function timeAgo(isoString: string): string {
  const diff = Date.now() - new Date(isoString).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

function formatDateTime(isoString: string): string {
  return new Date(isoString).toLocaleString();
}

function KookrLogoMark(): React.ReactElement {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      className="logo-mark"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="kookr-logo-flame-grad" x1="4" y1="20" x2="20" y2="3" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#a855f7" />
          <stop offset="52%" stopColor="#6366f1" />
          <stop offset="100%" stopColor="#2dd4bf" />
        </linearGradient>
      </defs>
      <path
        d="M8.5 20.5c-2.6-2.4-3-5.8-1.4-8.4 1.1-1.8.8-3.4.3-4.6 2.3 1.4 3.4 3.6 2.7 6.3-.4 1.5-.3 3 .5 4.4.4.8.1 1.8-.6 2.3-.5.3-1.1.3-1.5 0Z"
        fill="url(#kookr-logo-flame-grad)"
        opacity="0.88"
      />
      <path
        d="M12.2 21c-2.5-2.6-2.7-6.4-.8-9.5 1.5-2.4 1.7-5 .5-8 3.6 2.1 4.9 5.9 3.6 9.9-.6 1.9-.6 3.7.3 5.2.5.8.2 1.9-.6 2.4-.9.6-2.2.6-3 0Z"
        fill="url(#kookr-logo-flame-grad)"
      />
      <path
        d="M16.5 20.5c-1.5-1.8-1.5-4.3-.1-6.5 1.1-1.8 1.3-3.5.7-5.3 2.4 1.8 3.1 4.8 1.8 7.8-.4.9-.5 1.9-.2 2.9.2.7-.2 1.4-.9 1.6-.5.1-1-.1-1.3-.5Z"
        fill="#2dd4bf"
        opacity="0.9"
      />
    </svg>
  );
}

function SearchIcon(): React.ReactElement {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <line x1="20" y1="20" x2="16.2" y2="16.2" />
    </svg>
  );
}

function HealthTierIcon({ tier }: { tier: WorstOfHealthTier }): React.ReactElement {
  if (tier === 'ok') {
    return (
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M20 6 9 17l-5-5" />
      </svg>
    );
  }
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
      <line x1="12" y1="9" x2="12" y2="13" />
      <line x1="12" y1="17" x2="12.01" y2="17" />
    </svg>
  );
}

function ShieldIcon(): React.ReactElement {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
    </svg>
  );
}

function ExpandIcon(): React.ReactElement {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="15 3 21 3 21 9" />
      <polyline points="9 21 3 21 3 15" />
      <line x1="21" y1="3" x2="14" y2="10" />
      <line x1="3" y1="21" x2="10" y2="14" />
    </svg>
  );
}

/**
 * 4-zone 48px TopBar (I-04):
 * - Zone 1 (Left): logo mark, route/project breadcrumb, active queue badge
 * - Zone 2 (Center): Ctrl+K search pill with SVG magnifying glass
 * - Zone 3 (Right-center): single Worst-Of Health Pill, single Bypass Pill, Zen Focus
 * - Zone 4 (Far right): primary + Launch CTA
 */
export function TopBar({
  findings: _findings,
  currentIndex,
  totalFindings,
  onFocusQueue,
  compact = false,
  onLaunch,
  onCommandPalette,
  onOpenPluginManager,
  onOperations,
  operationsOpen = false,
  onCoordinatorFindings,
  coordinatorFindingsOpen = false,
  terminalFocusMode = false,
  terminalFocusAvailable = true,
  terminalFocusTriggerRef,
  onTerminalFocusToggle,
  readOnly = false,
  scheduleHintActive = false,
  shortcutBindings = getDefaultShortcutBindings(detectShortcutPlatform()),
  usage,
  onShowShortcuts,
  onOpenCapacity,
  onOpenLiveFriction,
  onOpenDiagnostics,
  onOpenSchedules,
  routeLabel = 'Tasks',
  projectLabel = null,
  relayStatus = 'unknown',
  detectorFireRateHigh = false,
  bypassScopeLabel = 'Bypass: Global',
  onPauseAll,
  quotaPill,
  routeActions,
}: TopBarProps) {
  const {
    connected,
    buildInfo,
    serverStartedAt,
    circuitBreakers,
    coordinator,
    deploying,
    setDeploying,
    bypassAllPermissions,
    resourceStatus,
    resourceWatchdog,
    fleetVitals,
  } = useKookrStore(useShallow((state) => ({
    connected: state.connected,
    buildInfo: state.buildInfo,
    serverStartedAt: state.serverStartedAt,
    circuitBreakers: state.circuitBreakers,
    coordinator: state.coordinator,
    deploying: state.deploying,
    setDeploying: state.setDeploying,
    bypassAllPermissions: state.bypassAllPermissions,
    resourceStatus: state.resourceStatus,
    resourceWatchdog: state.resourceWatchdog,
    fleetVitals: state.fleetVitals,
  })));
  const attentionReasons = useSystemAttentionReasons();
  const quietNotes = useSystemQuietNotes();
  const resourceStale = useResourceStatusStale();
  const vitalsStale = useFleetVitalsStale();
  const paletteHint = commandPaletteHint(detectShortcutPlatform());

  const [showPopover, setShowPopover] = useState(false);
  const [showBypassPopover, setShowBypassPopover] = useState(false);
  const [deployStatus, setDeployStatus] = useState<DeployStatus | null>(null);
  const [deployLoading, setDeployLoading] = useState(false);
  const [toolkitRefreshing, setToolkitRefreshing] = useState(false);
  const [pluginUpdating, setPluginUpdating] = useState(false);
  const [pluginUpdateMessage, setPluginUpdateMessage] = useState<string | null>(null);
  const [pluginUpdateError, setPluginUpdateError] = useState<string | null>(null);
  const preDeployCommitRef = useRef<string | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const systemWrapRef = useRef<HTMLDivElement>(null);
  const systemButtonRef = useRef<HTMLButtonElement>(null);
  const bypassWrapRef = useRef<HTMLDivElement>(null);
  const bypassButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const intent = loadDeployIntent();
    if (intent?.preDeployCommit) {
      preDeployCommitRef.current = intent.preDeployCommit;
    }
  }, []);

  // Dismiss System popover on outside click or Escape.
  useEffect(() => {
    if (!showPopover) return;
    function handleClick(e: MouseEvent) {
      if (systemWrapRef.current && !systemWrapRef.current.contains(e.target as Node)) {
        setShowPopover(false);
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setShowPopover(false);
      const active = document.activeElement;
      if (!active || active === document.body || systemWrapRef.current?.contains(active)) {
        systemButtonRef.current?.focus();
      }
    }
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [showPopover]);

  // Dismiss Bypass popover on outside click or Escape.
  useEffect(() => {
    if (!showBypassPopover) return;
    function handleClick(e: MouseEvent) {
      if (bypassWrapRef.current && !bypassWrapRef.current.contains(e.target as Node)) {
        setShowBypassPopover(false);
      }
    }
    function handleKey(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setShowBypassPopover(false);
      bypassButtonRef.current?.focus();
    }
    document.addEventListener('mousedown', handleClick);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleClick);
      document.removeEventListener('keydown', handleKey);
    };
  }, [showBypassPopover]);

  const checkDeployStatus = useCallback(async (options?: { refresh?: boolean }) => {
    setDeployLoading(true);
    try {
      // Start the toolkit status read alongside deploy status so mount shares
      // the in-flight `/api/plugins` request with PluginInstallBanner even when
      // `/api/plugins` responds before `/api/deploy/status`.
      const toolkitPromise = getToolkitStatus().catch(() => null);
      const { ok, body: data } = await getDeployStatus(options);
      if (ok) {
        const toolkit = await toolkitPromise;
        setDeployStatus({ ...data, plugin: toolkit ?? data.plugin });
        if (data.deploying) {
          setDeploying(true);
        } else if (useKookrStore.getState().deploying) {
          const pre = preDeployCommitRef.current;
          const current = useKookrStore.getState().buildInfo?.commitShort;
          if (!pre || (current && current !== 'dev' && current !== pre)) {
            setDeploying(false);
            preDeployCommitRef.current = null;
          }
        }
      } else {
        setDeployStatus({ ...data, error: data.error ?? 'Failed to check status' });
      }
    } catch {
      setDeployStatus({ configured: false, error: 'Server unreachable' });
    } finally {
      setDeployLoading(false);
    }
  }, [setDeploying]);

  useEffect(() => {
    checkDeployStatus();
  }, [checkDeployStatus]);

  useEffect(() => {
    if (showPopover) {
      checkDeployStatus();
    }
  }, [showPopover, checkDeployStatus]);

  useEffect(() => {
    if (
      deploying &&
      connected &&
      buildInfo &&
      buildInfo.commitShort !== 'dev' &&
      preDeployCommitRef.current &&
      buildInfo.commitShort !== preDeployCommitRef.current
    ) {
      setDeploying(false);
      setDeployStatus(null);
      preDeployCommitRef.current = null;
    }
  }, [connected, buildInfo, deploying, setDeploying]);

  async function triggerDeploy() {
    const preCommit = buildInfo?.commitShort ?? null;
    preDeployCommitRef.current = preCommit;
    setDeploying(true, preCommit);
    try {
      const { ok, body: data } = await requestDeploy();
      if (!ok) {
        setDeploying(false);
        preDeployCommitRef.current = null;
        setDeployStatus((prev) => prev ? { ...prev, error: data?.error ?? 'Deploy failed' } : null);
      }
    } catch {
      // Connection may drop during deploy — expected.
    }
  }

  async function refreshToolkitLinks() {
    setToolkitRefreshing(true);
    try {
      const { ok, body: data } = await requestToolkitRefresh();
      if (ok) {
        setDeployStatus((prev) => prev ? { ...prev, toolkit: data?.toolkit } : prev);
      } else {
        setDeployStatus((prev) => prev ? { ...prev, ...data, error: data?.error ?? 'Toolkit refresh failed' } : {
          configured: false,
          ...data,
          error: data?.error ?? 'Toolkit refresh failed',
        });
      }
    } catch {
      setDeployStatus((prev) => prev ? { ...prev, error: 'Toolkit refresh failed' } : {
        configured: false,
        error: 'Toolkit refresh failed',
      });
    } finally {
      setToolkitRefreshing(false);
    }
  }

  async function updateToolkitPlugin() {
    setPluginUpdating(true);
    setPluginUpdateMessage(null);
    setPluginUpdateError(null);
    try {
      const { ok, body: data } = await requestPluginUpdate(pluginId);
      if (ok) {
        setDeployStatus((prev) => prev ? { ...prev, plugin: data?.plugin } : prev);
        setPluginUpdateMessage('Toolkit plugin updated. Restart Claude Code sessions to load it.');
      } else {
        if (data?.plugin) setDeployStatus((prev) => prev ? { ...prev, plugin: data.plugin } : prev);
        setPluginUpdateError(data?.error ?? 'Plugin update failed');
      }
    } catch {
      setPluginUpdateError('Plugin update failed');
    } finally {
      setPluginUpdating(false);
    }
  }

  const isDev = !buildInfo || buildInfo.commitShort === 'dev';
  const uptimeLabel = serverStartedAt ? timeAgo(serverStartedAt) : '';
  const onNonProdPort =
    deployStatus?.runningPort !== undefined &&
    deployStatus?.prodPort !== undefined &&
    deployStatus.runningPort !== deployStatus.prodPort;

  const toolkitStale = Boolean(deployStatus?.toolkit?.stale);
  const showToolkitSection = Boolean(toolkitStale || toolkitRefreshing || deployStatus?.toolkitError);
  const pluginStale = Boolean(deployStatus?.plugin?.stale);
  const pluginNotInstalled = Boolean(
    deployStatus?.plugin &&
      deployStatus.plugin.installedVersion === null &&
      deployStatus.plugin.availableVersion !== null,
  );
  const pluginId = deployStatus?.plugin?.pluginId ?? 'kookr-toolkit@kookr';
  const pluginMarketplace = marketplaceNameFromPluginId(pluginId);
  const pluginManualCommands = pluginUpdateCommands(pluginId, pluginMarketplace);
  const hasUpdates =
    (!onNonProdPort && deployStatus?.configured && deployStatus.available && !deploying) ||
    toolkitStale ||
    pluginStale ||
    pluginNotInstalled;

  const coordinatorFindingCount = coordinator?.findings.length ?? 0;
  const coordinatorFindingsLabel = coordinatorFindingCount > 0
    ? `Coordinator findings, ${coordinatorFindingCount} finding${coordinatorFindingCount === 1 ? '' : 's'}`
    : 'Coordinator findings';

  const hasQueueInfo = totalFindings > 0;
  const queueTitle = hasQueueInfo
    ? currentIndex >= 0
      ? `Triaging ${currentIndex + 1} of ${totalFindings} findings`
      : `${totalFindings} finding${totalFindings !== 1 ? 's' : ''} waiting`
    : undefined;
  const queueDotCount = Math.max(totalFindings, 1);

  const connectionLabel = connected ? 'Dashboard WebSocket connected' : 'Dashboard WebSocket disconnected';

  const freshCpuPercent = !resourceStale
    ? resourceStatus?.host.cpuUsagePercent ?? (!vitalsStale ? fleetVitals?.machine.cpuUsagePercent ?? null : null)
    : (!vitalsStale ? fleetVitals?.machine.cpuUsagePercent ?? null : null);
  const freshVramPercent = !vitalsStale ? fleetVitals?.machine.gpu?.memoryUsedPercent ?? null : null;

  const worstOf = computeWorstOfHealth({
    connected,
    attentionReasons,
    circuitBreakers,
    watchdogPressure: Boolean(resourceWatchdog?.enabled === false && resourceWatchdog.pressureWhileDisabled),
    cpuPercent: freshCpuPercent,
    vramPercent: freshVramPercent,
    relayStatus,
    detectorFireRateHigh,
  });

  const systemLabel = [
    'System status and build info',
    worstOf.label,
    worstOf.causes.length > 0 ? worstOf.detail : null,
    quietNotes.labels.length > 0 ? quietNotes.labels.join(', ') : null,
    hasUpdates ? 'update available' : null,
  ].filter(Boolean).join('. ');

  const closeSystemThen = (open?: () => void) => open && (() => {
    systemButtonRef.current?.focus();
    setShowPopover(false);
    open();
  });

  const lastRestart = deployStatus?.lastRestart;
  const blackoutTier = lastRestart ? apiBlackoutTier(lastRestart.apiBlackoutSeconds) : null;

  return (
    <header className={`topbar kookr-tour-target-layout${compact ? ' compact' : ''}`} data-testid="topbar">
      {/* Zone 1 (Left): Logo + Route breadcrumb + Queue badge */}
      <div className="topbar-left topbar-zone-left">
        <span className="logo">
          <KookrLogoMark />
          <span className="logo-wordmark">KOOKR</span>
        </span>
        {!compact && (
          <span className="topbar-breadcrumb" data-testid="topbar-breadcrumb">
            <span className="topbar-breadcrumb-sep" aria-hidden="true">/</span>
            <span className="topbar-breadcrumb-route">{routeLabel}</span>
            {projectLabel && (
              <>
                <span className="topbar-breadcrumb-sep" aria-hidden="true">&middot;</span>
                <span className="topbar-breadcrumb-project">{projectLabel}</span>
              </>
            )}
          </span>
        )}
        <button
          type="button"
          className={`queue-info${hasQueueInfo ? '' : ' queue-info-reserved'}`}
          title={queueTitle}
          aria-label={queueTitle}
          aria-hidden={hasQueueInfo ? undefined : true}
          disabled={!hasQueueInfo}
          onClick={onFocusQueue}
        >
          <div className="queue-dots">
            {Array.from({ length: queueDotCount }, (_, i) => (
              <div
                key={i}
                className={`queue-dot ${hasQueueInfo && i === currentIndex ? 'current' : 'waiting'}`}
              />
            ))}
          </div>
          {compact ? (
            <span className="queue-text queue-text-compact">
              {currentIndex >= 0 ? `${currentIndex + 1}/${totalFindings}` : `${totalFindings}`}
            </span>
          ) : (
            <>
              <span className="queue-text queue-text-full">
                {currentIndex >= 0
                  ? `Triaging ${currentIndex + 1} of ${totalFindings} findings`
                  : `${totalFindings} finding${totalFindings !== 1 ? 's' : ''} waiting`}
              </span>
              <span className="queue-text queue-text-short" aria-hidden="true">
                {currentIndex >= 0 ? `${currentIndex + 1} of ${totalFindings}` : `${totalFindings} waiting`}
              </span>
            </>
          )}
        </button>
      </div>

      {/* Zone 2 (Center): Ctrl+K search pill */}
      <div className="topbar-zone-center">
        <button
          type="button"
          className={`command-trigger${compact ? ' command-trigger--compact' : ''}${scheduleHintActive ? ' schedule-hint-spotlight' : ''}`}
          onClick={onCommandPalette}
          title={`Search actions & tasks (${paletteHint})`}
          aria-label={compact ? 'Search tasks, repos, PRs (command palette)' : 'Search tasks, repos, PRs...'}
          aria-keyshortcuts="Meta+K Control+K"
          data-testid="command-trigger"
        >
          <span className="command-trigger-mag" aria-hidden="true">
            <SearchIcon />
          </span>
          {!compact && <span className="command-trigger-label">Search tasks, repos, PRs...</span>}
          <kbd className="command-trigger-kbd" aria-hidden="true">{paletteHint}</kbd>
        </button>
      </div>

      {/* Zone 3 (Right-center): Worst-Of Health Pill + Autonomy/Bypass Pill + Zen Focus */}
      <div className="topbar-right topbar-zone-right">
        {!compact && (
          <FleetVitalsStrip onOpen={() => setShowPopover((v) => !v)} expanded={showPopover} />
        )}
        <div className="system-indicator-wrap" ref={systemWrapRef}>
          <button
            ref={systemButtonRef}
            type="button"
            className={`system-indicator system-indicator--${worstOf.tier}${hasUpdates ? ' has-updates' : ''}${worstOf.tier !== 'ok' ? ' needs-attention' : ''}`}
            onClick={() => {
              setShowBypassPopover(false);
              setShowPopover((v) => !v);
            }}
            aria-label={systemLabel}
            title={systemLabel}
            aria-expanded={showPopover}
            aria-controls="system-popover"
            data-testid="system-indicator"
            data-health-tier={worstOf.tier}
          >
            <span
              className={`health-dot ${connected ? 'health-dot-connected' : 'health-dot-disconnected'}`}
              role="img"
              aria-label={connectionLabel}
              title={connectionLabel}
            />
            {deploying ? <span className="deploy-spinner" /> : worstOf.tier !== 'ok' ? <HealthTierIcon tier={worstOf.tier} /> : null}
            <span className="system-indicator-label">
              {compact ? (worstOf.tier === 'ok' ? 'OK' : worstOf.tier === 'critical' ? 'Down' : 'Degraded') : worstOf.label}
            </span>
            {quietNotes.soundMuted && (
              <span className="system-muted-glyph" data-testid="system-muted-glyph" aria-hidden="true">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M11 5L6 9H2v6h4l5 4V5z" />
                  <line x1="23" y1="9" x2="17" y2="15" />
                  <line x1="17" y1="9" x2="23" y2="15" />
                </svg>
              </span>
            )}
            {worstOf.tier === 'ok' && quietNotes.resourceElevated && (
              <span className="system-note-dot" data-testid="system-note-dot" aria-hidden="true" />
            )}
          </button>

          {showPopover && (
            <div
              className="system-popover"
              id="system-popover"
              ref={popoverRef}
              role="dialog"
              aria-label="System"
            >
              <FleetVitalsBlock needYouCount={totalFindings} />

              <div className="system-quick-controls" data-testid="system-quick-controls">
                <FollowPill shortcutBindings={shortcutBindings} />
                <DndPill />
                {onOpenPluginManager && (
                  <button
                    type="button"
                    className="system-quick-btn plugin-manager-trigger"
                    onClick={() => {
                      systemButtonRef.current?.focus();
                      setShowPopover(false);
                      onOpenPluginManager();
                    }}
                    aria-label="Manage plugins and skills"
                    data-testid="plugin-manager-trigger"
                  >
                    Plugins
                  </button>
                )}
                <button
                  type="button"
                  className={`system-quick-btn operations-trigger${operationsOpen ? ' active' : ''}`}
                  onClick={() => {
                    systemButtonRef.current?.focus();
                    setShowPopover(false);
                    onOperations();
                  }}
                  aria-label="Diagnostics"
                  aria-pressed={operationsOpen}
                >
                  Diagnostics
                </button>
                <button
                  type="button"
                  className={`system-quick-btn coordinator-findings-trigger${coordinatorFindingsOpen ? ' active' : ''}`}
                  onClick={() => {
                    systemButtonRef.current?.focus();
                    setShowPopover(false);
                    onCoordinatorFindings();
                  }}
                  aria-label={coordinatorFindingsLabel}
                  aria-pressed={coordinatorFindingsOpen}
                >
                  Coordinator{coordinatorFindingCount > 0 ? ` (${coordinatorFindingCount})` : ''}
                </button>
              </div>

              <h3 className="system-popover-heading">Status</h3>
              {worstOf.causes.length > 0 && (
                <div className="system-attention-summary" role="status" data-testid="system-attention-summary">
                  Needs a look: {worstOf.causes.join(', ')}
                </div>
              )}
              <SystemStatusDetails
                onOpenCapacity={closeSystemThen(onOpenCapacity)}
                onOpenLiveFriction={closeSystemThen(onOpenLiveFriction)}
                onOpenDiagnostics={closeSystemThen(onOpenDiagnostics)}
                onOpenSchedules={closeSystemThen(onOpenSchedules)}
                shortcutBindings={shortcutBindings}
              />
              {usage && (
                <div
                  className="system-usage-slot"
                  onClickCapture={(event) => {
                    if ((event.target as Element).closest('button')) {
                      systemButtonRef.current?.focus();
                      setShowPopover(false);
                    }
                  }}
                >
                  {usage}
                </div>
              )}
              {onShowShortcuts && (
                <button
                  type="button"
                  className="system-help-button"
                  data-testid="system-help-shortcuts"
                  onClick={() => {
                    setShowPopover(false);
                    onShowShortcuts();
                  }}
                >
                  Help &amp; shortcuts
                </button>
              )}
              <details className="system-popover-about-details">
                <summary className="system-popover-about-summary">
                  <h3 className="system-popover-heading" data-testid="system-about-heading">About</h3>
                </summary>
                {isDev ? (
                  <div className="version-row">Running in dev mode (no build info)</div>
                ) : (
                  <>
                    <div className="version-row version-row-commit"><span className="version-label">Commit</span> <code>{buildInfo.commitHash}</code></div>
                    <div className="version-row"><span className="version-label">Branch</span> {buildInfo.branch}</div>
                    <div className="version-row"><span className="version-label">Built</span> {formatDateTime(buildInfo.buildTimestamp)}</div>
                    <div className="version-row"><span className="version-label">Version</span> {buildInfo.version}</div>
                    {serverStartedAt && (
                      <div className="version-row"><span className="version-label">Server up</span> {formatDateTime(serverStartedAt)} ({uptimeLabel})</div>
                    )}
                  </>
                )}
              </details>

              <div className="deploy-divider" />
              {onNonProdPort ? (
                <div className="deploy-uptodate">
                  This dashboard is on dev (port {deployStatus?.runningPort}). The deploy button updates the prod instance on port {deployStatus?.prodPort}.
                </div>
              ) : (
                <>
                  {deployLoading && !deployStatus && (
                    <div className="version-row deploy-checking">Checking for updates...</div>
                  )}
                  {deployStatus?.error && (
                    <div className="version-row deploy-error">{deployStatus.error}</div>
                  )}
                  {deployStatus?.toolkitError && (
                    <div className="version-row deploy-error">{deployStatus.toolkitError}</div>
                  )}
                  {deployStatus && !deployStatus.configured && !deployStatus.error && (
                    <div className="deploy-uptodate">No production instance configured</div>
                  )}
                  {deploying && (
                    <div className="deploy-status-row">
                      <span className="deploy-spinner" /> Deploying to production...
                    </div>
                  )}
                  {deployStatus?.configured && !deploying && (
                    <>
                      {deployStatus.available ? (
                        <>
                          <div className="deploy-available">
                            {deployStatus.behindCount} commit{deployStatus.behindCount !== 1 ? 's' : ''} ahead of production
                            <span className="deploy-range">{deployStatus.currentShort} &rarr; {deployStatus.latestShort}</span>
                          </div>
                          {deployStatus.commits && deployStatus.commits.length > 0 && (
                            <div className="deploy-commits">
                              {deployStatus.commits.slice(0, 8).map((c) => (
                                <div key={c.hash} className="deploy-commit">
                                  <code>{c.hash}</code> {c.subject}
                                </div>
                              ))}
                              {deployStatus.commits.length > 8 && (
                                <div className="deploy-commit deploy-more">
                                  ...and {deployStatus.commits.length - 8} more
                                </div>
                              )}
                            </div>
                          )}
                          <button type="button" className="btn-deploy" onClick={triggerDeploy}>
                            Deploy to production
                          </button>
                        </>
                      ) : (
                        <div className="deploy-uptodate">Production is up to date</div>
                      )}
                      <button type="button" className="deploy-refresh" onClick={() => void checkDeployStatus({ refresh: true })} disabled={deployLoading}>
                        {deployLoading ? 'Checking...' : 'Refresh'}
                      </button>
                    </>
                  )}
                </>
              )}

              {lastRestart && blackoutTier && (
                <>
                  <div className="deploy-divider" />
                  <div
                    className={`deploy-blackout deploy-blackout--${blackoutTier}`}
                    data-testid="deploy-last-restart"
                    role="status"
                    aria-label={`API blackout ${formatBlackoutSeconds(lastRestart.apiBlackoutSeconds)}; ideal under 1 second, SLO under 5 seconds; last restart ${formatDateTime(lastRestart.at)}`}
                    title={`Ideal <1s · SLO max <5s · last restart ${formatDateTime(lastRestart.at)}`}
                  >
                    <span className="deploy-blackout-label">API blackout</span>{' '}
                    <strong data-testid="deploy-api-blackout">
                      {formatBlackoutSeconds(lastRestart.apiBlackoutSeconds)}
                    </strong>
                    <span className="deploy-range">
                      ideal &lt;1s · SLO &lt;5s · {timeAgo(lastRestart.at)}
                    </span>
                  </div>
                  <div className="deploy-phase-timings" data-testid="deploy-phase-timings">
                    M1 {formatBlackoutSeconds(lastRestart.m1Seconds)}
                    {' · '}
                    M2 {formatBlackoutSeconds(lastRestart.m2Seconds)}
                    {' · '}
                    dominant {lastRestart.dominantPhase}
                  </div>
                </>
              )}

              {deployStatus?.configured && showToolkitSection && (
                <>
                  <div className="deploy-divider" />
                  <div className="toolkit-stale">
                    Toolkit links {toolkitStale ? 'need refresh' : toolkitRefreshing ? 'refreshing' : 'unavailable'}
                    {deployStatus.toolkit && (
                      <span className="deploy-range">
                        {deployStatus.toolkit.checkedCount - deployStatus.toolkit.staleCount}/{deployStatus.toolkit.checkedCount} current
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="deploy-refresh"
                    onClick={refreshToolkitLinks}
                    disabled={toolkitRefreshing || !deployStatus.toolkit?.stale}
                  >
                    {toolkitRefreshing ? 'Refreshing...' : 'Refresh toolkit links'}
                  </button>
                </>
              )}

              {deployStatus?.plugin && (pluginNotInstalled || pluginStale || pluginUpdating || pluginUpdateMessage || pluginUpdateError) && (
                <>
                  <div className="deploy-divider" />
                  {pluginNotInstalled ? (
                    <>
                      <div className="toolkit-stale">
                        Toolkit plugin not installed
                        {deployStatus.plugin.availableVersion && (
                          <span className="deploy-range">v{deployStatus.plugin.availableVersion} available</span>
                        )}
                      </div>
                      <div className="version-row deploy-checking">
                        Install in Claude Code: <code>/plugin marketplace add {TOOLKIT_MARKETPLACE_SLUG}</code> then{' '}
                        <code>/plugin install {deployStatus.plugin.pluginId}</code>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="toolkit-stale">
                        {pluginStale ? 'Toolkit plugin update available' : 'Toolkit plugin'}
                        {deployStatus.plugin.installedVersion && deployStatus.plugin.availableVersion && (
                          <span className="deploy-range">
                            {pluginStale
                              ? `${deployStatus.plugin.installedVersion} -> ${deployStatus.plugin.availableVersion}`
                              : `v${deployStatus.plugin.installedVersion} installed`}
                          </span>
                        )}
                      </div>
                      {pluginUpdateMessage && (
                        <div className="deploy-status-row" role="status" aria-live="polite">
                          {pluginUpdateMessage}
                        </div>
                      )}
                      {pluginUpdateError && (
                        <div className="version-row deploy-error" role="alert">{pluginUpdateError}</div>
                      )}
                      {pluginStale && (
                        <button
                          type="button"
                          className="btn-deploy"
                          onClick={updateToolkitPlugin}
                          disabled={pluginUpdating}
                        >
                          {pluginUpdating ? 'Updating plugin...' : 'Update plugin'}
                        </button>
                      )}
                      <details className="deploy-help" open={Boolean(pluginUpdateError)}>
                        <summary>Manual commands</summary>
                        <div className="version-row">
                          In Claude Code: <code>{pluginManualCommands.slash[0]}</code> then{' '}
                          <code>{pluginManualCommands.slash[1]}</code>
                        </div>
                        <div className="version-row">
                          Terminal: <code>{pluginManualCommands.cli[0]}</code> then{' '}
                          <code>{pluginManualCommands.cli[1]}</code>
                        </div>
                      </details>
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {bypassAllPermissions && (
          <div className="bypass-pill-wrap" ref={bypassWrapRef}>
            <button
              ref={bypassButtonRef}
              type="button"
              className="mode-chip"
              data-testid="permission-mode-chip"
              aria-label={bypassScopeLabel}
              aria-expanded={showBypassPopover}
              aria-controls="bypass-popover"
              title="Bypass mode: new agent launches run without permission prompts"
              onClick={() => {
                setShowPopover(false);
                setShowBypassPopover((v) => !v);
              }}
            >
              <ShieldIcon />
              <span className="mode-chip-label">{bypassScopeLabel}</span>
            </button>
            {showBypassPopover && (
              <div
                id="bypass-popover"
                className="bypass-popover"
                role="dialog"
                aria-label="Autonomy and bypass scope"
                data-testid="bypass-popover"
              >
                <div className="bypass-popover__title">{bypassScopeLabel}</div>
                <div className="bypass-popover__desc">
                  New agent launches skip permission prompts and user ask rules across every project.
                </div>
                {onPauseAll && (
                  <button
                    type="button"
                    className="bypass-popover__pause"
                    data-testid="bypass-pause-all"
                    onClick={() => {
                      setShowBypassPopover(false);
                      onPauseAll();
                    }}
                  >
                    Pause All
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        {!compact && quotaPill}

        {!compact && routeActions}

        {!compact && terminalFocusAvailable && (
          <button
            ref={terminalFocusTriggerRef}
            type="button"
            className={`terminal-focus-trigger${terminalFocusMode ? ' active' : ''}`}
            onClick={onTerminalFocusToggle}
            title="Zen Focus (Alt+T)"
            aria-label="Zen Focus"
            aria-pressed={terminalFocusMode}
            data-testid="terminal-focus-trigger"
          >
            <ExpandIcon />
            <span>Zen Focus</span>
          </button>
        )}
      </div>

      {/* Zone 4 (Far right): Primary + Launch CTA */}
      <div className="topbar-zone-cta">
        {!readOnly && (
          <button
            type="button"
            className="btn-launch kookr-tour-target-launch"
            onClick={onLaunch}
            data-testid="topbar-launch-btn"
          >
            + Launch
          </button>
        )}
      </div>
    </header>
  );
}
