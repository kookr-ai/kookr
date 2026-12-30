import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { OssAttemptStore } from '../../core/oss-attempt-store.js';
import { LedgerAnalytics } from '../../core/ledger-analytics.js';
import { ProjectConfigStore } from '../../core/project-config-store.js';
import { TaskStore } from '../../core/tasks.js';
import { AttentionQueue } from '../../core/attention-queue.js';
import { Monitor } from '../../core/monitor.js';
import { registerProjectRoutes, filterDeadLocalProjects, filterTempLocalProjects, isUnderDir } from './project-routes.js';
import type { ProjectSummary } from '../../core/project-summary.js';
import type { RouteDeps } from './shared.js';

function mkApp(deps: Partial<RouteDeps>): Hono {
  const app = new Hono();
  registerProjectRoutes(app, deps as unknown as RouteDeps);
  return app;
}

function mkProjectDeps(deps: Partial<RouteDeps> & {
  taskStore: TaskStore;
  monitor: Monitor;
  ledgerAnalytics: LedgerAnalytics;
  projectConfigStore: ProjectConfigStore;
}): Partial<RouteDeps> {
  return {
    githubScanner: { getRepoHealthSnapshot: () => new Map() } as never,
    githubStateStore: { getReferences: () => [], isRefOpen: () => undefined } as never,
    ...deps,
  };
}

describe('GET /api/projects/contributions', () => {
  let tempDir: string;
  let store: OssAttemptStore;
  let ledgerAnalytics: LedgerAnalytics;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'proj-contrib-test-'));
    store = new OssAttemptStore(tempDir);
    ledgerAnalytics = new LedgerAnalytics(store);
    await store.load();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('returns [] when ossAttemptStore is not wired', async () => {
    const res = await mkApp({}).request('/api/projects/contributions');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  test('filters out scouted attempts when no ?project is passed', async () => {
    // Scouted — should be filtered out
    store.upsertScouted({
      repo: 'grafana/grafana',
      issueNumber: 1,
      issueUrl: 'https://github.com/grafana/grafana/issues/1',
    });
    // PR-keyed — should be returned
    store.upsertPr({
      repo: 'grafana/grafana',
      prNumber: 42,
      prUrl: 'https://github.com/grafana/grafana/pull/42',
      prTitle: 'Fix something',
      source: 'posttool_hook',
    });

    const res = await mkApp({ ossAttemptStore: store, ledgerAnalytics }).request('/api/projects/contributions');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].prNumber).toBe(42);
    expect(body[0].state).not.toBe('scouted');
  });

  test('returns recent attempts for a specific project when ?project is set', async () => {
    store.upsertPr({
      repo: 'grafana/grafana',
      prNumber: 1,
      prUrl: 'https://github.com/grafana/grafana/pull/1',
      prTitle: 'A',
      source: 'posttool_hook',
    });
    store.upsertPr({
      repo: 'denoland/deno',
      prNumber: 2,
      prUrl: 'https://github.com/denoland/deno/pull/2',
      prTitle: 'B',
      source: 'posttool_hook',
    });

    const res = await mkApp({ ossAttemptStore: store, ledgerAnalytics })
      .request('/api/projects/contributions?project=github.com/grafana/grafana');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].repo).toBe('grafana/grafana');
  });
});

describe('POST /api/projects/configs webhook routing', () => {
  let tempDir: string;
  let projectConfigStore: ProjectConfigStore;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'proj-config-route-test-'));
    projectConfigStore = new ProjectConfigStore(tempDir);
    await projectConfigStore.load();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('persists per-project webhook routing without URL or secret fields', async () => {
    const res = await mkApp({
      projectConfigStore,
      broadcastProjectSummaries: () => {},
    }).request('/api/projects/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: 'github.com/kookr-ai/kookr',
        webhook: {
          enabled: false,
          minSeverity: 'critical',
          url: 'https://receiver.example/secret',
          secret: 'do-not-leak',
        },
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      project: 'github.com/kookr-ai/kookr',
      webhook: {
        enabled: false,
        minSeverity: 'critical',
      },
    });
    expect(body.webhook).not.toHaveProperty('url');
    expect(body.webhook).not.toHaveProperty('secret');
    expect(projectConfigStore.getConfig('github.com/kookr-ai/kookr')?.webhook).toEqual({
      enabled: false,
      minSeverity: 'critical',
    });

    const reloaded = new ProjectConfigStore(tempDir);
    await reloaded.load();
    expect(reloaded.getConfig('github.com/kookr-ai/kookr')?.webhook).toEqual({
      enabled: false,
      minSeverity: 'critical',
    });
  });

  test('persists autoSyncOnManualLaunch and rejects a non-boolean value', async () => {
    const app = mkApp({ projectConfigStore, broadcastProjectSummaries: () => {} });

    const rejected = await app.request('/api/projects/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'local/lucy', autoSyncOnManualLaunch: 'yes' }),
    });
    expect(rejected.status).toBe(400);
    expect(projectConfigStore.getConfig('local/lucy')).toBeUndefined();

    const accepted = await app.request('/api/projects/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'local/lucy', autoSyncOnManualLaunch: true }),
    });
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).autoSyncOnManualLaunch).toBe(true);
    expect(projectConfigStore.getConfig('local/lucy')?.autoSyncOnManualLaunch).toBe(true);
  });

  test('POST automationEnabled false on local/lucy pauses the GitHub Lucy sibling sharing localPath', async () => {
    projectConfigStore.setConfig('github.com/jeanibarz/lucy', { localPath: '/tmp/lucy-checkout' });
    projectConfigStore.setConfig('local/lucy', { localPath: '/tmp/lucy-checkout' });
    const app = mkApp({ projectConfigStore, broadcastProjectSummaries: () => {} });

    const res = await app.request('/api/projects/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'local/lucy', automationEnabled: false }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()).automationEnabled).toBe(false);
    expect(projectConfigStore.getPausedProjectIds()).toEqual(new Set([
      'local/lucy',
      'github.com/jeanibarz/lucy',
    ]));
  });

  test('persists a zero-drain issue limit and rejects only the configured deployment ceiling', async () => {
    const unlimited = await mkApp({
      projectConfigStore,
      broadcastProjectSummaries: () => {},
    }).request('/api/projects/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'github.com/kookr-ai/unlimited', zeroDrainIssueLimit: -1 }),
    });
    expect(unlimited.status).toBe(200);
    expect((await unlimited.json()).zeroDrainIssueLimit).toBe(-1);

    const cappedStore = new ProjectConfigStore(tempDir, { maxZeroDrainIssueLimit: 1000 });
    await cappedStore.load();
    const app = mkApp({ projectConfigStore: cappedStore, broadcastProjectSummaries: () => {} });

    const accepted = await app.request('/api/projects/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'github.com/kookr-ai/maison', zeroDrainIssueLimit: 1000 }),
    });
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).zeroDrainIssueLimit).toBe(1000);

    const rejected = await app.request('/api/projects/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'github.com/kookr-ai/maison', zeroDrainIssueLimit: 1001 }),
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({ field: 'zeroDrainIssueLimit', maximum: 1000 });

    const unlimitedRejected = await app.request('/api/projects/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'github.com/kookr-ai/maison', zeroDrainIssueLimit: -1 }),
    });
    expect(unlimitedRejected.status).toBe(400);
    expect(await unlimitedRejected.json()).toMatchObject({ field: 'zeroDrainIssueLimit', maximum: 1000 });

    const invalid = await app.request('/api/projects/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'github.com/kookr-ai/maison', zeroDrainIssueLimit: 1.5 }),
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: expect.stringContaining('safe integer') });

    const belowSentinel = await app.request('/api/projects/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'github.com/kookr-ai/maison', zeroDrainIssueLimit: -2 }),
    });
    expect(belowSentinel.status).toBe(400);
    expect(await belowSentinel.json()).toMatchObject({ error: expect.stringContaining('-1') });
  });
});

describe('GET /api/projects', () => {
  let tempDir: string;
  let ossAttemptStore: OssAttemptStore;
  let ledgerAnalytics: LedgerAnalytics;
  let projectConfigStore: ProjectConfigStore;
  let taskStore: TaskStore;
  let monitor: Monitor;

  beforeEach(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'proj-route-test-'));
    ossAttemptStore = new OssAttemptStore(tempDir);
    ledgerAnalytics = new LedgerAnalytics(ossAttemptStore);
    projectConfigStore = new ProjectConfigStore(tempDir);
    taskStore = new TaskStore();
    monitor = new Monitor(taskStore, new AttentionQueue());
    await ossAttemptStore.load();
    await projectConfigStore.load();
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test('tracked=true returns explicitly tracked and local projects only', async () => {
    // Must live outside the OS temp dir: temp-dir local projects are pruned as junk.
    const liveLocalPath = process.cwd();
    projectConfigStore.setConfig('github.com/acme/tracked', { tracked: true });
    projectConfigStore.setConfig('github.com/acme/notes-only', { notes: 'config row, not tracked' });
    projectConfigStore.setConfig('local/live-local-work', { notes: 'local checkout', localPath: liveLocalPath });
    projectConfigStore.setConfig('local/dead-local-work', {
      notes: 'deleted checkout',
      localPath: join(tempDir, 'missing-local-work'),
    });

    const app = mkApp(mkProjectDeps({
      taskStore,
      monitor,
      ledgerAnalytics,
      projectConfigStore,
      getRegistryActiveProjects: () => ['github.com/registry/seeded'],
      skillDiscoveryState: { getProjects: () => ['github.com/skill/seeded'] } as never,
      projectSidebarStore: { getSeedProjects: () => ['github.com/sidebar/seeded'] } as never,
    }));

    const res = await app.request('/api/projects?tracked=true');

    expect(res.status).toBe(200);
    const body = await res.json() as Array<{ project: string }>;
    expect(body.map((project) => project.project).sort()).toEqual([
      'github.com/acme/tracked',
      'local/live-local-work',
    ]);
  });

  test('omits dead local projects by default', async () => {
    // Must live outside the OS temp dir: temp-dir local projects are pruned as junk.
    const liveLocalPath = process.cwd();
    projectConfigStore.setConfig('local/live-local-work', { notes: 'live checkout', localPath: liveLocalPath });
    projectConfigStore.setConfig('local/dead-local-work', {
      notes: 'deleted checkout',
      localPath: join(tempDir, 'missing-local-work'),
    });

    const app = mkApp(mkProjectDeps({
      taskStore,
      monitor,
      ledgerAnalytics,
      projectConfigStore,
    }));

    const res = await app.request('/api/projects');

    expect(res.status).toBe(200);
    const body = await res.json() as Array<{ project: string }>;
    expect(body.map((project) => project.project).sort()).toEqual(['local/live-local-work']);
  });
});

describe('filterDeadLocalProjects junk pruning', () => {
  const mk = (project: string, localPath: string | null | undefined, active = false) => ({
    project,
    localPath,
    recentTasks: active ? [{ taskId: 't', name: 'n', status: 'inProgress' }] : [],
  }) as unknown as ProjectSummary;
  const names = async (list: ProjectSummary[]) => (await filterDeadLocalProjects(list)).map((s) => s.project);

  test('drops a local project pointing at /tmp', async () => {
    expect(await names([mk('local/tmp', '/tmp')])).toEqual([]);
  });

  test('drops a local project under os.tmpdir()', async () => {
    expect(await names([mk('local/x', join(tmpdir(), 'whatever'))])).toEqual([]);
  });

  test('drops a local project with null or empty localPath', async () => {
    expect(await names([mk('local/a', null), mk('local/b', ''), mk('local/c', undefined)])).toEqual([]);
  });

  test('keeps a junk-path local project that has an active task', async () => {
    expect(await names([mk('local/tmp', '/tmp', true), mk('local/n', null, true)])).toEqual(['local/tmp', 'local/n']);
  });

  test('keeps non-local projects and live non-temp local paths', async () => {
    expect(await names([
      mk('github.com/a/b', null),
      mk('local/live', process.cwd()),
    ])).toEqual(['github.com/a/b', 'local/live']);
  });
});

describe('filterTempLocalProjects sync pruning (R6-F2)', () => {
  const mk = (project: string, localPath: string | null | undefined, active = false) => ({
    project,
    localPath,
    recentTasks: active ? [{ taskId: 't', name: 'n', status: 'inProgress' }] : [],
  }) as unknown as ProjectSummary;

  test('drops inactive local projects under /tmp or without a path while keeping active and real ones', () => {
    const out = filterTempLocalProjects([
      mk('local/tmp', '/tmp'),
      mk('local/claude-1000', '/tmp/claude-1000'),
      mk('local/blank', undefined),
      mk('local/active-tmp', '/tmp/active', true),
      mk('github.com/a/b', null),
      mk('local/live', process.cwd()),
    ]).map((s) => s.project);
    expect(out).toEqual(['local/active-tmp', 'github.com/a/b', 'local/live']);
  });
});

describe('isUnderDir path boundary', () => {
  // The single most error-prone line in the temp-prune: a naive
  // `startsWith('/tmp')` would wrongly classify `/tmpfoo` as under `/tmp`.
  test('a sibling whose name shares the prefix is NOT under the dir', () => {
    expect(isUnderDir('/tmpfoo', '/tmp')).toBe(false);
    expect(isUnderDir('/tmp-backup', '/tmp')).toBe(false);
  });
  test('the dir itself and its descendants ARE under it', () => {
    expect(isUnderDir('/tmp', '/tmp')).toBe(true);
    expect(isUnderDir('/tmp/project', '/tmp')).toBe(true);
    expect(isUnderDir(`${join('/tmp', 'a', 'b')}`, '/tmp')).toBe(true);
  });
  test('a trailing separator on the dir is handled', () => {
    expect(isUnderDir('/tmp/x', `/tmp${sep}`)).toBe(true);
    expect(isUnderDir('/tmpfoo', `/tmp${sep}`)).toBe(false);
  });
});

describe('POST /api/projects/configs non-object body (issue #4358)', () => {
  test.each(['null', '[]', '{"a":'])('body %s returns 400', async (raw) => {
    const res = await mkApp({
      projectConfigStore: {} as never,
      broadcastProjectSummaries: () => {},
    }).request('/api/projects/configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: raw,
    });
    expect(res.status).toBe(400);
  });
});

describe('filterTempLocalProjects with a starting task', () => {
  test('keeps a local project whose only task is still starting', () => {
    const summary = {
      project: 'local/x', localPath: undefined, activeAgents: 1,
      recentTasks: [{ taskId: 't', name: 'n', status: 'open' }],
    } as unknown as ProjectSummary;

    expect(filterTempLocalProjects([summary])).toEqual([summary]);
  });

  test('drops inactive local projects under /.kookr/playbook-state while keeping active tasks and prefix siblings', () => {
    const mk = (project: string, localPath: string, active = false) => ({
      project,
      localPath,
      recentTasks: active ? [{ taskId: 't', name: 'n', status: 'inProgress' }] : [],
    }) as unknown as ProjectSummary;

    const out = filterTempLocalProjects([
      mk('local/ps-root', '/home/user/.kookr/playbook-state'),
      mk('local/ps-run', '/home/user/.kookr/playbook-state/run-42'),
      mk('local/ps-win', 'C:\\Users\\user\\.kookr\\playbook-state\\run-9'),
      mk('local/ps-dot', '/home/user/.kookr/./playbook-state'),
      mk('local/ps-double-slash', '/home/user/.kookr//playbook-state/run-2'),
      mk('local/ps-escape', '/home/user/.kookr/playbook-state/../real-repo'),
      mk('local/ps-active', '/home/user/.kookr/playbook-state/live', true),
      mk('local/ps-sibling', '/home/user/.kookr/playbook-state-backup'),
      mk('github.com/org/ps', '/home/user/.kookr/playbook-state/run-1'),
    ]).map((s) => s.project);

    expect(out).toEqual(['local/ps-escape', 'local/ps-active', 'local/ps-sibling', 'github.com/org/ps']);
  });
});
