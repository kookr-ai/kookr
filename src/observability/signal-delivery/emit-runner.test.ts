import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { listSignalFiles, readSignal } from './operator-signal.js';
import {
  LIVENESS_STATE_FILE,
  runLivenessEmit,
  runTransitionEmit,
  TRANSITION_STATE_FILE,
} from './emit-runner.js';
import type { LivenessRegistryEntry } from './liveness.js';

const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kookr-emit-runner-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('runTransitionEmit — persists last-known status across calls', () => {
  test('first ok records, then ok→alert spools an alert, then alert→ok spools a clear', async () => {
    const dir = await tempDir();

    const r0 = await runTransitionEmit({ dir, source: 'deploy-lag', curr: 'ok' });
    expect(r0.emitted).toBe(false);
    expect(await listSignalFiles(dir)).toEqual([]);

    const r1 = await runTransitionEmit({ dir, source: 'deploy-lag', curr: 'alert', detail: '7 behind' });
    expect(r1.emitted).toBe(true);
    expect(await readSignal(dir, 'deploy-lag-alert.json')).not.toBeNull();

    const r2 = await runTransitionEmit({ dir, source: 'deploy-lag', curr: 'ok' });
    expect(r2.emitted).toBe(true);
    expect(await readSignal(dir, 'deploy-lag-clear.json')).not.toBeNull();
  });

  test('repeated alert readings emit only once', async () => {
    const dir = await tempDir();
    await runTransitionEmit({ dir, source: 's', curr: 'ok' });
    expect((await runTransitionEmit({ dir, source: 's', curr: 'alert' })).emitted).toBe(true);
    expect((await runTransitionEmit({ dir, source: 's', curr: 'alert' })).emitted).toBe(false);
  });

  test('quarantines corrupt transition state before writing (#4675)', async () => {
    const dir = await tempDir();
    const statePath = join(dir, TRANSITION_STATE_FILE);
    const corrupt = '{not-json';
    await writeFile(statePath, corrupt, 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runTransitionEmit({ dir, source: 'deploy-lag', curr: 'alert' });
      const quarantined = (await readdir(dir)).filter((name) => name.startsWith(`${TRANSITION_STATE_FILE}.corrupt-`));
      expect(quarantined).toHaveLength(1);
      expect(await readFile(join(dir, quarantined[0]!), 'utf8')).toBe(corrupt);
      expect(JSON.parse(await readFile(statePath, 'utf8'))).toEqual({ 'deploy-lag': 'alert' });
    } finally {
      warn.mockRestore();
    }
  });

  test('quarantines wrong-shape transition state before writing (#4675)', async () => {
    const dir = await tempDir();
    const statePath = join(dir, TRANSITION_STATE_FILE);
    await writeFile(statePath, '["wrong-shape"]', 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await runTransitionEmit({ dir, source: 'deploy-lag', curr: 'ok' });
      const quarantined = (await readdir(dir)).filter((name) => name.startsWith(`${TRANSITION_STATE_FILE}.corrupt-`));
      expect(quarantined).toHaveLength(1);
      expect(await readFile(join(dir, quarantined[0]!), 'utf8')).toBe('["wrong-shape"]');
      expect(JSON.parse(await readFile(statePath, 'utf8'))).toEqual({ 'deploy-lag': 'ok' });
    } finally {
      warn.mockRestore();
    }
  });

  test('propagates non-ENOENT read error without overwriting unreadable state (#4675)', async () => {
    const dir = await tempDir();
    const statePath = join(dir, TRANSITION_STATE_FILE);
    const original = JSON.stringify({ other: 'ok' });
    await writeFile(statePath, original, 'utf8');
    await chmod(statePath, 0o000);
    let readable = false;
    try {
      await readFile(statePath, 'utf8');
      readable = true;
    } catch {
      readable = false;
    }
    try {
      if (readable) return;
      await expect(runTransitionEmit({ dir, source: 'deploy-lag', curr: 'alert' })).rejects.toThrow();
      await chmod(statePath, 0o600);
      expect(await readFile(statePath, 'utf8')).toBe(original);
    } finally {
      await chmod(statePath, 0o600);
    }
  });

  test('serializes concurrent transition emits and preserves every monitor key (#4675)', async () => {
    const dir = await tempDir();
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        runTransitionEmit({ dir, source: `monitor-${i}`, curr: 'alert' })),
    );
    expect(results).toHaveLength(12);
    const state = JSON.parse(await readFile(join(dir, TRANSITION_STATE_FILE), 'utf8')) as Record<string, string>;
    expect(Object.keys(state).sort()).toEqual(
      Array.from({ length: 12 }, (_, i) => `monitor-${i}`).sort(),
    );
  });
});

describe('runLivenessEmit — persists per-artifact state across calls', () => {
  const gate: LivenessRegistryEntry = { name: 'gate-heartbeat', maxAgeMs: 60 * 60 * 1000 };

  test('emits once when stale, not again before 6h, then again after 6h', async () => {
    const dir = await tempDir();
    let nowMs = 0;
    const now = () => new Date(nowMs);
    const stale = () => 90 * 60 * 1000;

    expect((await runLivenessEmit({ dir, registry: [gate], ageMsOf: stale, now })).emitted).toBe(1);

    nowMs += 3 * 60 * 60 * 1000; // +3h
    expect((await runLivenessEmit({ dir, registry: [gate], ageMsOf: stale, now })).emitted).toBe(0);

    nowMs += 4 * 60 * 60 * 1000; // now +7h total → past 6h
    expect((await runLivenessEmit({ dir, registry: [gate], ageMsOf: stale, now })).emitted).toBe(1);
  });

  test('quarantines corrupt liveness state before overwriting (#4675)', async () => {
    const dir = await tempDir();
    const statePath = join(dir, LIVENESS_STATE_FILE);
    await writeFile(statePath, '{corrupt', 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await runLivenessEmit({
        dir,
        registry: [gate],
        ageMsOf: () => 90 * 60 * 1000,
        now: () => new Date(10_000),
      });
      expect(result.emitted).toBe(1);
      const quarantined = (await readdir(dir)).filter((name) => name.startsWith(`${LIVENESS_STATE_FILE}.corrupt-`));
      expect(quarantined).toHaveLength(1);
      expect(await readFile(join(dir, quarantined[0]!), 'utf8')).toBe('{corrupt');
    } finally {
      warn.mockRestore();
    }
  });
});
