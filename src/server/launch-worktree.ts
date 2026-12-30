import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { removeRegisteredWorktree } from '../adapters/worktree-safety.js';
import { runGitIn } from '../core/git-helpers.js';
import { resolveRemoteWorktreeBase } from './worktree-guardrails.js';

export type LaunchWorktreeErrorCode =
  | 'new_worktree_requires_git_repo'
  | 'new_worktree_unborn_repo'
  | 'new_worktree_failed';

/**
 * Thrown when launch-time isolated worktree creation cannot proceed.
 * Routes map repo-eligibility failures to HTTP 400 and git creation failures to HTTP 500.
 */
export class LaunchWorktreeError extends Error {
  readonly code: LaunchWorktreeErrorCode;

  constructor(code: LaunchWorktreeErrorCode, message: string) {
    super(message);
    this.name = 'LaunchWorktreeError';
    this.code = code;
  }
}

export function isLaunchWorktreeError(err: unknown): err is LaunchWorktreeError {
  return err instanceof LaunchWorktreeError;
}

export interface LaunchWorktreeEligibility {
  /** Main checkout root containing the repository's `.git` directory. */
  repoRoot: string;
  /** Commit-ish ref used as the starting point for the new task worktree. */
  baseRef: string;
}

export interface CreatedLaunchWorktree extends LaunchWorktreeEligibility {
  worktreePath: string;
  branchName: string;
  /** True when the main checkout had uncommitted tracked or untracked changes. */
  mainRepoDirty: boolean;
  /** True when `git status --porcelain` failed so cleanliness could not be verified. */
  mainRepoStatusUnknown?: true;
}

const FALLBACK_BASE_REFS = ['main', 'master', 'HEAD'] as const;

/** Keep server-derived worktree directory names free of path separators and special characters. */
export function sanitizeRepoBase(repoRoot: string): string {
  const raw = basename(repoRoot) || 'repo';
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'repo';
}

async function resolveMainRepoRoot(cwd: string): Promise<string | null> {
  const toplevel = await runGitIn(cwd, ['rev-parse', '--show-toplevel']);
  if (toplevel.kind !== 'ok' || !toplevel.stdout) return null;

  const resolvedTopLevel = resolve(toplevel.stdout);
  const commonDir = await runGitIn(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (commonDir.kind !== 'ok' || !commonDir.stdout) return resolvedTopLevel;

  const trimmedCommonDir = resolve(commonDir.stdout);
  return basename(trimmedCommonDir) === '.git'
    ? resolve(dirname(trimmedCommonDir))
    : resolvedTopLevel;
}

async function resolvesToCommit(repoRoot: string, ref: string): Promise<boolean> {
  const result = await runGitIn(repoRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  return result.kind === 'ok' && result.stdout.length > 0;
}

async function resolveLaunchWorktreeBaseRef(repoRoot: string): Promise<string | null> {
  const remoteBase = await resolveRemoteWorktreeBase(repoRoot);
  if (remoteBase && await resolvesToCommit(repoRoot, remoteBase)) {
    return remoteBase;
  }
  for (const ref of FALLBACK_BASE_REFS) {
    if (await resolvesToCommit(repoRoot, ref)) {
      return ref;
    }
  }
  return null;
}

/**
 * Verify that `cwd` sits inside a git repository with at least one commit
 * before running side effects during launch.
 */
export async function validateLaunchWorktreeEligibility(
  cwd: string,
): Promise<LaunchWorktreeEligibility> {
  const repoRoot = await resolveMainRepoRoot(cwd);
  if (!repoRoot) {
    throw new LaunchWorktreeError(
      'new_worktree_requires_git_repo',
      `Isolated worktree creation requires a git repository (not a git repository: ${cwd})`,
    );
  }

  const baseRef = await resolveLaunchWorktreeBaseRef(repoRoot);
  if (!baseRef) {
    throw new LaunchWorktreeError(
      'new_worktree_unborn_repo',
      `Isolated worktree creation requires at least one commit in the repository (${repoRoot})`,
    );
  }

  return { repoRoot, baseRef };
}

/**
 * Create a server-managed isolated git worktree and branch for a single task.
 * Path and branch names are always server-derived — never taken from user input.
 */
export async function createLaunchWorktree(opts: {
  cwd: string;
  worktreesDir: string;
  eligibility?: LaunchWorktreeEligibility;
}): Promise<CreatedLaunchWorktree> {
  const { repoRoot, baseRef } = opts.eligibility ?? await validateLaunchWorktreeEligibility(opts.cwd);
  const resolvedWorktreesDir = resolve(opts.worktreesDir);
  const repoBase = sanitizeRepoBase(repoRoot);
  const shortUuid = randomUUID().slice(0, 8);
  const worktreePath = join(resolvedWorktreesDir, `${repoBase}-${shortUuid}`);
  const branchName = `kookr/task-${shortUuid}`;

  if (dirname(worktreePath) !== resolvedWorktreesDir) {
    throw new LaunchWorktreeError(
      'new_worktree_failed',
      'Refusing to create launch worktree outside the configured worktrees directory',
    );
  }

  try {
    await mkdir(resolvedWorktreesDir, { recursive: true });
  } catch (err) {
    throw new LaunchWorktreeError(
      'new_worktree_failed',
      `Failed to prepare worktrees directory ${resolvedWorktreesDir}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const addResult = await runGitIn(repoRoot, [
    'worktree',
    'add',
    '-b',
    branchName,
    worktreePath,
    baseRef,
  ]);
  if (addResult.kind !== 'ok') {
    throw new LaunchWorktreeError(
      'new_worktree_failed',
      `Failed to create isolated git worktree at ${worktreePath} from ${baseRef} (${addResult.kind})`,
    );
  }

  const statusResult = await runGitIn(repoRoot, ['status', '--porcelain']);
  if (statusResult.kind !== 'ok') {
    console.warn(`[launch-worktree] could not check main checkout status for ${repoRoot} (${statusResult.kind})`);
  }
  const mainRepoDirty = statusResult.kind === 'ok' && statusResult.stdout.length > 0;
  const mainRepoStatusUnknown = statusResult.kind !== 'ok' ? true as const : undefined;

  return {
    repoRoot,
    worktreePath,
    branchName,
    baseRef,
    mainRepoDirty,
    ...(mainRepoStatusUnknown ? { mainRepoStatusUnknown } : {}),
  };
}

/**
 * Best-effort rollback for a launch worktree created before task persistence or
 * session attach failed. Deletes the branch only after the worktree is removed
 * so an attached branch is never forced out from under a directory.
 */
export async function rollbackLaunchWorktree(created: CreatedLaunchWorktree): Promise<void> {
  try {
    const removal = await removeRegisteredWorktree(created.worktreePath, {
      force: true,
      repoPath: created.repoRoot,
    });
    if (!removal.removed) {
      console.warn(
        `[launch-worktree] rollback did not remove ${created.worktreePath}: ${removal.reason ?? 'unknown'}`,
      );
      return;
    }
    const branchResult = await runGitIn(created.repoRoot, ['branch', '-D', created.branchName]);
    if (branchResult.kind !== 'ok') {
      console.warn(
        `[launch-worktree] rollback removed ${created.worktreePath} but could not delete branch ${created.branchName} (${branchResult.kind})`,
      );
    }
  } catch (err) {
    console.warn(
      `[launch-worktree] rollback failed for ${created.worktreePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
