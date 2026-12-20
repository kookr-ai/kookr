import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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

import { ProjectSidebarStore, normalizeProjectSidebarState } from './project-sidebar-store.js';

describe('ProjectSidebarStore', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'kookr-sidebar-'));
  });

  afterEach(() => {
    persistenceMocks.write = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('loads defaults when project-sidebar.json is missing', async () => {
    const store = new ProjectSidebarStore(tempDir);
    await store.load();

    expect(store.getState()).toEqual({
      version: 1,
      ordered: [],
      pinned: [],
      hidden: [],
      catalog: {},
    });
  });

  test('saves and reloads pinned project preferences', async () => {
    const store = new ProjectSidebarStore(tempDir);
    await store.load();
    store.setState({
      ordered: ['github.com/a/repo', 'github.com/b/repo'],
      pinned: ['github.com/b/repo'],
      hidden: ['github.com/a/repo'],
      catalog: {
        'github.com/b/repo': {
          project: 'github.com/b/repo',
          displayName: 'b/repo',
          color: 3,
          lastSeenAt: '2026-05-09T00:00:00.000Z',
        },
      },
    });
    await store.save();

    const reloaded = new ProjectSidebarStore(tempDir);
    await reloaded.load();

    expect(reloaded.getState()).toEqual({
      version: 1,
      ordered: ['github.com/a/repo', 'github.com/b/repo'],
      pinned: ['github.com/b/repo'],
      hidden: ['github.com/a/repo'],
      catalog: {
        'github.com/b/repo': {
          project: 'github.com/b/repo',
          displayName: 'b/repo',
          color: 3,
          lastSeenAt: '2026-05-09T00:00:00.000Z',
        },
      },
    });
  });

  test('save writes compact JSON without pretty-print indentation (issue #2304)', async () => {
    const store = new ProjectSidebarStore(tempDir);
    await store.load();
    store.setState({
      ordered: ['github.com/a/repo'],
      pinned: ['github.com/a/repo'],
      hidden: [],
      catalog: {
        'github.com/a/repo': {
          project: 'github.com/a/repo',
          displayName: 'a/repo',
          color: 1,
          lastSeenAt: '2026-05-09T00:00:00.000Z',
        },
      },
    });
    await store.save();

    const raw = readFileSync(join(tempDir, 'project-sidebar.json'), 'utf8');
    // Compact form has no 2-space indent after newlines (pretty-print marker).
    expect(raw).not.toMatch(/\n {2}"/);
    // Keys are adjacent without space after colon (compact stringify).
    expect(raw).toContain('"version":1');
    const parsed = JSON.parse(raw);
    expect(parsed.ordered).toEqual(['github.com/a/repo']);
    expect(parsed.pinned).toEqual(['github.com/a/repo']);
  });

  test('normalizes malformed persisted values', () => {
    expect(normalizeProjectSidebarState({
      ordered: ['a', 42, 'a', 'b'],
      pinned: ['b', 'c', null],
      hidden: ['a', 'a'],
      catalog: {
        a: { project: 'a', displayName: 'A', color: 1, lastSeenAt: 'now' },
        bad: { project: 'bad', color: 'red' },
      },
    })).toEqual({
      version: 1,
      ordered: ['a', 'b'],
      pinned: ['b', 'c'],
      hidden: ['a'],
      catalog: {
        a: { project: 'a', displayName: 'A', color: 1, lastSeenAt: 'now' },
      },
    });
  });

  test('getSeedProjects includes ordered, pinned, hidden, and catalog-only projects', async () => {
    const store = new ProjectSidebarStore(tempDir);
    await store.load();
    store.setState({
      ordered: ['github.com/a/repo'],
      pinned: ['github.com/b/repo'],
      hidden: ['github.com/c/repo'],
      catalog: {
        'github.com/d/repo': {
          project: 'github.com/d/repo',
          displayName: 'd/repo',
          color: 1,
          lastSeenAt: '2026-05-09T00:00:00.000Z',
        },
      },
    });

    expect(store.getSeedProjects()).toEqual([
      'github.com/a/repo',
      'github.com/b/repo',
      'github.com/c/repo',
      'github.com/d/repo',
    ]);
  });

  test('serializes concurrent save() calls so an earlier write cannot overwrite a newer one', async () => {
    const store = new ProjectSidebarStore(tempDir);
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
    const writtenOrderedLists: string[][] = [];

    persistenceMocks.write = async (filePath, data, realWrite) => {
      const currentCall = ++callCount;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const parsed = JSON.parse(data) as { ordered: string[] };
      writtenOrderedLists.push(parsed.ordered);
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

    store.setState({ ordered: ['github.com/a/repo'] });
    const save1 = store.save();
    await firstStarted;

    // Queue save2 while save1 is suspended inside atomicWriteFile, then mutate
    // again before save1 finishes to verify save2 captures state inside the chain.
    store.setState({ ordered: ['github.com/a/repo', 'github.com/b/repo'] });
    const save2 = store.save();
    await Promise.resolve();
    await Promise.resolve();
    expect(callCount).toBe(1);

    store.setState({
      ordered: ['github.com/a/repo', 'github.com/b/repo', 'github.com/c/repo'],
      pinned: ['github.com/c/repo'],
    });
    releaseFirstWrite();
    await Promise.all([save1, save2]);

    expect(maxInFlight).toBe(1);
    expect(writtenOrderedLists).toEqual([
      ['github.com/a/repo'],
      ['github.com/a/repo', 'github.com/b/repo', 'github.com/c/repo'],
    ]);

    const reloaded = new ProjectSidebarStore(tempDir);
    await reloaded.load();
    expect(reloaded.getState().ordered).toEqual([
      'github.com/a/repo',
      'github.com/b/repo',
      'github.com/c/repo',
    ]);
    expect(reloaded.getState().pinned).toEqual(['github.com/c/repo']);
  });

  test('keeps save() working after a rejected write', async () => {
    const store = new ProjectSidebarStore(tempDir);
    await store.load();

    let callCount = 0;
    persistenceMocks.write = async (filePath, data, realWrite) => {
      callCount += 1;
      if (callCount === 1) {
        throw new Error('simulated write failure');
      }
      await realWrite(filePath, data);
    };

    store.setState({ ordered: ['github.com/a/repo'] });
    const failedSave = store.save();
    const failedAssertion = expect(failedSave).rejects.toThrow('simulated write failure');

    store.setState({ ordered: ['github.com/a/repo', 'github.com/b/repo'] });
    const secondSave = store.save();

    await failedAssertion;
    await secondSave;

    const reloaded = new ProjectSidebarStore(tempDir);
    await reloaded.load();
    expect(reloaded.getState().ordered).toEqual([
      'github.com/a/repo',
      'github.com/b/repo',
    ]);
  });
});
