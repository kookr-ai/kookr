/**
 * Local-first durable store for runtime spend, error-loop, and host-CPU
 * circuit breakers (`runtime-breakers.json` in `kookrDir`).
 *
 * `dryRun` defaults to `true` (rollback-safe posture). All timeline labels,
 * details, and target names pass through {@link scrubIncidentText} before
 * hitting disk. Resuming a breaker-paused target fails closed unless a
 * matching unrotated incident has been dry-run previewed first, matching the
 * invariant enforced by `SchedulesLifecycleView`.
 */

import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFile, quarantineCorruptJsonFile } from '../core/persistence-utils.js';
import { isSafeObjectKey } from '../shared/contracts/detector-quarantine.js';
import type { GuardedEvent } from '../shared/contracts/guarded-event.js';
import {
  MAX_BREAKER_INCIDENTS,
  MAX_CAP_OVERRIDE_USD,
  scrubIncidentText,
  type BreakerIncident,
  type BreakerTripReason,
  type IncidentTimelineSeverity,
  type IncidentTimelineStep,
  type PausedScheduleBreakerRecord,
  type PersistedRuntimeBreakerState,
} from '../shared/contracts/runtime-breakers.js';
import type { GuardedEventsStore } from './guarded-events-store.js';

export const RUNTIME_BREAKERS_FILE = 'runtime-breakers.json';
export const MAX_SEEN_INCIDENT_KEYS = 200;

export const defaultRuntimeBreakersPath = (kookrDir: string): string =>
  join(kookrDir, RUNTIME_BREAKERS_FILE);

const VALID_REASONS: ReadonlySet<BreakerTripReason> = new Set(['hard_cap_usd', 'error_loop', 'cpu_cooldown']);
const VALID_SEVERITIES: ReadonlySet<IncidentTimelineSeverity> = new Set(['ok', 'info', 'warning', 'critical']);

export interface RecordBreakerIncidentStoreInput {
  incident: BreakerIncident;
  idempotencyKey?: string;
}

export type PreviewBreakerIncidentResult =
  | { ok: true; state: PersistedRuntimeBreakerState; event: GuardedEvent | null; duplicate: boolean }
  | { ok: false; reason: 'not_found' };

export type ResumeBreakerTargetResult =
  | { ok: true; state: PersistedRuntimeBreakerState; event: GuardedEvent | null; duplicate: boolean }
  | { ok: false; reason: 'preview_required' };

export interface RuntimeBreakersStore {
  getState(): PersistedRuntimeBreakerState;
  setDryRun(
    enabled: boolean,
    opts?: { idempotencyKey?: string },
  ): Promise<{ state: PersistedRuntimeBreakerState; event: GuardedEvent | null; duplicate: boolean }>;
  recordIncident(
    input: RecordBreakerIncidentStoreInput,
  ): Promise<{ incident: BreakerIncident | null; duplicate: boolean; state: PersistedRuntimeBreakerState; event: GuardedEvent | null }>;
  previewIncident(
    incidentId: string,
    opts?: { capBumpUsd?: number; label?: string; idempotencyKey?: string },
  ): Promise<PreviewBreakerIncidentResult>;
  resumeTarget(
    targetId: string,
    opts?: { capBumpUsd?: number; targetName?: string; incidentId?: string; idempotencyKey?: string },
  ): Promise<ResumeBreakerTargetResult>;
}

type LoadState = 'ok' | 'damaged' | 'unreadable';

function formatUsd(value: number): string {
  const safe = Number.isFinite(value) && value >= 0 ? value : 0;
  return `$${safe.toFixed(2)}`;
}

function breakerReasonLabel(reason: BreakerTripReason): string {
  switch (reason) {
    case 'hard_cap_usd':
      return 'burn cap hit';
    case 'error_loop':
      return '3× error loop';
    case 'cpu_cooldown':
      return 'CPU cooldown';
  }
}

function defaultState(): PersistedRuntimeBreakerState {
  return {
    dryRun: true,
    incidents: [],
    pausedScheduleIds: {},
    dryRunPreviewedIds: {},
    capOverridesUsd: {},
  };
}

function sanitizeStep(raw: unknown): IncidentTimelineStep | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const step = raw as Partial<IncidentTimelineStep>;
  if (
    typeof step.id !== 'string' || !step.id
    || typeof step.timestampIso !== 'string' || !step.timestampIso
    || typeof step.label !== 'string'
    || typeof step.detail !== 'string'
    || typeof step.severity !== 'string' || !VALID_SEVERITIES.has(step.severity as IncidentTimelineSeverity)
  ) {
    return null;
  }
  return {
    id: step.id.slice(0, 128),
    timestampIso: step.timestampIso,
    label: scrubIncidentText(step.label).slice(0, 240),
    detail: scrubIncidentText(step.detail).slice(0, 500),
    severity: step.severity as IncidentTimelineSeverity,
  };
}

function sanitizeIncident(raw: unknown): BreakerIncident | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Partial<BreakerIncident>;
  if (
    typeof item.id !== 'string' || !isSafeObjectKey(item.id)
    || typeof item.targetId !== 'string' || !isSafeObjectKey(item.targetId)
    || typeof item.targetName !== 'string'
    || typeof item.trippedAtIso !== 'string' || !item.trippedAtIso
    || !Array.isArray(item.timeline)
  ) {
    return null;
  }
  const reason = item.reason === null || (typeof item.reason === 'string' && VALID_REASONS.has(item.reason as BreakerTripReason))
    ? (item.reason as BreakerTripReason | null)
    : null;
  const timeline = item.timeline
    .map(sanitizeStep)
    .filter((step): step is IncidentTimelineStep => step !== null)
    .slice(0, 32);
  return {
    id: item.id.slice(0, 128),
    targetId: item.targetId.slice(0, 128),
    targetName: scrubIncidentText(item.targetName).slice(0, 200),
    reason,
    softWarning: Boolean(item.softWarning),
    dryRun: typeof item.dryRun === 'boolean' ? item.dryRun : true,
    enforcedPause: Boolean(item.enforcedPause),
    spendUsd: typeof item.spendUsd === 'number' && Number.isFinite(item.spendUsd) && item.spendUsd >= 0 ? item.spendUsd : 0,
    p90Usd: typeof item.p90Usd === 'number' && Number.isFinite(item.p90Usd) && item.p90Usd > 0 ? item.p90Usd : null,
    hardCapUsd: typeof item.hardCapUsd === 'number' && Number.isFinite(item.hardCapUsd) && item.hardCapUsd > 0 ? item.hardCapUsd : null,
    identicalErrorCount: typeof item.identicalErrorCount === 'number' && Number.isFinite(item.identicalErrorCount) && item.identicalErrorCount > 0
      ? Math.floor(item.identicalErrorCount)
      : 0,
    cpuPercent: typeof item.cpuPercent === 'number' && Number.isFinite(item.cpuPercent) ? item.cpuPercent : null,
    auditRef: typeof item.auditRef === 'string' ? item.auditRef.slice(0, 64) : '',
    trippedAtIso: item.trippedAtIso,
    timeline,
  };
}

function sanitizePausedRecord(raw: unknown): PausedScheduleBreakerRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Partial<PausedScheduleBreakerRecord>;
  if (
    typeof rec.reason !== 'string' || !VALID_REASONS.has(rec.reason as BreakerTripReason)
    || typeof rec.label !== 'string'
    || typeof rec.auditRef !== 'string'
    || typeof rec.trippedAtIso !== 'string'
  ) {
    return null;
  }
  return {
    reason: rec.reason as BreakerTripReason,
    label: scrubIncidentText(rec.label).slice(0, 120),
    auditRef: rec.auditRef.slice(0, 64),
    trippedAtIso: rec.trippedAtIso,
  };
}

function readState(
  filePath: string,
  warn: (message: string) => void,
): { data: PersistedRuntimeBreakerState; seenIncidentKeys: string[]; state: LoadState } {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { data: defaultState(), seenIncidentKeys: [], state: 'ok' };
    }
    warn(`could not read ${filePath}`);
    return { data: defaultState(), seenIncidentKeys: [], state: 'unreadable' };
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warn(`${filePath} is not a JSON object; starting with dryRun=true defaults`);
      return { data: defaultState(), seenIncidentKeys: [], state: 'damaged' };
    }
    const dryRun = typeof parsed.dryRun === 'boolean' ? parsed.dryRun : true;
    const incidents = Array.isArray(parsed.incidents)
      ? parsed.incidents
        .map(sanitizeIncident)
        .filter((item): item is BreakerIncident => item !== null)
        .slice(0, MAX_BREAKER_INCIDENTS)
      : [];
    const pausedScheduleIds: Record<string, PausedScheduleBreakerRecord> = {};
    if (parsed.pausedScheduleIds && typeof parsed.pausedScheduleIds === 'object' && !Array.isArray(parsed.pausedScheduleIds)) {
      for (const [key, value] of Object.entries(parsed.pausedScheduleIds as Record<string, unknown>)) {
        if (!isSafeObjectKey(key)) continue;
        const clean = sanitizePausedRecord(value);
        if (clean) pausedScheduleIds[key] = clean;
      }
    }
    const dryRunPreviewedIds: Record<string, true> = {};
    if (parsed.dryRunPreviewedIds && typeof parsed.dryRunPreviewedIds === 'object' && !Array.isArray(parsed.dryRunPreviewedIds)) {
      for (const [key, value] of Object.entries(parsed.dryRunPreviewedIds as Record<string, unknown>)) {
        if (!isSafeObjectKey(key)) continue;
        if (value === true) dryRunPreviewedIds[key] = true;
      }
    }
    const capOverridesUsd: Record<string, number> = {};
    if (parsed.capOverridesUsd && typeof parsed.capOverridesUsd === 'object' && !Array.isArray(parsed.capOverridesUsd)) {
      for (const [key, value] of Object.entries(parsed.capOverridesUsd as Record<string, unknown>)) {
        if (!isSafeObjectKey(key)) continue;
        if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= MAX_CAP_OVERRIDE_USD) {
          capOverridesUsd[key] = value;
        }
      }
    }
    const seenIncidentKeys: string[] = [];
    if (Array.isArray(parsed.seenIncidentKeys)) {
      const seenSet = new Set<string>();
      for (const entry of parsed.seenIncidentKeys) {
        if (typeof entry !== 'string') continue;
        const cleanKey = scrubIncidentText(entry).trim().slice(0, 200);
        if (!cleanKey || seenSet.has(cleanKey)) continue;
        seenSet.add(cleanKey);
        seenIncidentKeys.push(cleanKey);
        if (seenIncidentKeys.length >= MAX_SEEN_INCIDENT_KEYS) break;
      }
    }
    return {
      data: { dryRun, incidents, pausedScheduleIds, dryRunPreviewedIds, capOverridesUsd },
      seenIncidentKeys,
      state: 'ok',
    };
  } catch {
    warn(`${filePath} is damaged; starting with dryRun=true defaults`);
    return { data: defaultState(), seenIncidentKeys: [], state: 'damaged' };
  }
}

function cloneState(s: PersistedRuntimeBreakerState): PersistedRuntimeBreakerState {
  const pausedScheduleIds: Record<string, PausedScheduleBreakerRecord> = {};
  for (const [k, v] of Object.entries(s.pausedScheduleIds)) pausedScheduleIds[k] = { ...v };
  return {
    dryRun: s.dryRun,
    incidents: s.incidents.map((item) => ({
      ...item,
      timeline: item.timeline.map((step) => ({ ...step })),
    })),
    pausedScheduleIds,
    dryRunPreviewedIds: { ...s.dryRunPreviewedIds },
    capOverridesUsd: { ...s.capOverridesUsd },
  };
}

export function createRuntimeBreakersStore(options: {
  filePath: string;
  guardedEvents?: GuardedEventsStore;
  now?: () => number;
  warn?: (message: string) => void;
}): RuntimeBreakersStore {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(`[runtime-breakers] ${message}`));
  const loaded = readState(options.filePath, warn);
  let data = loaded.data;
  let seenIncidentKeys = loaded.seenIncidentKeys;
  let state: LoadState = loaded.state;
  let modeSeq = 0;
  let chain: Promise<unknown> = Promise.resolve();

  const refresh = (): void => {
    if (state === 'ok') return;
    const again = readState(options.filePath, warn);
    if (again.state === 'unreadable') {
      throw new Error(`runtime breakers file ${options.filePath} cannot be read; not saving over it`);
    }
    data = again.data;
    seenIncidentKeys = again.seenIncidentKeys;
    state = again.state;
  };

  const save = async (next: PersistedRuntimeBreakerState, nextSeenKeys: string[] = seenIncidentKeys): Promise<void> => {
    if (state === 'damaged') {
      const copy = await quarantineCorruptJsonFile(options.filePath);
      state = 'ok';
      warn(`${options.filePath} was damaged; moved it to ${copy} before saving`);
    }
    mkdirSync(dirname(options.filePath), { recursive: true });
    await atomicWriteFile(
      options.filePath,
      JSON.stringify({ version: 1, ...next, seenIncidentKeys: nextSeenKeys }),
      { mode: 0o600 },
    );
    data = next;
    seenIncidentKeys = nextSeenKeys;
  };

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(work, work);
    chain = run.catch(() => undefined);
    return run;
  };

  return {
    getState: () => cloneState(data),

    setDryRun: (enabled, opts) => serial(async () => {
      refresh();
      if (data.dryRun === enabled) {
        return { state: cloneState(data), event: null, duplicate: true };
      }
      const next: PersistedRuntimeBreakerState = { ...data, dryRun: enabled };
      await save(next);

      let event: GuardedEvent | null = null;
      let duplicate = false;
      if (options.guardedEvents) {
        modeSeq += 1;
        const nowMs = now();
        const appended = await options.guardedEvents.append({
          idempotencyKey: opts?.idempotencyKey ?? `breaker-mode:${enabled ? 'dry-run' : 'live'}:${nowMs}:${modeSeq}`,
          source: 'breaker',
          actor: 'operator',
          state: 'committed',
          summary: enabled
            ? 'Runtime circuit breakers switched to dryRun=true (rollback safe)'
            : 'Runtime circuit breakers switched to Live enforcement (dryRun=false)',
          details: { dryRun: enabled },
          nowMs,
        });
        event = appended.event;
        duplicate = appended.duplicate;
      }
      return { state: cloneState(data), event, duplicate };
    }),

    recordIncident: ({ incident: rawIncident, idempotencyKey }) => serial(async () => {
      refresh();
      const clean = sanitizeIncident(rawIncident);
      if (!clean) {
        throw new Error('Invalid breaker incident payload');
      }
      const nowMs = now();
      const reasonTag = clean.reason ?? (clean.softWarning ? 'soft-warn' : 'check');
      const rawKey = idempotencyKey
        ?? `breaker-incident:${clean.targetId}:${reasonTag}:${clean.dryRun ? 'dry' : 'live'}:${Math.floor(nowMs / 60_000)}`;
      const effectiveKey = scrubIncidentText(rawKey).trim().slice(0, 200);

      // Deduplicate against store-owned `seenIncidentKeys` (not `guardedEvents`),
      // so an eager `/api/audit-events` write with the same key cannot suppress
      // persisting the incident or parking `pausedScheduleIds[targetId]`.
      if (seenIncidentKeys.includes(effectiveKey)) {
        const existingEvent = options.guardedEvents?.findByIdOrKey(effectiveKey) ?? null;
        const existing = data.incidents.find(
          (item) => (
            item.id === clean.id
            || (Boolean(existingEvent?.auditRef) && item.auditRef === existingEvent?.auditRef && item.targetId === clean.targetId)
          ),
        );
        return {
          incident: existing ? { ...existing, timeline: existing.timeline.map((s) => ({ ...s })) } : null,
          duplicate: true,
          state: cloneState(data),
          event: existingEvent,
        };
      }

      let event: GuardedEvent | null = null;
      if (options.guardedEvents) {
        const appended = await options.guardedEvents.append({
          idempotencyKey: effectiveKey,
          source: 'breaker',
          actor: 'breaker',
          state: clean.enforcedPause ? 'held' : 'committed',
          summary: scrubIncidentText(
            clean.reason !== null
              ? `${clean.enforcedPause ? 'Auto-paused' : 'Dry-run trip'} ${clean.targetName}: ${breakerReasonLabel(clean.reason)}`
              : `Evaluated ${clean.targetName}: ${clean.softWarning ? 'soft warning' : 'healthy'}`,
          ),
          details: {
            targetId: clean.targetId,
            reason: clean.reason,
            dryRun: clean.dryRun,
            spendUsd: Number(clean.spendUsd.toFixed(2)),
            identicalErrorCount: clean.identicalErrorCount,
            cpuPercent: clean.cpuPercent !== null ? Math.round(clean.cpuPercent) : null,
          },
          nowMs,
          ...(clean.auditRef ? { auditRef: clean.auditRef } : {}),
        });
        event = appended.event;
      }

      const resolvedAuditRef = event?.auditRef || clean.auditRef;
      const stored: BreakerIncident = {
        ...clean,
        auditRef: resolvedAuditRef,
      };
      const nextIncidents = [stored, ...data.incidents.filter((item) => item.id !== stored.id)]
        .slice(0, MAX_BREAKER_INCIDENTS);
      const nextPaused = { ...data.pausedScheduleIds };
      if (stored.enforcedPause && stored.reason !== null) {
        nextPaused[stored.targetId] = {
          reason: stored.reason,
          label: breakerReasonLabel(stored.reason),
          auditRef: resolvedAuditRef,
          trippedAtIso: stored.trippedAtIso,
        };
      }
      const nextSeenKeys = [effectiveKey, ...seenIncidentKeys.filter((k) => k !== effectiveKey)]
        .slice(0, MAX_SEEN_INCIDENT_KEYS);
      await save({ ...data, incidents: nextIncidents, pausedScheduleIds: nextPaused }, nextSeenKeys);
      return {
        incident: { ...stored, timeline: stored.timeline.map((s) => ({ ...s })) },
        duplicate: false,
        state: cloneState(data),
        event,
      };
    }),

    previewIncident: (incidentId, opts) => serial(async () => {
      refresh();
      const incident = data.incidents.find((item) => item.id === incidentId);
      if (!incident || !isSafeObjectKey(incidentId)) {
        return { ok: false, reason: 'not_found' } as const;
      }
      const safeBump = typeof opts?.capBumpUsd === 'number' && Number.isFinite(opts.capBumpUsd) && opts.capBumpUsd > 0
        ? Math.min(opts.capBumpUsd, MAX_CAP_OVERRIDE_USD)
        : 0;
      const nextPreviewed: Record<string, true> = { ...data.dryRunPreviewedIds, [incidentId]: true };
      await save({ ...data, dryRunPreviewedIds: nextPreviewed });

      let event: GuardedEvent | null = null;
      let duplicate = false;
      if (options.guardedEvents) {
        const label = scrubIncidentText(opts?.label ?? incident.targetName);
        const appended = await options.guardedEvents.append({
          idempotencyKey: opts?.idempotencyKey ?? `breaker-preview:${incidentId}:${safeBump}`,
          source: 'breaker',
          actor: 'operator',
          state: 'committed',
          summary: `Dry-run resume preview generated for ${label}${safeBump > 0 ? ` (+${formatUsd(safeBump)} cap)` : ''}`,
          details: { incidentId, targetId: incident.targetId, capBumpUsd: safeBump },
          nowMs: now(),
        });
        event = appended.event;
        duplicate = appended.duplicate;
      }
      return { ok: true, state: cloneState(data), event, duplicate } as const;
    }),

    resumeTarget: (targetId, opts) => serial(async () => {
      refresh();
      if (!isSafeObjectKey(targetId)) {
        return { ok: false, reason: 'preview_required' } as const;
      }
      const pausedRecord = Object.hasOwn(data.pausedScheduleIds, targetId)
        ? data.pausedScheduleIds[targetId]
        : undefined;
      if (pausedRecord) {
        if (opts?.incidentId !== undefined && !isSafeObjectKey(opts.incidentId)) {
          return { ok: false, reason: 'preview_required' } as const;
        }
        // Fail closed even if the original incident rotated out of the 50-item ring buffer.
        const matchingIncident = opts?.incidentId
          ? data.incidents.find((item) => item.id === opts.incidentId && item.targetId === targetId && item.reason !== null)
          : data.incidents.find((item) => item.targetId === targetId && item.reason !== null);
        if (
          !matchingIncident
          || !isSafeObjectKey(matchingIncident.id)
          || !Object.hasOwn(data.dryRunPreviewedIds, matchingIncident.id)
          || !data.dryRunPreviewedIds[matchingIncident.id]
        ) {
          return { ok: false, reason: 'preview_required' } as const;
        }
      }

      const safeBump = typeof opts?.capBumpUsd === 'number' && Number.isFinite(opts.capBumpUsd) && opts.capBumpUsd > 0
        ? Math.min(opts.capBumpUsd, MAX_CAP_OVERRIDE_USD)
        : 0;
      const nextPaused = { ...data.pausedScheduleIds };
      delete nextPaused[targetId];
      const nextCapOverrides = { ...data.capOverridesUsd };
      if (safeBump > 0) {
        const priorOverride = Object.hasOwn(nextCapOverrides, targetId) ? nextCapOverrides[targetId]! : 0;
        nextCapOverrides[targetId] = Math.min(priorOverride + safeBump, MAX_CAP_OVERRIDE_USD);
      }
      await save({ ...data, pausedScheduleIds: nextPaused, capOverridesUsd: nextCapOverrides });

      let event: GuardedEvent | null = null;
      let duplicate = false;
      if (options.guardedEvents) {
        const nowMs = now();
        const label = scrubIncidentText(
          opts?.targetName ?? data.incidents.find((item) => item.targetId === targetId)?.targetName ?? targetId,
        );
        const appended = await options.guardedEvents.append({
          idempotencyKey: opts?.idempotencyKey ?? `breaker-resume:${targetId}:${pausedRecord?.auditRef ?? nowMs}:${safeBump}`,
          source: 'breaker',
          actor: 'operator',
          state: 'committed',
          summary: `Resumed ${label}${safeBump > 0 ? ` with +${formatUsd(safeBump)} cap bump` : ''}`,
          details: {
            targetId,
            capBumpUsd: safeBump,
            effectiveCapOverrideUsd: nextCapOverrides[targetId] ?? null,
            priorAuditRef: pausedRecord?.auditRef ?? null,
          },
          nowMs,
        });
        event = appended.event;
        duplicate = appended.duplicate;
      }
      return { ok: true, state: cloneState(data), event, duplicate } as const;
    }),
  };
}
