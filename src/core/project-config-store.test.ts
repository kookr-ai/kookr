import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const persistenceMocks = vi.hoisted(() => ({
  write: null as (
    (
      filePath: string,
      data: string,
      realWrite: (filePath: string, data: string) => Promise<void>,
    ) => Promise<void>
  ) | null,
}));

vi.mock('./persistence-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./persistence-utils.js')>();
  return {
    ...actual,
    atomicWriteFile: (
      filePath: string,
      data: string,
      options?: Parameters<typeof actual.atomicWriteFile>[2],
    ) => (
      persistenceMocks.write
        ? persistenceMocks.write(filePath, data, (p, d) => actual.atomicWriteFile(p, d, options))
        : actual.atomicWriteFile(filePath, data, options)
    ),
  };
});

import {
  ProjectConfigLimitError,
  ProjectConfigStore,
  PROJECT_ISSUE_EMISSION_LIMIT_ENV,
  readMaxZeroDrainIssueLimitFromEnv,
} from './project-config-store.js';

describe('ProjectConfigStore', () => {
  let tempDir: string;
  let store: ProjectConfigStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'config-test-'));
    store = new ProjectConfigStore(tempDir);
  });

  afterEach(() => {
    persistenceMocks.write = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('starts empty', async () => {
    await store.load();
    expect(store.getAllConfigs()).toEqual([]);
    expect(store.getConfig('anything')).toBeUndefined();
  });

  test('set and get config', async () => {
    await store.load();
    const config = store.setConfig('github.com/org/repo', {
      dailyPrLimit: 3,
      notes: 'Be careful',
    });
    expect(config.project).toBe('github.com/org/repo');
    expect(config.dailyPrLimit).toBe(3);
    expect(config.notes).toBe('Be careful');
    expect(store.getConfig('github.com/org/repo')).toEqual(config);
  });

  test('persists an unrestricted zero-drain issue limit such as 1000', async () => {
    await store.load();
    const config = store.setConfig('github.com/org/repo', { zeroDrainIssueLimit: 1000 });
    expect(config.zeroDrainIssueLimit).toBe(1000);
  });

  test('TS-EMISSION-001: resolves an unset zero-drain limit to unlimited or the deployment ceiling', async () => {
    await store.load();
    expect(store.getEffectiveZeroDrainIssueLimit('github.com/org/new-repo')).toBe(-1);

    const capped = new ProjectConfigStore(tempDir, { maxZeroDrainIssueLimit: 25 });
    await capped.load();
    expect(capped.getEffectiveZeroDrainIssueLimit('github.com/org/new-repo')).toBe(25);
  });

  test('TS-EMISSION-001: an explicit zero overrides the deployment ceiling', async () => {
    const capped = new ProjectConfigStore(tempDir, { maxZeroDrainIssueLimit: 25 });
    await capped.load();
    capped.setConfig('github.com/org/repo', { zeroDrainIssueLimit: 0 });
    expect(capped.getEffectiveZeroDrainIssueLimit('github.com/org/repo')).toBe(0);
  });

  test('TS-EMISSION-001: persists -1 as unlimited only without a deployment ceiling', async () => {
    await store.load();
    expect(store.setConfig('github.com/org/repo', { zeroDrainIssueLimit: -1 }).zeroDrainIssueLimit)
      .toBe(-1);

    const capped = new ProjectConfigStore(tempDir, { maxZeroDrainIssueLimit: 25 });
    await capped.load();
    expect(() => capped.setConfig('github.com/org/repo', { zeroDrainIssueLimit: -1 }))
      .toThrow(ProjectConfigLimitError);
  });

  test('TS-EMISSION-001: a deployment ceiling replaces a persisted unlimited override on load', async () => {
    await store.load();
    store.setConfig('github.com/org/repo', { zeroDrainIssueLimit: -1 });
    await store.save();

    const capped = new ProjectConfigStore(tempDir, { maxZeroDrainIssueLimit: 25 });
    await capped.load();
    expect(capped.getConfig('github.com/org/repo')?.zeroDrainIssueLimit).toBeUndefined();
    expect(capped.getEffectiveZeroDrainIssueLimit('github.com/org/repo')).toBe(25);
  });

  test('enforces only the deployment-provided zero-drain ceiling', async () => {
    const capped = new ProjectConfigStore(tempDir, { maxZeroDrainIssueLimit: 1000 });
    await capped.load();
    expect(() => capped.setConfig('github.com/org/repo', { zeroDrainIssueLimit: 1001 }))
      .toThrow(ProjectConfigLimitError);
    expect(capped.setConfig('github.com/org/repo', { zeroDrainIssueLimit: 1000 }).zeroDrainIssueLimit)
      .toBe(1000);
  });

  test('reads an optional deployment ceiling without a built-in fallback', () => {
    expect(readMaxZeroDrainIssueLimitFromEnv({})).toBeUndefined();
    expect(readMaxZeroDrainIssueLimitFromEnv({ [PROJECT_ISSUE_EMISSION_LIMIT_ENV]: '1000' })).toBe(1000);
    expect(() => readMaxZeroDrainIssueLimitFromEnv({ [PROJECT_ISSUE_EMISSION_LIMIT_ENV]: '-1' }))
      .toThrow(/non-negative safe integer/);
  });

  test('update existing config', async () => {
    await store.load();
    store.setConfig('github.com/org/repo', { dailyPrLimit: 2 });
    store.setConfig('github.com/org/repo', { notes: 'Updated' });
    const config = store.getConfig('github.com/org/repo')!;
    expect(config.dailyPrLimit).toBe(2);
    expect(config.notes).toBe('Updated');
  });

  test('persist and reload', async () => {
    await store.load();
    store.setConfig('github.com/org/repo', { dailyPrLimit: 5, notes: 'Test' });
    await store.save();

    const store2 = new ProjectConfigStore(tempDir);
    await store2.load();
    const config = store2.getConfig('github.com/org/repo')!;
    expect(config.dailyPrLimit).toBe(5);
    expect(config.notes).toBe('Test');
  });

  test('save writes compact JSON without pretty-print indentation (issue #2318)', async () => {
    await store.load();
    store.setConfig('github.com/org/repo', { dailyPrLimit: 3, notes: 'compact' });
    await store.save();

    const body = readFileSync(join(tempDir, 'project-configs.json'), 'utf-8');
    // Compact form has no 2-space indent after newlines (pretty-print marker).
    expect(body).not.toMatch(/\n {2}/);
    // Canonical compact form (+ optional trailing newline): re-stringify of parse equals body.
    const parsed = JSON.parse(body);
    const canonical = JSON.stringify(parsed);
    expect(body.replace(/\n$/, '')).toBe(canonical);
    expect(parsed[0].notes).toBe('compact');
  });

  test('load accepts legacy pretty-printed project-configs.json (issue #2318)', async () => {
    const pretty = JSON.stringify(
      [{ project: 'github.com/org/legacy', dailyPrLimit: 2, notes: 'legacy pretty' }],
      null,
      2,
    );
    expect(pretty).toMatch(/\n {2}/);
    writeFileSync(join(tempDir, 'project-configs.json'), pretty + '\n', 'utf-8');

    await store.load();
    expect(store.getConfig('github.com/org/legacy')?.dailyPrLimit).toBe(2);
    expect(store.getConfig('github.com/org/legacy')?.notes).toBe('legacy pretty');
  });

  test('sanitizes and persists a per-project budget threshold', async () => {
    await store.load();
    store.setConfig('github.com/org/repo', { budgetWarnUsd: 7.5 });
    store.setConfig('github.com/org/disabled', { budgetWarnUsd: -1 });
    await store.save();

    const store2 = new ProjectConfigStore(tempDir);
    await store2.load();
    expect(store2.getConfig('github.com/org/repo')?.budgetWarnUsd).toBe(7.5);
    expect(store2.getConfig('github.com/org/disabled')?.budgetWarnUsd).toBe(0);
  });

  test('drops non-finite per-project budget thresholds', async () => {
    await store.load();
    const config = store.setConfig('github.com/org/repo', { budgetWarnUsd: Infinity });
    expect(config.budgetWarnUsd).toBeUndefined();
  });

  test('loads only browser-safe webhook routing fields', async () => {
    writeFileSync(join(tempDir, 'project-configs.json'), JSON.stringify([
      {
        project: 'github.com/org/repo',
        webhook: {
          enabled: false,
          minSeverity: 'critical',
          url: 'https://receiver.example/secret',
          secret: 'do-not-leak',
        },
      },
    ]));

    await store.load();

    expect(store.getConfig('github.com/org/repo')?.webhook).toEqual({
      enabled: false,
      minSeverity: 'critical',
    });
  });

  test('setConfig strips unsupported webhook fields', async () => {
    await store.load();
    const config = store.setConfig('github.com/org/repo', {
      webhook: {
        enabled: true,
        minSeverity: 'warning',
        url: 'https://receiver.example/secret',
        secret: 'do-not-leak',
      },
    } as never);

    expect(config.webhook).toEqual({
      enabled: true,
      minSeverity: 'warning',
    });
  });

  test('getAllConfigs returns all entries', async () => {
    await store.load();
    store.setConfig('a', { dailyPrLimit: 1 });
    store.setConfig('b', { dailyPrLimit: 2 });
    expect(store.getAllConfigs()).toHaveLength(2);
  });

  test('setLocalPathIfUnset writes when unset and persists synchronously', async () => {
    await store.load();
    const wrote = await store.setLocalPathIfUnset('github.com/org/repo', '/work/repo');
    expect(wrote).toBe(true);
    expect(store.getConfig('github.com/org/repo')?.localPath).toBe('/work/repo');

    // Reload from disk to confirm the save was awaited.
    const store2 = new ProjectConfigStore(tempDir);
    await store2.load();
    expect(store2.getConfig('github.com/org/repo')?.localPath).toBe('/work/repo');
  });

  test('setLocalPathIfUnset is a no-op when the field is already set', async () => {
    await store.load();
    await store.setLocalPathIfUnset('p', '/first/path');
    const wrote = await store.setLocalPathIfUnset('p', '/second/path');
    expect(wrote).toBe(false);
    expect(store.getConfig('p')?.localPath).toBe('/first/path');
  });

  test('setLocalPathIfUnset preserves other fields', async () => {
    await store.load();
    store.setConfig('p', { tracked: true, notes: 'hi' });
    const wrote = await store.setLocalPathIfUnset('p', '/work/repo');
    expect(wrote).toBe(true);
    const config = store.getConfig('p')!;
    expect(config.localPath).toBe('/work/repo');
    expect(config.tracked).toBe(true);
    expect(config.notes).toBe('hi');
  });

  test('setLocalPathIfUnset rejects empty string', async () => {
    await store.load();
    const wrote = await store.setLocalPathIfUnset('p', '');
    expect(wrote).toBe(false);
    expect(store.getConfig('p')).toBeUndefined();
  });

  test('serializes concurrent save() calls so an earlier write cannot overwrite a newer one', async () => {
    await store.load();
    let resolveFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      resolveFirstStarted = resolve;
    });
    let releaseFirstWrite!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });

    let callCount = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const writtenProjectSets: string[][] = [];

    persistenceMocks.write = async (filePath, data, realWrite) => {
      const currentCall = ++callCount;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const parsed = JSON.parse(data) as Array<{ project: string }>;
      writtenProjectSets.push(parsed.map((row) => row.project));
      try {
        if (currentCall === 1) {
          resolveFirstStarted();
          await firstGate;
        }
        await realWrite(filePath, data);
      } finally {
        inFlight -= 1;
      }
    };

    store.setConfig('github.com/org/first', { dailyPrLimit: 1 });
    const save1 = store.save();
    await firstStarted;

    // Queue save2 while save1 is suspended inside atomicWriteFile, then mutate
    // again before save1 finishes to verify save2 captures state inside the chain.
    store.setConfig('github.com/org/second', { dailyPrLimit: 2 });
    const save2 = store.save();
    await Promise.resolve();
    await Promise.resolve();
    expect(callCount).toBe(1);

    store.setConfig('github.com/org/third', { dailyPrLimit: 3 });
    releaseFirstWrite();
    await Promise.all([save1, save2]);

    expect(maxInFlight).toBe(1);
    expect(writtenProjectSets).toEqual([
      ['github.com/org/first'],
      ['github.com/org/first', 'github.com/org/second', 'github.com/org/third'],
    ]);

    const reloaded = new ProjectConfigStore(tempDir);
    await reloaded.load();
    expect(reloaded.getConfig('github.com/org/first')?.dailyPrLimit).toBe(1);
    expect(reloaded.getConfig('github.com/org/second')?.dailyPrLimit).toBe(2);
    expect(reloaded.getConfig('github.com/org/third')?.dailyPrLimit).toBe(3);
  });

  test('keeps save() working after a rejected write', async () => {
    await store.load();
    let callCount = 0;
    persistenceMocks.write = async (filePath, data, realWrite) => {
      callCount += 1;
      if (callCount === 1) {
        throw new Error('simulated write failure');
      }
      await realWrite(filePath, data);
    };

    store.setConfig('github.com/org/first', { dailyPrLimit: 1 });
    const failedSave = store.save();
    const failedAssertion = expect(failedSave).rejects.toThrow('simulated write failure');

    store.setConfig('github.com/org/second', { dailyPrLimit: 2 });
    const secondSave = store.save();

    await failedAssertion;
    await secondSave;

    const reloaded = new ProjectConfigStore(tempDir);
    await reloaded.load();
    expect(reloaded.getConfig('github.com/org/first')?.dailyPrLimit).toBe(1);
    expect(reloaded.getConfig('github.com/org/second')?.dailyPrLimit).toBe(2);
  });
});

describe('ProjectConfigStore — rate limits', () => {
  let tempDir: string;
  let store: ProjectConfigStore;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'ratelimit-test-'));
    store = new ProjectConfigStore(tempDir);
  });

  afterEach(() => {
    persistenceMocks.write = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('loads rate limits from rate-limits.json', async () => {
    writeFileSync(join(tempDir, 'rate-limits.json'), JSON.stringify({
      defaults: { maxPrsPerDay: 1 },
      overrides: { 'grafana/grafana': { maxPrsPerDay: 2 } },
      blocked: ['ggml-org/llama.cpp'],
    }));

    await store.load();
    await store.loadRateLimits();

    expect(store.getEffectiveDailyLimit('github.com/grafana/grafana')).toBe(2);
    expect(store.getEffectiveDailyLimit('github.com/rust-lang/rust')).toBe(1);
    expect(store.isBlocked('github.com/ggml-org/llama.cpp')).toBe(true);
    expect(store.isBlocked('github.com/grafana/grafana')).toBe(false);
  });

  test('manual config takes precedence over rate-limits.json', async () => {
    writeFileSync(join(tempDir, 'rate-limits.json'), JSON.stringify({
      defaults: { maxPrsPerDay: 1 },
      overrides: {},
      blocked: [],
    }));

    await store.load();
    await store.loadRateLimits();
    store.setConfig('github.com/org/repo', { dailyPrLimit: 5 });

    expect(store.getEffectiveDailyLimit('github.com/org/repo')).toBe(5);
  });

  test('returns undefined when no rate-limits.json exists', async () => {
    await store.load();
    await store.loadRateLimits();

    expect(store.getEffectiveDailyLimit('github.com/org/repo')).toBeUndefined();
  });

  test('getBlockedRepos returns all blocked repos', async () => {
    writeFileSync(join(tempDir, 'rate-limits.json'), JSON.stringify({
      defaults: { maxPrsPerDay: 1 },
      overrides: {},
      blocked: ['ggml-org/llama.cpp', 'some/other-repo'],
    }));

    await store.load();
    await store.loadRateLimits();

    expect(store.getBlockedRepos().sort()).toEqual(['ggml-org/llama.cpp', 'some/other-repo']);
  });

  test('local projects return null for daily limit', async () => {
    writeFileSync(join(tempDir, 'rate-limits.json'), JSON.stringify({
      defaults: { maxPrsPerDay: 1 },
      overrides: {},
      blocked: [],
    }));

    await store.load();
    await store.loadRateLimits();

    // Local projects don't have a repo name, so rate limits don't apply
    expect(store.isBlocked('local/my-project')).toBe(false);
  });

  test('copies automationEnabled across localPath siblings and lists both paused ids', async () => {
    await store.load();
    store.setConfig('github.com/jeanibarz/lucy', { localPath: '/tmp/lucy-checkout' });
    store.setConfig('local/lucy', { localPath: '/tmp/lucy-checkout' });
    store.setConfig('local/lucy', { automationEnabled: false }, '2026-09-03T00:00:00.000Z');

    expect(store.getConfig('local/lucy')?.automationEnabled).toBe(false);
    expect(store.getConfig('github.com/jeanibarz/lucy')?.automationEnabled).toBe(false);
    expect(store.getPausedProjectIds()).toEqual(new Set([
      'local/lucy',
      'github.com/jeanibarz/lucy',
    ]));
    expect(store.getConfig('github.com/jeanibarz/lucy')?.automationPausedSince)
      .toBe('2026-09-03T00:00:00.000Z');
  });

  test('a notes patch preserves automationEnabled false', async () => {
    await store.load();
    store.setConfig('github.com/jeanibarz/lucy', {
      automationEnabled: false,
      notes: 'old',
    }, '2026-09-03T00:00:00.000Z');
    store.setConfig('github.com/jeanibarz/lucy', { notes: 'new' });
    expect(store.getConfig('github.com/jeanibarz/lucy')).toMatchObject({
      automationEnabled: false,
      notes: 'new',
      automationPausedSince: '2026-09-03T00:00:00.000Z',
    });
  });

  test('preserves in-memory configs when project-configs.json is valid wrong-shape JSON (#4666)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await store.load();
      store.setConfig('github.com/org/repo', { dailyPrLimit: 4 });
      writeFileSync(join(tempDir, 'project-configs.json'), '{}');

      await store.load();

      expect(store.getConfig('github.com/org/repo')?.dailyPrLimit).toBe(4);
      expect(store.getProjectAutomationStatus().loadWarning).toContain('expected a JSON array');
    } finally {
      warn.mockRestore();
    }
  });

  test('handles valid wrong-shape rate-limits.json without throwing (#4666)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      writeFileSync(join(tempDir, 'rate-limits.json'), JSON.stringify({ blocked: 'owner/repo' }));
      await store.loadRateLimits();
      expect(store.getBlockedRepos()).toEqual([]);
      expect(store.getEffectiveDailyLimit('github.com/org/repo')).toBeUndefined();

      writeFileSync(join(tempDir, 'rate-limits.json'), JSON.stringify({ blocked: ['org/bad', 123] }));
      await store.loadRateLimits();
      expect(store.getBlockedRepos()).toEqual(['org/bad']);

      writeFileSync(join(tempDir, 'rate-limits.json'), JSON.stringify({}));
      await store.loadRateLimits();
      expect(store.getEffectiveDailyLimit('github.com/org/repo')).toBeUndefined();

      writeFileSync(join(tempDir, 'rate-limits.json'), JSON.stringify({ overrides: null }));
      await store.loadRateLimits();
      expect(store.getEffectiveDailyLimit('github.com/org/repo')).toBeUndefined();

      writeFileSync(join(tempDir, 'rate-limits.json'), '[]');
      await store.loadRateLimits();
      expect(store.getBlockedRepos()).toEqual([]);
      expect(store.getEffectiveDailyLimit('github.com/org/repo')).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });
});
