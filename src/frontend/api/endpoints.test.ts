import { afterEach, describe, expect, test, vi } from 'vitest';
import { getCostComparison } from './panels.js';
import {
  apiBlackoutTier,
  formatBlackoutSeconds,
  getDeployStatus,
} from './deploy.js';
import { getArchivedTasks, getMigratableTasks, getRecentPrompts, getTaskVerificationCommands, migrateTasks, patchTaskEdges } from './tasks.js';
import { createTaskShare, getTaskShares, SHARE_CSRF_HEADER } from './sharing.js';
import {
  getPlugins,
  getToolkitStatus,
  resetPluginsFetchCacheForTests,
  updatePlugin,
} from './plugins.js';
import {
  getSettings,
  getSettingsSnapshot,
  resetSettingsFetchCacheForTests,
  saveSettings,
} from './settings.js';

function stubFetch() {
  const spy = vi.fn((_path: string, _init?: RequestInit) =>
    Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) } as Response),
  );
  vi.stubGlobal('fetch', spy);
  return spy;
}

afterEach(() => {
  resetPluginsFetchCacheForTests();
  resetSettingsFetchCacheForTests();
  vi.unstubAllGlobals();
});

describe('getCostComparison', () => {
  test('builds the query string and omits the "all" agent filter', async () => {
    const spy = stubFetch();
    const signal = new AbortController().signal;
    await getCostComparison({ window: '7d', agent: 'all', q: 'foo bar' }, signal);
    expect(spy).toHaveBeenCalledWith('/api/cost-comparison?window=7d&q=foo+bar', { signal });
  });

  test('includes a concrete agent filter', async () => {
    const spy = stubFetch();
    await getCostComparison({ window: '24h', agent: 'claude' });
    expect(spy.mock.calls[0][0]).toBe('/api/cost-comparison?window=24h&agent=claude');
  });
});

describe('getDeployStatus', () => {
  test('returns an ok/status/body envelope', async () => {
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ configured: true }) } as Response),
    ));
    await expect(getDeployStatus()).resolves.toEqual({ ok: true, status: 200, body: { configured: true } });
  });
});

describe('apiBlackoutTier (issue #1979)', () => {
  test('green below 1s, amber under 5s, red at/above 5s', () => {
    expect(apiBlackoutTier(0)).toBe('ok');
    expect(apiBlackoutTier(0.9)).toBe('ok');
    expect(apiBlackoutTier(1)).toBe('warn');
    expect(apiBlackoutTier(3)).toBe('warn');
    expect(apiBlackoutTier(4.9)).toBe('warn');
    expect(apiBlackoutTier(5)).toBe('bad');
    expect(apiBlackoutTier(9)).toBe('bad');
  });

  test('treats non-finite values as bad', () => {
    expect(apiBlackoutTier(Number.NaN)).toBe('bad');
    expect(apiBlackoutTier(-1)).toBe('bad');
  });
});

describe('formatBlackoutSeconds', () => {
  test('renders compact second strings', () => {
    expect(formatBlackoutSeconds(0.8)).toBe('0.8s');
    expect(formatBlackoutSeconds(3)).toBe('3s');
    expect(formatBlackoutSeconds(3.0)).toBe('3s');
    expect(formatBlackoutSeconds(1.25)).toBe('1.3s');
  });
});

describe('patchTaskEdges', () => {
  test('PATCHes the edges endpoint with a JSON body', async () => {
    const spy = stubFetch();
    await patchTaskEdges('task 1', { blocks: ['a'] });
    expect(spy).toHaveBeenCalledWith('/api/tasks/task%201/edges', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ blocks: ['a'] }),
    });
  });
});

describe('getTaskVerificationCommands', () => {
  function stubTaskDetail(body: unknown, ok = true) {
    const spy = vi.fn((_path: string, _init?: RequestInit) =>
      Promise.resolve({ ok, status: ok ? 200 : 404, json: () => Promise.resolve(body) } as Response),
    );
    vi.stubGlobal('fetch', spy);
    return spy;
  }

  test('fetches the task detail with the abort signal and returns cleaned commands', async () => {
    const spy = stubTaskDetail({ completionDigest: { verificationCommands: ['pnpm test', '  ', 'pnpm tsc', 3] } });
    const signal = new AbortController().signal;
    await expect(getTaskVerificationCommands('task 1', signal)).resolves.toEqual(['pnpm test', 'pnpm tsc']);
    expect(spy).toHaveBeenCalledWith('/api/tasks/task%201', { signal });
  });

  test('returns [] on a non-ok response', async () => {
    stubTaskDetail({ completionDigest: { verificationCommands: ['pnpm test'] } }, false);
    await expect(getTaskVerificationCommands('t', new AbortController().signal)).resolves.toEqual([]);
  });

  test('returns [] on an error body or a missing/blank field', async () => {
    stubTaskDetail({ error: 'not found' });
    await expect(getTaskVerificationCommands('t', new AbortController().signal)).resolves.toEqual([]);
    stubTaskDetail({ completionDigest: {} });
    await expect(getTaskVerificationCommands('t', new AbortController().signal)).resolves.toEqual([]);
  });
});

describe('getMigratableTasks', () => {
  test('builds the query string with target/from/includeCancelled/onlyIsolated', async () => {
    const spy = stubFetch();
    const signal = new AbortController().signal;
    await getMigratableTasks(
      { targetAgent: 'codex-cli', fromAgent: 'claude-code', includeCancelled: true, onlyIsolated: true },
      signal,
    );
    expect(spy).toHaveBeenCalledWith(
      '/api/tasks/migratable?targetAgent=codex-cli&fromAgent=claude-code&includeCancelled=true&onlyIsolated=true',
      { signal },
    );
  });

  test('omits optional params when unset', async () => {
    const spy = stubFetch();
    await getMigratableTasks({ targetAgent: 'grok-build' });
    expect(spy).toHaveBeenCalledWith('/api/tasks/migratable?targetAgent=grok-build');
  });
});

describe('getArchivedTasks (issue #2760)', () => {
  test('builds limit/before/cursor query string and parses the page', async () => {
    const spy = vi.fn((_path: string, _init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          schemaVersion: 'task-archive.v1',
          count: 0,
          records: [],
          nextCursor: 'c1',
        }),
      } as Response),
    );
    vi.stubGlobal('fetch', spy);
    const signal = new AbortController().signal;
    const page = await getArchivedTasks({ limit: 20, before: 1_700_000_000_000, cursor: 'abc+' }, signal);
    expect(spy).toHaveBeenCalledWith(
      '/api/tasks/archive?limit=20&before=1700000000000&cursor=abc%2B',
      { signal },
    );
    expect(page.nextCursor).toBe('c1');
  });

  test('omits optional params on the default (no-archive-by-default) request', async () => {
    const spy = vi.fn((_path: string, _init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ schemaVersion: 'task-archive.v1', count: 0, records: [] }),
      } as Response),
    );
    vi.stubGlobal('fetch', spy);
    await getArchivedTasks();
    expect(spy).toHaveBeenCalledWith('/api/tasks/archive');
  });

  test('rejects a 2xx body that is not a task-archive page', async () => {
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ error: 'Task not found' }),
      } as Response),
    ));
    await expect(getArchivedTasks()).rejects.toThrow(/task-archive page/);
  });
});

describe('migrateTasks', () => {
  test('POSTs the migrate endpoint with a JSON body', async () => {
    const spy = stubFetch();
    await migrateTasks({
      targetAgent: 'codex-cli',
      scope: { kind: 'ids', taskIds: ['t1'] },
    });
    expect(spy).toHaveBeenCalledWith('/api/tasks/migrate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetAgent: 'codex-cli',
        scope: { kind: 'ids', taskIds: ['t1'] },
      }),
    });
  });
});

describe('sharing', () => {
  test('getTaskShares surfaces the 409 status for the disabled path', async () => {
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve({ ok: false, status: 409, json: () => Promise.resolve({}) } as Response),
    ));
    const result = await getTaskShares();
    expect(result.status).toBe(409);
    expect(result.ok).toBe(false);
  });

  test('createTaskShare sends the CSRF header and lower-cased content-type', async () => {
    const spy = stubFetch();
    await createTaskShare('tok-123', { taskId: 't1', ttlMs: 1000, displayLabel: 'Demo' });
    expect(spy).toHaveBeenCalledWith('/api/share/task', {
      method: 'POST',
      headers: { [SHARE_CSRF_HEADER]: 'tok-123', 'content-type': 'application/json' },
      body: JSON.stringify({ taskId: 't1', ttlMs: 1000, displayLabel: 'Demo' }),
    });
  });
});

describe('getRecentPrompts', () => {
  test('builds the query with a trimmed cwd and the given limit', async () => {
    const spy = vi.fn((_p: string, _i?: RequestInit) =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([]) } as Response),
    );
    vi.stubGlobal('fetch', spy);
    const signal = new AbortController().signal;
    await getRecentPrompts('  /work/proj  ', signal, 10);
    expect(spy).toHaveBeenCalledWith('/api/tasks/recent-prompts?limit=10&cwd=%2Fwork%2Fproj', { signal });
  });

  test('omits cwd when blank and returns parsed entries', async () => {
    const entry = { prompt: 'p', cwd: '/r', at: 1, cwdMatch: false };
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve([entry]) } as Response),
    ));
    expect(await getRecentPrompts('   ')).toEqual([entry]);
  });

  test('fails closed to [] on a non-2xx', async () => {
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve([]) } as Response),
    ));
    expect(await getRecentPrompts('/r')).toEqual([]);
  });

  test('fails closed to [] on a malformed body', async () => {
    vi.stubGlobal('fetch', vi.fn(() =>
      Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ not: 'an array' }) } as Response),
    ));
    expect(await getRecentPrompts('/r')).toEqual([]);
  });

  test('fails closed to [] when the fetch rejects (abort / network)', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(new Error('aborted'))));
    expect(await getRecentPrompts('/r')).toEqual([]);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('getPlugins in-flight deduplication', () => {
  test('shares one in-flight request across concurrent callers and clears once settled', async () => {
    const first = deferred<Response>();
    const second = deferred<Response>();
    const spy = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    vi.stubGlobal('fetch', spy);

    const p1 = getPlugins();
    const p2 = getToolkitStatus();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('/api/plugins');

    first.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        plugins: [],
        toolkit: { pluginId: 'kookr-toolkit@kookr', installedVersion: '1.0.0', availableVersion: '1.0.0', stale: false },
      }),
    } as Response);

    const [res1, toolkit] = await Promise.all([p1, p2]);
    expect(res1.ok).toBe(true);
    expect(toolkit?.installedVersion).toBe('1.0.0');

    // Subsequent call after settlement issues a fresh request.
    const p3 = getPlugins();
    expect(spy).toHaveBeenCalledTimes(2);
    second.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ plugins: [], toolkit: null }),
    } as Response);
    expect((await p3).body.toolkit).toBeNull();
  });

  test('mutation clears the in-flight slot so a stale GET cannot clobber a newer read', async () => {
    const oldGet = deferred<Response>();
    const post = deferred<Response>();
    const newGet = deferred<Response>();
    const spy = vi.fn()
      .mockReturnValueOnce(oldGet.promise)
      .mockReturnValueOnce(post.promise)
      .mockReturnValueOnce(newGet.promise);
    vi.stubGlobal('fetch', spy);

    const rOld = getPlugins();
    const rMut = updatePlugin('kookr-toolkit@kookr');
    const rNew = getPlugins();
    expect(spy).toHaveBeenCalledTimes(3);

    oldGet.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ plugins: [], toolkit: { pluginId: 'old', installedVersion: '0.1.0', availableVersion: '0.2.0', stale: true } }),
    } as Response);
    await rOld;

    // A concurrent read while rNew is still pending joins rNew, not null.
    const rNewJoined = getPlugins();
    expect(spy).toHaveBeenCalledTimes(3);

    post.resolve({ ok: true, status: 200, json: () => Promise.resolve({ status: 'noop' }) } as Response);
    newGet.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ plugins: [], toolkit: { pluginId: 'new', installedVersion: '0.2.0', availableVersion: '0.2.0', stale: false } }),
    } as Response);

    await rMut;
    const [resA, resB] = await Promise.all([rNew, rNewJoined]);
    expect(resA.body.toolkit?.installedVersion).toBe('0.2.0');
    expect(resB.body.toolkit?.installedVersion).toBe('0.2.0');
  });
});

describe('getSettings in-flight deduplication', () => {
  test('shares one single-arg GET /api/settings across getSettings and getSettingsSnapshot', async () => {
    const gate = deferred<Response>();
    const spy = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', spy);

    const p1 = getSettings<{ replySnippets: string[] }>();
    const p2 = getSettingsSnapshot<{ replySnippets: string[] }>();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('/api/settings');

    gate.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ replySnippets: ['a'] }),
    } as Response);

    const [body, snapshot] = await Promise.all([p1, p2]);
    expect(body).toEqual({ replySnippets: ['a'] });
    expect(snapshot).toEqual({ ok: true, status: 200, body: { replySnippets: ['a'] } });
  });

  test('preserves strict throw for getSettings and null body for getSettingsSnapshot on bad JSON', async () => {
    const gate = deferred<Response>();
    const spy = vi.fn(() => gate.promise);
    vi.stubGlobal('fetch', spy);

    const pStrict = getSettings();
    const pSafe = getSettingsSnapshot();
    expect(spy).toHaveBeenCalledTimes(1);

    gate.resolve({
      ok: true,
      status: 200,
      json: () => Promise.reject(new SyntaxError('bad json')),
    } as Response);

    await expect(pStrict).rejects.toThrow('bad json');
    await expect(pSafe).resolves.toEqual({ ok: true, status: 200, body: null });
  });

  test('saveSettings invalidates an in-flight GET /api/settings', async () => {
    const oldGet = deferred<Response>();
    const put = deferred<Response>();
    const freshGet = deferred<Response>();
    const spy = vi.fn()
      .mockReturnValueOnce(oldGet.promise)
      .mockReturnValueOnce(put.promise)
      .mockReturnValueOnce(freshGet.promise);
    vi.stubGlobal('fetch', spy);

    const rOld = getSettings<{ v: number }>();
    const rPut = saveSettings<{ v: number }>({ v: 2 });
    const rFresh = getSettings<{ v: number }>();
    expect(spy).toHaveBeenCalledTimes(3);

    oldGet.resolve({ ok: true, status: 200, json: () => Promise.resolve({ v: 1 }) } as Response);
    put.resolve({ ok: true, status: 200, json: () => Promise.resolve({ v: 2 }) } as Response);
    freshGet.resolve({ ok: true, status: 200, json: () => Promise.resolve({ v: 2 }) } as Response);

    expect(await rOld).toEqual({ v: 1 });
    expect((await rPut).body).toEqual({ v: 2 });
    expect(await rFresh).toEqual({ v: 2 });
  });
});
