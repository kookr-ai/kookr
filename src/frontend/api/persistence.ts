/**
 * Typed frontend client wrappers for Wave 2/3 local-first server persistence
 * (canonical GuardedEvent audit log, detector quarantine overrides, runtime
 * circuit breakers, atomic schedule pause-all) and safe dashboard-only PR close.
 */

import type { QuarantineEntry, QuarantineTtlDays } from '../../shared/contracts/detector-quarantine.js';
import type { GuardedEvent, GuardedEventSource, GuardedEventState } from '../../shared/contracts/guarded-event.js';
import type { BreakerIncident, PersistedRuntimeBreakerState } from '../../shared/contracts/runtime-breakers.js';
import { fetchResult, getJson, type ApiResult } from './client.js';

export interface CreateAuditEventPayload {
  idempotencyKey: string;
  source: GuardedEventSource;
  actor?: string;
  state?: GuardedEventState;
  summary: string;
  commitAt?: string;
  reversibleUntil?: string;
  details?: Readonly<Record<string, string | number | boolean | null>>;
  eventId?: string;
  auditRef?: string;
  createdAt?: string;
}

export interface PatchAuditEventPayload {
  state?: GuardedEventState;
  summary?: string;
  commitAt?: string;
  reversibleUntil?: string;
}

export interface AuditEventResponse {
  event: GuardedEvent;
  duplicate?: boolean;
}

export function listAuditEvents(filter?: {
  source?: GuardedEventSource | 'all';
  audit?: string | null;
}): Promise<{ events: GuardedEvent[] }> {
  const params = new URLSearchParams();
  if (filter?.source && filter.source !== 'all') {
    params.set('source', filter.source);
  }
  if (filter?.audit?.trim()) {
    params.set('audit', filter.audit.trim());
  }
  const qs = params.toString();
  return getJson<{ events: GuardedEvent[] }>(`/api/audit-events${qs ? `?${qs}` : ''}`, {
    cache: 'no-store',
  });
}

export function createAuditEvent(
  payload: CreateAuditEventPayload,
): Promise<ApiResult<AuditEventResponse | null>> {
  return fetchResult<AuditEventResponse>('/api/audit-events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function patchAuditEvent(
  idOrKey: string,
  patch: PatchAuditEventPayload,
): Promise<ApiResult<{ event: GuardedEvent } | null>> {
  return fetchResult<{ event: GuardedEvent }>(`/api/audit-events/${encodeURIComponent(idOrKey)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

export interface QuarantineSeedBody {
  fireRate?: number;
  fires?: number;
  checks?: number;
  shadowedAtIso?: string;
}

export interface QuarantineMutationResponse {
  entry: QuarantineEntry;
  event: GuardedEvent | null;
  duplicate: boolean;
}

export function getDetectorQuarantine(): Promise<{ entries: Record<string, QuarantineEntry> }> {
  return getJson<{ entries: Record<string, QuarantineEntry> }>('/api/detector-quarantine', {
    cache: 'no-store',
  });
}

export function patchDetectorQuarantineTtl(
  detectorType: string,
  body: { ttlDays: QuarantineTtlDays } & QuarantineSeedBody,
): Promise<ApiResult<QuarantineMutationResponse | null>> {
  return fetchResult<QuarantineMutationResponse>(
    `/api/detector-quarantine/${encodeURIComponent(detectorType)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

export function restoreDetectorQuarantine(
  detectorType: string,
  body?: QuarantineSeedBody,
): Promise<ApiResult<QuarantineMutationResponse | null>> {
  return fetchResult<QuarantineMutationResponse>(
    `/api/detector-quarantine/${encodeURIComponent(detectorType)}/restore`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    },
  );
}

export interface RuntimeBreakerMutationResponse extends PersistedRuntimeBreakerState {
  event: GuardedEvent | null;
  duplicate: boolean;
}

export interface RuntimeBreakerIncidentResponse extends RuntimeBreakerMutationResponse {
  incident: BreakerIncident | null;
}

export function getRuntimeBreakers(): Promise<PersistedRuntimeBreakerState> {
  return getJson<PersistedRuntimeBreakerState>('/api/runtime-breakers', {
    cache: 'no-store',
  });
}

export function setRuntimeBreakerMode(
  dryRun: boolean,
  idempotencyKey?: string,
): Promise<ApiResult<RuntimeBreakerMutationResponse | null>> {
  return fetchResult<RuntimeBreakerMutationResponse>('/api/runtime-breakers/mode', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dryRun, ...(idempotencyKey ? { idempotencyKey } : {}) }),
  });
}

export function recordRuntimeBreakerIncident(
  incident: BreakerIncident,
  idempotencyKey?: string,
): Promise<ApiResult<RuntimeBreakerIncidentResponse | null>> {
  return fetchResult<RuntimeBreakerIncidentResponse>('/api/runtime-breakers/incidents', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...incident, ...(idempotencyKey ? { idempotencyKey } : {}) }),
  });
}

export function previewRuntimeBreakerIncident(
  incidentId: string,
  body?: { capBumpUsd?: number; label?: string; idempotencyKey?: string },
): Promise<ApiResult<RuntimeBreakerMutationResponse | null>> {
  return fetchResult<RuntimeBreakerMutationResponse>(
    `/api/runtime-breakers/incidents/${encodeURIComponent(incidentId)}/preview`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    },
  );
}

export function resumeRuntimeBreakerTarget(
  targetId: string,
  body?: { capBumpUsd?: number; targetName?: string; incidentId?: string; idempotencyKey?: string },
): Promise<ApiResult<RuntimeBreakerMutationResponse | null>> {
  return fetchResult<RuntimeBreakerMutationResponse>(
    `/api/runtime-breakers/targets/${encodeURIComponent(targetId)}/resume`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    },
  );
}

export interface PauseAllSchedulesResponse {
  ok: boolean;
  dryRun: boolean;
  wouldPauseIds: string[];
  pausedIds: string[];
  failedIds: string[];
  auditRef: string | null;
  event: GuardedEvent | null;
  error?: string;
}

export function pauseAllSchedules(options?: {
  dryRun?: boolean;
  idempotencyKey?: string;
}): Promise<ApiResult<PauseAllSchedulesResponse | null>> {
  return fetchResult<PauseAllSchedulesResponse>('/api/schedules/pause-all', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      dryRun: options?.dryRun ?? true,
      ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    }),
  });
}

export interface CloseGitHubPrRequest {
  owner: string;
  repo: string;
  number: number;
  idempotencyKey: string;
  reason?: string;
}

export interface CloseGitHubPrResponse {
  ok: boolean;
  event?: GuardedEvent;
  duplicate?: boolean;
  error?: string;
}

export function closeGitHubPr(
  request: CloseGitHubPrRequest,
): Promise<ApiResult<CloseGitHubPrResponse | null>> {
  return fetchResult<CloseGitHubPrResponse>('/api/github/pr/close', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  });
}
