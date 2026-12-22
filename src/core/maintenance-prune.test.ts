import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, mkdir, unlink, writeFile, readFile, stat, utimes, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { planAndPruneMaintenance, PRESERVED_STORES } from './maintenance-prune.js';
import { TaskSqliteStore } from './task-sqlite-store.js';
import type { Task } from './tasks.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
// Fixed "now" so age math is deterministic regardless of wall clock.
const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const now = () => NOW;
const daysAgo = (n: number) => new Date(NOW - n * MS_PER_DAY).toISOString();

interface SeedSession {
  tmuxSession: string;
  lastEventAt?: number;
}
interface SeedTask {
  id: string;
  status: string;
  updatedAt?: string;
  terminatedAt?: string;
  createdAt?: string;
  sessions: SeedSession[];
}

describe('planAndPruneMaintenance', () => {
  let dataDir: string;
  let hooksDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'kookr-maint-'));
    hooksDir = join(dataDir, 'hooks');
    await mkdir(hooksDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true });
  });

  async function writeTasks(tasks: SeedTask[]): Promise<void> {
    await writeFile(
      join(dataDir, 'tasks.json'),
      JSON.stringify({ version: 2, lifetimeSpendUsd: 0, tasks }),
      'utf8',
    );
  }

  async function writeHook(tmuxSession: string, mtimeDaysAgo?: number): Promise<string> {
    const path = join(hooksDir, `${tmuxSession}.jsonl`);
    await writeFile(path, `{"event":"Stop","session":"${tmuxSession}"}\n`, 'utf8');
    if (mtimeDaysAgo !== undefined) {
      const when = new Date(NOW - mtimeDaysAgo * MS_PER_DAY);
      await utimes(path, when, when);
    }
    return path;
  }

  async function writeDataFile(fileName: string, contents: string, mtimeDaysAgo?: number): Promise<string> {
    const path = join(dataDir, fileName);
    await writeFile(path, contents, 'utf8');
    if (mtimeDaysAgo !== undefined) {
      const when = new Date(NOW - mtimeDaysAgo * MS_PER_DAY);
      await utimes(path, when, when);
    }
    return path;
  }

  async function writeAtomicTemp(fileName: string, mtimeDaysAgo: number): Promise<string> {
    const path = join(dataDir, fileName);
    await writeFile(path, 'orphaned temp data\n', 'utf8');
    const when = new Date(NOW - mtimeDaysAgo * MS_PER_DAY);
    await utimes(path, when, when);
    return path;
  }

  /** Flat reaper report under `reports/` (first-hook-miss / hung-task / …). */
  async function writeReport(fileName: string, mtimeDaysAgo?: number): Promise<string> {
    const reportsDir = join(dataDir, 'reports');
    await mkdir(reportsDir, { recursive: true });
    const path = join(reportsDir, fileName);
    await writeFile(path, `# report\n${fileName}\n`, 'utf8');
    if (mtimeDaysAgo !== undefined) {
      const when = new Date(NOW - mtimeDaysAgo * MS_PER_DAY);
      await utimes(path, when, when);
    }
    return path;
  }

  async function writeActivity(session: string, opts: { rotated?: boolean; mtimeDaysAgo?: number } = {}): Promise<string> {
    const activityDir = join(dataDir, 'activity');
    await mkdir(activityDir, { recursive: true });
    const path = join(activityDir, `${session}.jsonl${opts.rotated ? '.1' : ''}`);
    await writeFile(path, `{"envelope":{"kookrSessionId":"${session}"}}\n`, 'utf8');
    if (opts.mtimeDaysAgo !== undefined) {
      const when = new Date(NOW - opts.mtimeDaysAgo * MS_PER_DAY);
      await utimes(path, when, when);
    }
    return path;
  }

  async function writePlaybookRun(playbook: string, runKey: string, mtimeDaysAgo?: number): Promise<string> {
    const runDir = join(dataDir, 'playbook-state', playbook, runKey);
    await mkdir(join(runDir, 'recommendations'), { recursive: true });
    await writeFile(join(runDir, 'state.json'), `{"runKey":"${runKey}"}`, 'utf8');
    await writeFile(join(runDir, 'recommendations', 'report.md'), '# report\n', 'utf8');
    if (mtimeDaysAgo !== undefined) {
      const when = new Date(NOW - mtimeDaysAgo * MS_PER_DAY);
      // Set mtime on the run dir itself — that is what the planner ages by.
      await utimes(runDir, when, when);
    }
    return runDir;
  }

  const exists = async (path: string): Promise<boolean> =>
    stat(path).then(() => true).catch(() => false);

  test('removes hook logs for aged completed-task artifacts', async () => {
    await writeTasks([
      { id: 't-aged', status: 'completed', updatedAt: daysAgo(45), sessions: [{ tmuxSession: 'kookr-aged' }] },
    ]);
    const hookPath = await writeHook('kookr-aged');

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned).toHaveLength(1);
    expect(result.planned[0]).toMatchObject({
      kind: 'hook-log',
      reason: 'completed-task-aged',
      taskId: 't-aged',
      tmuxSession: 'kookr-aged',
    });
    expect(result.removed).toHaveLength(1);
    expect(result.reclaimedBytes).toBeGreaterThan(0);
    expect(await exists(hookPath)).toBe(false);
  });

  test('preserves artifacts for active and recent tasks', async () => {
    await writeTasks([
      // active task — never eligible regardless of age
      { id: 't-active', status: 'inProgress', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-active' }] },
      // completed but recent — under the threshold
      { id: 't-recent', status: 'completed', updatedAt: daysAgo(5), sessions: [{ tmuxSession: 'kookr-recent' }] },
    ]);
    const activePath = await writeHook('kookr-active');
    const recentPath = await writeHook('kookr-recent');

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned).toHaveLength(0);
    expect(result.removed).toHaveLength(0);
    expect(await exists(activePath)).toBe(true);
    expect(await exists(recentPath)).toBe(true);
  });

  test('dry-run reports planned removals without mutating', async () => {
    await writeTasks([
      { id: 't-aged', status: 'terminated', terminatedAt: daysAgo(60), sessions: [{ tmuxSession: 'kookr-aged' }] },
    ]);
    const hookPath = await writeHook('kookr-aged');

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, dryRun: true, now });

    expect(result.dryRun).toBe(true);
    expect(result.planned).toHaveLength(1);
    expect(result.removed).toHaveLength(0);
    expect(result.reclaimedBytes).toBeGreaterThan(0); // reclaimable
    expect(await exists(hookPath)).toBe(true); // untouched
  });

  test('clean state is a silent no-op', async () => {
    await writeTasks([]);
    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(result.planned).toHaveLength(0);
    expect(result.removed).toHaveLength(0);
    expect(result.reclaimedBytes).toBe(0);
    expect(result.warnings).toHaveLength(0);
  });

  test('missing hooks directory is a no-op (no tasks dir either)', async () => {
    await rm(hooksDir, { recursive: true, force: true });
    await writeTasks([]);
    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(result.planned).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
  });

  test('is idempotent — a second run finds nothing left to prune', async () => {
    await writeTasks([
      { id: 't-aged', status: 'completed', updatedAt: daysAgo(45), sessions: [{ tmuxSession: 'kookr-aged' }] },
    ]);
    await writeHook('kookr-aged');

    const first = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(first.removed).toHaveLength(1);

    const second = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(second.planned).toHaveLength(0);
    expect(second.removed).toHaveLength(0);
  });

  async function writeRotatedHook(tmuxSession: string, generation: number, mtimeDaysAgo?: number): Promise<string> {
    const path = join(hooksDir, `${tmuxSession}.jsonl.${generation}`);
    await writeFile(path, `{"event":"PostToolUse","session":"${tmuxSession}","gen":${generation}}\n`, 'utf8');
    if (mtimeDaysAgo !== undefined) {
      const when = new Date(NOW - mtimeDaysAgo * MS_PER_DAY);
      await utimes(path, when, when);
    }
    return path;
  }

  test('prunes rotated hook-log generations alongside the base for an aged completed task (#1433)', async () => {
    await writeTasks([
      { id: 't-aged', status: 'completed', updatedAt: daysAgo(45), sessions: [{ tmuxSession: 'kookr-aged' }] },
    ]);
    const base = await writeHook('kookr-aged');
    const g1 = await writeRotatedHook('kookr-aged', 1);
    const g2 = await writeRotatedHook('kookr-aged', 2);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.removed).toHaveLength(3);
    const generations = result.planned
      .filter((p) => p.kind === 'hook-log')
      .map((p) => (p as { generation?: number }).generation);
    // Base file carries no generation; the two rotated segments carry 1 and 2.
    expect(generations.filter((g) => g === undefined)).toHaveLength(1);
    expect(generations.filter((g) => typeof g === 'number').sort()).toEqual([1, 2]);
    for (const p of result.planned) {
      expect(p).toMatchObject({ kind: 'hook-log', reason: 'completed-task-aged', taskId: 't-aged', tmuxSession: 'kookr-aged' });
    }
    expect(await exists(base)).toBe(false);
    expect(await exists(g1)).toBe(false);
    expect(await exists(g2)).toBe(false);
  });

  test('never prunes rotated generations of an active session (#1433)', async () => {
    await writeTasks([
      { id: 't-live', status: 'inProgress', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-live' }] },
    ]);
    const base = await writeHook('kookr-live');
    const g1 = await writeRotatedHook('kookr-live', 1);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned).toHaveLength(0);
    expect(await exists(base)).toBe(true);
    expect(await exists(g1)).toBe(true);
  });

  test('prunes aged orphan rotated generations by mtime (#1433)', async () => {
    await writeTasks([]); // no task references this session
    const agedGen = await writeRotatedHook('kookr-orphan-old', 1, 60);
    const freshGen = await writeRotatedHook('kookr-orphan-new', 1, 2);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned).toHaveLength(1);
    expect(result.planned[0]).toMatchObject({ reason: 'orphan-aged', tmuxSession: 'kookr-orphan-old', generation: 1 });
    expect(await exists(agedGen)).toBe(false);
    expect(await exists(freshGen)).toBe(true);
  });

  test('prunes aged orphan hook logs but preserves recent orphans', async () => {
    await writeTasks([]); // no task references either file
    const agedOrphan = await writeHook('kookr-orphan-old', 60);
    const freshOrphan = await writeHook('kookr-orphan-new', 2);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned).toHaveLength(1);
    expect(result.planned[0]).toMatchObject({ reason: 'orphan-aged', tmuxSession: 'kookr-orphan-old' });
    expect(result.planned[0].taskId).toBeUndefined();
    expect(await exists(agedOrphan)).toBe(false);
    expect(await exists(freshOrphan)).toBe(true);
  });

  test('a session shared with an active task is never pruned', async () => {
    // Same tmuxSession name appears on both an aged-terminal task and an active task.
    await writeTasks([
      { id: 't-done', status: 'completed', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-shared' }] },
      { id: 't-live', status: 'inProgress', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-shared' }] },
    ]);
    const path = await writeHook('kookr-shared');

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned).toHaveLength(0);
    expect(await exists(path)).toBe(true);
  });

  test('uses the latest session lastEventAt when it is more recent than updatedAt', async () => {
    // updatedAt is old, but a session event is recent → task is NOT aged out.
    await writeTasks([
      {
        id: 't-touch',
        status: 'completed',
        updatedAt: daysAgo(90),
        sessions: [{ tmuxSession: 'kookr-touch', lastEventAt: NOW - 3 * MS_PER_DAY }],
      },
    ]);
    const path = await writeHook('kookr-touch');

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned).toHaveLength(0);
    expect(await exists(path)).toBe(true);
  });

  test('unreadable tasks.json prunes nothing and warns', async () => {
    await writeFile(join(dataDir, 'tasks.json'), '{ this is not json', 'utf8');
    const orphan = await writeHook('kookr-orphan-old', 90);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned).toHaveLength(0);
    expect(result.removed).toHaveLength(0);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(await exists(orphan)).toBe(true); // safety: nothing deleted when state is unknown
  });

  test('leaves non-hook stores intact and documents them as preserved', async () => {
    await writeTasks([
      { id: 't-aged', status: 'completed', updatedAt: daysAgo(45), sessions: [{ tmuxSession: 'kookr-aged' }] },
    ]);
    await writeHook('kookr-aged');
    // Seed sibling stores the sweep must never touch.
    await writeFile(join(dataDir, 'detection-stats.json'), '{"schemaVersion":"detection-stats.v1"}', 'utf8');
    await writeFile(join(dataDir, 'oss-attempts.json'), '{"attempts":[]}', 'utf8');
    await mkdir(join(dataDir, 'activity'), { recursive: true });
    await writeFile(join(dataDir, 'activity', 'sess.jsonl'), '{}\n', 'utf8');

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.removed).toHaveLength(1); // only the aged hook log
    expect(await exists(join(dataDir, 'detection-stats.json'))).toBe(true);
    expect(await exists(join(dataDir, 'oss-attempts.json'))).toBe(true);
    expect(await exists(join(dataDir, 'activity', 'sess.jsonl'))).toBe(true);
    expect(await exists(join(dataDir, 'tasks.json'))).toBe(true);
    expect(result.preserved).toEqual([...PRESERVED_STORES]);
    expect(result.preserved.length).toBeGreaterThan(0);
  });

  test('prunes aged server.log generations without deleting the current log', async () => {
    await writeTasks([]);
    const current = await writeDataFile('server.log', 'current\n', 90);
    const agedGeneration = await writeDataFile('server.log.1', 'old\n', 60);
    const recentGeneration = await writeDataFile('server.log.2', 'recent\n', 2);
    const nonGeneration = await writeDataFile('server.log.previous', 'manual copy\n', 90);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned).toHaveLength(1);
    expect(result.planned[0]).toMatchObject({
      kind: 'server-log-generation',
      reason: 'server-log-generation-aged',
      generation: 1,
    });
    expect(await exists(agedGeneration)).toBe(false);
    expect(await exists(current)).toBe(true);
    expect(await exists(recentGeneration)).toBe(true);
    expect(await exists(nonGeneration)).toBe(true);
  });

  test('dry-run reports aged server.log generations without deleting them', async () => {
    await writeTasks([]);
    const agedGeneration = await writeDataFile('server.log.3', 'old\n', 60);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, dryRun: true, now });

    expect(result.planned).toHaveLength(1);
    expect(result.planned[0]).toMatchObject({ kind: 'server-log-generation', generation: 3 });
    expect(result.removed).toHaveLength(0);
    expect(result.reclaimedBytes).toBeGreaterThan(0);
    expect(await exists(agedGeneration)).toBe(true);
  });

  test('prunes aged first-hook-miss reports and retains recent ones (#2233)', async () => {
    await writeTasks([]);
    const aged = await writeReport(
      'first-hook-miss-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-2026-04-01T00-00-00-000Z.md',
      45,
    );
    const recent = await writeReport(
      'first-hook-miss-11111111-2222-3333-4444-555555555555-2026-05-28T12-00-00-000Z.md',
      3,
    );
    // Non-matching siblings in reports/ must never be candidates.
    const hungAged = await writeReport(
      'hung-task-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-2026-04-01T00-00-00-000Z.md',
      60,
    );
    const otherMd = await writeReport('notes.md', 90);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    const missPlanned = result.planned.filter((p) => p.kind === 'first-hook-miss-report');
    expect(missPlanned).toHaveLength(1);
    expect(missPlanned[0]).toMatchObject({
      kind: 'first-hook-miss-report',
      reason: 'first-hook-miss-report-aged',
      fileName: 'first-hook-miss-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-2026-04-01T00-00-00-000Z.md',
      ageDays: 45,
    });
    expect(result.removed).toHaveLength(1);
    expect(await exists(aged)).toBe(false);
    expect(await exists(recent)).toBe(true);
    expect(await exists(hungAged)).toBe(true);
    expect(await exists(otherMd)).toBe(true);
  });

  test('dry-run lists aged first-hook-miss candidates without deleting them (#2233)', async () => {
    await writeTasks([]);
    const aged = await writeReport(
      'first-hook-miss-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-2026-03-01T00-00-00-000Z.md',
      60,
    );
    const hungAged = await writeReport(
      'hung-task-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-2026-03-01T00-00-00-000Z.md',
      60,
    );

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, dryRun: true, now });

    expect(result.dryRun).toBe(true);
    expect(result.planned.filter((p) => p.kind === 'first-hook-miss-report')).toHaveLength(1);
    expect(result.planned[0]).toMatchObject({
      kind: 'first-hook-miss-report',
      reason: 'first-hook-miss-report-aged',
    });
    expect(result.removed).toHaveLength(0);
    expect(result.reclaimedBytes).toBeGreaterThan(0);
    expect(await exists(aged)).toBe(true);
    expect(await exists(hungAged)).toBe(true);
  });

  test('malformed tasks.json still prunes aged first-hook-miss reports (#2233)', async () => {
    await writeFile(join(dataDir, 'tasks.json'), '{ this is not json', 'utf8');
    const aged = await writeReport(
      'first-hook-miss-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-2026-03-01T00-00-00-000Z.md',
      60,
    );
    const orphan = await writeHook('kookr-orphan-old', 90);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.warnings.join('\n')).toMatch(/task state \(tasks\.sqlite \/ tasks\.json\) is missing, unreadable or malformed/);
    expect(result.planned.filter((p) => p.kind === 'first-hook-miss-report')).toHaveLength(1);
    expect(await exists(aged)).toBe(false);
    expect(await exists(orphan)).toBe(true); // session-keyed still skipped
  });

  test('malformed tasks.json still allows server.log generation pruning', async () => {
    await writeFile(join(dataDir, 'tasks.json'), '{ this is not json', 'utf8');
    const orphan = await writeHook('kookr-orphan-old', 90);
    const agedGeneration = await writeDataFile('server.log.1', 'old\n', 60);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.warnings.join('\n')).toMatch(/task state \(tasks\.sqlite \/ tasks\.json\) is missing, unreadable or malformed/);
    expect(result.planned).toHaveLength(1);
    expect(result.planned[0]).toMatchObject({ kind: 'server-log-generation' });
    expect(await exists(orphan)).toBe(true);
    expect(await exists(agedGeneration)).toBe(false);
  });

  test('absent task state (no tasks.sqlite, no tasks.json) fails closed (#4354)', async () => {
    // Neither store on disk means "cannot tell live sessions from dead ones",
    // not "zero tasks": an aged hook log must survive.
    const orphan = await writeHook('kookr-orphan-old', 60);
    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(result.warnings.join('\n')).toMatch(/is missing, unreadable or malformed/);
    expect(result.planned.filter((p) => p.kind === 'hook-log')).toHaveLength(0);
    expect(await exists(orphan)).toBe(true);
  });

  describe('SQLite task store (#4354)', () => {
    async function seedSqlite(tasks: SeedTask[]): Promise<void> {
      const store = new TaskSqliteStore(join(dataDir, 'tasks.sqlite'));
      try {
        store.flush({
          tasks: tasks.map((t) => ({
            agentType: 'claude',
            createdAt: new Date(t.createdAt ?? daysAgo(100)),
            ...t,
            updatedAt: new Date(t.updatedAt ?? daysAgo(100)),
          }) as unknown as Task),
          deletedTaskIds: [],
        });
      } finally {
        store.close();
      }
    }

    test('reads active sessions from tasks.sqlite and keeps a live session\'s hook, activity and playbook state', async () => {
      // Default SQLite data dir: no tasks.json at all, as after migration.
      await seedSqlite([
        { id: 'run-live', status: 'inProgress', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-live' }] },
        { id: 't-done', status: 'completed', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-done' }] },
      ]);
      const liveHook = await writeHook('kookr-live', 90);
      const liveActivity = await writeActivity('kookr-live', { mtimeDaysAgo: 90 });
      const liveRun = await writePlaybookRun('scout', 'run-live', 90);
      const doneHook = await writeHook('kookr-done', 90);

      const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now, env: {} });

      expect(result.warnings).toHaveLength(0);
      expect(await exists(liveHook)).toBe(true);
      expect(await exists(liveActivity)).toBe(true);
      expect(await exists(liveRun)).toBe(true);
      // The sweep still works: the aged terminal task's hook log is removed.
      expect(result.removed.map((r) => r.path)).toEqual([doneHook]);
      expect(await exists(doneHook)).toBe(false);
    });

    test('tasks.sqlite wins over a stale tasks.json in SQLite mode', async () => {
      await seedSqlite([
        { id: 't-live', status: 'inProgress', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-live' }] },
      ]);
      // A stale json that no longer knows about the live task.
      await writeTasks([]);
      const liveHook = await writeHook('kookr-live', 90);

      const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now, env: {} });

      expect(result.planned.filter((p) => p.kind === 'hook-log')).toHaveLength(0);
      expect(await exists(liveHook)).toBe(true);
    });

    test('KOOKR_TASK_STORE=json reads tasks.json and ignores tasks.sqlite', async () => {
      await seedSqlite([
        { id: 't-live', status: 'inProgress', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-live' }] },
      ]);
      await writeTasks([
        { id: 't-done', status: 'completed', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-live' }] },
      ]);
      const hook = await writeHook('kookr-live', 90);

      const result = await planAndPruneMaintenance({
        dataDir, maxAgeDays: 30, now, env: { KOOKR_TASK_STORE: 'json' },
      });

      expect(result.removed.map((r) => r.path)).toEqual([hook]);
    });

    test('an unreadable tasks.sqlite fails closed', async () => {
      await writeFile(join(dataDir, 'tasks.sqlite'), 'not a sqlite database', 'utf8');
      await writeTasks([]); // a json fallback must not be used when the DB exists
      const orphan = await writeHook('kookr-orphan-old', 60);

      const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now, env: {} });

      expect(result.warnings.join('\n')).toMatch(/is missing, unreadable or malformed/);
      expect(await exists(orphan)).toBe(true);
    });

    test('a corrupt task row in tasks.sqlite fails closed', async () => {
      await seedSqlite([
        { id: 't-done', status: 'completed', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-done' }] },
      ]);
      const db = new Database(join(dataDir, 'tasks.sqlite'));
      db.prepare('UPDATE tasks SET data = ? WHERE id = ?').run('{ not json', 't-done');
      db.close();
      const hook = await writeHook('kookr-done', 90);

      const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now, env: {} });

      expect(result.warnings.join('\n')).toMatch(/is missing, unreadable or malformed/);
      expect(await exists(hook)).toBe(true);
    });
  });

  test('skips a non-regular-file entry that looks like a hook log', async () => {
    await writeTasks([
      { id: 't-aged', status: 'completed', updatedAt: daysAgo(45), sessions: [{ tmuxSession: 'kookr-dir' }] },
    ]);
    // A directory named like a hook file must never be treated as removable.
    await mkdir(join(hooksDir, 'kookr-dir.jsonl'), { recursive: true });
    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(result.planned).toHaveLength(0);
    expect(await exists(join(hooksDir, 'kookr-dir.jsonl'))).toBe(true);
  });

  test('accepts ISO-string session lastEventAt', async () => {
    await writeTasks([
      {
        id: 't-touch',
        status: 'completed',
        updatedAt: daysAgo(90),
        // lastEventAt as an ISO string (not ms) — recent, so the task is not aged.
        sessions: [{ tmuxSession: 'kookr-touch', lastEventAt: daysAgo(3) as unknown as number }],
      },
    ]);
    await writeHook('kookr-touch');
    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(result.planned).toHaveLength(0);
  });

  test('rejects a non-positive maxAgeDays', async () => {
    await writeTasks([]);
    await expect(planAndPruneMaintenance({ dataDir, maxAgeDays: 0, now })).rejects.toThrow(/positive/);
  });

  // ---------------------------------------------------------------------------
  // Root-level atomic-write temporary-file reclamation (issue #2805)
  // ---------------------------------------------------------------------------

  test('reclaims stale allowlisted root temp files while preserving fresh and unknown names', async () => {
    await writeTasks([]);
    const stale = await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174000', 20);
    const fresh = await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174001', 2);
    const unknown = await writeAtomicTemp('.tmp-not-an-atomic-writer', 90);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(1);
    expect(result.removed.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(1);
    expect(result.removed[0]).toMatchObject({
      kind: 'atomic-write-temp',
      reason: 'atomic-write-temp-aged',
      bytes: expect.any(Number),
    });
    expect(result.atomicWriteTempSweep).toMatchObject({
      plannedCount: 1,
      removedCount: 1,
      reclaimableBytes: expect.any(Number),
      reclaimedBytes: expect.any(Number),
    });
    expect(await exists(stale)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    expect(await exists(unknown)).toBe(true);
  });

  test('recognizes each supported root atomic-write naming pattern', async () => {
    await writeTasks([]);
    const names = [
      '.tmp-12345',
      'effort-split.jsonl.tmp-12345-1700000000000',
      'detection-stats.json.tmp-12345',
      'last-good-health.json.tmp-12345',
      'timer-health.state.json.tmp-12345',
      'finding-evidence-review-queue.json.12345.1700000000000.tmp',
      '.achievements-123e4567-e89b-12d3-a456-426614174000.tmp',
      '.schedules-123e4567-e89b-12d3-a456-426614174000.tmp',
      '.schedule-rollups-123e4567-e89b-12d3-a456-426614174000.tmp',
      '.resource-watchdog-state.0123456789ab.tmp',
      'hook-replay-checkpoints.json.tmp',
      'audit.snapshot.json.12345.tmp',
      'relay-connection.json.12345.1700000000000.tmp',
      '.node-id.12345.1700000000000.tmp',
      '.node-epoch.12345.1700000000000.tmp',
    ];
    for (const name of names) await writeAtomicTemp(name, 20);

    const result = await planAndPruneMaintenance({
      dataDir,
      maxAgeDays: 30,
      now,
      openFileChecker: async (paths) => new Map(paths.map((path) => [path, 'closed'] as const)),
    });

    expect(result.planned.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(names.length);
    expect(result.removed.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(names.length);
  });

  test('dry-run reports stale root temp files without removing them', async () => {
    await writeTasks([]);
    const stale = await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174002', 20);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, dryRun: true, now });

    expect(result.planned.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(1);
    expect(result.removed).toHaveLength(0);
    expect(result.atomicWriteTempSweep).toMatchObject({
      plannedCount: 1,
      removedCount: 0,
      reclaimableBytes: expect.any(Number),
      reclaimedBytes: 0,
    });
    expect(await exists(stale)).toBe(true);
  });

  test('does not treat case variants or near-miss names as Kookr temps', async () => {
    await writeTasks([]);
    const names = ['.tmp-write', '.tmp-prune', '.TMP-WRITE', '.tmp-WRITE', 'audit.SNAPSHOT.json.12345.tmp', '.tmp-operator-note'];
    for (const name of names) await writeAtomicTemp(name, 20);

    const result = await planAndPruneMaintenance({
      dataDir,
      maxAgeDays: 30,
      now,
      openFileChecker: async (paths) => new Map(paths.map((path) => [path, 'closed'] as const)),
    });

    expect(result.planned.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(0);
    for (const name of names) expect(await exists(join(dataDir, name))).toBe(true);
  });

  test('retains a stale root temp file held open by a live process', async () => {
    await writeTasks([]);
    const stale = await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174003', 20);
    const handle = await open(stale, 'r');
    try {
      const result = await planAndPruneMaintenance({
        dataDir,
        maxAgeDays: 30,
        now,
      });

      expect(result.planned.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(0);
      expect(result.atomicWriteTempSweep!.skippedOpenCount).toBe(1);
      expect(result.atomicWriteTempSweep!.skippedSafetyCheckCount).toBe(0);
      expect(await exists(stale)).toBe(true);
    } finally {
      await handle.close();
    }
  });

  test('handles a mixed real open and closed lsof batch', async () => {
    await writeTasks([]);
    const openPath = await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174008', 20);
    const closedPath = await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174009', 20);
    const handle = await open(openPath, 'r');
    try {
      const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

      expect(result.atomicWriteTempSweep).toMatchObject({
        skippedOpenCount: 1,
        skippedSafetyCheckCount: 0,
        removedCount: 1,
      });
      expect(await exists(openPath)).toBe(true);
      expect(await exists(closedPath)).toBe(false);
    } finally {
      await handle.close();
    }
  });

  test('fails closed when open-file verification is unavailable', async () => {
    await writeTasks([]);
    const stale = await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174005', 20);

    const result = await planAndPruneMaintenance({
      dataDir,
      maxAgeDays: 30,
      now,
      openFileChecker: async (paths) => new Map(paths.map((path) => [path, 'unknown'] as const)),
    });

    expect(result.planned.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(0);
    expect(result.atomicWriteTempSweep).toMatchObject({ skippedOpenCount: 0, skippedSafetyCheckCount: 1 });
    expect(result.warnings.join('\n')).toMatch(/open.*preserving/i);
    expect(await exists(stale)).toBe(true);
  });

  test('rechecks each planned temp immediately before deletion', async () => {
    await writeTasks([]);
    const stale = await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174006', 20);
    let checks = 0;

    const result = await planAndPruneMaintenance({
      dataDir,
      maxAgeDays: 30,
      now,
      openFileChecker: async (paths) => {
        checks += 1;
        const state = checks === 1 ? 'closed' : 'open';
        return new Map(paths.map((path) => [path, state] as const));
      },
    });

    expect(checks).toBe(2);
    expect(result.planned.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(1);
    expect(result.removed.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(0);
    expect(result.atomicWriteTempSweep!.skippedOpenCount).toBe(1);
    expect(await exists(stale)).toBe(true);
  });

  test('does not audit a temp that disappeared before unlink as removed', async () => {
    await writeTasks([]);
    const stale = await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174007', 20);
    let checks = 0;

    const result = await planAndPruneMaintenance({
      dataDir,
      maxAgeDays: 30,
      now,
      openFileChecker: async (paths) => {
        checks += 1;
        if (checks === 2) await unlink(stale);
        return new Map(paths.map((path) => [path, 'closed'] as const));
      },
    });

    expect(checks).toBe(2);
    expect(result.removed.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(0);
    expect(result.atomicWriteTempSweep).toMatchObject({ removedCount: 0, reclaimedBytes: 0 });
    expect(result.reclaimedBytes).toBe(0);
  });

  test('is repeatable after removing stale root temp files', async () => {
    await writeTasks([]);
    await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174004', 20);

    const openFileChecker = async (paths: readonly string[]) =>
      new Map(paths.map((path) => [path, 'closed'] as const));
    const first = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now, openFileChecker });
    const second = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now, openFileChecker });

    expect(first.removed.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(1);
    expect(second.planned.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(0);
    expect(second.removed).toHaveLength(0);
    expect(second.atomicWriteTempSweep).toMatchObject({ plannedCount: 0, removedCount: 0, reclaimedBytes: 0 });
  });

  test('tolerates a bare task array (legacy shape)', async () => {
    await writeFile(
      join(dataDir, 'tasks.json'),
      JSON.stringify([{ id: 't-aged', status: 'completed', updatedAt: daysAgo(45), sessions: [{ tmuxSession: 'kookr-aged' }] }]),
      'utf8',
    );
    await writeHook('kookr-aged');

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(result.removed).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // Activity-ledger orphan GC (idea-scout rank 1)
  // ---------------------------------------------------------------------------

  test('removes aged orphan activity-ledger files (primary + rotated companion)', async () => {
    await writeTasks([]); // no task references this session
    const primary = await writeActivity('kookr-orphan', { mtimeDaysAgo: 60 });
    const rotated = await writeActivity('kookr-orphan', { rotated: true, mtimeDaysAgo: 60 });

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    const activity = result.planned.filter((p) => p.kind === 'activity-ledger');
    expect(activity).toHaveLength(2);
    expect(activity.every((p) => p.reason === 'orphan-aged')).toBe(true);
    expect(activity.every((p) => p.taskId === undefined)).toBe(true);
    expect(await exists(primary)).toBe(false);
    expect(await exists(rotated)).toBe(false);
  });

  test('removes activity-ledger files for aged completed tasks and maps the task id', async () => {
    await writeTasks([
      { id: 't-done', status: 'completed', updatedAt: daysAgo(45), sessions: [{ tmuxSession: 'kookr-done' }] },
    ]);
    const primary = await writeActivity('kookr-done');

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    const activity = result.planned.filter((p) => p.kind === 'activity-ledger');
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({ kind: 'activity-ledger', reason: 'completed-task-aged', kookrSessionId: 'kookr-done' });
    expect((activity[0] as { taskId?: string }).taskId).toBe('t-done');
    expect(await exists(primary)).toBe(false);
  });

  test('never deletes activity-ledger for a live (active) session, even when aged', async () => {
    await writeTasks([
      { id: 't-live', status: 'inProgress', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-live' }] },
    ]);
    const primary = await writeActivity('kookr-live', { mtimeDaysAgo: 90 });
    const rotated = await writeActivity('kookr-live', { rotated: true, mtimeDaysAgo: 90 });

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned.filter((p) => p.kind === 'activity-ledger')).toHaveLength(0);
    expect(await exists(primary)).toBe(true);
    expect(await exists(rotated)).toBe(true);
  });

  test('preserves recent orphan activity-ledger files (age gate)', async () => {
    await writeTasks([]);
    const fresh = await writeActivity('kookr-fresh', { mtimeDaysAgo: 2 });

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned.filter((p) => p.kind === 'activity-ledger')).toHaveLength(0);
    expect(await exists(fresh)).toBe(true);
  });

  test('dry-run plans activity-ledger removals without unlinking', async () => {
    await writeTasks([]);
    const primary = await writeActivity('kookr-orphan', { mtimeDaysAgo: 60 });

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, dryRun: true, now });

    expect(result.planned.filter((p) => p.kind === 'activity-ledger')).toHaveLength(1);
    expect(result.removed).toHaveLength(0);
    expect(result.reclaimedBytes).toBeGreaterThan(0);
    expect(await exists(primary)).toBe(true);
  });

  test('activity ledger is no longer listed as a preserved store', async () => {
    await writeTasks([]);
    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(result.preserved.some((p) => /activity/i.test(p.store))).toBe(false);
  });

  // ---------------------------------------------------------------------------
  // Playbook-state retention (idea-scout rank 6)
  // ---------------------------------------------------------------------------

  test('removes aged playbook-state run dirs but preserves recent ones', async () => {
    await writeTasks([]);
    const oldRun = await writePlaybookRun('repository-idea-scout', 'run-old', 60);
    const freshRun = await writePlaybookRun('repository-idea-scout', 'run-new', 3);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    const runs = result.planned.filter((p) => p.kind === 'playbook-state-run');
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ kind: 'playbook-state-run', reason: 'playbook-run-aged', playbook: 'repository-idea-scout', runKey: 'run-old' });
    expect(runs[0].bytes).toBeGreaterThan(0);
    expect(await exists(oldRun)).toBe(false);
    expect(await exists(freshRun)).toBe(true);
  });

  test('keep-last-K protects the newest runs per playbook even when aged', async () => {
    await writeTasks([]);
    const older = await writePlaybookRun('scout', 'run-1', 90);
    const newer = await writePlaybookRun('scout', 'run-2', 60);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, playbookStateKeepLast: 1, now });

    const runs = result.planned.filter((p) => p.kind === 'playbook-state-run');
    expect(runs).toHaveLength(1);
    expect(runs[0].path).toBe(older);
    expect(await exists(older)).toBe(false);
    expect(await exists(newer)).toBe(true); // newest kept by keep-last
  });

  test('never removes a playbook run whose key matches a still-active task id', async () => {
    await writeTasks([
      { id: 'run-active', status: 'inProgress', updatedAt: daysAgo(90), sessions: [{ tmuxSession: 'kookr-x' }] },
    ]);
    const activeRun = await writePlaybookRun('scout', 'run-active', 90);
    const deadRun = await writePlaybookRun('scout', 'run-dead', 90);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    const runs = result.planned.filter((p) => p.kind === 'playbook-state-run');
    expect(runs.map((r) => (r as { runKey: string }).runKey)).toEqual(['run-dead']);
    expect(await exists(activeRun)).toBe(true);
    expect(await exists(deadRun)).toBe(false);
  });

  test('dry-run plans playbook-state removals without deleting the directory', async () => {
    await writeTasks([]);
    const oldRun = await writePlaybookRun('scout', 'run-old', 60);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, dryRun: true, now });

    expect(result.planned.filter((p) => p.kind === 'playbook-state-run')).toHaveLength(1);
    expect(result.removed).toHaveLength(0);
    expect(await exists(oldRun)).toBe(true);
  });

  test('playbookStateMaxAgeDays overrides maxAgeDays for run dirs only', async () => {
    await writeTasks([]);
    // 10 days old: kept under a 30-day playbook threshold, removed under 7.
    const run = await writePlaybookRun('scout', 'run-mid', 10);

    const kept = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, playbookStateMaxAgeDays: 30, now });
    expect(kept.planned.filter((p) => p.kind === 'playbook-state-run')).toHaveLength(0);
    expect(await exists(run)).toBe(true);

    const pruned = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, playbookStateMaxAgeDays: 7, now });
    expect(pruned.planned.filter((p) => p.kind === 'playbook-state-run')).toHaveLength(1);
    expect(await exists(run)).toBe(false);
  });

  test('malformed tasks.json skips activity + playbook pruning but still prunes server.log', async () => {
    await writeFile(join(dataDir, 'tasks.json'), '{ this is not json', 'utf8');
    const activity = await writeActivity('kookr-orphan', { mtimeDaysAgo: 90 });
    const run = await writePlaybookRun('scout', 'run-old', 90);
    const agedGeneration = await writeDataFile('server.log.1', 'old\n', 60);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.warnings.join('\n')).toMatch(/task state \(tasks\.sqlite \/ tasks\.json\) is missing, unreadable or malformed/);
    expect(result.planned.filter((p) => p.kind === 'activity-ledger')).toHaveLength(0);
    expect(result.planned.filter((p) => p.kind === 'playbook-state-run')).toHaveLength(0);
    expect(result.planned.filter((p) => p.kind === 'server-log-generation')).toHaveLength(1);
    expect(await exists(activity)).toBe(true);
    expect(await exists(run)).toBe(true);
    expect(await exists(agedGeneration)).toBe(false);
  });

  test('rejects a negative playbookStateKeepLast', async () => {
    await writeTasks([]);
    await expect(planAndPruneMaintenance({ dataDir, maxAgeDays: 30, playbookStateKeepLast: -1, now })).rejects.toThrow(/non-negative/);
  });

  // ---------------------------------------------------------------------------
  // Operator-signal spool retention (issue #2034)
  // ---------------------------------------------------------------------------

  async function writeOperatorSignal(
    fileName: string,
    opts: {
      createdAt?: string;
      mtimeDaysAgo?: number;
      key?: string;
    } = {},
  ): Promise<string> {
    const signalDir = join(dataDir, 'playbook-state', 'operator-signals');
    await mkdir(signalDir, { recursive: true });
    const path = join(signalDir, fileName);
    const createdAt = opts.createdAt ?? daysAgo(opts.mtimeDaysAgo ?? 0);
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 'operator-signal.v1',
        key: opts.key ?? fileName.replace(/\.json$/, ''),
        kind: 'alert',
        source: 'test',
        title: 'test signal',
        createdAt,
      }),
      'utf8',
    );
    if (opts.mtimeDaysAgo !== undefined) {
      const when = new Date(NOW - opts.mtimeDaysAgo * MS_PER_DAY);
      await utimes(path, when, when);
    }
    return path;
  }

  async function writeDeliveredMarker(entries: Record<string, string>): Promise<string> {
    const signalDir = join(dataDir, 'playbook-state', 'operator-signals');
    await mkdir(signalDir, { recursive: true });
    const path = join(signalDir, '.delivered.json');
    await writeFile(path, JSON.stringify(entries, null, 2), 'utf8');
    return path;
  }

  test('dry-run lists aged delivered operator-signal files without deleting', async () => {
    await writeTasks([]);
    const createdAt = daysAgo(14);
    const aged = await writeOperatorSignal('deploy-lag-alert.json', {
      createdAt,
      mtimeDaysAgo: 14,
    });
    const markerPath = await writeDeliveredMarker({ 'deploy-lag-alert.json': createdAt });

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, dryRun: true, now });

    const signals = result.planned.filter((p) => p.kind === 'operator-signal');
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      kind: 'operator-signal',
      reason: 'operator-signal-delivered-aged',
      deliveryStatus: 'delivered',
      fileName: 'deploy-lag-alert.json',
    });
    expect(result.removed).toHaveLength(0);
    expect(await exists(aged)).toBe(true);
    // Dry-run must not scrub the delivered marker either.
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as Record<string, string>;
    expect(marker['deploy-lag-alert.json']).toBe(createdAt);
  });

  test('live prune deletes aged delivered signals and scrubs the marker', async () => {
    await writeTasks([]);
    const createdAt = daysAgo(14);
    const aged = await writeOperatorSignal('deploy-lag-alert.json', {
      createdAt,
      mtimeDaysAgo: 14,
    });
    const markerPath = await writeDeliveredMarker({
      'deploy-lag-alert.json': createdAt,
      'keep-me.json': daysAgo(1),
    });

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    const signals = result.planned.filter((p) => p.kind === 'operator-signal');
    expect(signals).toHaveLength(1);
    expect(signals[0].reason).toBe('operator-signal-delivered-aged');
    expect(result.removed).toHaveLength(1);
    expect(await exists(aged)).toBe(false);
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as Record<string, string>;
    expect(marker['deploy-lag-alert.json']).toBeUndefined();
    expect(marker['keep-me.json']).toBe(daysAgo(1));
  });

  test('live prune also scrubs per-channel lane keys of a pruned, partly delivered signal', async () => {
    await writeTasks([]);
    const createdAt = daysAgo(40);
    // 40 days old: past the undelivered default (30), so it is pruned even
    // though only one channel delivered it (a lane key, no plain entry).
    const aged = await writeOperatorSignal('stuck-alert.json', { createdAt, mtimeDaysAgo: 40 });
    const keptCreatedAt = daysAgo(1);
    const kept = await writeOperatorSignal('fresh-alert.json', {
      createdAt: keptCreatedAt,
      mtimeDaysAgo: 1,
    });
    const markerPath = await writeDeliveredMarker({
      'stuck-alert.json': 'stale-occurrence',
      'discord:stuck-alert.json': createdAt,
      'telegram:stuck-alert.json': createdAt,
      'discord:fresh-alert.json': keptCreatedAt,
      'keep-me.json': daysAgo(1),
    });

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.removed.map((r) => r.path)).toContain(aged);
    expect(await exists(aged)).toBe(false);
    expect(await exists(kept)).toBe(true);
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as Record<string, string>;
    expect(marker).toEqual({
      'discord:fresh-alert.json': keptCreatedAt,
      'keep-me.json': daysAgo(1),
    });
  });

  test('keeps undelivered signals under the longer undelivered cap', async () => {
    await writeTasks([]);
    // 14 days old: past delivered default (7) but under undelivered default (30).
    const pending = await writeOperatorSignal('prod-smoke-fail.json', {
      createdAt: daysAgo(14),
      mtimeDaysAgo: 14,
    });
    // No delivered marker entry → undelivered.

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned.filter((p) => p.kind === 'operator-signal')).toHaveLength(0);
    expect(await exists(pending)).toBe(true);
  });

  test('prunes undelivered signals past the undelivered age cap', async () => {
    await writeTasks([]);
    const stale = await writeOperatorSignal('starvation.json', {
      createdAt: daysAgo(45),
      mtimeDaysAgo: 45,
    });

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    const signals = result.planned.filter((p) => p.kind === 'operator-signal');
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      reason: 'operator-signal-undelivered-aged',
      deliveryStatus: 'undelivered',
      fileName: 'starvation.json',
    });
    expect(await exists(stale)).toBe(false);
  });

  test('never deletes active fire keys younger than the min-age floor', async () => {
    await writeTasks([]);
    // Age past the delivery caps (1d) but still under the floor (3d) so the
    // floor is the sole keep reason — without it this file would be pruned.
    const createdAt = daysAgo(2);
    const underFloor = await writeOperatorSignal('fresh-fire.json', {
      createdAt,
      mtimeDaysAgo: 2,
    });
    await writeDeliveredMarker({ 'fresh-fire.json': createdAt });

    const result = await planAndPruneMaintenance({
      dataDir,
      maxAgeDays: 30,
      operatorSignalDeliveredMaxAgeDays: 1,
      operatorSignalUndeliveredMaxAgeDays: 1,
      operatorSignalMinAgeDays: 3,
      now,
    });

    expect(result.planned.filter((p) => p.kind === 'operator-signal')).toHaveLength(0);
    expect(await exists(underFloor)).toBe(true);
  });

  test('re-emitted signal with stale marker is treated as undelivered', async () => {
    await writeTasks([]);
    // Marker has an older createdAt than the current file → pending re-delivery.
    const currentCreatedAt = daysAgo(20);
    const file = await writeOperatorSignal('flap.json', {
      createdAt: currentCreatedAt,
      mtimeDaysAgo: 20,
    });
    await writeDeliveredMarker({ 'flap.json': daysAgo(40) });

    const result = await planAndPruneMaintenance({
      dataDir,
      maxAgeDays: 30,
      operatorSignalDeliveredMaxAgeDays: 7,
      operatorSignalUndeliveredMaxAgeDays: 14, // 20d > 14d → prune as undelivered
      now,
    });

    const signals = result.planned.filter((p) => p.kind === 'operator-signal');
    expect(signals).toHaveLength(1);
    expect(signals[0].deliveryStatus).toBe('undelivered');
    expect(await exists(file)).toBe(false);
  });

  test('does not treat operator-signals dir as a playbook-state run tree', async () => {
    await writeTasks([]);
    // Flat signal files only — no nested run dirs. Playbook planner must skip
    // the well-known spool name even if a nested dir appears later.
    await writeOperatorSignal('ok.json', { createdAt: daysAgo(2), mtimeDaysAgo: 2 });
    const nested = join(dataDir, 'playbook-state', 'operator-signals', 'bogus-run');
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, 'state.json'), '{}', 'utf8');
    const when = new Date(NOW - 90 * MS_PER_DAY);
    await utimes(nested, when, when);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.planned.filter((p) => p.kind === 'playbook-state-run')).toHaveLength(0);
    expect(await exists(nested)).toBe(true);
  });

  test('malformed tasks.json still prunes aged operator-signal files', async () => {
    await writeFile(join(dataDir, 'tasks.json'), '{ this is not json', 'utf8');
    const createdAt = daysAgo(20);
    const aged = await writeOperatorSignal('deploy-lag-alert.json', {
      createdAt,
      mtimeDaysAgo: 20,
    });
    await writeDeliveredMarker({ 'deploy-lag-alert.json': createdAt });

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });

    expect(result.warnings.join('\n')).toMatch(/task state \(tasks\.sqlite \/ tasks\.json\) is missing, unreadable or malformed/);
    expect(result.planned.filter((p) => p.kind === 'operator-signal')).toHaveLength(1);
    expect(await exists(aged)).toBe(false);
  });

  test('rejects non-positive operator-signal age options', async () => {
    await writeTasks([]);
    await expect(
      planAndPruneMaintenance({ dataDir, maxAgeDays: 30, operatorSignalDeliveredMaxAgeDays: 0, now }),
    ).rejects.toThrow(/operatorSignalDeliveredMaxAgeDays/);
    await expect(
      planAndPruneMaintenance({ dataDir, maxAgeDays: 30, operatorSignalUndeliveredMaxAgeDays: -1, now }),
    ).rejects.toThrow(/operatorSignalUndeliveredMaxAgeDays/);
    await expect(
      planAndPruneMaintenance({ dataDir, maxAgeDays: 30, operatorSignalMinAgeDays: 0, now }),
    ).rejects.toThrow(/operatorSignalMinAgeDays/);
  });

  test('ignores stray empty-session .jsonl and .jsonl.1 files in hooks/', async () => {
    await writeTasks([]);
    const bare = join(dataDir, 'hooks', '.jsonl');
    const bareRotated = join(dataDir, 'hooks', '.jsonl.1');
    await writeFile(bare, '{}\n', 'utf8');
    await writeFile(bareRotated, '{}\n', 'utf8');
    const old = new Date(now() - 45 * 24 * 60 * 60 * 1000);
    await utimes(bare, old, old);
    await utimes(bareRotated, old, old);

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(result.planned.filter((p) => p.kind === 'hook-log')).toHaveLength(0);
    expect(await exists(bare)).toBe(true);
    expect(await exists(bareRotated)).toBe(true);
  });

  test('batches atomic-write temp open-file checks once at plan and once before execution', async () => {
    await writeTasks([]);
    await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174021', 20);
    await writeAtomicTemp('.tmp-123e4567-e89b-12d3-a456-426614174022', 20);
    const calls: number[] = [];

    const result = await planAndPruneMaintenance({
      dataDir,
      maxAgeDays: 30,
      now,
      openFileChecker: async (paths) => {
        calls.push(paths.length);
        return new Map(paths.map((path) => [path, 'closed'] as const));
      },
    });

    expect(calls).toEqual([2, 2]);
    expect(result.removed.filter((p) => p.kind === 'atomic-write-temp')).toHaveLength(2);
  });

  test('prunes aged legacy .jsonl.gz hook logs and activity ledgers while protecting active sessions', async () => {
    await writeTasks([
      { id: 't-active', status: 'inProgress', updatedAt: daysAgo(1), sessions: [{ tmuxSession: 'kookr-live' }] },
      { id: 't-old', status: 'completed', updatedAt: daysAgo(45), sessions: [{ tmuxSession: 'kookr-done' }] },
    ]);
    await mkdir(join(dataDir, 'activity'), { recursive: true });
    const oldDate = new Date(now() - 45 * 24 * 60 * 60 * 1000);
    const paths = {
      liveHook: join(dataDir, 'hooks', 'kookr-live.jsonl.gz'),
      doneHook: join(dataDir, 'hooks', 'kookr-done.jsonl.gz'),
      doneHookRot: join(dataDir, 'hooks', 'kookr-done.jsonl.1.gz'),
      orphanAct: join(dataDir, 'activity', 'kookr-ghost.jsonl.gz'),
    };
    for (const p of Object.values(paths)) {
      await writeFile(p, 'gz', 'utf8');
      await utimes(p, oldDate, oldDate);
    }

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(await exists(paths.liveHook)).toBe(true);
    expect(await exists(paths.doneHook)).toBe(false);
    expect(await exists(paths.doneHookRot)).toBe(false);
    expect(await exists(paths.orphanAct)).toBe(false);
    expect(result.removed.filter((p) => p.kind === 'hook-log')).toHaveLength(2);
    expect(result.removed.filter((p) => p.kind === 'activity-ledger')).toHaveLength(1);
  });

  test('prunes aged settings/ and stop-nudge/ entries while protecting active tasks and sessions', async () => {
    await writeTasks([
      { id: 'task-live-1', status: 'inProgress', updatedAt: daysAgo(45), sessions: [{ tmuxSession: 'kookr-live' }] },
      { id: 'task-done-1', status: 'completed', updatedAt: daysAgo(45), sessions: [{ tmuxSession: 'kookr-done' }] },
    ]);
    await mkdir(join(dataDir, 'settings'), { recursive: true });
    await mkdir(join(dataDir, 'stop-nudge'), { recursive: true });
    const oldDate = new Date(now() - 45 * 24 * 60 * 60 * 1000);
    const freshDate = new Date(now() - 5 * 24 * 60 * 60 * 1000);
    const liveSettings = join(dataDir, 'settings', 'kookr-live.json');
    const doneSettings = join(dataDir, 'settings', 'kookr-done.json');
    const donePrompt = join(dataDir, 'settings', 'kookr-done.prompt.txt');
    const liveMarker = join(dataDir, 'stop-nudge', 'task-live-1');
    const doneMarker = join(dataDir, 'stop-nudge', 'task-done-1');
    const freshMarker = join(dataDir, 'stop-nudge', 'task-orphan-fresh');
    for (const p of [liveSettings, doneSettings, donePrompt, liveMarker, doneMarker, freshMarker]) {
      await writeFile(p, '{}', 'utf8');
      await utimes(p, p === freshMarker ? freshDate : oldDate, p === freshMarker ? freshDate : oldDate);
    }

    const result = await planAndPruneMaintenance({ dataDir, maxAgeDays: 30, now });
    expect(await exists(liveSettings)).toBe(true);
    expect(await exists(doneSettings)).toBe(false);
    expect(await exists(donePrompt)).toBe(false);
    expect(await exists(liveMarker)).toBe(true);
    expect(await exists(doneMarker)).toBe(false);
    expect(await exists(freshMarker)).toBe(true);
    expect(result.removed.filter((p) => p.kind === 'settings-file')).toHaveLength(2);
    expect(result.removed.filter((p) => p.kind === 'stop-nudge')).toHaveLength(1);
  });
});
