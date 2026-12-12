import type { SessionInfo, Task } from '../../core/tasks.js';

type SessionActivityTask = Pick<Task, 'id'> & {
  sessions: Pick<SessionInfo, 'tmuxSession'>[];
};

interface SessionActivityTaskStore {
  /** Returns a snapshot (a clone): writes to it are lost, so persist via recordSessionActivity. */
  findTaskBySession(tmuxName: string): SessionActivityTask | null | undefined;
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
      // findTaskBySession returns a clone, so the write must go through the
      // store (issue #4355), through the path that leaves task.updatedAt alone
      // (#4389): a hook event is liveness, not a change to the task.
      const ownerTask = taskLookup.findTaskBySession(tmuxName);
      if (!ownerTask) return;
      if (!ownerTask.sessions.some((s) => s.tmuxSession === tmuxName)) return;
      taskLookup.recordSessionActivity(ownerTask.id, tmuxName, now());
    },
  };
}
