import type { RemoteNodeClient } from './node-client.js';
import type { RemoteStateDeltaEvent } from './control-events.js';
import type { ServerRevision } from './ids.js';
import type { Task } from '../core/tasks.js';

export type PushAlertKind = 'blocked' | 'permission-requested' | 'findings' | 'approval-updated';

export interface RedactedPushPayload {
  redactor: 'redactor.v1';
  nodeDisplayName: string;
  taskShortLabel: string;
  alertKind: PushAlertKind;
  alertId: string;
}

export interface PushAlertDeltaPayload {
  type: 'push.alert';
  payload: RedactedPushPayload;
}

export const DEFAULT_PUSH_ALERT_OUTBOX_CAPACITY = 32;

export interface PushAlertOutboxEnqueueResult {
  pending: number;
  droppedAlertId: string | null;
}

export interface PushAlertOutboxFlushResult {
  attempted: number;
  sent: number;
  pending: number;
}

export interface PushAlertOutbox {
  enqueue(payload: RedactedPushPayload): PushAlertOutboxEnqueueResult;
  flush(
    client: RemoteNodeClient | null,
    opts?: { now?: () => Date; env?: Partial<Pick<NodeJS.ProcessEnv, 'KOOKR_PUSH_DISABLED'>> },
  ): PushAlertOutboxFlushResult;
  snapshot(): RedactedPushPayload[];
}

const TASK_LABEL_ALLOWLIST = /[^A-Za-z0-9 .,!?-]+/g;
const MIN_SAFE_LABEL_LENGTH = 4;
const MAX_TASK_LABEL_LENGTH = 64;

// This list is kept here on purpose: modules under src/remote may not load
// code from outside it (load-purity.test.ts), so the shared list in
// src/shared/redact-secrets.ts cannot be imported. push.test.ts checks that
// the shortest token of every vendor prefix the shared list knows is also
// caught here.
const SECRET_PATTERNS: RegExp[] = [
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{16,}\b/g,
  /\bxapp-[A-Za-z0-9-]{16,}\b/g,
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
  /\bAIza[A-Za-z0-9_-]{20,}\b/g,
  /(?:\b|(?<=\bbot))\d{8,10}:[A-Za-z0-9_-]{35}\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bhf_[A-Za-z0-9]{16,}\b/g,
  /\bnpm_[A-Za-z0-9]{16,}\b/g,
  /\bpypi-[A-Za-z0-9_-]{16,}\b/g,
  /\bdckr_pat_[A-Za-z0-9_-]{16,}\b/g,
  /\bya29\.[A-Za-z0-9_-]+\b/g,
  /\b(?:Basic|Bearer)\s+[A-Za-z0-9+/=_-]{16,}\b/gi,
  /\b(?:api[\s_-]?key|token|secret|password|credential|authorization|auth)\b\s*(?:[:=]|\s+)\s*["']?[A-Za-z0-9+/=_-]{16,}\b/gi,
];

export function isPushDisabled(env: Partial<Pick<NodeJS.ProcessEnv, 'KOOKR_PUSH_DISABLED'>> = process.env): boolean {
  return env.KOOKR_PUSH_DISABLED === 'true';
}

export function taskLabelFallback(taskId: string): string {
  return `Task ${taskId.slice(0, 8)}`;
}

export function redactTaskShortLabel(input: string | undefined, taskId: string): string {
  const raw = input ?? '';
  if (SECRET_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(raw);
  })) {
    return taskLabelFallback(taskId);
  }

  const filtered = raw
    .replace(TASK_LABEL_ALLOWLIST, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TASK_LABEL_LENGTH)
    .trim();

  return filtered.length >= MIN_SAFE_LABEL_LENGTH ? filtered : taskLabelFallback(taskId);
}

export function makeRedactedPushPayload(opts: {
  nodeDisplayName?: string;
  taskId: string;
  taskLabel?: string;
  alertKind: PushAlertKind;
  alertId: string;
}): RedactedPushPayload {
  return {
    redactor: 'redactor.v1',
    nodeDisplayName: opts.nodeDisplayName?.trim() || 'Kookr',
    taskShortLabel: redactTaskShortLabel(opts.taskLabel, opts.taskId),
    alertKind: opts.alertKind,
    alertId: opts.alertId,
  };
}

export function makePermissionBlockedPushPayload(opts: {
  nodeDisplayName?: string;
  task: Task;
  alertId: string;
}): RedactedPushPayload {
  return makeRedactedPushPayload({
    nodeDisplayName: opts.nodeDisplayName,
    taskId: opts.task.id,
    taskLabel: opts.task.name ?? opts.task.prompt,
    alertKind: 'permission-requested',
    alertId: opts.alertId,
  });
}

export function publishPushAlertDelta(
  client: RemoteNodeClient | null,
  payload: RedactedPushPayload,
  opts: { now?: () => Date; env?: Partial<Pick<NodeJS.ProcessEnv, 'KOOKR_PUSH_DISABLED'>> } = {},
): boolean {
  if (!client || isPushDisabled(opts.env)) return false;
  const status = client.status;
  if (!status.relayConnected) return false;

  const event: RemoteStateDeltaEvent<PushAlertDeltaPayload> = {
    nodeId: status.nodeId,
    nodeEpoch: status.nodeEpoch,
    serverRevision: Date.now() as ServerRevision,
    ts: (opts.now ?? (() => new Date()))().toISOString(),
    kind: 'state.delta',
    payload: {
      type: 'push.alert',
      payload,
    },
  };
  return client.publish(event);
}

export function createPushAlertOutbox(opts: { capacity?: number } = {}): PushAlertOutbox {
  const capacity = Math.max(1, Math.trunc(opts.capacity ?? DEFAULT_PUSH_ALERT_OUTBOX_CAPACITY));
  const pending = new Map<string, RedactedPushPayload>();

  return {
    enqueue(payload) {
      if (pending.has(payload.alertId)) {
        // Updating an existing key preserves Map insertion order, so retries
        // keep the original FIFO replay position while refreshing the payload.
        pending.set(payload.alertId, payload);
        return { pending: pending.size, droppedAlertId: null };
      }

      let droppedAlertId: string | null = null;
      if (pending.size >= capacity) {
        const oldest = pending.keys().next().value as string | undefined;
        if (oldest !== undefined) {
          pending.delete(oldest);
          droppedAlertId = oldest;
        }
      }
      pending.set(payload.alertId, payload);
      return { pending: pending.size, droppedAlertId };
    },
    flush(client, flushOpts = {}) {
      let attempted = 0;
      let sent = 0;
      for (const payload of Array.from(pending.values())) {
        attempted += 1;
        // Stop at the first failed replay so later alerts do not jump ahead
        // of an older one still waiting for a usable relay connection.
        if (!publishPushAlertDelta(client, payload, flushOpts)) break;
        pending.delete(payload.alertId);
        sent += 1;
      }
      return { attempted, sent, pending: pending.size };
    },
    snapshot() {
      return Array.from(pending.values());
    },
  };
}

export function isPushAlertDeltaPayload(value: unknown): value is PushAlertDeltaPayload {
  const msg = value as Partial<PushAlertDeltaPayload>;
  return typeof value === 'object'
    && value !== null
    && msg.type === 'push.alert'
    && isRedactedPushPayload(msg.payload);
}

export function isRedactedPushPayload(value: unknown): value is RedactedPushPayload {
  const msg = value as Partial<RedactedPushPayload>;
  const keys = typeof value === 'object' && value !== null ? Object.keys(value).sort() : [];
  return typeof value === 'object'
    && value !== null
    && JSON.stringify(keys) === JSON.stringify(['alertId', 'alertKind', 'nodeDisplayName', 'redactor', 'taskShortLabel'])
    && msg.redactor === 'redactor.v1'
    && typeof msg.nodeDisplayName === 'string'
    && typeof msg.taskShortLabel === 'string'
    && (msg.alertKind === 'blocked' || msg.alertKind === 'permission-requested' || msg.alertKind === 'findings' || msg.alertKind === 'approval-updated')
    && typeof msg.alertId === 'string';
}
