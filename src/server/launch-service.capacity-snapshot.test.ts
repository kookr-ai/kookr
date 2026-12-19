import { describe, expect, it, vi } from 'vitest';

import { TaskStore } from '../core/tasks.js';
import { snapshotCapacityLedger, type LaunchServiceDeps } from './launch-service.js';

describe('snapshotCapacityLedger (fallback without a wired health-grade builder)', () => {
  it('counts tasks from the non-cloning view instead of deep-copying every task record', () => {
    const taskStore = new TaskStore();
    taskStore.createTask({ prompt: 'one', cwd: '/tmp' });
    taskStore.createTask({ prompt: 'two', cwd: '/tmp' });
    const listTasks = vi.spyOn(taskStore, 'listTasks');
    const viewTasks = vi.spyOn(taskStore, 'viewTasks');

    const ledger = snapshotCapacityLedger({ taskStore } as LaunchServiceDeps, 10);

    expect(ledger.maxActiveTasks).toBe(10);
    expect(viewTasks).toHaveBeenCalledTimes(1);
    expect(listTasks).not.toHaveBeenCalled();
  });

  it('still works with a store that only implements listTasks', () => {
    const listTasks = vi.fn(() => []);
    const ledger = snapshotCapacityLedger(
      { taskStore: { listTasks, hasFreshActiveLaunchReservation: () => false } } as unknown as LaunchServiceDeps,
      4,
    );

    expect(ledger.maxActiveTasks).toBe(4);
    expect(listTasks).toHaveBeenCalledTimes(1);
  });
});
