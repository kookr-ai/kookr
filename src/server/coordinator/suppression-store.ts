import {
  appendFileSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { isAgentType, type AgentType } from '../../shared/contracts/agent-types.js';
import type { CoordinatorDetectorId } from '../../shared/contracts/coordinator.js';

export interface CoordinatorSuppressionEntry {
  key: string;
  detectorId: CoordinatorDetectorId;
  agentType: AgentType;
  taskId?: string;
  suppressedUntil: string;
  dismissalCount: number;
  lastDismissedAt: string;
}

interface CoordinatorSuppressionFile {
  version: 'coordinator-suppressions.v1';
  suppressions: CoordinatorSuppressionEntry[];
}

export interface CoordinatorSuppressionReader {
  isSuppressed(detectorId: CoordinatorDetectorId, agentType: AgentType, now?: Date, taskId?: string): boolean;
  /**
   * Optional: a reader that loads (and prunes) the store once and answers every
   * lookup from that load. Meant to live for one detector pass only, so a write
   * made between passes is always seen by the next one. Readers without it are
   * used as-is.
   */
  readerFor?(now: Date): CoordinatorSuppressionReader;
}

export interface CoordinatorSuppressionRegistry extends CoordinatorSuppressionReader {
  suppress(detectorId: CoordinatorDetectorId, agentType: AgentType, now?: Date): CoordinatorSuppressionEntry;
  acknowledgeTask(detectorId: CoordinatorDetectorId, agentType: AgentType, taskId: string, now?: Date): CoordinatorSuppressionEntry;
}

export class CoordinatorSuppressionStore implements CoordinatorSuppressionRegistry {
  private readonly filePath: string;
  private readonly feedbackPath: string;

  constructor(kookrDir: string | undefined) {
    const root = kookrDir ?? process.cwd();
    this.filePath = join(root, 'coordinator-suppressions.json');
    this.feedbackPath = join(root, 'coordinator-feedback.jsonl');
  }

  isSuppressed(detectorId: CoordinatorDetectorId, agentType: AgentType, now = new Date(), taskId?: string): boolean {
    assertAgentType(agentType);
    return hasActiveSuppression(this.readAndPrune(now), detectorId, agentType, now, taskId);
  }

  /**
   * One read (and prune) of the file, then answers from memory. The result is
   * not kept on the store: call this again for the next pass.
   */
  readerFor(now: Date): CoordinatorSuppressionReader {
    const state = this.readAndPrune(now);
    return {
      isSuppressed(detectorId, agentType, at = now, taskId) {
        assertAgentType(agentType);
        return hasActiveSuppression(state, detectorId, agentType, at, taskId);
      },
    };
  }

  suppress(detectorId: CoordinatorDetectorId, agentType: AgentType, now = new Date()): CoordinatorSuppressionEntry {
    assertAgentType(agentType);
    const loaded = this.readForWrite();
    const state = loaded.file;
    const key = suppressionKey(detectorId, agentType);
    const active = pruneExpired(state.suppressions, now);
    const existing = active.find((entry) => entry.key === key);
    const dismissalCount = (existing?.dismissalCount ?? 0) + 1;
    const durationMs = dismissalCount >= 3 ? 30 * 24 * 60 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000;
    const next: CoordinatorSuppressionEntry = {
      key,
      detectorId,
      agentType,
      dismissalCount,
      lastDismissedAt: now.toISOString(),
      suppressedUntil: new Date(now.getTime() + durationMs).toISOString(),
    };

    this.write({
      version: state.version,
      suppressions: [
        ...active.filter((entry) => entry.key !== key),
        next,
      ].sort((left, right) => left.key.localeCompare(right.key)),
    });

    if (dismissalCount === 3) {
      appendFileSync(this.feedbackPath, `${JSON.stringify({
        type: 'suppression_widened',
        key,
        detectorId,
        agentType,
        dismissedAt: next.lastDismissedAt,
        suppressedUntil: next.suppressedUntil,
      })}\n`, 'utf8');
    }

    return next;
  }

  acknowledgeTask(detectorId: CoordinatorDetectorId, agentType: AgentType, taskId: string, now = new Date()): CoordinatorSuppressionEntry {
    assertAgentType(agentType);
    const loaded = this.readForWrite();
    const state = loaded.file;
    const key = taskAcknowledgementKey(detectorId, agentType, taskId);
    const active = pruneExpired(state.suppressions, now);
    const next: CoordinatorSuppressionEntry = {
      key,
      detectorId,
      agentType,
      taskId,
      dismissalCount: 1,
      lastDismissedAt: now.toISOString(),
      suppressedUntil: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    };
    this.write({
      version: state.version,
      suppressions: [
        ...active.filter((entry) => entry.key !== key),
        next,
      ].sort((left, right) => left.key.localeCompare(right.key)),
    });
    return next;
  }

  /**
   * Load the store, drop expired entries, and persist the compacted array when
   * anything was removed. Matches {@link isSuppressed} clock semantics so an
   * entry is kept iff `suppressedUntil > now`.
   */
  private readAndPrune(now: Date): CoordinatorSuppressionFile {
    const loaded = this.read();
    const state = loaded.file;
    const suppressions = pruneExpired(state.suppressions, now);
    if (loaded.loadState === 'ok' && suppressions.length !== state.suppressions.length) {
      const next: CoordinatorSuppressionFile = { version: state.version, suppressions };
      this.write(next);
      return next;
    }
    return { version: state.version, suppressions };
  }

  private readForWrite(): SuppressionReadResult {
    const loaded = this.read();
    if (loaded.loadState === 'unreadable') {
      throw new Error(
        `Cannot overwrite unreadable coordinator suppressions file ${this.filePath}: ${loaded.error?.message ?? 'read failed'}`,
        { cause: loaded.error },
      );
    }
    if (loaded.loadState === 'damaged') {
      try {
        const quarantinedPath = quarantineDamagedFileSync(this.filePath);
        console.warn(
          `[coordinator-suppressions] ${this.filePath} was damaged; moved it to ${quarantinedPath} before saving`,
        );
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error(
            `Cannot quarantine damaged coordinator suppressions file ${this.filePath}; refusing to overwrite`,
            { cause: err },
          );
        }
      }
    }
    return loaded;
  }

  private read(): SuppressionReadResult {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          file: { version: 'coordinator-suppressions.v1', suppressions: [] },
          loadState: 'ok',
        };
      }
      const error = err instanceof Error ? err : new Error(String(err));
      console.warn(`[coordinator-suppressions] could not read ${this.filePath}: ${error.message}`);
      return {
        file: { version: 'coordinator-suppressions.v1', suppressions: [] },
        loadState: 'unreadable',
        error,
      };
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (
        !parsed
        || typeof parsed !== 'object'
        || Array.isArray(parsed)
        || (parsed as Partial<CoordinatorSuppressionFile>).version !== 'coordinator-suppressions.v1'
        || !Array.isArray((parsed as Partial<CoordinatorSuppressionFile>).suppressions)
      ) {
        console.warn(`[coordinator-suppressions] ${this.filePath} has an unexpected format; treating as damaged`);
        return {
          file: { version: 'coordinator-suppressions.v1', suppressions: [] },
          loadState: 'damaged',
        };
      }
      const file = parsed as CoordinatorSuppressionFile;
      return {
        file: {
          version: 'coordinator-suppressions.v1',
          suppressions: file.suppressions.filter((candidate) => {
            if (isEntry(candidate)) return true;
            logInvalidEntry(candidate);
            return false;
          }),
        },
        loadState: 'ok',
      };
    } catch (err) {
      console.warn(
        `[coordinator-suppressions] ${this.filePath} is damaged: ${err instanceof Error ? err.message : String(err)}`,
      );
      return {
        file: { version: 'coordinator-suppressions.v1', suppressions: [] },
        loadState: 'damaged',
      };
    }
  }

  /**
   * Persist suppressions via temp + fsync + rename so a crash mid-write cannot
   * leave a truncated live file that read() would treat as empty (#2297).
   * Sync API matches call sites (suppress / acknowledgeTask / prune-on-read).
   */
  private write(state: CoordinatorSuppressionFile): void {
    atomicWriteTextFileSync(this.filePath, `${JSON.stringify(state, null, 2)}\n`);
  }
}

type LoadState = 'ok' | 'damaged' | 'unreadable';

interface SuppressionReadResult {
  file: CoordinatorSuppressionFile;
  loadState: LoadState;
  error?: Error;
}

function quarantineDamagedFileSync(filePath: string): string {
  const stamp = new Date().toISOString();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${attempt}`;
    const target = `${filePath}.corrupt-${stamp}${suffix}`;
    let reserved = false;
    try {
      const fd = openSync(target, 'wx');
      closeSync(fd);
      reserved = true;
      renameSync(filePath, target);
      return target;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      if (reserved) {
        try {
          unlinkSync(target);
        } catch {
          // Best-effort cleanup of the empty reservation file.
        }
      }
      throw err;
    }
  }
  throw new Error(`Unable to choose a quarantine path for corrupt JSON file: ${filePath}`);
}

/** Sync fs ops used by {@link atomicWriteTextFileSync}; injectable for unit tests. */
export interface AtomicWriteTextFileSyncFs {
  mkdirSync: typeof mkdirSync;
  openSync: typeof openSync;
  writeFileSync: typeof writeFileSync;
  fsyncSync: typeof fsyncSync;
  closeSync: typeof closeSync;
  renameSync: typeof renameSync;
  unlinkSync: typeof unlinkSync;
}

const defaultAtomicWriteFs: AtomicWriteTextFileSyncFs = {
  mkdirSync,
  openSync,
  writeFileSync,
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
};

/**
 * Atomically write `data` to `filePath` (temp + fsync + rename).
 * Never opens the final path for streaming partial content — the live file is
 * replaced only via rename after the temp payload is fully written and fsynced.
 * Exported so unit tests can inject a fake fs without ESM spy limitations.
 */
export function atomicWriteTextFileSync(
  filePath: string,
  data: string,
  fs: AtomicWriteTextFileSyncFs = defaultAtomicWriteFs,
): void {
  fs.mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = join(dirname(filePath), `.tmp-${randomUUID()}`);
  try {
    const fd = fs.openSync(tempPath, 'w');
    try {
      fs.writeFileSync(fd, data, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Best-effort cleanup when the publish path fails before rename.
    }
    throw err;
  }
}

function hasActiveSuppression(
  state: CoordinatorSuppressionFile,
  detectorId: CoordinatorDetectorId,
  agentType: AgentType,
  now: Date,
  taskId?: string,
): boolean {
  const keys = [
    ...(taskId ? [taskAcknowledgementKey(detectorId, agentType, taskId)] : []),
    suppressionKey(detectorId, agentType),
  ];
  return keys.some((key) => {
    const entry = state.suppressions.find((candidate) => candidate.key === key);
    // Active entries only remain after prune; mirror isActive for clarity.
    return entry ? isActive(entry, now) : false;
  });
}

/** True when `suppressedUntil` is strictly after `now` (same clock rule as isSuppressed). */
function isActive(entry: CoordinatorSuppressionEntry, now: Date): boolean {
  return new Date(entry.suppressedUntil).getTime() > now.getTime();
}

/** Drop entries whose suppression window has ended (`suppressedUntil <= now`). */
function pruneExpired(entries: CoordinatorSuppressionEntry[], now: Date): CoordinatorSuppressionEntry[] {
  return entries.filter((entry) => isActive(entry, now));
}

export function suppressionKey(detectorId: CoordinatorDetectorId, agentType: AgentType): string {
  assertAgentType(agentType);
  return `${detectorId}:${agentType}`;
}

export function taskAcknowledgementKey(detectorId: CoordinatorDetectorId, agentType: AgentType, taskId: string): string {
  return `${suppressionKey(detectorId, agentType)}:task:${taskId}`;
}

function isEntry(value: unknown): value is CoordinatorSuppressionEntry {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<CoordinatorSuppressionEntry>;
  return typeof candidate.key === 'string'
    && isDetectorId(candidate.detectorId)
    && isAgentType(candidate.agentType)
    && (candidate.taskId === undefined || typeof candidate.taskId === 'string')
    && typeof candidate.suppressedUntil === 'string'
    && typeof candidate.dismissalCount === 'number'
    && typeof candidate.lastDismissedAt === 'string';
}

function assertAgentType(value: unknown): asserts value is AgentType {
  if (isAgentType(value)) return;
  const label = String(value);
  console.warn(`[coordinator-suppressions] rejecting unknown agent type: ${label}`);
  throw new Error(`Unknown agent type: ${label}`);
}

function logInvalidEntry(value: unknown): void {
  const agentType = value && typeof value === 'object'
    ? (value as { agentType?: unknown }).agentType
    : undefined;
  if (agentType !== undefined && !isAgentType(agentType)) {
    console.warn(`[coordinator-suppressions] ignoring persisted suppression with unknown agent type: ${String(agentType)}`);
    return;
  }
  console.warn('[coordinator-suppressions] ignoring invalid persisted suppression entry');
}

function isDetectorId(value: unknown): value is CoordinatorDetectorId {
  return value === 'declared_edge' || value === 'stale' || value === 'duplicate' || value === 'done_not_cleared';
}
