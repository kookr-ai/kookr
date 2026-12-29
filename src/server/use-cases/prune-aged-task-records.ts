import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { Monitor } from '../../core/monitor.js';
import type { HookIngestion } from '../hook-ingestion.js';
import type { Task, TaskStore } from '../../core/tasks.js';
import { isChainSettled } from '../../shared/contracts/playbook-chain.js';
import { isAgedTerminalTask, taskSnapshotRecencyMs } from './snapshot-projection.js';

/**
 * Aged terminal task-record pruning (issue #1526 Phase C / C2 payload diet).
 *
 * The `/api/health` `agents` count is `taskStore.listTasks().length` — during
 * the 2026-07-24 incident it sat at 615 because terminal task records are
 * never removed unless the user manually sweeps (`clearCompleted`). Every one
 * of those records is re-serialized into every WebSocket snapshot candidate,
 * every `GET /api/tasks` response, and every periodic `tasks.json` save
 * (~21 MB), making the unbounded map the incident's force multiplier.
 *
 * This use case removes terminal (completed/cancelled/terminated) tasks whose
 * last activity is older than {@link DEFAULT_TASK_RECORD_MAX_AGE_DAYS} days
 * from the in-memory store; the shrunken set is persisted by the next
 * periodic save tick, so `tasks.json` shrinks without any format change.
 * It runs on the existing scheduled maintenance sweep
 * (`runScheduledMaintenancePrune` in lifecycle-timers) — no new timer.
 *
 * Safety model (mirrors `clearFinishedTasks`):
 *  - a predelete snapshot of `tasks.json` is taken FIRST; if it fails the
 *    prune aborts (`snapshot_failed`) rather than risk unrecoverable loss.
 *    Pruned records therefore remain readable via the historical-snapshot
 *    union (`loadHistoricalTasks`) until snapshot retention expires.
 *  - tree integrity: a terminal task is only pruned when every child task
 *    still present in the store is itself being pruned in the same sweep —
 *    a parent is never deleted out from under a live or recent child.
 *  - each pruned task's sessions are unregistered from the Monitor so its
 *    event windows / auditor records are freed with the record.
 *  - an audit row (`task.pruneAged`) is appended per sweep.
 *  - each pruned record is appended to the durable terminal-task archive
 *    (issue #2765) BEFORE it is deleted; if archiving fails the prune aborts
 *    (`archive_failed`) so no terminal record is removed before it is durably
 *    archived. The archive outlives the bounded daily/predelete snapshots, so
 *    history stays retrievable past the 7-day snapshot window.
 */

/**
 * Terminal tasks whose last activity is older than this many days are pruned
 * from the hot in-memory store (and next SQLite flush deletes the rows).
 *
 * Kept short on purpose: completed/cancelled history must not accumulate into
 * a multi-hundred-task hot map that tax every timer tick. Operators still
 * recover older records from daily/predelete JSON snapshots via
 * `loadHistoricalTasks`. Override with the opts.maxAgeDays dial or wire a
 * higher value if a deployment needs longer hot retention.
 */
export const DEFAULT_TASK_RECORD_MAX_AGE_DAYS = 1;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface PruneAgedTaskRecordsDeps {
  taskStore: Pick<TaskStore, 'viewTasks' | 'listTasks' | 'getTask' | 'deleteTask' | 'countTasks'>;
  monitor: Pick<Monitor, 'unregisterAgent'>;
  /**
   * Snapshot `tasks.json` before deleting (wired to the same predelete
   * snapshot `clearCompleted` uses). When present and throwing, the prune
   * aborts. When absent (tests / minimal wirings) the prune proceeds.
   */
  takePredeleteSnapshot?: () => Promise<void>;
  /**
   * Append the tasks about to be pruned to the durable terminal-task archive
   * (issue #2765). Invoked with the exact set being deleted, AFTER the
   * predelete snapshot and BEFORE any store delete. When present and throwing,
   * the prune aborts (`archive_failed`) so a terminal record is never deleted
   * before it is durably archived. Absent in tests / minimal wirings, in which
   * case the prune runs without the archive step (snapshots remain the carrier).
   */
  archiveTerminalTasks?: (tasks: readonly Task[]) => Promise<void>;
  /** Audit log path (`<dataDir>/audit.jsonl`); rows are best-effort. */
  auditLogPath?: string;
  /**
   * Release the hook pipeline's in-memory state for each pruned session
   * (dedup cache, sequence counters, diagnostics, coordinator audit rows).
   * Same contract as operator delete: without it that state is kept, and
   * re-read on every snapshot, until the server restarts.
   */
  hookIngestion?: Pick<HookIngestion, 'forgetSession'>;
  /**
   * Drop in-memory GitHub refs for each pruned task (issue #2485). Same
   * contract as operator delete/clear-completed: once the task record is
   * gone the poller must not keep walking its leftover names.
   */
  githubStateStore?: Pick<
    import('../../core/github-state-store.js').GitHubStateStore,
    'removeTask'
  >;
  /**
   * Optional transcript-capture gate (RFC durable-transcript-capture, Phase 2).
   * When present, an otherwise-prunable terminal task with at least one session
   * and no complete transcript snapshot for its newest session is held back
   * (pending capture) until `captureGraceMs` has elapsed since it became
   * terminal; after that it is pruned anyway (abandoned) so prune never blocks
   * forever. Absent => prune behaves exactly as before. Pruning never deletes
   * transcripts: they outlive the hot record under their own retention.
   */
  captureGate?: {
    transcriptsDir: string;
    captureGraceMs: number;
    hasCompleteSnapshot: (
      transcriptsDir: string,
      taskId: string,
      sessionId: string,
    ) => boolean | Promise<boolean>;
  };
  /** Injectable clock (ms since epoch) for deterministic tests. */
  now?: () => number;
}

export interface PruneAgedTaskRecordsResult {
  outcome: 'pruned' | 'snapshot_failed' | 'archive_failed';
  /** Ids of the deleted task records (empty when nothing was eligible). */
  prunedTaskIds: string[];
  /** Task-record count remaining in the store after the sweep. */
  remainingTasks: number;
  maxAgeDays: number;
  /** Aged terminal tasks held back this sweep awaiting transcript capture (only with `captureGate`). */
  captureHeldTaskIds?: string[];
}

/**
 * Compute the prunable set: aged terminal tasks, minus any task with a child
 * still present in the store that is not itself prunable. Iterates to a
 * fixpoint so a chain of parents over one recent leaf is fully protected.
 */
export function selectPrunableTasks(
  tasks: readonly Task[],
  cutoffMs: number,
  heldTaskIds: ReadonlySet<string> = new Set(),
): Task[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const prunable = new Set(
    tasks
      .filter((task) => task.launchAdmission?.status !== 'probing')
      .filter((task) => isAgedTerminalTask(task, cutoffMs))
      .filter((task) => !heldTaskIds.has(task.id))
      .map((task) => task.id),
  );

  // Children per task: the declared childTaskIds union the parentTaskId
  // backrefs, so a child linked only one way still protects its parent.
  const childrenByParent = new Map<string, Set<string>>();
  const addChild = (parentId: string, childId: string): void => {
    let set = childrenByParent.get(parentId);
    if (!set) {
      set = new Set();
      childrenByParent.set(parentId, set);
    }
    set.add(childId);
  };
  for (const task of tasks) {
    if (task.parentTaskId) addChild(task.parentTaskId, task.id);
    for (const childId of task.childTaskIds ?? []) addChild(task.id, childId);
  }

  // Playbook chains (RFC rfc-playbook-chains) are pruned whole or not at all.
  // The chain service treats the member with the highest iteration as the
  // chain's live tip: pruning an unfinished tip would lose the chain, and
  // pruning only an ended tip would make its predecessor the tip again and
  // relaunch a finished chain. "Unfinished" is the service's own test
  // (`isChainSettled`): a newest member that already links a successor (which
  // was then deleted) is settled too, so such a chain is not kept forever.
  const chainMembers = new Map<string, Task[]>();
  for (const task of tasks) {
    if (!task.chain) continue;
    const members = chainMembers.get(task.chain.chainId) ?? [];
    members.push(task);
    chainMembers.set(task.chain.chainId, members);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const members of chainMembers.values()) {
      const tip = members.reduce((a, b) => (b.chain!.iteration > a.chain!.iteration ? b : a));
      const keepWhole = !isChainSettled(tip.chain!) || members.some((member) => !prunable.has(member.id));
      if (!keepWhole) continue;
      for (const member of members) {
        if (prunable.delete(member.id)) changed = true;
      }
    }
    for (const id of prunable) {
      const blockingChild = [...(childrenByParent.get(id) ?? [])].some(
        (childId) => byId.has(childId) && !prunable.has(childId),
      );
      if (blockingChild) {
        prunable.delete(id);
        changed = true;
      }
    }
  }

  return tasks.filter((task) => prunable.has(task.id));
}

export async function pruneAgedTaskRecords(
  deps: PruneAgedTaskRecordsDeps,
  opts: { maxAgeDays?: number } = {},
): Promise<PruneAgedTaskRecordsResult> {
  const now = deps.now ?? Date.now;
  const maxAgeDays = opts.maxAgeDays ?? DEFAULT_TASK_RECORD_MAX_AGE_DAYS;
  if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) {
    throw new Error(`maxAgeDays must be a positive number (got ${String(opts.maxAgeDays)})`);
  }
  const cutoffMs = now() - maxAgeDays * MS_PER_DAY;

  // Non-cloning view: prune only needs status/age/parent-child topology, and
  // listTasks() clone thrash was the same force-multiplier as clearCompleted.
  const tasks = typeof deps.taskStore.viewTasks === 'function'
    ? deps.taskStore.viewTasks()
    : deps.taskStore.listTasks();
  const heldTaskIds = await selectCaptureHeldTaskIds(tasks, cutoffMs, deps.captureGate, now());
  const toPrune = selectPrunableTasks(tasks, cutoffMs, heldTaskIds);
  const heldResult = deps.captureGate ? { captureHeldTaskIds: [...heldTaskIds] } : {};
  const remainingBefore = typeof deps.taskStore.countTasks === 'function'
    ? deps.taskStore.countTasks()
    : tasks.length;
  if (toPrune.length === 0) {
    return { outcome: 'pruned', prunedTaskIds: [], remainingTasks: remainingBefore, maxAgeDays, ...heldResult };
  }

  if (deps.takePredeleteSnapshot) {
    try {
      await deps.takePredeleteSnapshot();
    } catch (err) {
      console.error(
        '[task-record-prune] predelete snapshot failed, aborting prune to prevent unrecoverable data loss:',
        err,
      );
      return { outcome: 'snapshot_failed', prunedTaskIds: [], remainingTasks: remainingBefore, maxAgeDays, ...heldResult };
    }
  }

  if (deps.archiveTerminalTasks) {
    try {
      await deps.archiveTerminalTasks(toPrune);
    } catch (err) {
      console.error(
        '[task-record-prune] terminal-task archive failed, aborting prune to prevent unarchived data loss:',
        err,
      );
      return { outcome: 'archive_failed', prunedTaskIds: [], remainingTasks: remainingBefore, maxAgeDays, ...heldResult };
    }
  }

  // Re-read live state after the async capture-gate, snapshot, and archive
  // writes (issue #4662, mirroring clearFinishedTasks #4378). Any task reopened,
  // re-probed, newly linked to a child or chain member, or absent from the
  // archived `toPrune` set stays protected.
  const toPruneIds = new Set(toPrune.map((task) => task.id));
  const liveTasks = typeof deps.taskStore.viewTasks === 'function'
    ? deps.taskStore.viewTasks()
    : deps.taskStore.listTasks();
  const protectedIds = new Set(heldTaskIds);
  for (const liveTask of liveTasks) {
    if (!toPruneIds.has(liveTask.id)) {
      protectedIds.add(liveTask.id);
    }
  }
  const liveToPrune = selectPrunableTasks(liveTasks, cutoffMs, protectedIds);

  const prunedTaskIds: string[] = [];
  for (const task of liveToPrune) {
    const current = deps.taskStore.getTask(task.id);
    if (!current || !isAgedTerminalTask(current, cutoffMs) || current.launchAdmission?.status === 'probing') {
      continue;
    }
    const sessions = [...current.sessions];
    // Terminal record sweep, not an active task delete — no adapter.stop, but
    // free the Monitor's per-session state (mirrors deleteFinishedTaskRecord).
    for (const session of sessions) {
      deps.monitor.unregisterAgent(session.tmuxSession);
    }
    try {
      deps.taskStore.deleteTask(current.id);
      deps.githubStateStore?.removeTask(current.id);
      for (const session of sessions) {
        deps.hookIngestion?.forgetSession(session.tmuxSession);
      }
      prunedTaskIds.push(current.id);
    } catch (err) {
      console.warn(`[task-record-prune] failed to delete task ${current.id}:`, err);
    }
  }

  const remainingTasks = typeof deps.taskStore.countTasks === 'function'
    ? deps.taskStore.countTasks()
    : deps.taskStore.listTasks().length;
  await writePruneAudit(deps.auditLogPath, { maxAgeDays, prunedTaskIds, remainingTasks, now });
  return { outcome: 'pruned', prunedTaskIds, remainingTasks, maxAgeDays, ...heldResult };
}

/**
 * Aged terminal tasks to hold back for transcript capture: has a session, no
 * complete snapshot for the newest session, and still inside the grace window
 * measured from the task's terminal recency. Gate errors fail open (not held).
 */
async function selectCaptureHeldTaskIds(
  tasks: readonly Task[],
  cutoffMs: number,
  gate: PruneAgedTaskRecordsDeps['captureGate'],
  nowMs: number,
): Promise<Set<string>> {
  // Fail-safe backstop, effectively a no-op under default timings: the prune age
  // (1 day) far exceeds the default capture grace (15 min), so a candidate is
  // already past grace when it first becomes prune-eligible and nothing is held.
  // The real guarantee is the capture sweep running BEFORE prune on the same
  // maintenance tick.
  const held = new Set<string>();
  if (!gate) return held;
  for (const task of tasks) {
    if (!isAgedTerminalTask(task, cutoffMs)) continue;
    const newest = task.sessions[task.sessions.length - 1];
    if (!newest) continue;
    if (nowMs - taskSnapshotRecencyMs(task) >= gate.captureGraceMs) continue; // abandoned
    try {
      if (await gate.hasCompleteSnapshot(gate.transcriptsDir, task.id, newest.tmuxSession)) continue;
    } catch (err) {
      console.warn(`[task-record-prune] capture gate check failed for ${task.id}:`, err);
      continue;
    }
    held.add(task.id);
  }
  return held;
}

async function writePruneAudit(
  auditLogPath: string | undefined,
  record: { maxAgeDays: number; prunedTaskIds: string[]; remainingTasks: number; now: () => number },
): Promise<void> {
  if (!auditLogPath) return;
  const row = {
    type: 'task.pruneAged',
    timestamp: new Date(record.now()).toISOString(),
    actor: { source: 'maintenance-prune' },
    maxAgeDays: record.maxAgeDays,
    count: record.prunedTaskIds.length,
    deletedTaskIds: record.prunedTaskIds,
    remainingTasks: record.remainingTasks,
  };
  try {
    await mkdir(dirname(auditLogPath), { recursive: true });
    await appendFile(auditLogPath, `${JSON.stringify(row)}\n`, 'utf-8');
  } catch (err) {
    console.warn('[task-record-prune] failed to append audit row:', err);
  }
}

/** Re-export for callers that gate on the same recency notion. */
export { taskSnapshotRecencyMs };
