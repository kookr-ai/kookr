// @vitest-environment happy-dom

/**
 * Issue #4359: state the dashboard keeps across a dropped connection or a
 * server restart must not freeze or stay "in progress":
 * - the schedule revision restarts with each connection and server boot;
 * - a failed project-sidebar hydration is retried on the next snapshot;
 * - flags waiting for a reply on the lost socket are cleared when it is lost.
 */

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listSchedulesMock = vi.hoisted(() => vi.fn());
vi.mock('../schedule-api.js', () => ({ listSchedules: listSchedulesMock }));

import { useWebSocket } from './useWebSocket.js';
import { useKookrStore } from '../store/useStore.js';
import { resetBugReportRecorderForTests } from '../bug-report-recorder.js';
import { __resetLucyPermissionForTests, getLucyPermissionSnapshot, markPermissionPressed } from '../store/lucy-permission.js';
import type { ScheduleListResponse, ScheduleResponse } from '../../shared/protocol.js';

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  onmessage: ((event: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: ((event?: { code?: number }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(): void {}
  close(): void {
    this.readyState = 3;
  }

  emitOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  emit(msg: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  emitSnapshot(): void {
    this.emit({ type: 'snapshot', agents: [], serverCwd: '/repo' });
  }

  emitClose(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

function Probe() {
  useWebSocket();
  return null;
}

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FIRST_RETRY_MS = 2_000;
let root: Root | null = null;
let fetchMock: ReturnType<typeof vi.fn>;

async function mountHook(): Promise<void> {
  const container = document.createElement('div');
  root = createRoot(container);
  await act(async () => {
    root!.render(React.createElement(Probe));
  });
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

async function reconnect(socket: FakeWebSocket): Promise<FakeWebSocket> {
  socket.emitClose();
  await act(async () => {
    vi.advanceTimersByTime(FIRST_RETRY_MS);
  });
  const next = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
  expect(next).not.toBe(socket);
  return next;
}

function scheduleResponse(revision: number): ScheduleListResponse {
  return {
    revision,
    schedules: [{ id: `sched-${revision}` } as unknown as ScheduleResponse],
    status: { timezone: 'UTC', catchUpMode: 'off', catchUpEnabled: false, schedulerHealthy: true },
  };
}

const SIDEBAR_STATE = { version: 1, ordered: [], pinned: [], hidden: [], catalog: {} };

beforeEach(() => {
  vi.useFakeTimers();
  FakeWebSocket.instances = [];
  vi.stubGlobal('WebSocket', FakeWebSocket);
  fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => SIDEBAR_STATE }));
  vi.stubGlobal('fetch', fetchMock);
  listSchedulesMock.mockReset();
  listSchedulesMock.mockResolvedValue(scheduleResponse(1));
  __resetLucyPermissionForTests();
  useKookrStore.setState({
    connected: false,
    scheduleRevision: 0,
    schedules: [],
    serverStartedAt: null,
    projectSidebarServerHydrated: false,
    bulkRemoveRunning: false,
    workspaceLoading: false,
  });
});

afterEach(async () => {
  if (root) {
    const current = root;
    root = null;
    await act(async () => {
      current.unmount();
    });
  }
  __resetLucyPermissionForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetBugReportRecorderForTests();
});

describe('schedule revision after a reconnect', () => {
  it('accepts the restarted server\'s lower revisions instead of keeping stale schedules', async () => {
    listSchedulesMock.mockResolvedValue(scheduleResponse(10));
    await mountHook();
    const first = FakeWebSocket.instances[0]!;
    first.emitOpen();
    first.emitSnapshot();
    await flush();
    expect(useKookrStore.getState().scheduleRevision).toBe(10);

    // The server restarts: its revision counter starts again at 1.
    listSchedulesMock.mockResolvedValue(scheduleResponse(1));
    const second = await reconnect(first);
    second.emitOpen();
    second.emitSnapshot();
    await flush();
    expect(useKookrStore.getState().scheduleRevision).toBe(1);
    expect(useKookrStore.getState().schedules).toEqual([{ id: 'sched-1' }]);

    second.emit({ type: 'schedules', ...scheduleResponse(2) });
    expect(useKookrStore.getState().scheduleRevision).toBe(2);
    expect(useKookrStore.getState().schedules).toEqual([{ id: 'sched-2' }]);
  });
});

describe('schedule revision after a server restart seen in a snapshot', () => {
  const snapshotWith = (serverStartedAt: string) => useKookrStore.getState().handleSnapshot(
    [], '/repo', undefined, serverStartedAt,
  );

  it('resets the revision when serverStartedAt changes', () => {
    snapshotWith('2026-12-01T00:00:00.000Z');
    useKookrStore.getState().handleSchedules(scheduleResponse(10));

    snapshotWith('2026-12-02T00:00:00.000Z');
    useKookrStore.getState().handleSchedules(scheduleResponse(1));

    expect(useKookrStore.getState().scheduleRevision).toBe(1);
    expect(useKookrStore.getState().schedules).toEqual([{ id: 'sched-1' }]);
  });

  it('keeps dropping stale revisions while the server is the same boot', () => {
    snapshotWith('2026-12-01T00:00:00.000Z');
    useKookrStore.getState().handleSchedules(scheduleResponse(10));

    snapshotWith('2026-12-01T00:00:00.000Z');
    useKookrStore.getState().handleSchedules(scheduleResponse(3));

    expect(useKookrStore.getState().scheduleRevision).toBe(10);
    expect(useKookrStore.getState().schedules).toEqual([{ id: 'sched-10' }]);
  });
});

describe('project sidebar hydration', () => {
  it('retries on the next snapshot after a failed fetch', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    await mountHook();
    const socket = FakeWebSocket.instances[0]!;
    socket.emitOpen();
    socket.emitSnapshot();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(useKookrStore.getState().projectSidebarServerHydrated).toBe(false);

    socket.emitSnapshot();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(useKookrStore.getState().projectSidebarServerHydrated).toBe(true);

    // Hydrated: later snapshots on this connection do not fetch again.
    socket.emitSnapshot();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('in-progress flags when the connection is lost', () => {
  it('clears bulk reclaim, workspace loading and pressed permission buttons', async () => {
    await mountHook();
    const socket = FakeWebSocket.instances[0]!;
    socket.emitOpen();
    socket.emitSnapshot();
    await flush();

    useKookrStore.getState().startBulkRemove();
    useKookrStore.getState().setWorkspaceLoading(true);
    useKookrStore.getState().setWorkspaceCleanupDetailLoading(true);
    markPermissionPressed('prompt-1', true);

    socket.emitClose();

    expect(useKookrStore.getState().bulkRemoveRunning).toBe(false);
    expect(useKookrStore.getState().workspaceLoading).toBe(false);
    expect(useKookrStore.getState().workspaceCleanupDetailLoading).toBe(false);
    expect(getLucyPermissionSnapshot().pressed.size).toBe(0);
  });

  const sweepComplete = {
    type: 'workspaceSweepComplete',
    runId: 'run-1',
    startedAt: '2026-12-01T00:00:00.000Z',
    finishedAt: '2026-12-01T00:01:00.000Z',
    projects: [{ kind: 'ok', projectId: 'github.com/acme/repo', summaries: [] }],
  };

  async function connectedWithWorkspaceOpen(): Promise<FakeWebSocket> {
    await mountHook();
    const socket = FakeWebSocket.instances[0]!;
    socket.emitOpen();
    socket.emitSnapshot();
    useKookrStore.setState({ workspaceView: { projectId: 'github.com/acme/repo' } as never, workspaceLoading: false });
    return socket;
  }

  it('shows the workspace loading while the post-sweep refresh it sent is pending', async () => {
    const socket = await connectedWithWorkspaceOpen();
    socket.emit(sweepComplete);
    expect(useKookrStore.getState().workspaceLoading).toBe(true);
  });

  it('does not leave the workspace loading when the post-sweep refresh cannot be sent', async () => {
    const socket = await connectedWithWorkspaceOpen();
    // The socket is closing: the sweep result still arrives, but nothing can be sent back.
    socket.readyState = 2;
    socket.emit(sweepComplete);
    expect(useKookrStore.getState().workspaceLoading).toBe(false);
  });

  it('marks a bulk reclaim running again when the server reports it is still going after reconnect', async () => {
    await mountHook();
    const first = FakeWebSocket.instances[0]!;
    first.emitOpen();
    first.emitSnapshot();
    useKookrStore.getState().startBulkRemove();

    const second = await reconnect(first);
    second.emitOpen();
    second.emitSnapshot();
    expect(useKookrStore.getState().bulkRemoveRunning).toBe(false);

    second.emit({
      type: 'workspaceBulkRemoveProgress',
      runId: 'run-1',
      index: 1,
      total: 3,
      projectId: 'github.com/acme/repo',
      worktreePath: '/repos/acme/wt-1',
      status: 'running',
    });
    expect(useKookrStore.getState().bulkRemoveRunning).toBe(true);
  });
});
