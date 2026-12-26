/**
 * Config epoch + reload-drift surface (RFC "Surfacing reload drift").
 *
 * A **config epoch** is a monotonically increasing counter bumped on ANY Kookr
 * plugin/settings change (own-session install / add-marketplace / enable-disable
 * / update). Each Kookr-managed Claude session is stamped at its first spawn with
 * the epoch it started under ({@link stampSessionConfigEpoch}); the dashboard then
 * surfaces the sessions that started before the latest change, with a restart
 * action ({@link computeConfigDrift}).
 *
 * The store lives beside the other plugin-manager seams but is deliberately
 * separate from the mutation/loadout modules (RFC F2: a parsing or resolution bug
 * must not share a module with durable state). The drift computation is a PURE
 * function over a minimal session view, so it is testable without a TaskStore.
 */
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { atomicWriteFile, quarantineCorruptJsonFile } from '../../core/persistence-utils.js';
import type { ConfigDriftSurface, DriftedSession } from '../../shared/contracts/plugins.js';
import { EXTERNAL_TUI_COVERAGE_NOTE } from '../../shared/contracts/plugins.js';
import type { Task } from '../../core/task-read-model.js';
import type { TaskStore } from '../../core/tasks.js';

export const CONFIG_EPOCH_FILENAME = 'plugin-config-epoch.json';
export const CONFIG_EPOCH_VERSION = 1;

/** On-disk shape of the epoch counter. */
export interface ConfigEpochData {
  version: number;
  epoch: number;
  /** ISO-8601 time of the most recent bump, or null before the first bump. */
  bumpedAt: string | null;
}

type ConfigEpochReadState =
  | { status: 'missing' | 'ok'; data: ConfigEpochData }
  | { status: 'malformed' | 'unreadable'; data: ConfigEpochData; error: unknown };

const pathLocks = new Map<string, Promise<void>>();

function withPathLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(filePath);
  const prev = pathLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => undefined, () => undefined);
  pathLocks.set(key, tail);
  void tail.finally(() => {
    if (pathLocks.get(key) === tail) {
      pathLocks.delete(key);
    }
  });
  return next;
}

function isEnoentError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function emptyEpochData(): ConfigEpochData {
  return { version: CONFIG_EPOCH_VERSION, epoch: 0, bumpedAt: null };
}

/** A valid epoch is a finite, non-negative integer; anything else reads as 0. */
function coerceEpoch(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

/**
 * Single Kookr-owned persistence for the plugin/settings config epoch: one
 * versioned JSON file under the Kookr data dir. Reads are malformed-tolerant: a
 * missing file resolves to epoch 0 silently, and an unreadable or corrupt file
 * warns and resolves to epoch 0 without touching disk (a drift read must not
 * be blockable by a corrupt counter file). Writes treat only `ENOENT` as
 * missing, rethrow non-`ENOENT` read errors without writing, quarantine
 * malformed JSON once before writing, and serialize concurrent `bump()` calls
 * per file path.
 */
export class ConfigEpochStore {
  private readonly path: string;

  constructor(dataDir: string, filename: string = CONFIG_EPOCH_FILENAME) {
    this.path = join(dataDir, filename);
  }

  get filePath(): string {
    return this.path;
  }

  private async readState(): Promise<ConfigEpochReadState> {
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (err) {
      if (isEnoentError(err)) return { status: 'missing', data: emptyEpochData() };
      return { status: 'unreadable', data: emptyEpochData(), error: err };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return { status: 'malformed', data: emptyEpochData(), error: err };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        status: 'malformed',
        data: emptyEpochData(),
        error: new Error(`Expected JSON object in ${this.path}`),
      };
    }
    const record = parsed as Partial<ConfigEpochData>;
    return {
      status: 'ok',
      data: {
        version: CONFIG_EPOCH_VERSION,
        epoch: coerceEpoch(record.epoch),
        bumpedAt: typeof record.bumpedAt === 'string' ? record.bumpedAt : null,
      },
    };
  }

  /** Read the counter (missing → 0; unreadable/malformed → warn and 0 without mutating disk). */
  async read(): Promise<ConfigEpochData> {
    const state = await this.readState();
    if (state.status === 'unreadable') {
      console.warn(`[config-epoch] failed to read ${this.path}; returning epoch 0`, state.error);
    } else if (state.status === 'malformed') {
      console.warn(`[config-epoch] corrupt JSON in ${this.path}; returning epoch 0`, state.error);
    }
    return state.data;
  }

  /** The current epoch (what a new session is stamped with). */
  async current(): Promise<number> {
    return (await this.read()).epoch;
  }

  /**
   * Increment the epoch and persist it atomically. Returns the NEW epoch.
   * Callers bump AFTER a successful mutation so a failed/rolled-back change does
   * not advance the counter (which would make unaffected sessions look stale).
   * Serialized per file path across instances; non-`ENOENT` read errors throw
   * without writing, and malformed JSON is quarantined before writing.
   */
  async bump(now: () => Date = () => new Date()): Promise<number> {
    return withPathLock(this.path, async () => {
      const state = await this.readState();
      if (state.status === 'unreadable') throw state.error;
      if (state.status === 'malformed') {
        const quarantinedPath = await quarantineCorruptJsonFile(this.path);
        console.warn(
          `[config-epoch] corrupt JSON in ${this.path}; quarantined at ${quarantinedPath} before writing`,
          state.error,
        );
      }
      const next: ConfigEpochData = {
        version: CONFIG_EPOCH_VERSION,
        epoch: state.data.epoch + 1,
        bumpedAt: now().toISOString(),
      };
      await atomicWriteFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
      return next.epoch;
    });
  }
}

/** The minimal per-session view {@link computeConfigDrift} needs (decoupled from Task). */
export interface SessionEpochView {
  taskId: string;
  /** Only `claude-code` sessions read plugin/settings config; others are ignored. */
  agentType: string;
  /** A terminal session needs no restart. */
  isTerminal: boolean;
  /** The epoch stamped at first spawn; `undefined` for legacy/unstamped sessions. */
  configEpochAtStart: number | undefined;
  /** ISO-8601 start time, for newest-first ordering. */
  startedAt: string;
  title?: string;
}

/**
 * Compute the reload-drift surface (PURE). A session is "stale" — started before
 * the latest config change — when it is a non-terminal **Kookr-managed Claude**
 * session (`agentType === 'claude-code'`) whose stamped start epoch is strictly
 * behind `currentEpoch`. Sessions with an UNKNOWN start epoch are excluded (we
 * cannot assert they are behind, so we never nag about them). The external-TUI
 * note is always present: Kookr states its blind spot rather than implying it
 * covers the operator's sessions in other terminals.
 */
export function computeConfigDrift(
  currentEpoch: number,
  sessions: readonly SessionEpochView[],
): ConfigDriftSurface {
  const stale: DriftedSession[] = [];
  for (const s of sessions) {
    if (s.agentType !== 'claude-code') continue;
    if (s.isTerminal) continue;
    if (typeof s.configEpochAtStart !== 'number') continue;
    if (s.configEpochAtStart >= currentEpoch) continue;
    stale.push({
      taskId: s.taskId,
      startedEpoch: s.configEpochAtStart,
      startedAt: s.startedAt,
      ...(s.title ? { title: s.title } : {}),
    });
  }
  stale.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return {
    currentEpoch,
    staleSessions: stale,
    staleCount: stale.length,
    externalCoverageNote: EXTERNAL_TUI_COVERAGE_NOTE,
  };
}

/** Deps for {@link stampSessionConfigEpoch}: the epoch source + the task-store setter. */
export interface StampConfigEpochDeps {
  configEpochStore?: ConfigEpochStore;
  taskStore: Pick<TaskStore, 'setConfigEpochAtStart'>;
}

/**
 * Stamp a Kookr-managed Claude session with the config epoch it started under,
 * at its FIRST spawn only. Mirrors the loadout stamping guard: a no-op when the
 * feature is unwired (no store), the agent is not claude-code, or the task was
 * already stamped (so resume/relaunch keep the ORIGINAL start epoch — a resumed
 * session did not start fresh under the current config). Never throws; a stamp
 * failure is logged and the spawn proceeds.
 */
export async function stampSessionConfigEpoch(
  deps: StampConfigEpochDeps,
  task: Pick<Task, 'id' | 'agentType' | 'configEpochAtStart'>,
): Promise<void> {
  if (!deps.configEpochStore) return;
  if (task.agentType !== 'claude-code') return;
  if (typeof task.configEpochAtStart === 'number') return;
  try {
    const epoch = await deps.configEpochStore.current();
    deps.taskStore.setConfigEpochAtStart(task.id, epoch);
  } catch (err) {
    console.warn(
      `[config-epoch] failed to stamp task ${task.id}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
