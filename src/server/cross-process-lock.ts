import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';

export interface CrossProcessLockOptions {
  now?: () => Date;
  isAlive?: (pid: number) => boolean;
}

export type CrossProcessLockResult =
  | { kind: 'acquired'; release: () => void }
  | { kind: 'busy'; holderPid?: number; heldSince?: string };

interface LockHolderRecord {
  pid: number;
  startedAt: string;
  token?: string;
}

interface HolderInfo {
  holderPid?: number;
  heldSince?: string;
  token?: string;
}

function isLockHolder(value: unknown): value is LockHolderRecord {
  if (!value || typeof value !== 'object') return false;
  const row = value as { pid?: unknown; startedAt?: unknown; token?: unknown };
  return typeof row.pid === 'number' && Number.isInteger(row.pid) && row.pid > 0
    && typeof row.startedAt === 'string'
    && (row.token === undefined || (typeof row.token === 'string' && row.token.length > 0));
}

function isSqliteBusy(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  return code === 'SQLITE_BUSY' || code === 'SQLITE_BUSY_SNAPSHOT';
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readHolder(lockPath: string): HolderInfo {
  try {
    const value: unknown = JSON.parse(readFileSync(join(lockPath, 'holder.json'), 'utf8'));
    if (!isLockHolder(value)) return {};
    const info: HolderInfo = { holderPid: value.pid, heldSince: value.startedAt };
    if (value.token !== undefined) info.token = value.token;
    return info;
  } catch {
    return {};
  }
}

function toBusyResult(holder: HolderInfo): { kind: 'busy'; holderPid?: number; heldSince?: string } {
  const result: { kind: 'busy'; holderPid?: number; heldSince?: string } = { kind: 'busy' };
  if (holder.holderPid !== undefined) result.holderPid = holder.holderPid;
  if (holder.heldSince !== undefined) result.heldSince = holder.heldSince;
  return result;
}

/**
 * Acquire a mkdir-backed lock without waiting.
 *
 * A sidecar SQLite file (`<lockPath>.sqlite`, matching `single-writer-lock.ts`)
 * supplies the OS-backed cross-process mutex via an open `BEGIN IMMEDIATE`
 * transaction. Because only the mutex holder may inspect, reclaim, or remove
 * `lockPath`, two contenders seeing the same dead holder cannot race to delete
 * each other's newly acquired live lock, and the OS releases the transaction
 * automatically if the holder crashes.
 *
 * The sidecar `.sqlite` file is intentionally left in place after release as
 * reusable coordination state; unlinking it while another process holds the
 * file open would split the inode and break mutual exclusion.
 *
 * `holder.json` records a per-acquisition opaque `token` alongside `pid` and
 * `startedAt`. On `release()`, `lockPath` is removed only if `holder.json`
 * still matches both `process.pid` and that token, so a delayed release can
 * never remove a successor's lock. Legacy records without `token` remain
 * readable for liveness checks and dead-holder reclamation, while malformed
 * locks fail closed.
 */
export function tryAcquireCrossProcessLock(
  lockPath: string,
  options: CrossProcessLockOptions = {},
): CrossProcessLockResult {
  // Normalize so a trailing slash cannot place `<lockPath>.sqlite` inside `lockPath`,
  // where removing `lockPath` would unlink an open mutex file.
  const resolvedLockPath = resolve(lockPath);
  const holderPath = join(resolvedLockPath, 'holder.json');
  const mutexPath = `${resolvedLockPath}.sqlite`;
  mkdirSync(dirname(resolvedLockPath), { recursive: true });

  const now = options.now ?? (() => new Date());
  const isAlive = options.isAlive ?? defaultIsAlive;
  const mutex = new Database(mutexPath, { timeout: 0 });
  let transactionOpen = false;
  let handedOff = false;

  const rollback = (): void => {
    if (!transactionOpen) return;
    try {
      mutex.exec('ROLLBACK');
    } catch {
      // Best effort during cleanup so mutex.close() still runs.
    } finally {
      transactionOpen = false;
    }
  };

  const close = (): void => {
    try {
      rollback();
    } finally {
      mutex.close();
    }
  };

  try {
    try {
      mutex.exec('BEGIN IMMEDIATE');
      transactionOpen = true;
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      return toBusyResult(readHolder(resolvedLockPath));
    }

    const ownToken = randomUUID();
    const holderPayload = JSON.stringify({
      pid: process.pid,
      startedAt: now().toISOString(),
      token: ownToken,
    });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let createdLockDir = false;
      try {
        mkdirSync(resolvedLockPath);
        createdLockDir = true;
        writeFileSync(holderPath, holderPayload, { flag: 'wx' });

        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          try {
            const holder = readHolder(resolvedLockPath);
            if (holder.holderPid === process.pid && holder.token === ownToken) {
              try {
                rmSync(resolvedLockPath, { recursive: true, force: true });
              } catch {
                // Best effort. A future caller will reclaim a dead holder.
              }
            }
            if (transactionOpen) {
              mutex.exec('COMMIT');
              transactionOpen = false;
            }
          } catch {
            // Best-effort release. Closing the connection still drops the OS lock;
            // ownership-checked cleanup can be retried by the next caller.
            rollback();
          } finally {
            mutex.close();
          }
        };

        handedOff = true;
        return { kind: 'acquired', release };
      } catch (error) {
        if (createdLockDir) {
          try {
            rmSync(resolvedLockPath, { recursive: true, force: true });
          } catch {
            // Best-effort cleanup so a write failure does not leave an empty lock dir.
          }
          throw error;
        }
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;

        const holder = readHolder(resolvedLockPath);
        if (holder.holderPid !== undefined && holder.holderPid !== process.pid && isAlive(holder.holderPid)) {
          return toBusyResult(holder);
        }
        // A malformed lock is not safe to reclaim. Only a recorded dead foreign pid is.
        if (holder.holderPid === undefined || holder.holderPid === process.pid) {
          return toBusyResult(holder);
        }
        try {
          rmSync(resolvedLockPath, { recursive: true, force: true });
        } catch {
          return toBusyResult(holder);
        }
      }
    }
    return toBusyResult(readHolder(resolvedLockPath));
  } finally {
    if (!handedOff) close();
  }
}

export async function withCrossProcessLock<T>(
  lockPath: string,
  action: () => Promise<T>,
  options: CrossProcessLockOptions = {},
): Promise<{ kind: 'acquired'; value: T } | { kind: 'busy'; holderPid?: number; heldSince?: string }> {
  const lock = tryAcquireCrossProcessLock(lockPath, options);
  if (lock.kind === 'busy') return lock;
  try {
    return { kind: 'acquired', value: await action() };
  } finally {
    lock.release();
  }
}

/** Test-only helper for asserting that a lock was left behind by a holder. */
export function crossProcessLockExists(lockPath: string): boolean {
  return existsSync(lockPath);
}
