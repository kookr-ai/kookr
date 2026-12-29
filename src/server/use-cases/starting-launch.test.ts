import { afterEach, describe, expect, test, vi } from 'vitest';
import { LAUNCH_RESERVATION_TTL_MS, TaskStore } from '../../core/tasks.js';
import type { MonitorAgentState } from '../../core/monitor.js';
import { buildSnapshotProjection } from './snapshot-projection.js';
import { getSnapshotAgentsForClient } from './get-snapshot.js';

const monitorState = (agentId: string): MonitorAgentState =>
  ({ agentId, events: [], anomaly: null, lastEventSeq: 0 }) as unknown as MonitorAgentState;

function setup() {
  const store = new TaskStore();
  const task = store.createTask({ prompt: 'fix the bug', cwd: '/tmp/project', name: 'Fix the bug' });
  const project = (monitorStates: MonitorAgentState[] = []) => buildSnapshotProjection({
    monitorStates,
    tasks: store.listTasks(),
    startingLaunches: store.viewStartingLaunches(),
  });
  return { store, task, project };
}

const session = (tmuxSession: string) => ({
  tmuxSession, agentType: 'claude-code' as const, cwd: '/tmp/project', createdAt: new Date(),
});

afterEach(() => vi.useRealTimers());

describe('a task whose agent is booting', () => {
  test('is in the snapshot as an open entry counting from this attempt', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-29T10:00:00.000Z'));
    const { store, task, project } = setup();
    vi.setSystemTime(new Date('2026-12-29T11:00:00.000Z'));
    store.beginStartingLaunch(task.id);

    expect(project()).toEqual([expect.objectContaining({
      agentId: `pending-${task.id}`,
      taskId: task.id,
      taskName: 'Fix the bug',
      taskStatus: 'open',
      startedAt: '2026-12-29T11:00:00.000Z',
      launchStartedAt: '2026-12-29T11:00:00.000Z',
      taskCreatedAt: '2026-12-29T10:00:00.000Z',
    })]);
  });

  test('an attempt that was replaced cannot remove the card of the newer one', () => {
    const { store, task, project } = setup();
    const stale = store.beginStartingLaunch(task.id);
    const current = store.beginStartingLaunch(task.id);

    store.endStartingLaunch(task.id, stale);
    expect(project()).toHaveLength(1);

    store.endStartingLaunch(task.id, current);
    expect(project()).toHaveLength(0);
  });

  test('replaces the queued entry while a queued or reopened task is promoted', () => {
    const { store, task, project } = setup();
    store.pendTask(task.id);
    expect(project()).toEqual([expect.objectContaining({ taskStatus: 'pending' })]);

    store.beginStartingLaunch(task.id);

    expect(project()).toEqual([expect.objectContaining({ agentId: `pending-${task.id}`, taskStatus: 'open' })]);
  });

  test('is not shown when nothing is launching it, or once the launch is older than any launch may be', () => {
    vi.useFakeTimers();
    const { store, task, project } = setup();
    expect(project()).toEqual([]);

    store.beginStartingLaunch(task.id);
    vi.advanceTimersByTime(LAUNCH_RESERVATION_TTL_MS);

    expect(project()).toEqual([]);
  });

  test('shows one entry when hook events arrive before the session is attached', () => {
    const { store, task, project } = setup();
    store.beginStartingLaunch(task.id).sessionId = 'kookr-new';

    expect(project([monitorState('kookr-new')]).map((a) => a.agentId)).toEqual([`pending-${task.id}`]);
  });

  test('stays between session attach and monitor registration, then gives way to the normal entry', () => {
    const { store, task, project } = setup();
    store.beginStartingLaunch(task.id).sessionId = 'kookr-new';
    store.addSession(task.id, session('kookr-new'));

    expect(project().map((a) => a.agentId)).toEqual([`pending-${task.id}`]);
    const registered = project([monitorState('kookr-new')]);
    expect(registered.map((a) => a.agentId)).toEqual(['kookr-new']);
    expect(registered[0].launchStartedAt).toBeUndefined();
  });

  test('gives way to the terminal entry when the launch fails or is cancelled', () => {
    const { store, task, project } = setup();
    store.beginStartingLaunch(task.id);
    store.cancelTask(task.id);

    expect(project()).toEqual([expect.objectContaining({ agentId: `done-${task.id}`, taskStatus: 'cancelled' })]);
    expect(project()[0].launchStartedAt).toBeUndefined();
  });

  test('reaches the client snapshot through the monitor', () => {
    const { store, task } = setup();
    store.beginStartingLaunch(task.id);

    const agents = getSnapshotAgentsForClient({
      monitor: {
        getSnapshot: () => [],
        getTaskSnapshot: () => store.listTasks(),
        getStartingLaunches: () => store.viewStartingLaunches(),
      },
      serverCwd: '/tmp',
    });

    expect(agents).toEqual([expect.objectContaining({ taskId: task.id, launchStartedAt: expect.any(String) })]);
  });
});
