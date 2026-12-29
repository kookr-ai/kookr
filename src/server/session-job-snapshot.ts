import type { Task } from '../core/tasks.js';
import type { GpuComputePidsResult } from '../adapters/process-tree.js';
import {
  selectSessionJobsDetailed,
  type ProcessInfo,
  type SessionJob,
} from '../core/long-running-jobs.js';

export type GpuQueryStatus = GpuComputePidsResult['status'];

export interface TaskSessionJobSnapshot {
  jobs: SessionJob[];
  hasGpuJob: boolean;
  hasNonServiceJob: boolean;
  gpuQueryStatus: GpuQueryStatus;
}

/**
 * Snapshot the worker jobs running under each task's live session (issue
 * #4237): what a reclaim would kill or what justifies suppressing `stale_agent`.
 * One process-table read per call, concurrent root-PID probes via
 * `Promise.allSettled`, and one GPU query only when some task has a descendant
 * below its agent. Preserves entries even when `jobs.length === 0` so
 * `unavailable`/`unmappable` GPU probe states are never silently dropped.
 */
export type SessionJobSnapshotter = (
  tasks: readonly Task[],
) => Promise<Map<string, TaskSessionJobSnapshot>>;

export interface SessionJobSnapshotDeps {
  /** Root pid of a session's process tree (`TerminalBackend.getSessionRootPid`). */
  getSessionRootPid: (sessionId: string) => Promise<number | null>;
  /** Whole-host process table (`readProcessTable` from `adapters/process-tree.ts`). */
  readProcessTable: () => ProcessInfo[];
  /** Active GPU compute PIDs (`readGpuComputePids`). Accepts legacy `Set<number>` in narrow test doubles. */
  readGpuPids: () => Promise<GpuComputePidsResult | ReadonlySet<number>>;
  now?: () => number;
}

/**
 * The task's live session id: the latest session that is not completed,
 * aborted or crash-recovered. Latest, because a relaunch (a Ralph iteration)
 * can leave an earlier record without a terminal status.
 */
export function liveSessionIdOf(task: Pick<Task, 'sessions'>): string | undefined {
  for (let i = task.sessions.length - 1; i >= 0; i--) {
    const s = task.sessions[i]!;
    if (s.lastStatus !== 'completed' && s.lastStatus !== 'aborted' && !s.crashRecovered) return s.tmuxSession;
  }
  return undefined;
}

export function createSessionJobSnapshotter(deps: SessionJobSnapshotDeps): SessionJobSnapshotter {
  return async (tasks) => {
    const out = new Map<string, TaskSessionJobSnapshot>();
    const probes = await Promise.allSettled(
      tasks.map(async (task) => {
        const sessionId = liveSessionIdOf(task);
        if (!sessionId) return null;
        const rootPid = await deps.getSessionRootPid(sessionId);
        return rootPid !== null && rootPid > 1 ? { taskId: task.id, rootPid } : null;
      }),
    );
    const roots: Array<{ taskId: string; rootPid: number }> = [];
    for (const settled of probes) {
      if (settled.status === 'fulfilled' && settled.value) {
        roots.push(settled.value);
      }
    }
    if (roots.length === 0) return out;

    let table: ProcessInfo[];
    try {
      table = deps.readProcessTable();
    } catch {
      return out;
    }
    const nowMs = (deps.now ?? Date.now)();
    const withoutGpu = roots.map(({ taskId, rootPid }) => ({
      taskId,
      rootPid,
      selection: selectSessionJobsDetailed(rootPid, table, { nowMs }),
    }));
    // Query the GPU whenever a session has anything below its agent: a GPU
    // holder is a job even when the filters above dropped it (started with the
    // session, unknown start time).
    const agentPids = new Set(
      table.filter((p) => roots.some((r) => r.rootPid === p.ppid)).map((p) => p.pid),
    );
    const anyBelowAgent = table.some((p) => agentPids.has(p.ppid));
    if (!anyBelowAgent) {
      for (const { taskId, selection } of withoutGpu) {
        out.set(taskId, {
          jobs: selection.jobs,
          hasGpuJob: selection.hasGpuJob,
          hasNonServiceJob: selection.hasNonServiceJob,
          gpuQueryStatus: 'ok',
        });
      }
      return out;
    }

    let gpuResult: GpuComputePidsResult;
    try {
      const raw = await deps.readGpuPids();
      gpuResult = raw instanceof Set
        ? { status: 'ok', pids: raw as Set<number> }
        : (raw as GpuComputePidsResult);
    } catch {
      gpuResult = { status: 'unavailable' };
    }
    const gpuPids = gpuResult.status === 'ok' ? gpuResult.pids : undefined;
    for (const { taskId, rootPid, selection } of withoutGpu) {
      const final = gpuPids && gpuPids.size > 0
        ? selectSessionJobsDetailed(rootPid, table, { nowMs, gpuPids })
        : selection;
      out.set(taskId, {
        jobs: final.jobs,
        hasGpuJob: final.hasGpuJob,
        hasNonServiceJob: final.hasNonServiceJob,
        gpuQueryStatus: gpuResult.status,
      });
    }
    return out;
  };
}
