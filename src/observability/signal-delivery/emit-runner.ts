/**
 * Stateful glue between the pure emitters and the operator-signal outbox
 * (issue #1716). Monitors (or the `kookr-signal-emit` CLI) call these to turn a
 * status reading / registry check into spooled signal files, with the small bit
 * of persisted state each emitter needs (last-known status, last-emitted map)
 * kept as dotfiles alongside the outbox.
 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import {
  atomicWriteFile,
  quarantineCorruptJsonFile,
  readJsonFile,
} from '../../core/persistence-utils.js';
import { withCrossProcessLock } from '../../server/cross-process-lock.js';
import { detectTransition, type MonitorStatus } from './emit-transition.js';
import {
  checkLiveness,
  type LivenessRegistryEntry,
  type LivenessState,
} from './liveness.js';
import { writeOperatorSignal } from './operator-signal.js';

export const TRANSITION_STATE_FILE = '.transition-state.json';
export const LIVENESS_STATE_FILE = '.liveness-state.json';
const TRANSITION_STATE_LOCK = '.transition-state.lock';
const LIVENESS_STATE_LOCK = '.liveness-state.lock';
const LOCK_TIMEOUT_MS = 5_000;
const LOCK_RETRY_MS = 15;

/** map: monitor source → last known status. */
type TransitionState = Record<string, MonitorStatus>;

async function withStateLock<T>(lockPath: string, action: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  while (true) {
    const result = await withCrossProcessLock(lockPath, action);
    if (result.kind === 'acquired') return result.value;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for signal state lock ${lockPath}`
        + (result.holderPid !== undefined ? ` (held by pid ${result.holderPid})` : ''),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
  }
}

async function readStateObject<T extends object>(path: string, fallback: T): Promise<T> {
  const parsed = await readJsonFile<unknown>(path, fallback, {
    quarantineCorrupt: true,
    warningPrefix: 'signal-emit',
  });
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as T;
  }
  const quarantinedPath = await quarantineCorruptJsonFile(path);
  console.warn(
    `[signal-emit] Unexpected JSON shape in ${path}; quarantined at ${quarantinedPath}; using fallback`,
  );
  return fallback;
}

export interface RunTransitionEmitInput {
  dir: string;
  source: string;
  curr: MonitorStatus;
  detail?: string;
  now?: () => Date;
}

export interface RunTransitionEmitResult {
  emitted: boolean;
  fileName?: string;
  prev: MonitorStatus;
  next: MonitorStatus;
}

/**
 * Record the current status for `source`, and when it crosses the ok/alert
 * boundary versus the persisted last-known status, spool the transition signal.
 */
export async function runTransitionEmit(input: RunTransitionEmitInput): Promise<RunTransitionEmitResult> {
  const { dir, source, curr, detail } = input;
  await mkdir(dir, { recursive: true });
  const statePath = join(dir, TRANSITION_STATE_FILE);
  const lockPath = join(dir, TRANSITION_STATE_LOCK);

  const { signal, prev, nextPrev } = await withStateLock(lockPath, async () => {
    const state = await readStateObject<TransitionState>(statePath, {});
    const prevStatus = state[source] ?? 'unknown';
    const result = detectTransition({ source, prev: prevStatus, curr, ...(detail !== undefined ? { detail } : {}) });
    state[source] = result.nextPrev;
    await atomicWriteFile(statePath, JSON.stringify(state, null, 2));
    return { signal: result.signal, prev: prevStatus, nextPrev: result.nextPrev };
  });

  if (!signal) return { emitted: false, prev, next: nextPrev };

  const { fileName } = await writeOperatorSignal(
    dir,
    {
      key: signal.key,
      kind: signal.kind,
      source: signal.source,
      title: signal.title,
      ...(signal.detail !== undefined ? { detail: signal.detail } : {}),
    },
    input.now,
  );
  return { emitted: true, fileName, prev, next: nextPrev };
}

export interface RunLivenessEmitInput {
  dir: string;
  registry: readonly LivenessRegistryEntry[];
  ageMsOf: (entry: LivenessRegistryEntry) => number | null;
  now: () => Date;
  reEmitIntervalMs?: number;
}

export interface RunLivenessEmitResult {
  emitted: number;
  fileNames: string[];
}

/**
 * Check the liveness registry and spool one signal per newly-stale (or
 * recovered) artifact, persisting the per-artifact emit state.
 */
export async function runLivenessEmit(input: RunLivenessEmitInput): Promise<RunLivenessEmitResult> {
  const { dir, registry, ageMsOf } = input;
  await mkdir(dir, { recursive: true });
  const statePath = join(dir, LIVENESS_STATE_FILE);
  const lockPath = join(dir, LIVENESS_STATE_LOCK);
  const nowMs = input.now().getTime();

  const signals = await withStateLock(lockPath, async () => {
    const prevState = await readStateObject<LivenessState>(statePath, {});
    const result = checkLiveness({
      registry,
      ageMsOf,
      now: nowMs,
      prevState,
      ...(input.reEmitIntervalMs !== undefined ? { reEmitIntervalMs: input.reEmitIntervalMs } : {}),
    });
    await atomicWriteFile(statePath, JSON.stringify(result.nextState, null, 2));
    return result.signals;
  });

  const fileNames: string[] = [];
  for (const signal of signals) {
    const { fileName } = await writeOperatorSignal(
      dir,
      {
        key: signal.key,
        kind: signal.kind,
        source: signal.source,
        title: signal.title,
        ...(signal.detail !== undefined ? { detail: signal.detail } : {}),
      },
      input.now,
    );
    fileNames.push(fileName);
  }
  return { emitted: fileNames.length, fileNames };
}
