import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AdapterRegistry } from '../adapters/agent-adapter.js';
import { TaskStore } from '../core/tasks.js';
import {
  createLaunchWorktree,
  LaunchWorktreeError,
  rollbackLaunchWorktree,
  sanitizeRepoBase,
  validateLaunchWorktreeEligibility,
} from './launch-worktree.js';
import { HardCapValidationError, launchTask, type LaunchServiceDeps } from './launch-service.js';

function git(cwd: string, ...args: string[]): string {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function initGitRepo(dir: string, options: { commit?: boolean } = {}): Promise<void> {
  await mkdir(dir, { recursive: true });
  git(dir, 'init');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  if (options.commit !== false) {
    await writeFile(join(dir, 'README.md'), '# test\n');
    git(dir, 'add', 'README.md');
    git(dir, 'commit', '-m', 'init');
    git(dir, 'branch', '-M', 'main');
  }
}

function makeLaunchDeps(opts: {
  kookrDir: string;
  agentTypes?: string[];
  launchImpl?: (taskId: string, prompt: string, cwd: string) => Promise<void>;
  maxActiveTasks?: number;
}): { deps: LaunchServiceDeps; taskStore: TaskStore; launchSpy: ReturnType<typeof vi.fn> } {
  const taskStore = new TaskStore();
  const adapterRegistry = new AdapterRegistry();
  const launchSpy = vi.fn(async (taskId: string, prompt: string, cwd: string) => {
    if (opts.launchImpl) {
      await opts.launchImpl(taskId, prompt, cwd);
      return;
    }
    taskStore.addSession(taskId, {
      tmuxSession: `sess-${taskId.slice(0, 8)}`,
      agentType: 'claude-code',
      cwd,
      createdAt: new Date(),
      lastStatus: 'running',
    });
  });

  for (const type of opts.agentTypes ?? ['claude-code']) {
    adapterRegistry.register({
      agentType: type as 'claude-code' | 'agy-cli',
      launch: launchSpy,
      stop: vi.fn(async () => undefined),
      isAlive: vi.fn(async () => false),
      sendInput: vi.fn(async () => undefined),
      captureDisplay: vi.fn(async () => ''),
    } as never);
  }

  const monitor = {
    registerAgent: vi.fn(),
    getSnapshot: vi.fn(() => []),
    getAgentEvents: vi.fn(() => []),
  };
  const watchdog = {
    registerAgent: vi.fn(),
    track: vi.fn(),
    untrack: vi.fn(),
    getTrackedAgents: vi.fn(() => []),
  };

  const deps: LaunchServiceDeps = {
    taskStore,
    adapterRegistry,
    kookrDir: opts.kookrDir,
    getProjectId: async () => 'local/test',
    getMaxActiveTasks: () => opts.maxActiveTasks ?? 10,
    flushTasks: vi.fn(async () => undefined),
    lifecycleDeps: {
      adapter: adapterRegistry.get((opts.agentTypes?.[0] ?? 'claude-code') as 'claude-code'),
      monitor: monitor as never,
      taskStore,
      hookWatcher: {
        isWatching: vi.fn(() => false),
        watch: vi.fn(),
        unwatch: vi.fn(),
      } as never,
      watchdog: watchdog as never,
      githubScanner: {
        isActive: vi.fn(() => false),
        processTaskPrompt: vi.fn(),
      } as never,
      autoNameTask: vi.fn(),
    },
  };

  return { deps, taskStore, launchSpy };
}

describe('launch-worktree', () => {
  it('sanitizes repository directory names before constructing paths', () => {
    expect(sanitizeRepoBase('/tmp/my.weird repo..name!')).toBe('my-weird-repo-name');
    expect(sanitizeRepoBase('/tmp/...')).toBe('repo');
    expect(sanitizeRepoBase('/tmp/kookr_app-1')).toBe('kookr_app-1');
  });

  it('rejects non-git directories with new_worktree_requires_git_repo', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'launch-wt-nongit-'));
    try {
      await expect(validateLaunchWorktreeEligibility(dir)).rejects.toMatchObject({
        name: 'LaunchWorktreeError',
        code: 'new_worktree_requires_git_repo',
      } satisfies Partial<LaunchWorktreeError>);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects unborn git repositories with new_worktree_unborn_repo', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'launch-wt-unborn-'));
    try {
      await initGitRepo(dir, { commit: false });
      await expect(validateLaunchWorktreeEligibility(dir)).rejects.toMatchObject({
        name: 'LaunchWorktreeError',
        code: 'new_worktree_unborn_repo',
      } satisfies Partial<LaunchWorktreeError>);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('creates an isolated worktree under worktreesDir, reports dirty main checkout, and rolls back cleanly', async () => {
    const base = await mkdtemp(join(tmpdir(), 'launch-wt-test-'));
    const repoDir = join(base, 'demo.repo');
    const worktreesDir = join(base, 'task-worktrees');
    try {
      await initGitRepo(repoDir);
      await writeFile(join(repoDir, 'dirty.txt'), 'uncommitted\n');

      const created = await createLaunchWorktree({ cwd: repoDir, worktreesDir });
      expect(dirname(created.worktreePath)).toBe(worktreesDir);
      expect(created.worktreePath).toMatch(/\/demo-repo-[0-9a-f]{8}$/);
      expect(created.branchName).toMatch(/^kookr\/task-[0-9a-f]{8}$/);
      expect(created.baseRef).toBe('main');
      expect(created.mainRepoDirty).toBe(true);
      expect(existsSync(created.worktreePath)).toBe(true);
      expect(git(created.worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(created.branchName);
      expect(existsSync(join(created.worktreePath, 'dirty.txt'))).toBe(false);

      await rollbackLaunchWorktree(created);
      expect(existsSync(created.worktreePath)).toBe(false);
      expect(git(repoDir, 'branch', '--list', created.branchName)).toBe('');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('refuses to remove the primary checkout or an unrelated branch during rollback', async () => {
    const repoDir = await mkdtemp(join(tmpdir(), 'launch-wt-refuse-'));
    try {
      await initGitRepo(repoDir);
      git(repoDir, 'branch', 'unrelated-keep');

      await rollbackLaunchWorktree({
        repoRoot: repoDir,
        worktreePath: repoDir,
        branchName: 'unrelated-keep',
        baseRef: 'main',
        mainRepoDirty: false,
      });

      expect(existsSync(repoDir)).toBe(true);
      expect(git(repoDir, 'branch', '--list', 'unrelated-keep')).toBe('unrelated-keep');
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it('prefers origin/HEAD when a remote base ref exists', async () => {
    const base = await mkdtemp(join(tmpdir(), 'launch-wt-remote-'));
    const repoDir = join(base, 'repo');
    const remoteDir = join(base, 'origin.git');
    const worktreesDir = join(base, 'task-worktrees');
    try {
      await initGitRepo(repoDir);
      await mkdir(remoteDir, { recursive: true });
      git(remoteDir, 'init', '--bare');
      git(repoDir, 'checkout', '-b', 'staging');
      await writeFile(join(repoDir, 'STAGING.md'), 'staging\n');
      git(repoDir, 'add', 'STAGING.md');
      git(repoDir, 'commit', '-m', 'staging commit');
      git(repoDir, 'remote', 'add', 'origin', remoteDir);
      git(repoDir, 'push', '-u', 'origin', 'staging');
      git(repoDir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/staging');

      const created = await createLaunchWorktree({ cwd: repoDir, worktreesDir });
      try {
        expect(created.baseRef).toBe('origin/staging');
        expect(existsSync(join(created.worktreePath, 'STAGING.md'))).toBe(true);
      } finally {
        await rollbackLaunchWorktree(created);
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe('launchTask integration for hardCapUsd and newWorktree', () => {
  it('creates an isolated worktree, omits nested worktree add guidance, warns on dirty main, and records hardCapUsd', async () => {
    const base = await mkdtemp(join(tmpdir(), 'launch-svc-wt-'));
    const repoDir = join(base, 'my-repo');
    const kookrDir = join(base, 'kookr-data');
    try {
      await initGitRepo(repoDir);
      await writeFile(join(repoDir, 'uncommitted.txt'), 'wip\n');
      const { deps, launchSpy } = makeLaunchDeps({ kookrDir });

      const result = await launchTask(deps, {
        prompt: 'Ship quick launch feature',
        cwd: repoDir,
        agentType: 'claude-code',
        hardCapUsd: 12.5,
        newWorktree: true,
      });

      expect(result.queued).toBe(false);
      expect(result.task.cwd).not.toBe(repoDir);
      expect(dirname(result.task.cwd)).toBe(join(kookrDir, 'task-worktrees'));
      expect(result.task.launchIntent?.cwd).toBe(result.task.cwd);
      expect(result.task.hardCapUsd).toBe(12.5);
      expect(result.task.launchIntent?.hardCapUsd).toBe(12.5);
      expect(result.task.launchNote).toContain('uncommitted changes');
      expect(result.task.prompt).not.toMatch(/git\s+worktree\s+add/i);
      expect(result.task.prompt).toContain('Delivery is pre-authorized for this task');
      expect(launchSpy).toHaveBeenCalledWith(
        result.task.id,
        expect.stringContaining('uncommitted changes'),
        result.task.cwd,
        undefined,
        expect.anything(),
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('rolls back the created worktree and branch if pre-launch setup throws before adapter.launch', async () => {
    const base = await mkdtemp(join(tmpdir(), 'launch-svc-setup-rb-'));
    const repoDir = join(base, 'repo');
    const kookrDir = join(base, 'kookr-data');
    try {
      await initGitRepo(repoDir);
      const { deps, taskStore } = makeLaunchDeps({ kookrDir });
      vi.spyOn(taskStore, 'beginStartingLaunch').mockImplementationOnce(() => {
        throw new Error('pre-launch boom');
      });

      await expect(launchTask(deps, {
        prompt: 'Fail during pre-launch setup',
        cwd: repoDir,
        agentType: 'claude-code',
        newWorktree: true,
      })).rejects.toThrow('pre-launch boom');

      const worktreesList = git(repoDir, 'worktree', 'list', '--porcelain');
      expect(worktreesList.match(/^worktree /gm)).toHaveLength(1);
      expect(git(repoDir, 'branch', '--list', 'kookr/task-*')).toBe('');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('rolls back the created worktree and branch if pre-session adapter launch fails', async () => {
    const base = await mkdtemp(join(tmpdir(), 'launch-svc-rollback-'));
    const repoDir = join(base, 'repo');
    const kookrDir = join(base, 'kookr-data');
    try {
      await initGitRepo(repoDir);
      const { deps } = makeLaunchDeps({
        kookrDir,
        launchImpl: async () => {
          throw new Error('adapter boom before session');
        },
      });

      await expect(launchTask(deps, {
        prompt: 'Fail before session',
        cwd: repoDir,
        agentType: 'claude-code',
        newWorktree: true,
      })).rejects.toThrow('adapter boom before session');

      const worktreesList = git(repoDir, 'worktree', 'list', '--porcelain');
      expect(worktreesList.match(/^worktree /gm)).toHaveLength(1);
      expect(git(repoDir, 'branch', '--list', 'kookr/task-*')).toBe('');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('rejects non-positive/non-finite hardCapUsd and adds an unpriced note for agy-cli', async () => {
    const base = await mkdtemp(join(tmpdir(), 'launch-svc-cap-'));
    const repoDir = join(base, 'repo');
    const kookrDir = join(base, 'kookr-data');
    try {
      await initGitRepo(repoDir);
      const { deps } = makeLaunchDeps({ kookrDir, agentTypes: ['agy-cli'] });

      await expect(launchTask(deps, {
        prompt: 'Bad cap',
        cwd: repoDir,
        agentType: 'agy-cli',
        hardCapUsd: 0,
      })).rejects.toBeInstanceOf(HardCapValidationError);

      await expect(launchTask(deps, {
        prompt: 'Bad cap',
        cwd: repoDir,
        agentType: 'agy-cli',
        hardCapUsd: Number.NaN,
      })).rejects.toBeInstanceOf(HardCapValidationError);

      const res = await launchTask(deps, {
        prompt: 'Unpriced agent with cap',
        cwd: repoDir,
        agentType: 'agy-cli',
        hardCapUsd: 5,
      });
      expect(res.task.hardCapUsd).toBe(5);
      expect(res.task.launchNote).toContain('agy-cli');
      expect(res.task.launchNote).toContain('positive finite costUsd');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('deduplicates against the requested cwd and avoids creating a leaked worktree on duplicate', async () => {
    const base = await mkdtemp(join(tmpdir(), 'launch-svc-dedup-'));
    const repoDir = join(base, 'repo');
    const kookrDir = join(base, 'kookr-data');
    try {
      await initGitRepo(repoDir);
      const { deps } = makeLaunchDeps({ kookrDir });

      // Include an existing guardrail sentinel so both launches share the exact
      // same effective prompt and exercise cwd dedup against opts.cwd.
      // Note: two fresh `newWorktree: true` launches are intentionally distinct
      // once created (each gets its own isolated worktree cwd, which supports
      // `batchCount > 1`); matching an active non-worktree task in `opts.cwd`
      // still deduplicates without leaking a worktree.
      const first = await launchTask(deps, {
        prompt: 'Do not commit to main. Same prompt twice',
        cwd: repoDir,
        agentType: 'claude-code',
      });
      expect(first.duplicate).toBeUndefined();

      const second = await launchTask(deps, {
        prompt: 'Do not commit to main. Same prompt twice',
        cwd: repoDir,
        agentType: 'claude-code',
        newWorktree: true,
      });
      expect(second.duplicate).toBe(true);
      expect(second.task.id).toBe(first.task.id);
      const worktreesList = git(repoDir, 'worktree', 'list', '--porcelain');
      expect(worktreesList.match(/^worktree /gm)).toHaveLength(1);
      expect(git(repoDir, 'branch', '--list', 'kookr/task-*')).toBe('');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
