import { gitExecEnv } from '../core/git-helpers.js';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeTerminalBackend } from './fake-terminal-backend.js';
import { LaunchAbortedError } from './launch-abort.js';
import { DEFAULT_RESUME_CONTINUATION_MESSAGE } from './agent-adapter.js';
import { composeOpenCodeSession } from './opencode-home-composer.js';
import { OpenCodeAdapter, OpenCodeSessionUnreadableError, parseRamLimitMb, type OpenCodeAdapterOptions } from './opencode-adapter.js';
import type { OpenCodeProfile } from './opencode-kookr-hooks.js';
import type { ProbeExecRunner } from './probe-agent-binary.js';
import type { AgentEvent } from '../core/types.js';
import { TaskStore } from '../core/tasks.js';
import { isMarkedTaskDir, withTaskDirLock } from './opencode-task-data.js';
import { markTaskDirLaunching } from './opencode-launching-task-dirs.js';

vi.mock('./opencode-task-data.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./opencode-task-data.js')>();
  // Delegates by default; a test can gate one call to reach an otherwise unobservable interleaving.
  return { ...actual, isMarkedTaskDir: vi.fn(actual.isMarkedTaskDir) };
});

vi.mock('./git-info.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./git-info.js')>();
  return { ...actual, getGitInfo: vi.fn().mockResolvedValue(null) };
});

const hook = (name: string, extra: Record<string, unknown> = {}, sessionId = 'kookr-oc1') =>
  JSON.stringify({ session_id: sessionId, hook_event_name: name, cwd: '/workspace', transcript_path: '', ...extra });

describe('OpenCodeAdapter', () => {
  let backend: FakeTerminalBackend;
  let taskStore: TaskStore;
  let sessionRoot: string;

  function makeAdapter(overrides: Partial<OpenCodeAdapterOptions> = {}) {
    return new OpenCodeAdapter(backend, taskStore, {
      env: { PATH: '/usr/bin:/bin' } as NodeJS.ProcessEnv,
      agentBin: '/opt/opencode',
      sessionRoot,
      dataRoot: join(sessionRoot, 'opencode-data'),
      dataDoneTtlHours: 0,
      postStopSweepDelayMs: 0,
      promptBracketedPaste: false,
      promptReadyTimeoutMs: 20,
      promptSubmitConfirmTimeoutMs: 40,
      shelfShow: async () => '', // never read the host's real notebooks
      ...overrides,
    });
  }

  beforeEach(() => {
    backend = new FakeTerminalBackend();
    taskStore = new TaskStore();
    sessionRoot = mkdtempSync(join(tmpdir(), 'opencode-adapter-test-'));
  });

  afterEach(() => {
    rmSync(sessionRoot, { recursive: true, force: true });
  });

  async function launch(adapter: OpenCodeAdapter, opts?: Parameters<OpenCodeAdapter['launch']>[4]) {
    const task = taskStore.createTask('do it', '/workspace');
    const id = await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc1', ...opts });
    return { task, id };
  }

  test('launches `<bin> <cwd>` with composed session env and registers the session', async () => {
    const adapter = makeAdapter();
    const { task, id } = await launch(adapter, { extraEnv: { RALPH_ITERATION: '2' } });
    const spec = backend.sessions.get(id)!.spec;
    expect(spec.command).toBe('/opt/opencode');
    expect(spec.args).toEqual(['/workspace']);
    expect(spec.cwd).toBe('/workspace');
    expect(spec.size).toEqual({ cols: 200, rows: 50 });
    expect(spec.env).toMatchObject({
      KOOKR_TASK_ID: task.id,
      RALPH_ITERATION: '2',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
    });
    expect(spec.env!.OPENCODE_CONFIG).toMatch(/opencode\.json$/);
    expect(spec.env!.OPENCODE_CONFIG_DIR).toBeDefined();
    expect(spec.env!.XDG_DATA_HOME).toBeDefined();
    const session = taskStore.getTask(task.id)!.sessions[0]!;
    expect(session).toMatchObject({ tmuxSession: id, agentType: 'opencode' });
    expect(adapter.getEffectiveHookSettings(id)?.agentType).toBe('opencode');
  });

  test('profile instructions, claudeHooks and hookEnv reach the composed session', async () => {
    const profile: OpenCodeProfile = {
      instructions: 'be terse',
      hookEnv: { NB_DIR: '/tmp/nb' },
      claudeHooks: { env: { CLAUDE_PLUGIN_ROOT: '/p' }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } },
    };
    const adapter = makeAdapter({ profile });
    const { id } = await launch(adapter);
    const env = backend.sessions.get(id)!.spec.env!;
    expect(readFileSync(join(env.OPENCODE_CONFIG_DIR!, 'AGENTS.md'), 'utf-8')).toBe('be terse');
    const plugin = readFileSync(join(env.OPENCODE_CONFIG_DIR!, 'plugins', 'kookr.js'), 'utf-8');
    expect(plugin).toContain('"CLAUDE_PLUGIN_ROOT":"/p"');
    expect(plugin).toContain('"NB_DIR":"/tmp/nb"');
  });

  describe('boot-time seed, RAM cap and profile memory', () => {
    const envOf = (id: string) => backend.sessions.get(id)!.spec.env!;

    test('RAM cap defaults to 512 MB, env/option override, 0 disables', async () => {
      const a = await launch(makeAdapter());
      expect(envOf(a.id).BUN_JSC_forceRAMSize).toBe(String(512 * 1024 * 1024));
      const b = await launch(makeAdapter({ env: { PATH: '/bin', KOOKR_OPENCODE_RAM_LIMIT_MB: '256' } as NodeJS.ProcessEnv }), { tmuxName: 'kookr-oc2' });
      expect(envOf(b.id).BUN_JSC_forceRAMSize).toBe(String(256 * 1024 * 1024));
      const c = await launch(makeAdapter({ env: { PATH: '/bin', KOOKR_OPENCODE_RAM_LIMIT_MB: '0' } as NodeJS.ProcessEnv }), { tmuxName: 'kookr-oc3' });
      expect(envOf(c.id).BUN_JSC_forceRAMSize).toBeUndefined();
      expect(parseRamLimitMb('junk')).toBe(512);
    });

    test('seed disabled by default: no seed run, no FAST_BOOT', async () => {
      const prepareSeed = vi.fn();
      const { id } = await launch(makeAdapter({ prepareSeed }));
      expect(prepareSeed).not.toHaveBeenCalled();
      expect(envOf(id).OPENCODE_FAST_BOOT).toBeUndefined();
    });

    test('seeded session links both config roots (FAST_BOOT only when opted in); failed seed boots unseeded', async () => {
      const seedDir = join(sessionRoot, 'seed-template');
      mkdirSync(join(seedDir, 'node_modules', 'p'), { recursive: true });
      for (const f of ['package.json', 'package-lock.json', '.gitignore', '.seed-ready']) writeFileSync(join(seedDir, f), '{}');
      writeFileSync(join(seedDir, 'node_modules', 'p', 'i.js'), 'x');
      const prepareSeed = vi.fn(async () => seedDir);
      const adapter = makeAdapter({ seed: true, prepareSeed });
      const { id } = await launch(adapter);
      const env = envOf(id);
      expect(env.OPENCODE_FAST_BOOT).toBeUndefined(); // FAST_BOOT is opt-in (needs an attached terminal)
      expect(existsSync(join(env.OPENCODE_CONFIG_DIR!, 'node_modules', 'p', 'i.js'))).toBe(true);
      expect(existsSync(join(env.XDG_CONFIG_HOME!, 'opencode', 'node_modules', 'p', 'i.js'))).toBe(true);
      const fast = await launch(makeAdapter({ seed: true, prepareSeed, fastBoot: true }), { tmuxName: 'kookr-oc8' });
      expect(envOf(fast.id).OPENCODE_FAST_BOOT).toBe('1');
      await launch(adapter, { tmuxName: 'kookr-oc9' });
      expect(prepareSeed).toHaveBeenCalledTimes(2); // memoised per adapter

      const failing = makeAdapter({ seed: true, prepareSeed: async () => undefined });
      const f = await launch(failing, { tmuxName: 'kookr-oc4' });
      expect(envOf(f.id).OPENCODE_FAST_BOOT).toBeUndefined();
      expect(existsSync(join(envOf(f.id).OPENCODE_CONFIG_DIR!, 'node_modules'))).toBe(false);
    });

    test('profile shelves are appended to AGENTS.md; only the profile\'s own shelves are read, with the session NB_DIR', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'oc-prof-'));
      try {
        writeFileSync(join(dir, 'a.md'), '---\nid: pa\ndescription: d\npermission: allow\ndeliverable: none\nshelves: [shelf-a]\n---\nA instructions.\n');
        const seen: Array<[string, string | undefined]> = [];
        const shelfShow = async (shelf: string, env: NodeJS.ProcessEnv) => { seen.push([shelf, env.NB_DIR]); return shelf === 'shelf-a' ? 'lesson MARK-A' : 'lesson MARK-B'; };
        const { id } = await launch(makeAdapter({ profilesDir: dir, shelfShow }), { profile: 'pa', extraEnv: { NB_DIR: '/tmp/nbx' } });
        const agents = readFileSync(join(envOf(id).OPENCODE_CONFIG_DIR!, 'AGENTS.md'), 'utf-8');
        expect(agents).toContain('A instructions.');
        expect(agents).toContain('## Lessons from your shelves');
        expect(agents).toContain('MARK-A');
        expect(agents).not.toContain('MARK-B');
        expect(seen).toEqual([['shelf-a', '/tmp/nbx']]);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });

    test('a throwing shelf read never blocks the launch', async () => {
      const { id } = await launch(makeAdapter({ shelfShow: async () => { throw new Error('nb gone'); } }), { profile: 'reviewer' });
      expect(readFileSync(join(envOf(id).OPENCODE_CONFIG_DIR!, 'AGENTS.md'), 'utf-8')).not.toContain('Lessons from your shelves');
    });
  });

  describe('worker profiles', () => {
    const pluginOf = (id: string) =>
      readFileSync(join(backend.sessions.get(id)!.spec.env!.OPENCODE_CONFIG_DIR!, 'plugins', 'kookr.js'), 'utf-8');
    const agentsOf = (id: string) =>
      readFileSync(join(backend.sessions.get(id)!.spec.env!.OPENCODE_CONFIG_DIR!, 'AGENTS.md'), 'utf-8');

    test('opts.profile loads instructions and puts the deliverable gate first in the Stop hooks', async () => {
      const adapter = makeAdapter({ serverPort: 4801 });
      const { id } = await launch(adapter, { profile: 'reviewer' });
      expect(agentsOf(id)).toContain('You are a code reviewer');
      const plugin = pluginOf(id);
      expect(plugin).toContain('kookr-opencode-gate.js');
      expect(plugin).toContain('file:REVIEW.md');
      expect(plugin.indexOf('kookr-opencode-gate.js')).toBeLessThan(plugin.indexOf('nb-retro.sh'));
      expect(plugin).toContain('"KOOKR_PORT":"4801"');
      expect(plugin).toContain('"KOOKR_SESSION_DIR"');
    });

    test('falls back to the profile persisted on the task record, and the profile supplies the model', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'oc-prof-'));
      try {
        writeFileSync(join(dir, 'p.md'), '---\nid: pinned\ndescription: d\npermission: ask\ndeliverable: none\nmodel: deepinfra/x/Pinned\n---\nPinned instructions.\n');
        const adapter = makeAdapter({ profilesDir: dir });
        const task = taskStore.createTask({ prompt: 'do it', cwd: '/workspace', metadata: { opencodeProfile: 'pinned' } });
        const id = await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc1' });
        const env = backend.sessions.get(id)!.spec.env!;
        expect(agentsOf(id)).toBe('Pinned instructions.\n');
        const config = JSON.parse(readFileSync(env.OPENCODE_CONFIG!, 'utf-8'));
        expect(config.model).toBe('deepinfra/x/Pinned');
        expect(config.permission.bash).toBe('ask');
        expect(pluginOf(id)).not.toContain('kookr-opencode-gate.js');
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('the task issue (opts or persisted metadata) becomes KOOKR_OPENCODE_ISSUE for the gate, beating operator env', async () => {
      const adapter = makeAdapter({ env: { KOOKR_OPENCODE_ISSUE: '99' } });
      const a = await launch(adapter, { profile: 'scoped-fix', issue: 7 });
      expect(pluginOf(a.id)).toContain('"KOOKR_OPENCODE_ISSUE":"7"');
      expect(pluginOf(a.id)).not.toContain('"KOOKR_OPENCODE_ISSUE":"99"');
      const task = taskStore.createTask({ prompt: 'do it', cwd: '/workspace', metadata: { opencodeProfile: 'scoped-fix', opencodeIssue: 12 } });
      const id = await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc2' });
      expect(pluginOf(id)).toContain('"KOOKR_OPENCODE_ISSUE":"12"');
    });

    test('an unknown profile fails the launch cleanly', async () => {
      const adapter = makeAdapter();
      const task = taskStore.createTask('do it', '/workspace');
      await expect(adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc1', profile: 'nope' }))
        .rejects.toThrow(/Unknown opencode profile "nope"/);
      expect(backend.sessions.has('kookr-oc1')).toBe(false);
    });

    test('without a profile the default hooks (nb-inject, nudge, nb-retro) are wired and no gate', async () => {
      const { id } = await launch(makeAdapter());
      const plugin = pluginOf(id);
      expect(plugin).toContain('nb-inject.sh');
      expect(plugin).toContain('nb-retro.sh');
      expect(plugin).not.toContain('kookr-opencode-gate.js');
      expect(existsSync(join(backend.sessions.get(id)!.spec.env!.OPENCODE_CONFIG_DIR!, 'AGENTS.md'))).toBe(false);
    });

    test('defaultHooks:false composes no hooks', async () => {
      const { id } = await launch(makeAdapter({ defaultHooks: false }));
      expect(pluginOf(id)).not.toContain('nb-retro.sh');
    });
  });

  describe('usage accounting on stop', () => {
    const FIXTURE_DB = fileURLToPath(new URL('./__fixtures__/opencode-session.db', import.meta.url));
    const stageDb = (id: string) => {
      const dbDir = join(backend.sessions.get(id)!.spec.env!.XDG_DATA_HOME!, 'opencode');
      mkdirSync(dbDir, { recursive: true });
      copyFileSync(FIXTURE_DB, join(dbDir, 'opencode.db'));
    };

    test('records token usage on the task before the session dir is deleted', async () => {
      const adapter = makeAdapter();
      const refreshed = vi.fn();
      adapter.onRefreshNeeded(refreshed);
      const { task, id } = await launch(adapter);
      stageDb(id);
      await adapter.stop(id);
      const usage = taskStore.getTask(task.id)!.tokenUsage!;
      expect(usage).toMatchObject({ inputTokens: 5545, outputTokens: 2, cacheReadTokens: 1792 });
      expect(refreshed).toHaveBeenCalled();
    });

    test('a session without a DB leaves usage unset and still tears down', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      await adapter.stop(id);
      expect(taskStore.getTask(task.id)!.tokenUsage).toBeUndefined();
    });

    // #3527: a fresh relaunch (a Ralph iteration) wipes the DB, so usage must accumulate across launches.
    const FIXTURE_SESSION = 'ses_e40a99e51ffeNDXOMdLPpnyMew';
    const ONE = { inputTokens: 5545, outputTokens: 2, cacheReadTokens: 1792 };
    const times = (n: number) => ({ inputTokens: ONE.inputTokens * n, outputTokens: ONE.outputTokens * n, cacheReadTokens: ONE.cacheReadTokens * n });

    test('a fresh relaunch adds its usage to the task instead of replacing it', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      stageDb(id);
      await adapter.stop(id);
      const first = taskStore.getTask(task.id)!.tokenUsage!;
      const spendAfterFirst = taskStore.getLifetimeSpendUsd();

      const id2 = await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc2' });
      stageDb(id2);
      await adapter.stop(id2);
      const second = taskStore.getTask(task.id)!.tokenUsage!;
      expect(second).toMatchObject(times(2));
      expect(second.costUsd).toBeCloseTo(first.costUsd * 2, 10);
      expect(taskStore.getLifetimeSpendUsd()).toBeGreaterThanOrEqual(spendAfterFirst);

      const id3 = await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc3' });
      stageDb(id3);
      await adapter.stop(id3);
      expect(taskStore.getTask(task.id)!.tokenUsage).toMatchObject(times(3));
    });

    test('a resume of the same DB is not counted twice', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      stageDb(id);
      await adapter.stop(id);
      const id2 = await adapter.launch(task.id, 'x', '/workspace', { sessionId: FIXTURE_SESSION }, { tmuxName: 'kookr-oc2' });
      expect(backend.sessions.get(id2)!.spec.args).toEqual(['--session', FIXTURE_SESSION, '/workspace']);
      await adapter.stop(id2);
      expect(taskStore.getTask(task.id)!.tokenUsage).toMatchObject(times(1));
    });

    test('a resume after a fresh relaunch keeps the earlier launch, also through a Kookr restart', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      stageDb(id);
      await adapter.stop(id);
      const id2 = await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc2' });
      stageDb(id2);
      await adapter.stop(id2);

      const restarted = makeAdapter(); // fresh in-memory state, same dataRoot and task store
      const id3 = await restarted.launch(task.id, 'x', '/workspace', { sessionId: FIXTURE_SESSION }, { tmuxName: 'kookr-oc3' });
      expect(backend.sessions.get(id3)!.spec.args).toEqual(['--session', FIXTURE_SESSION, '/workspace']);
      await restarted.stop(id3);
      expect(taskStore.getTask(task.id)!.tokenUsage).toMatchObject(times(2));
    });

    test('a DB whose stop was never recorded is counted before a fresh relaunch wipes it', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      stageDb(id); // Kookr restarts here: the session's stop never records its usage
      expect(taskStore.getTask(task.id)!.tokenUsage).toBeUndefined();

      const restarted = makeAdapter();
      const id2 = await restarted.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc2' });
      expect(taskStore.getTask(task.id)!.tokenUsage).toMatchObject(times(1));
      stageDb(id2);
      await restarted.stop(id2);
      expect(taskStore.getTask(task.id)!.tokenUsage).toMatchObject(times(2));
    });

    test('a failed fresh relaunch leaves the usage already recorded intact', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      stageDb(id);
      await adapter.stop(id);
      const before = taskStore.getTask(task.id)!.tokenUsage!;

      const failing = makeAdapter({ composeSession: async () => { throw new Error('compose boom'); } });
      await expect(failing.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc2' })).rejects.toThrow('compose boom');
      expect(taskStore.getTask(task.id)!.tokenUsage).toEqual(before);

      const id3 = await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc3' });
      stageDb(id3);
      await adapter.stop(id3);
      expect(taskStore.getTask(task.id)!.tokenUsage).toMatchObject(times(2));
    });

    test('a missing baseline never lowers the usage already recorded', async () => {
      const adapter = makeAdapter();
      const task = taskStore.createTask('do it', '/workspace');
      taskStore.updateTokenUsage(task.id, { inputTokens: 1_000_000, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 5 });
      // Recorded usage larger than the outgoing DB, whose baseline file is gone (legacy dir or failed write).
      const id = await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc1' });
      rmSync(join(sessionRoot, 'opencode-data', task.id, 'usage-baseline.json'), { force: true });
      stageDb(id);
      await adapter.stop(id);
      const id2 = await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc2' });
      await adapter.stop(id2);
      expect(taskStore.getTask(task.id)!.tokenUsage!.inputTokens).toBe(1_000_000);
      expect(taskStore.getTask(task.id)!.tokenUsage!.costUsd).toBe(5);
    });
  });

  test('composes the default provider/model and honors a per-task model pin', async () => {
    const adapter = makeAdapter();
    const { id } = await launch(adapter, { model: 'deepinfra/deepseek-ai/Other-Model' });
    const config = JSON.parse(readFileSync(backend.sessions.get(id)!.spec.env!.OPENCODE_CONFIG!, 'utf-8'));
    expect(config.model).toBe('deepinfra/deepseek-ai/Other-Model');
    expect(config.provider.deepinfra.options).toEqual({
      baseURL: 'https://api.deepinfra.com/v1/openai',
      apiKey: '{env:OPENAI_API_KEY}',
    });
  });

  test('uses the default model when no pin is given', async () => {
    const adapter = makeAdapter();
    const { id } = await launch(adapter);
    const config = JSON.parse(readFileSync(backend.sessions.get(id)!.spec.env!.OPENCODE_CONFIG!, 'utf-8'));
    expect(config.model).toBe('deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017');
    expect(config.permission).toEqual({ edit: 'allow', bash: 'allow', external_directory: 'allow' });
  });

  test('a per-call bypassPermissions:false switches the permission posture to ask', async () => {
    const adapter = makeAdapter();
    const { id } = await launch(adapter, { bypassPermissions: false });
    const config = JSON.parse(readFileSync(backend.sessions.get(id)!.spec.env!.OPENCODE_CONFIG!, 'utf-8'));
    expect(config.permission.bash).toBe('ask');
  });

  test('stop kills the terminal and removes the session dir', async () => {
    const adapter = makeAdapter();
    const { id } = await launch(adapter);
    const configPath = backend.sessions.get(id)!.spec.env!.OPENCODE_CONFIG!;
    expect(existsSync(configPath)).toBe(true);
    await adapter.stop(id);
    expect(await backend.isAlive(id)).toBe(false);
    expect(existsSync(configPath)).toBe(false);
    expect(adapter.getEffectiveHookSettings(id)).toBeUndefined();
  });

  test('a failed composition cleans up and rethrows without creating a session', async () => {
    const adapter = makeAdapter({ composeSession: async () => { throw new Error('compose boom'); } });
    const task = taskStore.createTask('do it', '/workspace');
    await expect(adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc1' }))
      .rejects.toThrow('compose boom');
    expect(backend.sessions.has('kookr-oc1')).toBe(false);
    expect(taskStore.getTask(task.id)!.sessions).toHaveLength(0);
  });

  describe('resume (per-task persistent data)', () => {
    const dataHomeOf = (id: string) => backend.sessions.get(id)!.spec.env!.XDG_DATA_HOME!;
    function stageSessions(dataHome: string, rows: Array<[string, string | null, number]>) {
      mkdirSync(join(dataHome, 'opencode'), { recursive: true });
      const db = new Database(join(dataHome, 'opencode', 'opencode.db'));
      db.exec('CREATE TABLE session (id text PRIMARY KEY, parent_id text, time_updated integer NOT NULL)');
      for (const r of rows) db.prepare('INSERT INTO session VALUES (?, ?, ?)').run(...r);
      db.close();
    }

    test('XDG_DATA_HOME is the per-task dir, outside the session dir, and survives stop', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      const dataHome = dataHomeOf(id);
      expect(dataHome).toBe(join(sessionRoot, 'opencode-data', task.id, 'data'));
      expect(backend.sessions.get(id)!.spec.env!.OPENCODE_CONFIG!.startsWith(dataHome)).toBe(false);
      await adapter.stop(id);
      expect(existsSync(dataHome)).toBe(true);
      expect(existsSync(backend.sessions.get(id)!.spec.env!.OPENCODE_CONFIG!)).toBe(false);
    });

    test('stop records the opencode session id on the task metadata', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      stageSessions(dataHomeOf(id), [['ses_abc123', null, 5]]);
      await adapter.stop(id);
      expect(taskStore.getTask(task.id)!.metadata?.opencodeSessionId).toBe('ses_abc123');
    });

    test('resume launches `--session <id> <cwd>` against the same data dir and delivers the continuation, not the prompt', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      stageSessions(dataHomeOf(id), [['ses_abc123', null, 5]]);
      const firstData = dataHomeOf(id);
      await adapter.stop(id);

      const id2 = await adapter.launch(
        task.id, 'do it', '/workspace',
        { sessionId: 'kookr-oc1', continuationMessage: 'resumed: re-check the worktree' },
        { tmuxName: 'kookr-oc2' },
      );
      const spec = backend.sessions.get(id2)!.spec;
      expect(spec.args).toEqual(['--session', 'ses_abc123', '/workspace']);
      expect(spec.env!.XDG_DATA_HOME).toBe(firstData);
      // The continuation is typed into the resumed conversation; the original prompt is not re-delivered.
      const pane = backend.sessions.get(id2)!.paneContent;
      expect(pane).toContain('resumed: re-check the worktree');
      expect(pane).not.toContain('do it');
      const session = taskStore.getTask(task.id)!.sessions.find((s) => s.tmuxSession === id2)!;
      expect(session.promptDelivery).toBeDefined();
      // Links the resumed session to the conversation it continues (a pending `kookr ask` follows it).
      expect(session.resumedConversationId).toBe('kookr-oc1');
      // The session config is re-composed (plugin + hooks env) for the new session.
      expect(readFileSync(join(spec.env!.OPENCODE_CONFIG_DIR!, 'plugins', 'kookr.js'), 'utf8')).toContain('kookr-oc2');
      expect(readFileSync(join(spec.env!.OPENCODE_CONFIG_DIR!, 'plugins', 'kookr.js'), 'utf8')).toContain(task.id);
    });

    test('resume without a continuation message delivers the default one', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      stageSessions(dataHomeOf(id), [['ses_abc123', null, 5]]);
      await adapter.stop(id);
      const id2 = await adapter.launch(task.id, 'do it', '/workspace', { sessionId: 'kookr-oc1' }, { tmuxName: 'kookr-oc2' });
      expect(backend.sessions.get(id2)!.spec.args).toEqual(['--session', 'ses_abc123', '/workspace']);
      const pane = backend.sessions.get(id2)!.paneContent;
      expect(pane).toContain(DEFAULT_RESUME_CONTINUATION_MESSAGE);
      expect(pane).not.toContain('do it');
      expect(taskStore.getTask(task.id)!.sessions.find((s) => s.tmuxSession === id2)!.promptDelivery).toBeDefined();
    });

    test('the resume continuation is confirmed by the UserPromptSubmit hook (bracketed paste)', async () => {
      const first = makeAdapter();
      const { task, id } = await launch(first);
      stageSessions(dataHomeOf(id), [['ses_abc123', null, 5]]);
      await first.stop(id);
      const adapter = makeAdapter({ promptBracketedPaste: true, promptSubmitConfirmTimeoutMs: 2000 });
      const pending = adapter.launch(task.id, 'do it', '/workspace', { sessionId: 'kookr-oc1', continuationMessage: 'carry on' }, { tmuxName: 'kookr-oc2' });
      await vi.waitFor(() => expect(backend.sessions.get('kookr-oc2')?.paneContent).toContain('carry on'));
      adapter.injectHookEvent('kookr-oc2', hook('UserPromptSubmit', { prompt: 'carry on' }, 'kookr-oc2'));
      const id2 = await pending;
      expect(backend.sessions.get(id2)!.spec.args).toEqual(['--session', 'ses_abc123', '/workspace']);
      expect(taskStore.getTask(task.id)!.sessions.find((s) => s.tmuxSession === id2)!.promptDelivery?.status).toBe('confirmed');
    });

    test('an unacknowledged resume continuation fails the launch but keeps the conversation data', async () => {
      const first = makeAdapter();
      const { task, id } = await launch(first);
      stageSessions(dataHomeOf(id), [['ses_abc123', null, 5]]);
      await first.stop(id);
      const adapter = makeAdapter({ promptBracketedPaste: true });
      await expect(adapter.launch(task.id, 'do it', '/workspace', { sessionId: 'kookr-oc1' }, { tmuxName: 'kookr-oc2' }))
        .rejects.toThrow(/did not acknowledge the initial prompt/);
      expect(await backend.isAlive('kookr-oc2')).toBe(false);
      expect(existsSync(join(sessionRoot, 'opencode-data', task.id))).toBe(true);
    });

    test('a SessionStart that arrives before the session is registered still reaches the session record', async () => {
      const adapter = makeAdapter({ promptReadyTimeoutMs: 200 });
      const task = taskStore.createTask('do it', '/workspace');
      const pending = adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc1' });
      await vi.waitFor(() => expect(backend.sessions.has('kookr-oc1')).toBe(true));
      // The plugin emits SessionStart as soon as opencode loads, before launch registers the session.
      adapter.injectHookEvent('kookr-oc1', hook('SessionStart', { source: 'startup' }));
      await pending;
      expect(taskStore.getTask(task.id)!.sessions[0]!.claudeSessionId).toBe('kookr-oc1');
    });

    test('a ses_-prefixed resume id wins over the newest session when it exists', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      stageSessions(dataHomeOf(id), [['ses_older', null, 1], ['ses_newer', null, 9]]);
      await adapter.stop(id);
      const id2 = await adapter.launch(task.id, 'x', '/workspace', { sessionId: 'ses_older' }, { tmuxName: 'kookr-oc2' });
      expect(backend.sessions.get(id2)!.spec.args).toEqual(['--session', 'ses_older', '/workspace']);
    });

    test('resume without a stored session warns and launches fresh with the prompt', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const adapter = makeAdapter();
      const task = taskStore.createTask('do it', '/workspace');
      const id = await adapter.launch(task.id, 'do it', '/workspace', { sessionId: 'kookr-gone' }, { tmuxName: 'kookr-oc1' });
      expect(backend.sessions.get(id)!.spec.args).toEqual(['/workspace']);
      expect(backend.sessions.get(id)!.paneContent).toContain('do it');
      expect(taskStore.getTask(task.id)!.sessions.find((s) => s.tmuxSession === id)!.resumedConversationId).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('launching fresh'));
      warn.mockRestore();
    });

    test('a fresh launch discards stale data left by an earlier conversation of the same task id', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      const stale = join(dataHomeOf(id), 'stale.txt');
      writeFileSync(stale, 'x');
      await adapter.stop(id);
      await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc2' });
      expect(existsSync(stale)).toBe(false);
    });

    test('a fresh launch refuses (never deletes) a non-Kookr directory already sitting at the task data path', async () => {
      const adapter = makeAdapter();
      const task = taskStore.createTask('do it', '/workspace');
      const foreign = join(sessionRoot, 'opencode-data', task.id);
      mkdirSync(foreign, { recursive: true });
      writeFileSync(join(foreign, 'precious.txt'), 'keep me');
      await expect(adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc9' })).rejects.toThrow('not created by Kookr');
      expect(readFileSync(join(foreign, 'precious.txt'), 'utf8')).toBe('keep me');
    });

    test('a task persisted as container mode is refused, never launched as a TUI (no silent fallback)', async () => {
      const adapter = makeAdapter();
      const task = taskStore.createTask({ prompt: 'do it', cwd: '/workspace', metadata: { opencodeLaunchMode: 'container' } });
      await expect(adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc-mode' })).rejects.toThrow('refusing to fall back');
      expect(backend.sessions.has('kookr-oc-mode')).toBe(false);
    });

    test('a task persisted as tui mode launches as before', async () => {
      const adapter = makeAdapter();
      const task = taskStore.createTask({ prompt: 'do it', cwd: '/workspace', metadata: { opencodeLaunchMode: 'tui' } });
      await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc-mode2' });
      expect(backend.sessions.has('kookr-oc-mode2')).toBe(true);
    });

    test('a resumed launch reuses the first launch gate base even after HEAD moved', async () => {
      const repo = mkdtempSync(join(tmpdir(), 'oc-gate-repo-'));
      try {
        const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8', env: gitExecEnv() });
        git('init', '-q', '-b', 'main');
        git('commit', '-q', '--allow-empty', '-m', 'one');
        const base = git('rev-parse', 'HEAD').trim();
        const adapter = makeAdapter();
        const task = taskStore.createTask('do it', repo);
        const id = await adapter.launch(task.id, 'do it', repo, undefined, { tmuxName: 'kookr-oc1' });
        stageSessions(dataHomeOf(id), [['ses_abc123', null, 5]]);
        expect(backend.sessions.get(id)!.spec.env!.KOOKR_OPENCODE_GATE_BASE).toBeUndefined(); // env lives in the plugin
        const pluginOf = (i: string) => readFileSync(join(backend.sessions.get(i)!.spec.env!.OPENCODE_CONFIG_DIR!, 'plugins', 'kookr.js'), 'utf8');
        expect(pluginOf(id)).toContain(base);
        await adapter.stop(id);
        git('commit', '-q', '--allow-empty', '-m', 'two');
        const id2 = await adapter.launch(task.id, 'do it', repo, { sessionId: 'kookr-oc1' }, { tmuxName: 'kookr-oc2' });
        expect(pluginOf(id2)).toContain(base);
        expect(pluginOf(id2)).not.toContain(git('rev-parse', 'HEAD').trim());
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });

    test('a failed fresh launch removes its data dir; a failed resume keeps it', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      stageSessions(dataHomeOf(id), [['ses_abc123', null, 5]]);
      await adapter.stop(id);
      const taskDir = join(sessionRoot, 'opencode-data', task.id);
      vi.spyOn(backend, 'createSession').mockRejectedValueOnce(new Error('boom'));
      await expect(adapter.launch(task.id, 'x', '/workspace', { sessionId: 'kookr-oc1' }, { tmuxName: 'kookr-oc2' })).rejects.toThrow('boom');
      expect(existsSync(taskDir)).toBe(true);
      vi.spyOn(backend, 'createSession').mockRejectedValueOnce(new Error('boom2'));
      await expect(adapter.launch(task.id, 'x', '/workspace', undefined, { tmuxName: 'kookr-oc3' })).rejects.toThrow('boom2');
      expect(existsSync(taskDir)).toBe(false);
    });

    test('a timed-out launch whose late cleanup runs after a retry recreated the dir does not remove the retry data', async () => {
      const adapter = makeAdapter();
      const task = taskStore.createTask('do it', '/workspace');
      const taskDir = join(sessionRoot, 'opencode-data', task.id);
      let failLate!: (e: Error) => void;
      vi.spyOn(backend, 'createSession').mockImplementationOnce(
        () => new Promise<void>((_, reject) => { failLate = reject; }),
      );
      // Launch A hangs inside createSession (the timeout race already abandoned it).
      const late = adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc2' });
      late.catch(() => undefined);
      await vi.waitFor(() => expect(failLate).toBeDefined());
      // The retry of the SAME task wipes A's dir, recreates and re-marks it, and writes data.
      const id = await adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc3' });
      const retryData = join(dataHomeOf(id), 'retry-data.txt');
      writeFileSync(retryData, 'keep');
      // A's aborted launch now finishes its failure cleanup.
      failLate(new Error('late boom'));
      await expect(late).rejects.toThrow('late boom');
      expect(existsSync(taskDir)).toBe(true);
      expect(readFileSync(retryData, 'utf8')).toBe('keep');
    });

    test('a crash-recovery fresh launch keeps the ORIGINAL gate base after the worker committed', async () => {
      const repo = mkdtempSync(join(tmpdir(), 'oc-gate-repo-'));
      try {
        const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@e.x', ...a], { encoding: 'utf8', env: gitExecEnv() });
        git('init', '-q', '-b', 'main');
        git('commit', '-q', '--allow-empty', '-m', 'one');
        const base = git('rev-parse', 'HEAD').trim();
        const adapter = makeAdapter();
        const task = taskStore.createTask('do it', repo);
        const pluginOf = (i: string) => readFileSync(join(backend.sessions.get(i)!.spec.env!.OPENCODE_CONFIG_DIR!, 'plugins', 'kookr.js'), 'utf8');
        const id = await adapter.launch(task.id, 'do it', repo, undefined, { tmuxName: 'kookr-oc1' });
        await adapter.stop(id);
        git('commit', '-q', '--allow-empty', '-m', 'worker commit');
        const head = git('rev-parse', 'HEAD').trim();
        // Fresh (non-resuming) relaunch of the same task: the base must not move to the worker's commit.
        const id2 = await adapter.launch(task.id, 'do it', repo, undefined, { tmuxName: 'kookr-oc2' });
        expect(pluginOf(id2)).toContain(base);
        expect(pluginOf(id2)).not.toContain(head);
        await adapter.stop(id2);
        // A stored base that no longer exists in the repo is replaced by the current HEAD.
        writeFileSync(join(sessionRoot, 'opencode-data', task.id, 'gate-base'), `${'e'.repeat(40)}\n`);
        const id3 = await adapter.launch(task.id, 'do it', repo, undefined, { tmuxName: 'kookr-oc3' });
        expect(pluginOf(id3)).toContain(head);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });

    test('resume with an unreadable session DB fails clearly, keeps the data and does not launch fresh', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      const dataHome = dataHomeOf(id);
      await adapter.stop(id);
      mkdirSync(join(dataHome, 'opencode'), { recursive: true });
      writeFileSync(join(dataHome, 'opencode', 'opencode.db'), 'not sqlite');
      writeFileSync(join(dataHome, 'conversation-marker.txt'), 'keep');
      const failure = adapter.launch(task.id, 'x', '/workspace', { sessionId: 'kookr-oc1' }, { tmuxName: 'kookr-oc2' });
      await expect(failure).rejects.toBeInstanceOf(OpenCodeSessionUnreadableError);
      // The code leads the message: server paths that only keep err.message still carry it (#3531).
      await expect(failure).rejects.toThrow(/^opencode_session_unreadable: /);
      expect(backend.sessions.has('kookr-oc2')).toBe(false);
      expect(readFileSync(join(dataHome, 'conversation-marker.txt'), 'utf8')).toBe('keep');
      expect((adapter as any).tmuxToTaskId.size).toBe(0);
    });

    test('a successful launch drops its launch-scoped bookkeeping, so a session that never hits stop leaks none (#3531)', async () => {
      const adapter = makeAdapter();
      await launch(adapter);
      expect((adapter as any).launchTokens.size).toBe(0);
      expect((adapter as any).freshTaskDirs.size).toBe(0);
    });

    test('an already-aborted launch throws LaunchAbortedError and leaks no session bookkeeping', async () => {
      const adapter = makeAdapter();
      const task = taskStore.createTask('do it', '/workspace');
      const ac = new AbortController();
      ac.abort();
      await expect(adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc1', signal: ac.signal }))
        .rejects.toBeInstanceOf(LaunchAbortedError);
      const a = adapter as any;
      expect(a.tmuxToTaskId.size).toBe(0);
      expect(a.sessionDirs.size).toBe(0);
      expect(a.dataHomes.size).toBe(0);
      expect(backend.sessions.has('kookr-oc1')).toBe(false);
    });

    test('an abort that lands after the session dir was composed cleans up the dir, data home and bookkeeping', async () => {
      const ac = new AbortController();
      const adapter = makeAdapter({ composeSession: async (o) => { ac.abort(); return composeOpenCodeSession(o); } });
      const task = taskStore.createTask('do it', '/workspace');
      await expect(adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc1', signal: ac.signal }))
        .rejects.toBeInstanceOf(LaunchAbortedError);
      const a = adapter as any;
      expect(a.tmuxToTaskId.size).toBe(0);
      expect(a.sessionDirs.size).toBe(0);
      expect(a.dataHomes.size).toBe(0);
      expect(existsSync(join(sessionRoot, 'opencode-data', task.id))).toBe(false); // fresh launch: its data dir goes too
      expect(backend.sessions.has('kookr-oc1')).toBe(false);
    });

    test('stop sweeps the data of a completed task but keeps a terminated task resumable', async () => {
      const adapter = makeAdapter();
      const a = await launch(adapter);
      const dirA = join(sessionRoot, 'opencode-data', a.task.id);
      taskStore.completeTask(a.task.id);
      await adapter.stop(a.id);
      expect(existsSync(dirA)).toBe(false);

      const t2 = taskStore.createTask('two', '/workspace');
      const id2 = await adapter.launch(t2.id, 'two', '/workspace', undefined, { tmuxName: 'kookr-oc9' });
      const dir2 = join(sessionRoot, 'opencode-data', t2.id);
      taskStore.terminateTask(t2.id, { reason: 'unknown' } as never);
      await adapter.stop(id2);
      expect(existsSync(dir2)).toBe(true);
    });
  });

  // #3527: a dtach session survives a Kookr restart, but the restarted adapter has none of it in memory.
  describe('a session adopted after a Kookr restart', () => {
    const FIXTURE_DB = fileURLToPath(new URL('./__fixtures__/opencode-session.db', import.meta.url));
    const DAY = 86_400_000;
    const FIXTURE_SESSION = 'ses_e40a99e51ffeNDXOMdLPpnyMew';
    const taskDirOf = (taskId: string) => join(sessionRoot, 'opencode-data', taskId);
    /** Launch with one adapter, stage its DB and age its task dir, then hand back a "restarted" adapter. */
    async function launchThenRestart(ageDays: number, overrides: Partial<OpenCodeAdapterOptions> = {}) {
      const { task, id } = await launch(makeAdapter(overrides));
      const dbDir = join(backend.sessions.get(id)!.spec.env!.XDG_DATA_HOME!, 'opencode');
      mkdirSync(dbDir, { recursive: true });
      copyFileSync(FIXTURE_DB, join(dbDir, 'opencode.db'));
      const past = new Date(Date.now() - ageDays * DAY);
      utimesSync(taskDirOf(task.id), past, past);
      return { task, id, restarted: makeAdapter(overrides) };
    }

    test('stop records the token usage', async () => {
      const { task, id, restarted } = await launchThenRestart(0);
      await restarted.stop(id);
      expect(backend.sessions.get(id)!.alive).toBe(false);
      expect(taskStore.getTask(task.id)!.tokenUsage).toMatchObject({ inputTokens: 5545, outputTokens: 2, cacheReadTokens: 1792 });
    });

    test('stop records the opencode session id', async () => {
      const { task, id } = await launch(makeAdapter());
      const dbDir = join(backend.sessions.get(id)!.spec.env!.XDG_DATA_HOME!, 'opencode');
      mkdirSync(dbDir, { recursive: true });
      const db = new Database(join(dbDir, 'opencode.db'));
      db.exec('CREATE TABLE session (id text PRIMARY KEY, parent_id text, time_updated integer NOT NULL)');
      db.prepare('INSERT INTO session VALUES (?, ?, ?)').run('ses_adopted1', null, 5);
      db.close();
      await makeAdapter().stop(id);
      expect(taskStore.getTask(task.id)!.metadata?.opencodeSessionId).toBe('ses_adopted1');
    });

    test('stop of a completed task keeps its data for the done grace, even when the dir was last used long ago', async () => {
      const { task, id, restarted } = await launchThenRestart(2, { dataDoneTtlHours: 24 });
      taskStore.completeTask(task.id);
      await restarted.stop(id);
      expect(existsSync(taskDirOf(task.id))).toBe(true);
      expect(Date.now() - statSync(taskDirOf(task.id)).mtimeMs).toBeLessThan(60_000);
    });

    test('stop of a terminated session that ran past the age cap keeps its data resumable', async () => {
      const { task, id, restarted } = await launchThenRestart(15, { dataMaxAgeDays: 14 });
      taskStore.terminateTask(task.id, { reason: 'unknown' } as never);
      await restarted.stop(id);
      expect(existsSync(taskDirOf(task.id))).toBe(true);
    });

    test('a sweep before its stop keeps the data of a still-live session, and removes it once the session is gone', async () => {
      const { task, id, restarted } = await launchThenRestart(2, { dataDoneTtlHours: 24 });
      taskStore.completeTask(task.id);
      await restarted.sweepTaskData();
      expect(existsSync(taskDirOf(task.id))).toBe(true);
      await backend.killSession(id); // the session ends without a stop of this adapter
      await restarted.sweepTaskData();
      expect(existsSync(taskDirOf(task.id))).toBe(false);
    });

    test('a hook event marks the task data as used, so a session that later dies without a stop is not expired', async () => {
      const { task, id, restarted } = await launchThenRestart(15, { dataMaxAgeDays: 14 });
      restarted.injectHookEvent(id, hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }));
      await vi.waitFor(() => expect(Date.now() - statSync(taskDirOf(task.id)).mtimeMs).toBeLessThan(60_000), { timeout: 5_000 });
      await backend.killSession(id); // crashed: reconcile terminates the task without calling stop
      taskStore.terminateTask(task.id, { reason: 'unknown' } as never);
      await makeAdapter({ dataMaxAgeDays: 14 }).sweepTaskData();
      expect(existsSync(taskDirOf(task.id))).toBe(true);
    });

    test('hook events refresh the last-use time at most every 5 minutes', async () => {
      const { task, id, restarted } = await launchThenRestart(3);
      const dir = taskDirOf(task.id);
      const realNow = Date.now();
      const refreshed = () => statSync(dir).mtimeMs > realNow - DAY;
      const event = () => restarted.injectHookEvent(id, hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }));
      event();
      await vi.waitFor(() => expect(refreshed()).toBe(true), { timeout: 5_000 });
      const past = new Date(realNow - 3 * DAY);
      utimesSync(dir, past, past);
      event(); // within the interval: no refresh
      await new Promise((r) => setTimeout(r, 200));
      expect(refreshed()).toBe(false);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow + 5 * 60_000 + 1);
      try {
        event(); // past the interval: refreshed again
        await vi.waitFor(() => expect(refreshed()).toBe(true), { timeout: 5_000 });
      } finally {
        clock.mockRestore();
      }
    });

    test('a resume launch that starts while the sweep probes the backend keeps its data', async () => {
      const { task, id, restarted } = await launchThenRestart(15, { dataMaxAgeDays: 14 });
      await backend.killSession(id);
      taskStore.terminateTask(task.id, { reason: 'unknown' } as never);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const probe = vi.spyOn(backend, 'isAlive').mockImplementation(async () => { await gate; return false; });
      try {
        const sweep = restarted.sweepTaskData();
        await vi.waitFor(() => expect(probe).toHaveBeenCalled());
        // The operator reopens the task while the sweep waits on the backend (it has already read the status).
        taskStore.reopenTask(task.id);
        const resumed = restarted.launch(task.id, 'x', '/workspace', { sessionId: FIXTURE_SESSION }, { tmuxName: 'kookr-oc2' });
        release();
        await sweep;
        const id2 = await resumed;
        expect(backend.sessions.get(id2)!.spec.args).toEqual(['--session', FIXTURE_SESSION, '/workspace']);
        expect(existsSync(join(taskDirOf(task.id), 'data', 'opencode', 'opencode.db'))).toBe(true);
      } finally {
        probe.mockRestore();
      }
    });
  });

  describe('hook events and launches racing stop and the sweep (#4057)', () => {
    const FIXTURE_DB = fileURLToPath(new URL('./__fixtures__/opencode-session.db', import.meta.url));
    const FIXTURE_SESSION = 'ses_e40a99e51ffeNDXOMdLPpnyMew';
    const DAY = 86_400_000;
    const taskDirOf = (taskId: string) => join(sessionRoot, 'opencode-data', taskId);
    const toolHook = () => hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } });
    type Internals = { tmuxToTaskId: Map<string, string>; dataHomes: Map<string, string>; lastUseTouch: Map<string, number> };
    const internals = (a: OpenCodeAdapter) => a as unknown as Internals;

    test('a hook event after stop does not re-register the session, so its task data is still swept', async () => {
      const adapter = makeAdapter({ dataDoneTtlHours: 24 });
      const { task, id } = await launch(adapter);
      taskStore.completeTask(task.id);
      await adapter.stop(id); // kept for the done grace
      const late = adapter.injectHookEvent(id, toolHook());
      expect(late.parseStatus).toBe('ok'); // still dispatched
      await new Promise((r) => setTimeout(r, 50));
      expect(internals(adapter).tmuxToTaskId.has(id)).toBe(false);
      expect(internals(adapter).lastUseTouch.has(id)).toBe(false);
      const past = new Date(Date.now() - 2 * DAY);
      utimesSync(taskDirOf(task.id), past, past);
      await adapter.sweepTaskData();
      expect(existsSync(taskDirOf(task.id))).toBe(false);
    });

    test('a markSessionUsed in flight across stop does not put the data home back', async () => {
      const { id } = await launch(makeAdapter());
      const restarted = makeAdapter(); // adopts the session from the task store
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const marked = vi.mocked(isMarkedTaskDir);
      const real = marked.getMockImplementation()!;
      marked.mockClear();
      marked.mockImplementationOnce(async (dir, taskId) => { await gate; return real(dir, taskId); });
      restarted.injectHookEvent(id, toolHook()); // its adopt now waits on the marker read
      await restarted.stop(id);
      release();
      await vi.waitFor(() => expect(marked).toHaveBeenCalledTimes(2));
      await new Promise((r) => setTimeout(r, 50));
      expect(internals(restarted).dataHomes.has(id)).toBe(false);
      expect(internals(restarted).tmuxToTaskId.has(id)).toBe(false);
    });

    test('a relaunch under a stopped session name registers again', async () => {
      const adapter = makeAdapter();
      const { id } = await launch(adapter);
      await adapter.stop(id);
      const next = taskStore.createTask('next', '/workspace');
      await adapter.launch(next.id, 'next', '/workspace', undefined, { tmuxName: id });
      adapter.injectHookEvent(id, toolHook());
      expect(internals(adapter).tmuxToTaskId.get(id)).toBe(next.id);
      expect(internals(adapter).lastUseTouch.has(id)).toBe(true); // the live session's activity is recorded again
    });

    test('a hook event after a failed relaunch does not re-register the session, so its task data is still swept (#4085)', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      await adapter.stop(id);
      // The relaunch reuses the session name, which the task store still resolves to the task.
      const ac = new AbortController();
      ac.abort();
      await expect(adapter.launch(task.id, 'again', '/workspace', undefined, { tmuxName: id, signal: ac.signal }))
        .rejects.toThrow();
      expect(adapter.injectHookEvent(id, toolHook()).parseStatus).toBe('ok'); // still dispatched
      await new Promise((r) => setTimeout(r, 50));
      expect(internals(adapter).tmuxToTaskId.has(id)).toBe(false);
      expect(internals(adapter).lastUseTouch.has(id)).toBe(false);
      taskStore.completeTask(task.id);
      await adapter.sweepTaskData();
      expect(existsSync(taskDirOf(task.id))).toBe(false);
      // A later successful relaunch under the same name is live again.
      const next = taskStore.createTask('next', '/workspace');
      await adapter.launch(next.id, 'next', '/workspace', undefined, { tmuxName: id });
      adapter.injectHookEvent(id, toolHook());
      expect(internals(adapter).tmuxToTaskId.get(id)).toBe(next.id);
    });

    test('the sweep keeps a task dir another adapter marked as launching, and removes it once released (#4085)', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      await adapter.stop(id);
      taskStore.completeTask(task.id);
      const release = markTaskDirLaunching(taskDirOf(task.id));
      try {
        await adapter.sweepTaskData();
        expect(existsSync(taskDirOf(task.id))).toBe(true);
      } finally {
        release();
      }
      await adapter.sweepTaskData();
      expect(existsSync(taskDirOf(task.id))).toBe(false);
    });

    test('a resume launch that starts while a sweep removal of its dir is in flight waits for it, then launches fresh', async () => {
      const { task, id } = await launch(makeAdapter());
      const dbDir = join(backend.sessions.get(id)!.spec.env!.XDG_DATA_HOME!, 'opencode');
      mkdirSync(dbDir, { recursive: true });
      copyFileSync(FIXTURE_DB, join(dbDir, 'opencode.db'));
      await backend.killSession(id);
      const restarted = makeAdapter();
      const dir = taskDirOf(task.id);
      let resumed!: Promise<string>;
      // The lock stands for a sweep removal that is already past its active check (the launch was not registered yet).
      await withTaskDirLock(dir, async () => {
        resumed = restarted.launch(task.id, 'x', '/workspace', { sessionId: FIXTURE_SESSION }, { tmuxName: 'kookr-oc2' });
        resumed.catch(() => { /* asserted below */ });
        await new Promise((r) => setTimeout(r, 50));
        expect(backend.sessions.has('kookr-oc2')).toBe(false);
        rmSync(dir, { recursive: true, force: true });
      });
      const id2 = await resumed;
      expect(backend.sessions.get(id2)!.spec.args).toEqual(['/workspace']);
      expect(await isMarkedTaskDir(dir, task.id)).toBe(true);
    });
  });

  describe('initial prompt delivery (bracketed paste)', () => {
    test('is confirmed by the UserPromptSubmit hook', async () => {
      const adapter = makeAdapter({ promptBracketedPaste: true, promptSubmitConfirmTimeoutMs: 2000 });
      const task = taskStore.createTask('do it', '/workspace');
      const pending = adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc1' });
      await vi.waitFor(() => expect(backend.sessions.has('kookr-oc1')).toBe(true));
      await vi.waitFor(() => expect(backend.sessions.get('kookr-oc1')!.paneContent).toContain('do it'));
      adapter.injectHookEvent('kookr-oc1', hook('UserPromptSubmit', { prompt: 'do it' }));
      await pending;
      expect(taskStore.getTask(task.id)!.sessions[0]!.promptDelivery?.status).toBe('confirmed');
    });

    test('fails closed (and kills the session) when unacknowledged and the pane is idle', async () => {
      const adapter = makeAdapter({ promptBracketedPaste: true });
      const task = taskStore.createTask('do it', '/workspace');
      await expect(adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc1' }))
        .rejects.toThrow(/did not acknowledge the initial prompt/);
      expect(await backend.isAlive('kookr-oc1')).toBe(false);
      expect(taskStore.getTask(task.id)!.sessions).toHaveLength(0);
    });

    test('assumes submission when the pane shows a running turn without the hook', async () => {
      const adapter = makeAdapter({ promptBracketedPaste: true });
      const task = taskStore.createTask('do it', '/workspace');
      const pending = adapter.launch(task.id, 'do it', '/workspace', undefined, { tmuxName: 'kookr-oc1' });
      await vi.waitFor(() => expect(backend.sessions.has('kookr-oc1')).toBe(true));
      backend.sessions.get('kookr-oc1')!.paneContent += '\nworking  esc interrupt';
      await pending;
      expect(taskStore.getTask(task.id)!.sessions[0]!.promptDelivery?.status).toBe('assumed-submitted');
    });
  });

  describe('injectHookEvent', () => {
    test('normalises Claude-shaped payloads, dispatches events, and records the parent session', async () => {
      const adapter = makeAdapter();
      const { task, id } = await launch(adapter);
      const events: AgentEvent[] = [];
      adapter.onEvent((_name, event) => events.push(event));

      const start = adapter.injectHookEvent(id, hook('SessionStart', { source: 'startup' }));
      const tool = adapter.injectHookEvent(id, hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }));
      expect(start).toMatchObject({ parseStatus: 'ok', agentType: 'opencode', parentage: 'parent', sequence: 1 });
      expect(tool).toMatchObject({ parseStatus: 'ok', sequence: 2 });
      expect(events.map((e) => e.type)).toEqual(['session_start', 'tool_use']);
      expect(taskStore.getTask(task.id)!.sessions[0]!.claudeSessionId).toBe('kookr-oc1');
    });

    test('never throws on malformed or unknown payloads', async () => {
      const adapter = makeAdapter();
      const { id } = await launch(adapter);
      expect(adapter.injectHookEvent(id, '{not json').parseStatus).toBe('malformed');
      expect(adapter.injectHookEvent(id, hook('SomethingUnknown')).parseStatus).toBe('dropped');
    });
  });

  describe('preflight', () => {
    const exec = (out: string): ProbeExecRunner => async () => ({ stdout: out, stderr: '' });

    test('is ok on the pinned version and memoized', async () => {
      const spy = vi.fn(exec('1.19.5\n'));
      const adapter = makeAdapter({ probeExec: spy });
      expect(await adapter.preflight()).toMatchObject({ kind: 'ok', version: '1.19.5', resolvedPath: '/opt/opencode' });
      await adapter.preflight();
      expect(spy).toHaveBeenCalledTimes(1);
    });

    test('is absent on another version', async () => {
      const adapter = makeAdapter({ probeExec: exec('2.2.0\n') });
      expect(await adapter.preflight()).toMatchObject({ kind: 'absent', envVarName: 'KOOKR_OPENCODE_BIN' });
    });
  });
});
