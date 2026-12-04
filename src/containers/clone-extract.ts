import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants as fsConstants } from 'node:fs';
import { access, lstat, mkdir, open, readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const execFileAsync = promisify(execFile);

/** Env for host git commands that touch a worker-writable repo: no global/system config, no prompts, no hooks. */
const SAFE_GIT_ENV = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? '',
  HOME: '/nonexistent',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
});

const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Per-task clone for a container worker (RFC #3541 F10). `--no-hardlinks` matters: the default hardlinks objects, so a
 * worker could corrupt the host repo through them. Run as the host user, so the clone is owned by the uid the container
 * runs as. The worker commits locally; nothing is pushed (no credentials are mounted).
 */
export async function cloneForWorker(sourceRepo: string, destDir: string): Promise<void> {
  await mkdir(dirname(destDir), { recursive: true, mode: 0o700 });
  await execFileAsync('git', ['clone', '--local', '--no-hardlinks', '--quiet', '--', sourceRepo, destDir], { env: SAFE_GIT_ENV(), timeout: 120_000 });
}

export interface ExtractResult {
  ref: string;
  /** Commit the worker ended on (the new ref's tip). */
  head: string;
}

/** Max entries the `.git` symlink walk visits before refusing (a fresh clone has a few hundred). */
const MAX_GIT_DIR_ENTRIES = 200_000;

/** `HEAD` content git accepts (`validate_headref`): a symref into `refs/`, or a detached SHA-1/SHA-256. */
const VALID_HEAD = /^(?:ref: refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})\s*$/;

async function lstatOrUndefined(path: string) {
  return lstat(path).catch(() => undefined);
}

/**
 * Refuse a clone whose `.git` could point the host's `git fetch` at another repository (kookr-ai/kookr#4352). Everything
 * under the clone is worker-writable, and every indirection below makes upload-pack read a host repo the worker names:
 * - `.git` must be a real directory: a gitfile (`gitdir: /host/repo/.git`) or a symlink redirects the whole repository;
 * - `commondir` redirects `objects/` and `refs/`, `objects/info/alternates` / `http-alternates` add another object store;
 * - no symlink anywhere under `.git` (a fresh clone has none): `objects`, `objects/pack`, `refs`, `HEAD`, … could each
 *   point into a host repo;
 * - `.git` must pass git's own `is_git_directory` test (a valid `HEAD`, and `objects/` and `refs/` directories it can
 *   search, checked with the same `access(X_OK)` git uses), or upload-pack's discovery skips `.git` and serves the
 *   clone directory itself as a bare repository, whose top-level `HEAD`/`objects`/`refs` the checks above never see.
 *   A worker can trigger that fallback with directories that exist but are not searchable (mode 0644).
 * The worker's container is expected to be stopped before extraction; these checks do not defend against a swap racing
 * the fetch.
 */
async function assertSafeGitDir(cloneDir: string): Promise<void> {
  const gitDir = join(cloneDir, '.git');
  const top = await lstatOrUndefined(gitDir);
  if (!top || !top.isDirectory()) {
    throw new Error('clone .git is not a real directory (gitfile or symlink); refusing to fetch from it');
  }
  for (const name of ['commondir', join('objects', 'info', 'alternates'), join('objects', 'info', 'http-alternates')]) {
    if (await lstatOrUndefined(join(gitDir, name))) throw new Error(`clone has a .git/${name} file; refusing to fetch from it`);
  }
  // Iterative walk, never following links: any symlink (or other non-file, non-directory entry) is refused.
  const pending = [gitDir];
  let visited = 0;
  while (pending.length > 0) {
    const dir = pending.pop()!;
    for (const ent of await readdir(dir, { withFileTypes: true })) {
      if (++visited > MAX_GIT_DIR_ENTRIES) throw new Error('clone .git has too many entries; refusing to fetch from it');
      const rel = join(dir, ent.name).slice(gitDir.length + 1);
      if (ent.isSymbolicLink()) throw new Error(`clone has a symlink at .git/${rel}; refusing to fetch from it`);
      if (ent.isDirectory()) pending.push(join(dir, ent.name));
      else if (!ent.isFile()) throw new Error(`clone has a special file at .git/${rel}; refusing to fetch from it`);
    }
  }
  const [head, objects, refs] = await Promise.all(['HEAD', 'objects', 'refs'].map((n) => lstatOrUndefined(join(gitDir, n))));
  const headText = head?.isFile() && head.size < 4096 ? await readFile(join(gitDir, 'HEAD'), 'utf8').catch(() => '') : '';
  const searchable = async (n: string) => access(join(gitDir, n), fsConstants.X_OK).then(() => true, () => false);
  if (
    !VALID_HEAD.test(headText) || !objects?.isDirectory() || !refs?.isDirectory()
    || !(await searchable('objects')) || !(await searchable('refs'))
  ) {
    throw new Error('clone .git is not a valid repository (HEAD, objects or refs missing); refusing to fetch from it');
  }
}

/**
 * Pull the worker's result into the SOURCE repo under `refs/kookr/opencode/<taskId>`, without ever running git inside
 * the clone as a trusted repository: the clone's own config (hooks, fsmonitor, aliases) is worker-controlled, so the host
 * runs `git fetch <clone-path>` from the source repo with global/system config disabled. A fetch needs only the clone's
 * object store through `upload-pack`, which does not execute repo-configured hooks. {@link assertSafeGitDir} first
 * refuses any `.git` layout that would redirect that read to another host repository.
 */
export async function extractDeliverable(sourceRepo: string, cloneDir: string, taskId: string): Promise<ExtractResult> {
  if (!TASK_ID.test(taskId)) throw new Error(`invalid task id ${JSON.stringify(taskId)}`);
  const ref = `refs/kookr/opencode/${taskId}`;
  await assertSafeGitDir(cloneDir);
  await execFileAsync('git', ['-C', sourceRepo, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--', cloneDir, `+HEAD:${ref}`], { env: SAFE_GIT_ENV(), timeout: 120_000 });
  const { stdout } = await execFileAsync('git', ['-C', sourceRepo, 'rev-parse', '--verify', ref], { env: SAFE_GIT_ENV() });
  return { ref, head: stdout.trim() };
}

/** `git fsck` on the host repo with the hardened env; resolves true when clean. */
export async function fsckClean(repo: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['-C', repo, 'fsck', '--no-dangling', '--strict'], { env: SAFE_GIT_ENV(), timeout: 120_000 });
    return true;
  } catch {
    return false;
  }
}

/** Plain-file read of a deliverable the worker wrote (`PR_BODY.md`, `REVIEW.md`): no symlink following out of the clone. */
export async function readDeliverableFile(cloneDir: string, name: string): Promise<string | undefined> {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) throw new Error(`invalid deliverable name ${JSON.stringify(name)}`);
  // O_NOFOLLOW closes the lstat-then-read window: a symlink swapped in after a check still cannot be read through.
  const fh = await open(join(cloneDir, name), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW).catch(() => undefined);
  if (!fh) return undefined;
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > 1_000_000) return undefined;
    return await fh.readFile('utf8');
  } finally {
    await fh.close();
  }
}
