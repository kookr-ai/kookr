import { describe, expect, test, vi } from 'vitest';
import { TaskStore } from '../../core/tasks.js';
import { createSessionActivityProcessor } from './session-activity-processor.js';

function storeWithSessions(): { store: TaskStore; taskId: string } {
  const store = new TaskStore();
  const task = store.createTask({ prompt: 'work', cwd: '/repo' });
  for (const tmuxSession of ['agent-1', 'agent-2']) {
    store.addSession(task.id, {
      tmuxSession,
      agentType: 'claude-code',
      cwd: '/repo',
      createdAt: new Date(0),
    });
  }
  return { store, taskId: task.id };
}

function lastEventAt(store: TaskStore, taskId: string, tmuxSession: string): number | undefined {
  return store.getTask(taskId)!.sessions.find((s) => s.tmuxSession === tmuxSession)!.lastEventAt;
}

describe('SessionActivityProcessor', () => {
  // Regression for #4355: findTaskBySession returns a clone, so writing to it
  // was lost. The value must be persisted in the real store.
  test('persists lastEventAt on the matching session of a real TaskStore', () => {
    const { store, taskId } = storeWithSessions();
    const processor = createSessionActivityProcessor({ taskLookup: store, now: () => 1234 });

    processor.process('agent-1');

    expect(lastEventAt(store, taskId, 'agent-1')).toBe(1234);
    expect(lastEventAt(store, taskId, 'agent-2')).toBeUndefined();
  });

  // This runs once per hook event: it must read the owner through the
  // non-cloning view, never the lookup that deep-copies the whole task.
  test('does not deep-copy the owning task to stamp activity', () => {
    const { store, taskId } = storeWithSessions();
    const cloningLookup = vi.spyOn(store, 'findTaskBySession');
    const processor = createSessionActivityProcessor({ taskLookup: store, now: () => 1234 });

    processor.process('agent-1');

    expect(cloningLookup).not.toHaveBeenCalled();
    expect(lastEventAt(store, taskId, 'agent-1')).toBe(1234);
  });

  // Regression for #4389: a hook event is liveness, not a change to the task.
  test('does not bump task.updatedAt but still marks the task dirty', () => {
    const { store, taskId } = storeWithSessions();
    const before = store.getTask(taskId)!.updatedAt.getTime();
    const dirty = vi.spyOn(store as unknown as { markTaskDirty(id: string): void }, 'markTaskDirty');
    const processor = createSessionActivityProcessor({ taskLookup: store, now: () => 1234 });

    processor.process('agent-1');

    expect(store.getTask(taskId)!.updatedAt.getTime()).toBe(before);
    expect(dirty).toHaveBeenCalledWith(taskId);
  });

  test('does nothing when no owner task is found', () => {
    const recordSessionActivity = vi.fn();
    const processor = createSessionActivityProcessor({
      taskLookup: { viewTaskBySession: vi.fn().mockReturnValue(null), recordSessionActivity },
      now: () => 1234,
    });

    expect(() => processor.process('agent-1')).not.toThrow();
    expect(recordSessionActivity).not.toHaveBeenCalled();
  });

  test('does not throw when the owner task no longer lists the session', () => {
    const recordSessionActivity = vi.fn();
    const processor = createSessionActivityProcessor({
      taskLookup: {
        viewTaskBySession: vi.fn().mockReturnValue({ id: 't1', sessions: [{ tmuxSession: 'other' }] }),
        recordSessionActivity,
      },
      now: () => 1234,
    });

    expect(() => processor.process('agent-1')).not.toThrow();
    expect(recordSessionActivity).not.toHaveBeenCalled();
  });
});
