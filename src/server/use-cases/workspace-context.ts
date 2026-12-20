import { basename, dirname, resolve } from 'node:path';
import { gitIn } from '../../core/git-helpers.js';
import type { ProjectConfigStore } from '../../core/project-config-store.js';
import { getProjectId } from '../../core/project-identity.js';

interface TaskSessionLike {
  cwd?: string;
}

interface TaskLike {
  projectId?: string;
  cwd: string;
  sessions: TaskSessionLike[];
}

export interface WorkspaceContextDeps {
  taskStore: {
    getAllTasks(): TaskLike[];
    viewTasks?(): readonly TaskLike[];
  };
  serverCwd: string;
  serverProjectId?: string;
  projectConfigStore?: Pick<ProjectConfigStore, 'getConfig'>;
  /** Disable task-history probing when the caller is resolving configured inventory only. */
  includeTaskFallback?: boolean;
}

export interface WorkspaceContext {
  projectId: string;
  repoPath: string;
}

/**
 * Resolve the authoritative main checkout for a project.
 * For linked worktrees, this prefers git-common-dir so the workspace operates
 * on the shared repository root rather than an arbitrary linked checkout.
 */
export async function resolveWorkspaceContext(
  projectId: string,
  deps: WorkspaceContextDeps,
): Promise<WorkspaceContext> {
  const roots = new Set<string>();
  const checkedPaths = new Set<string>();
  const rootProjectIds = new Map<string, Promise<string | null>>();

  const addCandidate = async (path: string): Promise<void> => {
    if (checkedPaths.has(path)) return;
    checkedPaths.add(path);
    await addMatchingRepoRoot(roots, projectId, path, rootProjectIds);
  };

  const localPath = deps.projectConfigStore?.getConfig(projectId)?.localPath;
  if (localPath) {
    await addCandidate(localPath);
  }

  if (deps.serverProjectId && deps.serverProjectId === projectId) {
    await addCandidate(deps.serverCwd);
  }

  if (deps.includeTaskFallback !== false) {
    const tasks = deps.taskStore.viewTasks
      ? deps.taskStore.viewTasks()
      : deps.taskStore.getAllTasks();
    for (const task of tasks) {
      if (task.projectId !== projectId) continue;

      await addCandidate(task.cwd);

      for (const session of task.sessions) {
        if (!session.cwd) continue;
        await addCandidate(session.cwd);
      }
    }
  }

  if (roots.size === 1) {
    return { projectId, repoPath: Array.from(roots)[0] };
  }

  if (roots.size === 0) {
    throw new Error(`Unable to determine repository root for ${projectId}`);
  }

  throw new Error(`Multiple repository roots found for ${projectId}`);
}

async function addMatchingRepoRoot(
  roots: Set<string>,
  projectId: string,
  path: string,
  rootProjectIds: Map<string, Promise<string | null>>,
): Promise<void> {
  const root = await resolveCanonicalRepoRoot(path);
  if (!root) return;

  if (projectId.startsWith('local/')) {
    roots.add(root);
    return;
  }

  let lookup = rootProjectIds.get(root);
  if (!lookup) {
    lookup = getProjectId(root);
    rootProjectIds.set(root, lookup);
  }
  const currentProjectId = await lookup;
  if (currentProjectId === projectId) {
    roots.add(root);
  }
}

async function resolveCanonicalRepoRoot(path: string): Promise<string | null> {
  const commonDir = await gitIn(path, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (commonDir) {
    const trimmed = commonDir.trim();
    if (basename(trimmed) === '.git') {
      return resolve(dirname(trimmed));
    }
    return resolve(trimmed);
  }

  const toplevel = await gitIn(path, 'rev-parse', '--show-toplevel');
  return toplevel ? resolve(toplevel) : null;
}
