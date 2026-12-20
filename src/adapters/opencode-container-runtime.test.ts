import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import * as persistenceUtils from '../core/persistence-utils.js';
import { TaskStore } from '../core/tasks.js';
import { FakeDocker } from '../containers/fake-docker.js';
import { FakeTerminalBackend } from './fake-terminal-backend.js';
import { createOpenCodeContainerRuntime, isOpenCodeContainersEnabled } from './opencode-container-runtime.js';

describe('opencode container runtime wiring', () => {
  test('flag parsing: only 1/true/yes enable it', () => {
    for (const v of ['1', 'true', 'YES', ' yes ']) expect(isOpenCodeContainersEnabled({ KOOKR_OPENCODE_CONTAINERS: v })).toBe(true);
    for (const v of [undefined, '', '0', 'no', 'off']) expect(isOpenCodeContainersEnabled({ KOOKR_OPENCODE_CONTAINERS: v })).toBe(false);
  });

  test('flag off: nothing is constructed and docker is never touched', async () => {
    const docker = new FakeDocker();
    const rt = await createOpenCodeContainerRuntime({ taskStore: new TaskStore(), backend: new FakeTerminalBackend(), env: {}, hooksDir: '/tmp/x/hooks', docker });
    expect(rt).toBeUndefined();
    expect(docker.calls).toEqual([]);
  });

  test('flag on without an image: stays off and warns (never a silent half-configured mode)', async () => {
    const warn = vi.fn();
    const rt = await createOpenCodeContainerRuntime({ taskStore: new TaskStore(), backend: new FakeTerminalBackend(), env: { KOOKR_OPENCODE_CONTAINERS: '1' }, hooksDir: '/tmp/x/hooks', warn });
    expect(rt).toBeUndefined();
    expect(warn.mock.calls[0]![0]).toContain('KOOKR_OPENCODE_CONTAINER_IMAGE');
  });

  test('flag + image: builds the adapter under the data dir, persists an instance id, and defers watcher binding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-rt-'));
    try {
      const rt = await createOpenCodeContainerRuntime({
        taskStore: new TaskStore(), backend: new FakeTerminalBackend(), hooksDir: join(dir, 'hooks'), docker: new FakeDocker(),
        env: { KOOKR_OPENCODE_CONTAINERS: 'true', KOOKR_OPENCODE_CONTAINER_IMAGE: 'img:1' },
      });
      expect(rt).toBeDefined();
      expect(await rt!.bindWatcher({ watch() {}, stop() {}, isWatching: () => false })).toEqual([]);
      rt!.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('each reconcile tick also sweeps runtime state: the secrets of a task with no container go (#3584)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-rt-'));
    try {
      const store = new TaskStore();
      const task = store.createTask({ prompt: 'p', cwd: dir });
      const secrets = join(dir, 'opencode-containers', 'tasks', task.id, 'secrets');
      mkdirSync(secrets, { recursive: true });
      writeFileSync(join(secrets, 'a2a_token'), 't');
      const rt = await createOpenCodeContainerRuntime({
        taskStore: store, backend: new FakeTerminalBackend(), hooksDir: join(dir, 'hooks'), docker: new FakeDocker(),
        env: { KOOKR_OPENCODE_CONTAINERS: 'true', KOOKR_OPENCODE_CONTAINER_IMAGE: 'img:1' },
      });
      rt!.startReconciler();
      await vi.waitFor(() => expect(existsSync(secrets)).toBe(false));
      expect(existsSync(join(dir, 'opencode-containers', 'tasks', task.id))).toBe(true); // a live task keeps its dir
      rt!.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test('a reconcile pass still running when the next tick fires is not started a second time', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-rt-'));
    let releaseFirstPass!: () => void;
    const firstPassHeld = new Promise<void>((resolve) => { releaseFirstPass = resolve; });
    let listCalls = 0;
    class SlowDocker extends FakeDocker {
      override async listContainers(label: { key: string; value: string }) {
        listCalls += 1;
        if (listCalls === 1) await firstPassHeld;
        return super.listContainers(label);
      }
    }
    try {
      const rt = await createOpenCodeContainerRuntime({
        taskStore: new TaskStore(), backend: new FakeTerminalBackend(), hooksDir: join(dir, 'hooks'), docker: new SlowDocker(),
        env: { KOOKR_OPENCODE_CONTAINERS: 'true', KOOKR_OPENCODE_CONTAINER_IMAGE: 'img:1' },
        reconcileIntervalMs: 5,
      });
      rt!.startReconciler();
      await vi.waitFor(() => expect(listCalls).toBe(1));
      // Many intervals pass while the first pass is held inside its first docker call.
      await new Promise((resolve) => setTimeout(resolve, 60));
      const callsWhileHeld = listCalls;
      releaseFirstPass();
      // The guard is released when the pass ends: later ticks run again.
      await vi.waitFor(() => expect(listCalls).toBeGreaterThan(callsWhileHeld));
      rt!.stop();
      expect(callsWhileHeld).toBe(1);
    } finally {
      releaseFirstPass();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test('a reconcile pass that fails does not stop later passes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-rt-'));
    let listCalls = 0;
    class CountingDocker extends FakeDocker {
      override async listContainers(label: { key: string; value: string }) {
        listCalls += 1;
        return super.listContainers(label);
      }
    }
    const warn = vi.fn();
    // Make every pass reject: the quarantine file names a container that no
    // longer exists, so the pass must rewrite it, and atomicWriteFile fails.
    writeFileSync(join(dir, 'container-quarantine.json'), JSON.stringify({ 'kookr-oc-gone-tok1': '2026-01-01T00:00:00.000Z' }));
    const writeSpy = vi.spyOn(persistenceUtils, 'atomicWriteFile').mockRejectedValue(new Error('disk full'));
    try {
      const rt = await createOpenCodeContainerRuntime({
        taskStore: new TaskStore(), backend: new FakeTerminalBackend(), hooksDir: join(dir, 'hooks'), docker: new CountingDocker(),
        env: { KOOKR_OPENCODE_CONTAINERS: 'true', KOOKR_OPENCODE_CONTAINER_IMAGE: 'img:1' },
        reconcileIntervalMs: 5, warn,
      });
      rt!.startReconciler();
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('[containers] reconcile failed')));
      // The guard is released after a failed pass too, or the reconciler
      // would never run again: later ticks keep listing containers.
      const callsAtFirstFailure = listCalls;
      await vi.waitFor(() => expect(listCalls).toBeGreaterThan(callsAtFirstFailure + 1));
      rt!.stop();
    } finally {
      writeSpy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
