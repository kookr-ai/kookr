// PR Checklist Contract — git/diff glue (P1).
//
// The only impure dependency of the engine. The runner is injectable so the
// engine is unit-testable without a real repo. Resource caps (S8) bound the
// diff we will read; the default runner uses execFile with a maxBuffer ceiling
// so a pathological diff surfaces as an error, never an OOM.

import { execFile } from 'node:child_process';
import { isTestFile, type PathPattern } from './checklist.js';
import { ChecklistInputError } from './errors.js';
import type { DiffFacts } from './types.js';

export interface GitRunner {
  (args: readonly string[]): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

// S8: caps. A diff larger than the buffer, or more added lines than the cap,
// is a resource-limit condition the caller treats as a verification failure
// (fail-closed), not a silent pass.
export const MAX_DIFF_BYTES = 8 * 1024 * 1024;
export const MAX_ADDED_LINES = 200_000;

export function execGit(cwd: string): GitRunner {
  return (args) =>
    new Promise((resolve) => {
      execFile(
        'git',
        ['-C', cwd, ...args],
        { maxBuffer: MAX_DIFF_BYTES, encoding: 'utf-8', windowsHide: true, timeout: 30_000 },
        (error, stdout, stderr) => {
          const nodeError = error as NodeJS.ErrnoException | null;
          const exitCode = typeof nodeError?.code === 'number' ? nodeError.code : error ? 1 : 0;
          resolve({ stdout: String(stdout), stderr: String(stderr || error?.message || ''), exitCode });
        },
      );
    });
}

/**
 * The repo toplevel for `cwd` (a session may run from a subdirectory; template,
 * `.env.example` and config paths are repo-root relative), or `cwd` itself when
 * it is not inside a work tree.
 */
export async function resolveRepoRoot(cwd: string): Promise<string> {
  const r = await execGit(cwd)(['rev-parse', '--show-toplevel']);
  const top = r.exitCode === 0 ? r.stdout.trim() : '';
  return top || cwd;
}

async function ok(runner: GitRunner, args: readonly string[]): Promise<string | null> {
  const r = await runner(args);
  return r.exitCode === 0 ? r.stdout.trim() : null;
}

/**
 * Run a git command whose output the verdict depends on. A failure here (a
 * non-zero exit, a diff over `MAX_DIFF_BYTES`, which `execFile` reports as an
 * error with truncated stdout, or the 30 s timeout) must fail CLOSED: treating
 * it as an empty diff made the secret and env-var scans pass on exactly the
 * largest diffs (issue #4358).
 */
async function required(runner: GitRunner, args: readonly string[]): Promise<string> {
  const r = await runner(args);
  if (r.exitCode !== 0) {
    const detail = r.stderr.trim().split('\n')[0]?.slice(0, 300) || `exit code ${r.exitCode}`;
    throw new ChecklistInputError(`git ${args.slice(0, 2).join(' ')} failed: ${detail}`);
  }
  return r.stdout.trim();
}

/**
 * Branches a pull request may be cut from besides the one `--base` names. Kookr merges into
 * `staging` ahead of `main`, so a branch cut from `staging` differs from `main` by every
 * unpromoted pull request; comparing against `main` made the checklist ask for tests of modules
 * other pull requests had added (#4279).
 */
const INTEGRATION_BRANCHES = ['staging'];

/**
 * Resolve the commit the diff starts from: the merge-base with the requested base or, when the
 * branch was cut from an integration branch that is closer to HEAD, the merge-base with that
 * branch (the pull request's own merge base). Null means unresolved.
 */
export async function resolveBase(runner: GitRunner, base: string): Promise<string | null> {
  const candidates = [base, ...INTEGRATION_BRANCHES.filter((b) => b !== base)];
  let best: { sha: string; distance: number } | null = null;
  for (const name of candidates) {
    let sha: string | null = null;
    let ref = '';
    for (ref of [`origin/${name}`, name]) {
      sha = await ok(runner, ['merge-base', ref, 'HEAD']);
      if (sha) break;
    }
    if (!sha) continue;
    // An integration branch is trusted only where the branch was cut from it. A branch that was also merged
    // into it (a true merge, for QA) shares later commits with it that are not in the requested base, and a
    // merge base on those commits would hide them from the secret and env-var scans. A cut-from point is
    // on the first-parent line of the integration branch; a point reached through a merge is not.
    if (name !== base && !(await onFirstParentLine(runner, ref, sha))) continue;
    const count = await ok(runner, ['rev-list', '--count', `${sha}..HEAD`]);
    const distance = count !== null && /^\d+$/.test(count) ? Number(count) : Number.POSITIVE_INFINITY;
    // An integration branch that already contains HEAD (distance 0) would make an empty diff and let the
    // scans pass on nothing: only the requested base may be that close.
    if (name !== base && distance === 0) continue;
    // The requested base wins a tie. When the distance cannot be read it is infinite, so a readable
    // distance wins over it (the requested base is still the answer when nothing else resolves).
    if (best === null || distance < best.distance) best = { sha, distance };
  }
  return best?.sha ?? null;
}

/** Whether `sha` lies on the first-parent history of `ref`. A failed read counts as no. */
async function onFirstParentLine(runner: GitRunner, ref: string, sha: string): Promise<boolean> {
  const line = await ok(runner, ['rev-list', '--first-parent', ref]);
  return line !== null && line.split('\n').includes(sha);
}

/** Collect the diff facts the engine needs for the range `<baseSha>...HEAD`. */
/**
 * `extraTestPatterns` are the repo's declared test globs (compiled): files they
 * match are skipped by the env-var scan like built-in test files.
 */
export async function collectDiffFacts(
  runner: GitRunner,
  base: string,
  extraTestPatterns: readonly PathPattern[] = [],
): Promise<DiffFacts> {
  const baseSha = await resolveBase(runner, base);
  if (!baseSha) {
    return {
      changedPaths: [],
      addedFiles: [],
      addedSourceLines: [],
      addedScannableLines: [],
      baseUnresolved: true,
    };
  }
  const range = `${baseSha}...HEAD`;

  const nameStatus = await required(runner, ['diff', '--name-status', range]);
  const changedPaths: string[] = [];
  const addedFiles: string[] = [];
  for (const line of nameStatus.split('\n').filter(Boolean)) {
    const parts = line.split('\t');
    const status = parts[0][0];
    const path = parts[parts.length - 1]; // rename dest
    changedPaths.push(path);
    if (status === 'A') addedFiles.push(path);
  }

  const unified = await required(runner, ['diff', '--unified=0', range]);
  const addedSourceLines: string[] = [];
  const addedScannableLines: { file: string; text: string }[] = [];
  let currentFile: string | null = null;
  let count = 0;
  for (const line of unified.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6);
    } else if (line.startsWith('+') && !line.startsWith('+++') && currentFile) {
      if (++count > MAX_ADDED_LINES) throw new ChecklistInputError('diff exceeds MAX_ADDED_LINES cap');
      const text = line.slice(1);
      // Test files are not product source: an env var only a test reads or
      // sets is not one `.env.example` must document (#4226).
      if (/^src\/.*\.[jt]s$/.test(currentFile) && !isTestFile(currentFile, extraTestPatterns)) addedSourceLines.push(text);
      if (!/^\.env(\.|$)/.test(currentFile) && !/\.md$/.test(currentFile)) {
        addedScannableLines.push({ file: currentFile, text });
      }
    }
  }

  return { changedPaths, addedFiles, addedSourceLines, addedScannableLines, baseUnresolved: false };
}
