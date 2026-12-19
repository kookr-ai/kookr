/**
 * Discover recent successful idea-scout runs and in-flight scouts for a repo
 * (issue #1715 starvation-refill inputs; RFC overnight-throughput PR1).
 *
 * "Successful ideation" requires ≥1 published issue receipt (`issue-created.json`)
 * under the run — DONE+mtime alone is content-blind and suppressed overnight
 * refill when scouts finished without usable issues.
 */

import { open, readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { isTerminalStatus } from './task-status.js';
import type { Task } from './tasks.js';
import { isTerminatedAtLaunch } from '../shared/contracts/task.js';
import {
  defaultIdeaScoutRepoStateDir,
  isIdeaScoutPlaybookId,
  repoToPlaybookSlug,
  SUCCESSFUL_IDEATION_LOOKBACK_MS,
} from './pipeline-starvation.js';
import { projectIdFromRepoSpecifier } from './project-identity.js';

const UMBRELLA_TITLE_RE = /umbrella/i;

export interface SuccessfulIdeationHit {
  /** Completion clock: recent readable state.md mtime, otherwise directory mtime. */
  atMs: number;
  /** Count of non-umbrella issue-created receipts under the run. */
  issueCreatedCount: number;
  runKey: string;
}

/**
 * Count non-umbrella `issue-created.json` receipts under an idea-scout run dir.
 * Walks recommendations/<slug>/issue-created.json and top-level issue-created.json.
 */
export async function countEligibleIssueCreatedInRunDir(runDir: string): Promise<number> {
  let count = 0;

  const tryFile = async (path: string): Promise<void> => {
    try {
      const raw = await readFile(path, 'utf-8');
      const parsed = JSON.parse(raw) as { title?: unknown; number?: unknown };
      const title = typeof parsed.title === 'string' ? parsed.title : '';
      if (UMBRELLA_TITLE_RE.test(title)) return;
      // Require a published issue number when present; accept missing number
      // only if title is non-empty (older receipts).
      if (typeof parsed.number === 'number' || title.length > 0) count += 1;
    } catch {
      // unreadable / invalid JSON — skip
    }
  };

  await tryFile(join(runDir, 'issue-created.json'));

  const recRoot = join(runDir, 'recommendations');
  let recEntries: string[];
  try {
    recEntries = await readdir(recRoot);
  } catch {
    return count;
  }
  for (const name of recEntries) {
    if (name.startsWith('.')) continue;
    await tryFile(join(recRoot, name, 'issue-created.json'));
  }
  return count;
}

/**
 * Scan idea-scout playbook-state for a successful completion inside the
 * lookback window. Success requires ≥1 non-umbrella issue-created receipt.
 * State text does not affect eligibility; a recent readable state's mtime
 * supplies the completion clock, otherwise the run's directory mtime does.
 */
export async function findRecentSuccessfulIdeationDetails(
  repo: string,
  opts: {
    nowMs?: number;
    lookbackMs?: number;
    ideaScoutStateDir?: string;
  } = {},
): Promise<SuccessfulIdeationHit | null> {
  const nowMs = opts.nowMs ?? Date.now();
  const lookbackMs = opts.lookbackMs ?? SUCCESSFUL_IDEATION_LOOKBACK_MS;
  const windowStart = nowMs - lookbackMs;
  const base = opts.ideaScoutStateDir ?? defaultIdeaScoutRepoStateDir(repo);

  let entries: string[];
  try {
    entries = await readdir(base);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }

  let best: SuccessfulIdeationHit | null = null;
  for (const runKey of entries) {
    if (runKey.startsWith('.')) continue;
    const runDir = join(base, runKey);
    let runStat;
    try {
      runStat = await stat(runDir);
    } catch {
      continue;
    }
    if (!runStat.isDirectory()) continue;
    if (runStat.mtimeMs < windowStart) continue;

    const issueCreatedCount = await countEligibleIssueCreatedInRunDir(runDir);
    if (issueCreatedCount < 1) continue;

    let atMs = runStat.mtimeMs;
    const statePath = join(runDir, 'state.md');
    try {
      // Probe readability without loading the document. A failed read must
      // still skip state metadata and preserve the directory-clock fallback.
      const stateFile = await open(statePath, 'r');
      try {
        await stateFile.read(Buffer.alloc(1), 0, 1, 0);
      } finally {
        await stateFile.close();
      }
      const stateMtime = (await stat(statePath)).mtimeMs;
      if (stateMtime >= windowStart) {
        atMs = stateMtime;
      }
    } catch {
      // Missing/unreadable state.md — issue-created alone is enough.
    }

    if (atMs < windowStart) continue;
    if (best === null || atMs > best.atMs) {
      best = { atMs, issueCreatedCount, runKey };
    }
  }
  return best;
}

/**
 * Timestamp (ms) of the most recent successful ideation, or null.
 * Back-compat wrapper for callers that only need the suppress clock.
 */
export async function findRecentSuccessfulIdeationAtMs(
  repo: string,
  opts: {
    nowMs?: number;
    lookbackMs?: number;
    ideaScoutStateDir?: string;
  } = {},
): Promise<number | null> {
  const hit = await findRecentSuccessfulIdeationDetails(repo, opts);
  return hit?.atMs ?? null;
}

/**
 * True when `task` is a repository-idea-scout, whatever its repo: its
 * playbookId names the idea-scout playbook, or — only when playbookId is
 * unset (CLI-spawned scouts) — its prompt mentions the idea scout. A task
 * stamped with any other playbook never counts: parallel-issue-batch and
 * tactiswarm-iterative-cycle prompts mention idea-scout and must not
 * false-positive (issue #4503).
 */
export function isIdeaScoutTask(task: Pick<Task, 'playbookId' | 'prompt'>): boolean {
  if (isIdeaScoutPlaybookId(task.playbookId)) return true;
  if (task.playbookId) return false;
  const prompt = (task.prompt ?? '').toLowerCase();
  return prompt.includes('repository idea scout') || prompt.includes('idea-scout');
}

/**
 * True when `task` looks like a repository-idea-scout for `repo`: an
 * idea-scout per {@link isIdeaScoutTask}, matched to `repo` by projectId or
 * by repo name in its projectId, name or prompt.
 */
export function isIdeaScoutTaskForRepo(repo: string, task: Task): boolean {
  if (!isIdeaScoutTask(task)) return false;
  const projectId = projectIdFromRepoSpecifier(repo)?.toLowerCase() ?? null;
  const slug = repoToPlaybookSlug(repo);
  const repoLower = repo.trim().toLowerCase();
  if (projectId && task.projectId?.toLowerCase() === projectId) return true;
  const hay = `${task.projectId ?? ''} ${task.name ?? ''} ${task.prompt ?? ''}`.toLowerCase();
  return hay.includes(repoLower) || hay.includes(slug);
}

/**
 * True when any non-terminal task looks like a repository-idea-scout for the
 * given repo (by playbookId + projectId, with prompt fallback only when
 * playbookId is missing — batch playbook bodies mention idea-scout and must
 * not false-positive as an in-flight scout).
 */
export function isIdeaScoutInFlightForRepo(repo: string, tasks: readonly Task[]): boolean {
  for (const task of tasks) {
    if (isTerminalStatus(task.status)) continue;
    if (isIdeaScoutTaskForRepo(repo, task)) return true;
  }
  return false;
}

/**
 * How many idea-scouts for `repo` died at launch (`launch_error` family)
 * at or after `sinceMs` (issue #2744). Used to salt the next spawn's
 * idempotency key and to bound retries inside the anti-thrash / UTC-day window.
 */
export function countTerminatedAtLaunchIdeaScoutsForRepo(
  repo: string,
  tasks: readonly Task[],
  sinceMs: number,
): number {
  let count = 0;
  for (const task of tasks) {
    if (!isIdeaScoutTaskForRepo(repo, task)) continue;
    if (!isTerminatedAtLaunch(task)) continue;
    const createdMs = task.createdAt instanceof Date ? task.createdAt.getTime() : Number.NaN;
    if (!Number.isFinite(createdMs) || createdMs < sinceMs) continue;
    count += 1;
  }
  return count;
}
