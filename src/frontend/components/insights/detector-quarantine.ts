/**
 * LocalStorage-backed quarantine policy for noisy anomaly detectors (Wave 3, I-06).
 *
 * When a detector runs at least 20 checks and fires on strictly more than 20%
 * of them, it is automatically shadowed with a bounded TTL (7d or 14d) so
 * health pills reflect real outages instead of chronic detector noise.
 *
 * Manual restores and TTL changes persist in `localStorage` and write an
 * idempotent `GuardedEvent` (`source: 'policy'`, `actor: 'operator'`) into
 * `useGuardedEventsStore` so every override appears in the Canonical Audit Log.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  isSafeObjectKey,
  type QuarantineEntry,
  type QuarantineTtlDays,
} from '../../../shared/contracts/detector-quarantine.js';
import {
  getAnomalyStats,
  getDetectorQuarantine,
  patchDetectorQuarantineTtl,
  restoreDetectorQuarantine,
} from '../../api/index.js';
import { NOISY_DETECTOR_THRESHOLD } from '../../design-system/truth-contract.js';
import { anomalyTypeLabel } from '../../presentation.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';

export type { QuarantineEntry, QuarantineTtlDays };

/**
 * Local quarantine record with an optional live-forward baseline timestamp.
 * Set on manual `Restore` so previously open findings remain visible without
 * triggering an Inbox backfill storm.
 */
export interface QuarantineRecord extends QuarantineEntry {
  liveForwardBaselineIso?: string;
}

export const DETECTOR_QUARANTINE_THRESHOLD = NOISY_DETECTOR_THRESHOLD;
export const DETECTOR_QUARANTINE_MIN_CHECKS = 20;
export const DETECTOR_QUARANTINE_STORAGE_KEY = 'kookr:detector-quarantine:v1';
const QUARANTINE_UPDATED_EVENT = 'kookr:detector-quarantine-updated';

const AUTH_OR_OUTAGE_DETECTOR_RE =
  /oauth_org_not_allowed|oauth|auth_failed|auth_expired|auth_error|auth_outage|unauthorized|forbidden|invalid_token|token_expired|credential|backend_unreachable|relay_outage|relay_error|service_outage|provider_outage|\boutage\b|(?:^|[_.:/-])(?:401|403)(?:$|[_.:/-])/i;

/**
 * Returns true for auth/outage detectors (including `oauth_org_not_allowed` and
 * HTTP `401`/`403` auth errors) that must never be auto-shadowed, because
 * muting real credential or outage signals hides incidents from operators.
 */
export function isAuthOrOutageDetector(detectorType: string): boolean {
  return AUTH_OR_OUTAGE_DETECTOR_RE.test(detectorType.trim());
}

function emitQuarantineUpdated(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(QUARANTINE_UPDATED_EVENT));
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export interface DetectionStats {
  checks: Record<string, number>;
  fires: Record<string, number>;
  falsePositives: Record<string, number>;
  falseNegatives?: Record<string, number>;
}

export interface DetectorMetricRow {
  detectorType: string;
  label: string;
  fires: number;
  checks: number;
  fireRate: number;
  falsePositives: number;
  falseNegatives: number;
  restoredNoisy: boolean;
  /** True when the detector is an auth/outage signal excluded from auto-shadowing. */
  excludedFromShadow?: boolean;
  /** ISO timestamp recorded when an operator performed a live-forward Restore. */
  liveForwardBaselineIso?: string;
}

export interface DetectorQuarantineEvaluation {
  activeQuarantines: QuarantineRecord[];
  healthyDetectors: DetectorMetricRow[];
  unshadowedHighFireDetectors: DetectorMetricRow[];
  /** True when any unshadowed detector with `checks >= 20` exceeds the 20% fire-rate ceiling. */
  detectorFireRateHigh: boolean;
  maxFireRate: number | null;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStorage(): StorageLike | null {
  if (typeof window === 'undefined' || !window.localStorage) return null;
  return window.localStorage;
}

export function getDetectorLabel(detectorType: string): string {
  return anomalyTypeLabel(detectorType);
}

function isValidTtlDays(value: unknown): value is QuarantineTtlDays {
  return value === 7 || value === 14;
}

export function loadQuarantineMap(storage: StorageLike | null = defaultStorage()): Record<string, QuarantineRecord> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(DETECTOR_QUARANTINE_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const map: Record<string, QuarantineRecord> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!isSafeObjectKey(key)) continue;
      if (!value || typeof value !== 'object') continue;
      const entry = value as Partial<QuarantineRecord>;
      if (
        typeof entry.detectorType !== 'string'
        || entry.detectorType !== key
        || typeof entry.fireRate !== 'number'
        || typeof entry.fires !== 'number'
        || typeof entry.checks !== 'number'
        || typeof entry.shadowedAtIso !== 'string'
        || typeof entry.expiresAtIso !== 'string'
        || !isValidTtlDays(entry.ttlDays)
      ) {
        continue;
      }
      map[key] = {
        detectorType: entry.detectorType,
        fireRate: entry.fireRate,
        fires: entry.fires,
        checks: entry.checks,
        shadowedAtIso: entry.shadowedAtIso,
        expiresAtIso: entry.expiresAtIso,
        ttlDays: entry.ttlDays,
        ...(typeof entry.restoredAtIso === 'string' ? { restoredAtIso: entry.restoredAtIso } : {}),
        ...(typeof entry.liveForwardBaselineIso === 'string' && !Number.isNaN(Date.parse(entry.liveForwardBaselineIso))
          ? { liveForwardBaselineIso: entry.liveForwardBaselineIso }
          : {}),
      };
    }
    return map;
  } catch {
    return {};
  }
}

export function saveQuarantineMap(
  map: Record<string, QuarantineRecord>,
  storage: StorageLike | null = defaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(DETECTOR_QUARANTINE_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private-mode failures.
  }
}

/**
 * Format remaining quarantine TTL compactly (e.g. `6d 18h`, `12h`, `<1h`, or `expired`).
 */
export function formatTtlRemaining(expiresAtIso: string, nowMs = Date.now()): string {
  const expiresMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) return 'expired';
  const remainingMs = expiresMs - nowMs;
  const days = Math.floor(remainingMs / DAY_MS);
  const hours = Math.floor((remainingMs % DAY_MS) / HOUR_MS);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h`;
  return '<1h';
}

export interface EvaluateQuarantineOptions {
  storage?: StorageLike | null;
  persist?: boolean;
  defaultTtlDays?: QuarantineTtlDays;
}

/**
 * Evaluate live anomaly stats against the quarantine policy:
 * - Expires entries whose `expiresAtIso <= nowMs` so they are re-evaluated freshly.
 * - Auto-shadows any detector with `checks >= 20 && fires / checks > 0.20`
 *   unless manually restored and still within its cooldown window.
 * - Returns active quarantines, healthy detectors, and restored noisy detectors.
 */
export function evaluateDetectorQuarantine(
  stats: DetectionStats | null | undefined,
  nowMs = Date.now(),
  options: EvaluateQuarantineOptions = {},
): DetectorQuarantineEvaluation {
  const storage = options.storage !== undefined ? options.storage : defaultStorage();
  const persist = options.persist !== false;
  const defaultTtlDays: QuarantineTtlDays = options.defaultTtlDays ?? 7;

  const stored = loadQuarantineMap(storage);
  const nextMap: Record<string, QuarantineRecord> = {};
  let changed = false;

  // Retain only unexpired non-auth/outage entries; drop stale or excluded entries.
  for (const [detectorType, entry] of Object.entries(stored)) {
    if (isAuthOrOutageDetector(detectorType)) {
      changed = true;
      continue;
    }
    const expiresMs = Date.parse(entry.expiresAtIso);
    if (Number.isFinite(expiresMs) && expiresMs > nowMs) {
      nextMap[detectorType] = entry;
    } else {
      changed = true;
    }
  }

  const activeQuarantines: QuarantineRecord[] = [];
  const healthyDetectors: DetectorMetricRow[] = [];
  const unshadowedHighFireDetectors: DetectorMetricRow[] = [];
  let maxFireRate: number | null = null;

  const allTypes = new Set<string>([
    ...Object.keys(stats?.checks ?? {}),
    ...Object.keys(stats?.fires ?? {}),
    ...Object.keys(stats?.falsePositives ?? {}),
    ...Object.keys(stats?.falseNegatives ?? {}),
  ]);

  for (const detectorType of Array.from(allTypes).sort()) {
    const checks = Math.max(0, stats?.checks?.[detectorType] ?? 0);
    const fires = Math.max(0, stats?.fires?.[detectorType] ?? 0);
    const falsePositives = Math.max(0, stats?.falsePositives?.[detectorType] ?? 0);
    const falseNegatives = Math.max(0, stats?.falseNegatives?.[detectorType] ?? 0);
    const fireRate = checks > 0 ? fires / checks : 0;

    if (checks >= DETECTOR_QUARANTINE_MIN_CHECKS && (maxFireRate === null || fireRate > maxFireRate)) {
      maxFireRate = fireRate;
    }

    const isNoisy = checks >= DETECTOR_QUARANTINE_MIN_CHECKS && fireRate > DETECTOR_QUARANTINE_THRESHOLD;
    const excluded = isAuthOrOutageDetector(detectorType);
    const existing = nextMap[detectorType];

    if (isNoisy && excluded) {
      // Auth and outage detectors (e.g. oauth_org_not_allowed, HTTP 401/403)
      // stay visible and unshadowed so real outages are never silently muted.
      unshadowedHighFireDetectors.push({
        detectorType,
        label: getDetectorLabel(detectorType),
        fires,
        checks,
        fireRate,
        falsePositives,
        falseNegatives,
        restoredNoisy: false,
        excludedFromShadow: true,
      });
      continue;
    }

    if (isNoisy) {
      if (existing?.restoredAtIso) {
        // Operator manually restored this detector; keep it visible and unshadowed until cooldown expires.
        unshadowedHighFireDetectors.push({
          detectorType,
          label: getDetectorLabel(detectorType),
          fires,
          checks,
          fireRate,
          falsePositives,
          falseNegatives,
          restoredNoisy: true,
          ...(existing.liveForwardBaselineIso ? { liveForwardBaselineIso: existing.liveForwardBaselineIso } : {}),
        });
        continue;
      }

      if (existing) {
        // Refresh observed counts while preserving original shadow/expiry timestamps.
        if (existing.fires !== fires || existing.checks !== checks || existing.fireRate !== fireRate) {
          nextMap[detectorType] = { ...existing, fires, checks, fireRate };
          changed = true;
        }
        activeQuarantines.push(nextMap[detectorType]!);
      } else {
        const entry: QuarantineRecord = {
          detectorType,
          fireRate,
          fires,
          checks,
          shadowedAtIso: new Date(nowMs).toISOString(),
          expiresAtIso: new Date(nowMs + defaultTtlDays * DAY_MS).toISOString(),
          ttlDays: defaultTtlDays,
        };
        nextMap[detectorType] = entry;
        activeQuarantines.push(entry);
        changed = true;
      }
      continue;
    }

    // If a detector cooled down below threshold while active (not restored), keep healthy list clean.
    if (checks > 0 || fires > 0 || falsePositives > 0 || falseNegatives > 0) {
      healthyDetectors.push({
        detectorType,
        label: getDetectorLabel(detectorType),
        fires,
        checks,
        fireRate,
        falsePositives,
        falseNegatives,
        restoredNoisy: false,
      });
    }
  }

  // Sort active quarantines worst-first; healthy detectors by fires descending.
  activeQuarantines.sort((a, b) => b.fireRate - a.fireRate);
  unshadowedHighFireDetectors.sort((a, b) => b.fireRate - a.fireRate);
  healthyDetectors.sort((a, b) => b.fires - a.fires || a.detectorType.localeCompare(b.detectorType));

  if (persist && changed) {
    saveQuarantineMap(nextMap, storage);
  }

  return {
    activeQuarantines,
    healthyDetectors,
    unshadowedHighFireDetectors,
    // Auto-shadowed detectors mute the TopBar health pill until TTL expiry or
    // manual Restore; restored-but-still-noisy detectors keep the pill degraded.
    detectorFireRateHigh: unshadowedHighFireDetectors.length > 0,
    maxFireRate,
  };
}

function isDefaultBrowserStorage(storage: StorageLike | null): boolean {
  return typeof window !== 'undefined' && typeof fetch === 'function' && storage === window.localStorage;
}

/**
 * Hydrate persisted detector quarantine overrides from `GET /api/detector-quarantine`,
 * keeping local-only active entries while letting server entries win per detector.
 */
export async function hydrateDetectorQuarantine(
  storage: StorageLike | null = defaultStorage(),
): Promise<Record<string, QuarantineRecord>> {
  const local = loadQuarantineMap(storage);
  if (typeof window === 'undefined' || typeof fetch !== 'function') return local;
  try {
    const res = await getDetectorQuarantine();
    if (!res?.entries || typeof res.entries !== 'object') return local;
    const merged: Record<string, QuarantineRecord> = { ...local };
    for (const [key, entry] of Object.entries(res.entries)) {
      if (!isSafeObjectKey(key) || !entry || entry.detectorType !== key) continue;
      if (isAuthOrOutageDetector(key)) {
        delete merged[key];
        continue;
      }
      const priorLocal = Object.hasOwn(local, key) ? local[key] : undefined;
      const localRestoredMs = priorLocal?.restoredAtIso ? Date.parse(priorLocal.restoredAtIso) : NaN;
      const serverRestoredMs = entry.restoredAtIso ? Date.parse(entry.restoredAtIso) : NaN;
      const serverShadowedMs = entry.shadowedAtIso ? Date.parse(entry.shadowedAtIso) : NaN;
      const serverRequarantinedAfterRestore = Number.isFinite(localRestoredMs)
        && Number.isFinite(serverShadowedMs)
        && serverShadowedMs > localRestoredMs;
      const keepLocalRestore = Number.isFinite(localRestoredMs)
        && !serverRequarantinedAfterRestore
        && (!Number.isFinite(serverRestoredMs) || localRestoredMs >= serverRestoredMs);
      const keepBaseline = priorLocal?.liveForwardBaselineIso
        && (!entry.restoredAtIso || entry.restoredAtIso === priorLocal.restoredAtIso);
      merged[key] = keepLocalRestore
        ? {
          ...entry,
          restoredAtIso: priorLocal!.restoredAtIso,
          ...(priorLocal!.liveForwardBaselineIso
            ? { liveForwardBaselineIso: priorLocal!.liveForwardBaselineIso }
            : {}),
        }
        : keepBaseline
          ? { ...entry, liveForwardBaselineIso: priorLocal.liveForwardBaselineIso }
          : entry;
    }
    saveQuarantineMap(merged, storage);
    emitQuarantineUpdated();
    return merged;
  } catch {
    return local;
  }
}

/**
 * Return the recorded live-forward baseline timestamp for a restored detector,
 * or `null` when none exists.
 */
export function getLiveForwardBaselineIso(
  detectorType: string,
  storage: StorageLike | null = defaultStorage(),
): string | null {
  if (!isSafeObjectKey(detectorType)) return null;
  const map = loadQuarantineMap(storage);
  const entry = Object.hasOwn(map, detectorType) ? map[detectorType] : undefined;
  return entry?.liveForwardBaselineIso ?? null;
}

/**
 * Decide whether a finding should trigger a new Inbox notification under a
 * detector's live-forward restore baseline. Previously open findings stay
 * visible where they are, while only findings detected strictly after the
 * baseline timestamp qualify as fresh Inbox notifications.
 */
export function shouldNotifyInboxLiveForward(
  detectorType: string,
  detectedAtMs: number,
  storage: StorageLike | null = defaultStorage(),
): boolean {
  const baselineIso = getLiveForwardBaselineIso(detectorType, storage);
  if (!baselineIso) return true;
  const baselineMs = Date.parse(baselineIso);
  if (!Number.isFinite(baselineMs)) return true;
  return detectedAtMs > baselineMs;
}

/**
 * Manually restore a quarantined detector with a live-forward baseline
 * timestamp so previously open findings remain visible without triggering an
 * Inbox backfill storm, and record an idempotent policy `GuardedEvent` in the
 * Canonical Audit Log.
 * The detector stays unshadowed until `expiresAtIso` passes, then re-evaluates.
 */
export function restoreQuarantinedDetector(
  detectorType: string,
  nowMs = Date.now(),
  storage: StorageLike | null = defaultStorage(),
): QuarantineRecord | null {
  if (!isSafeObjectKey(detectorType)) return null;
  const map = loadQuarantineMap(storage);
  const existing = Object.hasOwn(map, detectorType) ? map[detectorType] : undefined;
  if (!existing) return null;

  const baselineIso = new Date(nowMs).toISOString();
  const updated: QuarantineRecord = {
    ...existing,
    restoredAtIso: baselineIso,
    liveForwardBaselineIso: baselineIso,
  };
  map[detectorType] = updated;
  saveQuarantineMap(map, storage);
  emitQuarantineUpdated();

  const label = getDetectorLabel(detectorType);
  const pct = (existing.fireRate * 100).toFixed(1);
  useGuardedEventsStore.getState().recordEvent({
    idempotencyKey: `detector:restore:${detectorType}:${existing.shadowedAtIso}`,
    source: 'policy',
    actor: 'operator',
    state: 'committed',
    summary: `Restored quarantined detector ${label} (${pct}% fire rate; live-forward baseline ${baselineIso})`,
    nowMs,
    details: {
      detectorType,
      fires: existing.fires,
      checks: existing.checks,
      ttlDays: existing.ttlDays,
      liveForwardBaselineIso: baselineIso,
    },
  });

  if (isDefaultBrowserStorage(storage)) {
    try {
      void restoreDetectorQuarantine(detectorType, {
        fireRate: existing.fireRate,
        fires: existing.fires,
        checks: existing.checks,
        shadowedAtIso: existing.shadowedAtIso,
      })
        .then((res) => {
          if (res.ok && res.body?.event) {
            useGuardedEventsStore.getState().upsertServerEvent(res.body.event);
          }
        })
        .catch(() => undefined);
    } catch {
      // Offline / stripped test host: keep local override intact.
    }
  }

  return updated;
}

/**
 * Update a quarantined detector's TTL (`7d` or `14d`), recompute its expiry
 * relative to `shadowedAtIso` (clamped at least into the future from `nowMs`),
 * and log an idempotent policy `GuardedEvent`.
 */
export function setQuarantineTtl(
  detectorType: string,
  ttlDays: QuarantineTtlDays,
  nowMs = Date.now(),
  storage: StorageLike | null = defaultStorage(),
): QuarantineEntry | null {
  if (!isSafeObjectKey(detectorType)) return null;
  const map = loadQuarantineMap(storage);
  const existing = Object.hasOwn(map, detectorType) ? map[detectorType] : undefined;
  if (!existing) return null;

  const shadowedMs = Date.parse(existing.shadowedAtIso);
  const baseMs = Number.isFinite(shadowedMs) ? shadowedMs : nowMs;
  const candidateExpiryMs = baseMs + ttlDays * DAY_MS;
  const expiresMs = candidateExpiryMs > nowMs ? candidateExpiryMs : nowMs + ttlDays * DAY_MS;

  const updated: QuarantineEntry = {
    ...existing,
    ttlDays,
    expiresAtIso: new Date(expiresMs).toISOString(),
  };
  map[detectorType] = updated;
  saveQuarantineMap(map, storage);
  emitQuarantineUpdated();

  const label = getDetectorLabel(detectorType);
  useGuardedEventsStore.getState().recordEvent({
    idempotencyKey: `detector:ttl:${detectorType}:${existing.shadowedAtIso}:${ttlDays}d`,
    source: 'policy',
    actor: 'operator',
    state: 'committed',
    summary: `Set ${label} quarantine TTL to ${ttlDays}d`,
    nowMs,
    details: {
      detectorType,
      ttlDays,
    },
  });

  if (isDefaultBrowserStorage(storage)) {
    try {
      void patchDetectorQuarantineTtl(detectorType, {
        ttlDays,
        fireRate: existing.fireRate,
        fires: existing.fires,
        checks: existing.checks,
        shadowedAtIso: existing.shadowedAtIso,
      })
        .then((res) => {
          if (res.ok && res.body?.event) {
            useGuardedEventsStore.getState().upsertServerEvent(res.body.event);
          }
        })
        .catch(() => undefined);
    } catch {
      // Offline / stripped test host: keep local override intact.
    }
  }

  return updated;
}

export interface AnomalyTelemetryResult {
  stats: DetectionStats | null;
  loading: boolean;
  error: string | null;
  quarantine: DetectorQuarantineEvaluation;
  detectorFireRateHigh: boolean;
  refresh: () => void;
}

/**
 * Poll `/api/anomaly-stats` via the typed API layer, honoring tab visibility,
 * and evaluate noisy-detector quarantine on each update.
 */
export function useAnomalyTelemetry(
  intervalMs = 30_000,
  enabled = true,
): AnomalyTelemetryResult {
  const [stats, setStats] = useState<DetectionStats | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  // Tracks local quarantine changes (hydration, restore, TTL edits) separately
  // from `version` so those events re-evaluate cached stats locally without
  // aborting or repeating the `/api/anomaly-stats` fetch.
  const [quarantineVersion, setQuarantineVersion] = useState(0);
  const mountedRef = useRef(true);

  const refresh = useCallback(() => {
    setVersion((v) => v + 1);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!enabled) return undefined;
    let activeController: AbortController | null = null;

    async function load() {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      try {
        const result = await getAnomalyStats<DetectionStats>(controller.signal);
        if (!mountedRef.current || controller.signal.aborted) return;
        setStats(result);
        setError(null);
      } catch (err) {
        if (!mountedRef.current || controller.signal.aborted) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error ? err.message : 'Failed to load detector telemetry');
      } finally {
        if (mountedRef.current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    }

    void load();
    const timer = window.setInterval(() => {
      void load();
    }, intervalMs);

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        void load();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }

    return () => {
      window.clearInterval(timer);
      activeController?.abort();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [intervalMs, enabled, version]);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return undefined;
    const handleQuarantineUpdated = () => {
      setQuarantineVersion((v) => v + 1);
    };
    window.addEventListener(QUARANTINE_UPDATED_EVENT, handleQuarantineUpdated);
    return () => {
      window.removeEventListener(QUARANTINE_UPDATED_EVENT, handleQuarantineUpdated);
    };
  }, [enabled]);

  const quarantine = evaluateDetectorQuarantine(stats, Date.now(), {
    persist: false,
  });

  useEffect(() => {
    if (stats !== null) {
      evaluateDetectorQuarantine(stats, Date.now(), { persist: true });
    }
  }, [stats, version, quarantineVersion]);

  return {
    stats,
    loading,
    error,
    quarantine,
    detectorFireRateHigh: quarantine.detectorFireRateHigh,
    refresh,
  };
}
