import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, utimesSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Task } from '../../core/tasks.js';
import { aSnapshot, aTask } from '../../core/__fixtures__/task-builders.js';

const loadTasksMock = vi.fn<typeof import('../../core/task-persistence.js').loadTasks>();

vi.mock('../../core/task-persistence.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../core/task-persistence.js')>();
  return {
    ...actual,
    loadTasks: (...args: Parameters<typeof actual.loadTasks>) => (
      loadTasksMock.getMockImplementation()
        ? loadTasksMock(...args)
        : actual.loadTasks(...args)
    ),
  };
});

import { loadHistoricalTasks } from './load-historical-tasks.js';

function historicalTask(overrides: Partial<Task> & { id: string }): Task {
  return aTask({
    id: overrides.id,
    prompt: overrides.prompt ?? `task ${overrides.id}`,
    cwd: overrides.cwd ?? '/cwd',
    agentType: overrides.agentType ?? 'claude-code',
    status: overrides.status ?? 'completed',
    sessions: overrides.sessions ?? [],
    createdAt: overrides.createdAt ?? new Date('2026-05-01T00:00:00Z'),
    updatedAt: overrides.updatedAt ?? new Date('2026-05-01T00:00:00Z'),
    ...overrides,
  });
}

function writeSnapshot(path: string, tasks: Task[], mtimeMs: number): void {
  writeFileSync(path, JSON.stringify(aSnapshot({ tasks })));
  const seconds = mtimeMs / 1000;
  utimesSync(path, seconds, seconds);
}

describe('loadHistoricalTasks snapshot cache', () => {
  let tempDir: string;
  let tasksFile: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-hist-cache-test-'));
    tasksFile = join(tempDir, 'tasks.json');
    loadTasksMock.mockReset();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('reuses cached snapshots across repeated calls while merging fresh live tasks', async () => {
    const snapPath = join(tempDir, 'tasks.json.daily.20260507');
    writeSnapshot(
      snapPath,
      [
        historicalTask({ id: 'H1', prompt: 'snap-h1' }),
        historicalTask({ id: 'L1', prompt: 'snap-l1', status: 'inProgress' }),
      ],
      Date.parse('2026-05-07T12:00:00Z'),
    );

    const actual = await vi.importActual<typeof import('../../core/task-persistence.js')>(
      '../../core/task-persistence.js',
    );
    loadTasksMock.mockImplementation(actual.loadTasks);

    const first = await loadHistoricalTasks(
      [historicalTask({ id: 'L1', prompt: 'live-v1', status: 'inProgress' })],
      tasksFile,
    );
    const second = await loadHistoricalTasks(
      [historicalTask({ id: 'L1', prompt: 'live-v2', status: 'completed' })],
      tasksFile,
    );

    expect(loadTasksMock).toHaveBeenCalledTimes(1);
    expect(first.map((t) => `${t.id}:${t.prompt}:${t.status}`).sort()).toEqual([
      'H1:snap-h1:completed',
      'L1:live-v1:inProgress',
    ]);
    expect(second.map((t) => `${t.id}:${t.prompt}:${t.status}`).sort()).toEqual([
      'H1:snap-h1:completed',
      'L1:live-v2:completed',
    ]);
  });

  test('invalidates cache when a snapshot is overwritten even with pinned mtimeMs', async () => {
    const snapPath = join(tempDir, 'tasks.json.daily.20260507');
    const fixedMtimeMs = Date.parse('2026-05-07T12:00:00Z');
    writeSnapshot(snapPath, [historicalTask({ id: 'H1', prompt: 'v1' })], fixedMtimeMs);

    const actual = await vi.importActual<typeof import('../../core/task-persistence.js')>(
      '../../core/task-persistence.js',
    );
    loadTasksMock.mockImplementation(actual.loadTasks);

    const first = await loadHistoricalTasks([], tasksFile);
    expect(first.map((t) => t.prompt)).toEqual(['v1']);

    // Advance past coarse filesystem ctime ticks so the overwrite changes ctimeMs.
    await new Promise((resolve) => setTimeout(resolve, 15));
    writeSnapshot(snapPath, [historicalTask({ id: 'H1', prompt: 'v2' })], fixedMtimeMs);
    const second = await loadHistoricalTasks([], tasksFile);

    expect(loadTasksMock).toHaveBeenCalledTimes(2);
    expect(second.map((t) => t.prompt)).toEqual(['v2']);
  });

  test('invalidates cache when snapshots are added or removed', async () => {
    const snap1 = join(tempDir, 'tasks.json.daily.20260506');
    const snap2 = join(tempDir, 'tasks.json.daily.20260507');
    writeSnapshot(snap1, [historicalTask({ id: 'A' })], Date.parse('2026-05-06T00:00:00Z'));

    const actual = await vi.importActual<typeof import('../../core/task-persistence.js')>(
      '../../core/task-persistence.js',
    );
    loadTasksMock.mockImplementation(actual.loadTasks);

    expect((await loadHistoricalTasks([], tasksFile)).map((t) => t.id)).toEqual(['A']);
    expect(loadTasksMock).toHaveBeenCalledTimes(1);

    writeSnapshot(snap2, [historicalTask({ id: 'B' })], Date.parse('2026-05-07T00:00:00Z'));
    expect((await loadHistoricalTasks([], tasksFile)).map((t) => t.id).sort()).toEqual(['A', 'B']);
    expect(loadTasksMock).toHaveBeenCalledTimes(3);

    unlinkSync(snap2);
    expect((await loadHistoricalTasks([], tasksFile)).map((t) => t.id)).toEqual(['A']);
    expect(loadTasksMock).toHaveBeenCalledTimes(4);

    unlinkSync(snap1);
    const live = [historicalTask({ id: 'L1' })];
    expect((await loadHistoricalTasks(live, tasksFile)).map((t) => t.id)).toEqual(['L1']);
    expect(loadTasksMock).toHaveBeenCalledTimes(4);
  });

  test('caches corrupt snapshot skips so repeated calls warn only once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const snapPath = join(tempDir, 'tasks.json.daily.20260505');
    writeFileSync(snapPath, 'not valid json');

    const actual = await vi.importActual<typeof import('../../core/task-persistence.js')>(
      '../../core/task-persistence.js',
    );
    loadTasksMock.mockImplementation(actual.loadTasks);

    try {
      expect(await loadHistoricalTasks([], tasksFile)).toEqual([]);
      expect(await loadHistoricalTasks([], tasksFile)).toEqual([]);

      expect(loadTasksMock).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test('coalesces concurrent cold calls with the same snapshot manifest', async () => {
    const snapPath = join(tempDir, 'tasks.json.daily.20260507');
    writeSnapshot(snapPath, [historicalTask({ id: 'SHARED' })], Date.parse('2026-05-07T00:00:00Z'));

    let resolveLoad!: (value: Awaited<ReturnType<typeof import('../../core/task-persistence.js').loadTasks>>) => void;
    loadTasksMock.mockImplementation(
      () => new Promise((resolve) => {
        resolveLoad = resolve;
      }),
    );

    const p1 = loadHistoricalTasks([historicalTask({ id: 'LIVE1' })], tasksFile);
    const p2 = loadHistoricalTasks([historicalTask({ id: 'LIVE2' })], tasksFile);

    await vi.waitFor(() => {
      expect(loadTasksMock).toHaveBeenCalledTimes(1);
    });

    resolveLoad({ tasks: [historicalTask({ id: 'SHARED' })], lifetimeSpendUsd: 0 });
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(loadTasksMock).toHaveBeenCalledTimes(1);
    expect(r1.map((t) => t.id).sort()).toEqual(['LIVE1', 'SHARED']);
    expect(r2.map((t) => t.id).sort()).toEqual(['LIVE2', 'SHARED']);
  });

  test('does not cache transient non-corrupt errors', async () => {
    const snapPath = join(tempDir, 'tasks.json.daily.20260507');
    writeSnapshot(snapPath, [historicalTask({ id: 'RETRY_OK' })], Date.parse('2026-05-07T00:00:00Z'));

    const actual = await vi.importActual<typeof import('../../core/task-persistence.js')>(
      '../../core/task-persistence.js',
    );
    loadTasksMock
      .mockRejectedValueOnce(new Error('transient EIO'))
      .mockImplementationOnce(actual.loadTasks);

    await expect(loadHistoricalTasks([], tasksFile)).rejects.toThrow('transient EIO');
    const recovered = await loadHistoricalTasks([], tasksFile);

    expect(loadTasksMock).toHaveBeenCalledTimes(2);
    expect(recovered.map((t) => t.id)).toEqual(['RETRY_OK']);
  });

  test('older in-flight sweep cannot overwrite a newer cached manifest', async () => {
    const snapPath = join(tempDir, 'tasks.json.daily.20260507');
    writeSnapshot(snapPath, [historicalTask({ id: 'OLD' })], Date.parse('2026-05-07T00:00:00Z'));

    let resolveOld!: (value: Awaited<ReturnType<typeof import('../../core/task-persistence.js').loadTasks>>) => void;
    loadTasksMock.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveOld = resolve;
      }),
    );

    const oldPromise = loadHistoricalTasks([], tasksFile);
    await vi.waitFor(() => {
      expect(loadTasksMock).toHaveBeenCalledTimes(1);
    });

    // Replace snapshot before the first load settles.
    writeSnapshot(snapPath, [historicalTask({ id: 'NEW' })], Date.parse('2026-05-07T01:00:00Z'));
    const actual = await vi.importActual<typeof import('../../core/task-persistence.js')>(
      '../../core/task-persistence.js',
    );
    loadTasksMock.mockImplementationOnce(actual.loadTasks);

    const newResult = await loadHistoricalTasks([], tasksFile);
    expect(newResult.map((t) => t.id)).toEqual(['NEW']);

    resolveOld({ tasks: [historicalTask({ id: 'OLD' })], lifetimeSpendUsd: 0 });
    expect((await oldPromise).map((t) => t.id)).toEqual(['OLD']);

    // Subsequent call must still hit the NEW cache entry, not OLD.
    const afterRace = await loadHistoricalTasks([], tasksFile);
    expect(loadTasksMock).toHaveBeenCalledTimes(2);
    expect(afterRace.map((t) => t.id)).toEqual(['NEW']);
  });
});
