import type { SessionInfo, Task } from '../../core/tasks.js';

type SessionActivityTask = Pick<Task, 'id'> & {
  sessions: Pick<SessionInfo, 'tmuxSession'>[];
};

interface SessionActivityTaskStore {
  /**
   * Read-only view of the owning task (the live store object, not a clone):
   * never write to it, persist via recordSessionActivity. This runs on every
   * hook event, so it must not use the cloning `findTaskBySession`, which
   * deep-copies the whole task record per call.
   */
  viewTaskBySession(tmuxName: string): SessionActivityTask | null | undefined;
  /** Stamps session.lastEventAt without bumping task.updatedAt (#4389). */
  recordSessionActivity(taskId: string, tmuxName: string, at: number): void;
}

export interface SessionActivityProcessorDeps {
  taskLookup: SessionActivityTaskStore;
  now?: () => number;
}

export interface SessionActivityProcessor {
  process(tmuxName: string): void;
}

export function createSessionActivityProcessor({
  taskLookup,
  now = Date.now,
}: SessionActivityProcessorDeps): SessionActivityProcessor {
  return {
    process(tmuxName) {
      // Persist lastEventAt in session metadata for watchdog restart recovery.
      // The lookup is read-only, so the write must go through the store
      // (issue #4355), through the path that leaves task.updatedAt alone
      // (#4389): a hook event is liveness, not a change to the task.
      const ownerTask = taskLookup.viewTaskBySession(tmuxName);
      if (!ownerTask) return;
      if (!ownerTask.sessions.some((s) => s.tmuxSession === tmuxName)) return;
      taskLookup.recordSessionActivity(ownerTask.id, tmuxName, now());
    },
  };
}
