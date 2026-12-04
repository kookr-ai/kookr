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

  test('does nothing when no owner task is found', () => {
    const updateSession = vi.fn();
    const processor = createSessionActivityProcessor({
      taskLookup: { findTaskBySession: vi.fn().mockReturnValue(null), updateSession },
      now: () => 1234,
    });

    expect(() => processor.process('agent-1')).not.toThrow();
    expect(updateSession).not.toHaveBeenCalled();
  });

  test('does not throw when the owner task no longer lists the session', () => {
    const updateSession = vi.fn();
    const processor = createSessionActivityProcessor({
      taskLookup: {
        findTaskBySession: vi.fn().mockReturnValue({ id: 't1', sessions: [{ tmuxSession: 'other' }] }),
        updateSession,
      },
      now: () => 1234,
    });

    expect(() => processor.process('agent-1')).not.toThrow();
    expect(updateSession).not.toHaveBeenCalled();
  });
});
