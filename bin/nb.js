#!/usr/bin/env node
// nb — the Agent Notebook CLI. A role's bounded, voted, plain-text memory.
//
// Kookr DOGFOODS its own published tool: this shim resolves and runs the public
// `agent-notebook` npm package (the spin-out of this very tool) rather than a
// vendored fork. The package exposes `runNbCli` from its compiled `dist/cli.js`.
// Its `exports` map only publishes the main entry, so we resolve the main module
// and derive the sibling `cli.js` path, then import it by absolute path (which
// bypasses the `exports` restriction).
//
// Two kookr-local behaviors wrap the package:
//   1. NB_DIR defaults to ~/.kookr/notebooks (the package default is
//      ~/.agent-notebook/notebooks). Pinning it preserves every existing
//      notebook, the usage ring, and the retro-hook sentinel location.
//   2. When NB_DIR is a git repo, the files a successful mutating command
//      changed are committed (one commit per notebook modification; none when the
//      command wrote nothing). A daily job pushes those commits
//      to the private remote — see scripts/nb-backup.sh. Fail-open: a git error
//      never fails the `nb` call (the change is already on disk).

import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, readSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';

// Commands that write the notebook — only these are worth a git commit.
// Kept in sync with the package's mutating verbs (add/vote/merge/rm/split/move/describe).
// `move` is the promotion verb (it keeps a lesson's score), so it must be committed too.
// src/cli/nb-bin.test.ts reads this line and fails when `nb --help` lists a mutating
// verb that is missing here, so keep it a single `new Set([...])` literal.
const MUTATING = new Set(['add', 'vote', 'merge', 'rm', 'split', 'move', 'describe']);

// Default usage ring capacity when NB_USAGE_RING is unset or blank (issue #4633).
// Well inside agent-notebook's 100..100000 range; keeps 30-day windows covered
// at fleet volume (~800–1400 rows/day) instead of rolling blind at 5000 (~6 days).
const DEFAULT_NB_USAGE_RING = '30000';

// The shelf that holds host-wide lessons. Written only by the curator/promotion run.
const GLOBAL_SHELF = 'fleet-global';

// Inherited GIT_* vars pin git to a specific repo/worktree/index and would
// OVERRIDE our `-C <NB_DIR>`. When `nb` runs from inside a git hook or any
// context that exports these (e.g. a pre-push hook running tests), an unstripped
// `git -C <NB_DIR> add -A` commits to the WRONG repo. Strip them so the commit
// always targets the notebook repo. (Mirrors src/core/git-helpers NESTED_GIT_ENV_VARS.)
const NESTED_GIT_ENV_VARS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
  'GIT_INDEX_FILE',
  'GIT_LITERAL_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_WORK_TREE',
];

function cleanGitEnv() {
  const env = { ...process.env };
  for (const name of NESTED_GIT_ENV_VARS) delete env[name];
  return env;
}

/** Resolve the installed `agent-notebook` package's compiled CLI entry. */
function resolveNbCliEntry() {
  const require = createRequire(import.meta.url);
  // Main export → .../dist/notebook.js; the CLI is its sibling dist/cli.js.
  const main = require.resolve('agent-notebook');
  const entry = join(dirname(main), 'cli.js');
  if (!existsSync(entry)) {
    throw new Error(`agent-notebook CLI not found at ${entry}`);
  }
  return entry;
}

/**
 * A leading `~` in a path, expanded to the home directory the way agent-notebook
 * 0.8.0 expands it in NB_DIR (its `expandHomeDir`): only `~` and `~/…` (and
 * `~\…` on Windows); `~user/…` and everything else is returned as it is. An
 * NB_DIR set where no shell expands it (settings.json, systemd, cron) reaches
 * the process with the `~` still in it. plugin/hooks/nb-retro.mjs has a copy of
 * this function. Keep the two in step by hand: the plugin ships without the
 * repository, so neither can import the other.
 */
function expandHomeDir(value) {
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return join(homedir(), value.slice(2));
  if (process.platform === 'win32' && value.startsWith('~\\')) return join(homedir(), value.slice(2));
  return value;
}

/**
 * The notebooks directory the CLI will use: NB_DIR with a leading `~` expanded,
 * as the package resolves it, or Kookr's default when NB_DIR is unset or blank.
 */
function notebooksDir() {
  const fromEnv = process.env.NB_DIR;
  return fromEnv && fromEnv.trim() !== '' ? expandHomeDir(fromEnv) : join(homedir(), '.kookr', 'notebooks');
}

/**
 * A git runner for the notebook repo `dir`. Bounded and non-interactive: a hung
 * pre-commit hook or a credential/pinentry prompt must never wedge this inline hot
 * path, so stdin is ignored and each call has a short timeout (on timeout
 * execFileSync throws, and every caller is fail-open). Pathspecs are literal: the
 * paths passed are file names read from git, never patterns.
 */
function gitIn(dir, extraEnv = {}) {
  const env = { ...cleanGitEnv(), GIT_LITERAL_PATHSPECS: '1', ...extraEnv };
  return (args) =>
    execFileSync('git', ['-C', dir, ...args], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      env,
      encoding: 'utf-8',
    });
}

/** True when `ref` (e.g. MERGE_HEAD) resolves in the repo that `run` targets. */
function hasRef(run, ref) {
  try {
    run(['rev-parse', '-q', '--verify', ref]);
    return true;
  } catch {
    return false;
  }
}

/** True when the auto-commit applies to `dir`: it is a git repo and NB_GIT_AUTOCOMMIT is not 0. */
function autoCommitEnabled(dir) {
  return process.env.NB_GIT_AUTOCOMMIT !== '0' && existsSync(join(dir, '.git'));
}

// Shared per-NB_DIR git lock (`.nb-git.lock`) matching scripts/nb-backup.sh and
// upstream agent-notebook/examples/nb-git-wrapper.mjs so concurrent `nb` calls and
// the daily backup never collide on `.git/index.lock` or leave stale HEAD locks.
const GIT_LOCK_WAIT_MS = 12_000;
const GIT_LOCK_STALE_MS = 95_000;
const GIT_LOCK_OWNER_FILE = 'owner';
const GIT_LOCK_REAP_DIR = 'reap';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function lstatOrNull(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

function readLockOwner(lock) {
  const ownerPath = join(lock, GIT_LOCK_OWNER_FILE);
  let fd;
  try {
    if (!lstatSync(ownerPath).isFile()) return null;
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(ownerPath, flags);
    if (!fstatSync(fd).isFile()) return null;
    const buf = Buffer.alloc(128);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf-8', 0, n).trim() || null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best-effort */ }
    }
  }
}

function removeLockDir(lock) {
  try { unlinkSync(join(lock, GIT_LOCK_OWNER_FILE)); } catch { /* none */ }
  try { rmdirSync(join(lock, GIT_LOCK_REAP_DIR)); } catch { /* none */ }
  rmdirSync(lock);
}

function tryStealStaleGitLock(lock, staleMs) {
  const now = Date.now();
  const observed = readLockOwner(lock);
  const st = lstatOrNull(lock);
  if (!st || !st.isDirectory()) return false;
  if (observed !== null) {
    const ost = lstatOrNull(join(lock, GIT_LOCK_OWNER_FILE));
    if (!ost || !ost.isFile() || now - ost.mtimeMs <= staleMs) return false;
  } else if (now - st.mtimeMs <= staleMs) {
    return false;
  }
  const preDev = st.dev;
  const preIno = st.ino;
  const preBirth = st.birthtimeMs || 0;
  const reap = join(lock, GIT_LOCK_REAP_DIR);
  let haveMutex = false;
  try {
    mkdirSync(reap);
    haveMutex = true;
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const rst = lstatOrNull(reap);
      if (rst && rst.isDirectory() && Date.now() - rst.mtimeMs > staleMs) {
        try { rmdirSync(reap); } catch { /* raced */ }
      }
    }
    return false;
  }
  try {
    const st2 = lstatOrNull(lock);
    if (!st2 || !st2.isDirectory()) return false;
    if (readLockOwner(lock) !== observed) return false;
    if (observed !== null) {
      const ost2 = lstatOrNull(join(lock, GIT_LOCK_OWNER_FILE));
      if (!ost2 || !ost2.isFile() || Date.now() - ost2.mtimeMs <= staleMs) return false;
    } else {
      if (st2.dev !== preDev || st2.ino !== preIno) return false;
      if (preBirth > 0 && st2.birthtimeMs > 0 && st2.birthtimeMs !== preBirth) return false;
      if (!(st2.birthtimeMs > 0) || Date.now() - st2.birthtimeMs <= staleMs) return false;
    }
    const aside = `${lock}.stale.${process.pid}.${randomBytes(8).toString('hex')}`;
    renameSync(lock, aside);
    haveMutex = false;
    rmSync(aside, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  } finally {
    if (haveMutex) {
      try { rmdirSync(reap); } catch { /* gone */ }
    }
  }
}

async function releaseGitLock(lock, token) {
  if (token === null) {
    const st = lstatOrNull(lock);
    let ownerAbsent = false;
    try { lstatSync(join(lock, GIT_LOCK_OWNER_FILE)); } catch (e) { ownerAbsent = Boolean(e && e.code === 'ENOENT'); }
    if (st && st.isDirectory() && ownerAbsent) {
      try { removeLockDir(lock); } catch { /* gone */ }
    }
    return;
  }
  const reap = join(lock, GIT_LOCK_REAP_DIR);
  let haveMutex = false;
  let cantCreateReap = false;
  for (let i = 0; i < 20 && !haveMutex; i++) {
    try {
      mkdirSync(reap);
      haveMutex = true;
    } catch (err) {
      const code = err && err.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      if (code !== 'EEXIST') { cantCreateReap = true; break; }
      await sleep(10);
    }
  }
  if (!haveMutex && !cantCreateReap) return;
  try {
    const st = lstatOrNull(lock);
    if (!st || !st.isDirectory()) return;
    if (readLockOwner(lock) !== token) return;
    removeLockDir(lock);
    haveMutex = false;
  } catch {
    /* already gone or stolen */
  } finally {
    if (haveMutex) {
      try { rmdirSync(reap); } catch { /* gone */ }
    }
  }
}

async function withGitLock(dir, fn) {
  const lock = join(dir, '.nb-git.lock');
  const deadline = Date.now() + GIT_LOCK_WAIT_MS;
  let held = false;
  let heldToken = null;
  for (;;) {
    try {
      mkdirSync(lock);
      const token = `${process.pid}.${randomBytes(8).toString('hex')}`;
      try {
        writeFileSync(join(lock, GIT_LOCK_OWNER_FILE), token, { encoding: 'utf-8', flag: 'wx' });
        heldToken = token;
      } catch (werr) {
        const code = werr && werr.code;
        if (code === 'ENOENT' || code === 'EEXIST') {
          if (Date.now() > deadline) break;
          continue;
        }
        const st = lstatOrNull(lock);
        let ownerAbsent = false;
        try { lstatSync(join(lock, GIT_LOCK_OWNER_FILE)); } catch (e) { ownerAbsent = Boolean(e && e.code === 'ENOENT'); }
        if (st && st.isDirectory() && ownerAbsent) {
          if (code === 'ENOSPC' || code === 'EDQUOT') {
            heldToken = null;
            held = true;
            break;
          }
          try { rmdirSync(lock); } catch { /* raced */ }
        }
        break;
      }
      held = true;
      break;
    } catch (e) {
      if (e && e.code && e.code !== 'EEXIST') break;
      tryStealStaleGitLock(lock, GIT_LOCK_STALE_MS);
      if (Date.now() > deadline) break;
      await sleep(20);
    }
  }
  try {
    return await fn();
  } finally {
    if (held) await releaseGitLock(lock, heldToken);
  }
}

/**
 * Hash every non-ignored tracked or untracked file in `dir` without writing ANY
 * git objects (unlike `git write-tree`, which leaks loose blobs/trees into
 * `.git/objects/` on every `nb` call). Returns a `Map<relPath, sha256|'missing'>`,
 * or `null` when it cannot be computed.
 */
function hashRegularFile(full, size) {
  const MAX_BYTES = 16 * 1024 * 1024;
  if (size > MAX_BYTES) return `oversized:${size}`;
  let fd;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(full, flags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size > MAX_BYTES) return `nonfile:${fst.mode}:${fst.size}`;
    const h = createHash('sha256');
    const buf = Buffer.alloc(65536);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, total);
      if (n === 0) break;
      total += n;
      if (total > MAX_BYTES) return `oversized:${total}`;
      h.update(buf.subarray(0, n));
    }
    return h.digest('hex');
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* best-effort */ }
    }
  }
}

function snapshotWorkingTree(dir) {
  try {
    const run = gitIn(dir, { GIT_OPTIONAL_LOCKS: '0' });
    const raw = run(['ls-files', '-co', '--exclude-standard', '-z']);
    const snap = new Map();
    for (const rel of raw.split('\0')) {
      if (!rel || rel === '.nb-git.lock' || rel.startsWith('.nb-git.lock/') || rel.startsWith('.nb-git.lock.stale.')) continue;
      if (snap.has(rel)) continue;
      const full = join(dir, rel);
      try {
        const st = lstatSync(full);
        if (st.isFile()) {
          snap.set(rel, hashRegularFile(full, st.size));
        } else if (st.isSymbolicLink()) {
          snap.set(rel, `symlink:${createHash('sha256').update(readlinkSync(full)).digest('hex')}`);
        } else {
          snap.set(rel, `other:${st.mode}`);
        }
      } catch {
        snap.set(rel, 'missing');
      }
    }
    return snap;
  } catch {
    return null;
  }
}

function diffSnapshots(before, after) {
  const changed = [];
  const allPaths = new Set([...before.keys(), ...after.keys()]);
  for (const p of allPaths) {
    if (before.get(p) !== after.get(p)) changed.push(p);
  }
  return changed;
}

/**
 * Commit a notebook modification when NB_DIR is a git repo. Opt out with
 * NB_GIT_AUTOCOMMIT=0. Runs inside `.nb-git.lock` so concurrent `nb` calls and
 * `scripts/nb-backup.sh` never collide on `.git/index.lock` or `.git/HEAD.lock`.
 */
async function autoCommit(dir, argv, before) {
  if (!autoCommitEnabled(dir)) return;
  await withGitLock(dir, () => {
    const run = gitIn(dir);
    try {
      const merging = hasRef(run, 'MERGE_HEAD');
      if (merging && run(['ls-files', '-u']).trim() !== '') return; // the merge has unresolved conflicts
      let pathspec = [];
      const after = before ? snapshotWorkingTree(dir) : null;
      if (before && after) {
        const differ = diffSnapshots(before, after);
        if (differ.length === 0) return; // the call changed no file
        // `git add` fails on a path that is neither on disk nor in the index (a shelf git
        // never saw, emptied and deleted by `nb move`), and that would lose the whole commit.
        const inIndex = new Set(run(['ls-files', '-z', '--', ...differ]).split('\0'));
        const addable = differ.filter((p) => inIndex.has(p) || lstatOrNull(join(dir, p)) !== null);
        if (addable.length === 0) return;
        run(['add', '-A', '--', ...addable]);
        const changed = run(['diff', '--cached', '--name-only', '-z', '--no-renames', '--', ...addable])
          .split('\0')
          .filter(Boolean);
        if (changed.length === 0) return; // nothing this call changed is left to commit
        pathspec = ['--', ...changed];
      } else {
        // Fallback path uses `:(exclude)` pathspec magic, so disable literal pathspecs.
        const runMagic = gitIn(dir, { GIT_LITERAL_PATHSPECS: '0' });
        runMagic(['add', '-A', '--', '.', ':(exclude).nb-git.lock', ':(exclude).nb-git.lock.stale.*']);
        try {
          run(['diff', '--cached', '--quiet']);
          return;
        } catch (e) {
          if (e?.status !== 1) {
            try { run(['reset', '-q']); } catch { /* fail-open */ }
            return;
          }
        }
      }
      const cmd = (argv[0] ?? '').trim();
      const shelf = (firstOperand(argv) ?? '').trim();
      const msg = `nb ${cmd}${shelf ? ` ${shelf}` : ''}`.slice(0, 72);
      try {
        run(['commit', '--quiet', '-m', msg, ...(merging ? [] : pathspec)]);
      } catch (e) {
        try { run(['reset', '-q']); } catch { /* fail-open */ }
        throw e;
      }
    } catch {
      /* fail-open: never fail an nb call because the backup commit failed */
    }
  });
}

/**
 * Fallback alias lookup, used only when the shared layers module cannot be loaded:
 * legacy short slugs that still mean `slug` (e.g. `agent-notebook` for
 * `jeanibarz-agent-notebook`), read from plugin/notebooks/slug-aliases.json as
 * `{ "<legacy>": "<canonical slug>" }`. A missing or unparsable file means no aliases,
 * never an error. The file lives in the repo's plugin/ tree, so it is only found when
 * `nb` runs from a repo checkout, which is where Kookr runs it.
 */
function aliasesOf(slug) {
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin', 'notebooks', 'slug-aliases.json');
    if (!existsSync(file)) return new Set();
    const map = JSON.parse(readFileSync(file, 'utf-8'));
    if (!map || typeof map !== 'object') return new Set();
    return new Set(Object.keys(map).filter((legacy) => map[legacy] === slug));
  } catch {
    return new Set();
  }
}

/**
 * The shared shelf classifier (plugin/hooks/lib/notebook-layers.mjs), or null when it
 * cannot be loaded. It is imported dynamically and guarded on purpose: this shim
 * wraps EVERY `nb` call, so a missing or broken plugin file must cost only the
 * advisory's precision (it falls back to the older first-`@`, case-sensitive check),
 * never a failed `nb` command. A static import would crash the shim at startup.
 */
async function loadLayers() {
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin', 'hooks', 'lib', 'notebook-layers.mjs');
    return await import(pathToFileURL(file).href);
  } catch {
    return null;
  }
}

/**
 * True when `shelf` is a `<situation>@<other-slug>` shelf of a different repo than
 * `slug`; `shelfSlug` is the slug it is scoped to. With the shared module this uses the
 * same rules as the SessionStart index (last `@`, case-insensitive, trimmed, legacy
 * slugs resolved), so the two can never classify one shelf differently. Without it,
 * the older rules apply (first `@`, case-sensitive).
 */
async function foreignProjectShelf(shelf, slug) {
  const layers = await loadLayers();
  if (layers) {
    const aliases = layers.loadSlugAliases();
    const c = layers.classifyShelf(shelf, aliases);
    if (c.layer !== 'project') return null;
    return c.canonical === layers.canonicalSlug(slug, aliases) ? null : c.slug;
  }
  const at = shelf.indexOf('@');
  if (at <= 0) return null;
  const shelfSlug = shelf.slice(at + 1);
  return shelfSlug !== slug && !aliasesOf(slug).has(shelfSlug) ? shelfSlug : null;
}

// The flags of the package's own argument parser that take a value (its
// `VALUE_FLAGS`): the token after one of them is that value, never an option.
const NB_VALUE_FLAGS = new Set(['--reason', '--note', '--desc', '--limit', '--since']);

/**
 * The first operand after the command word (for most commands, the shelf), or
 * undefined when there is none. Skips options (`--json`, `--reason <value>`),
 * the way the package's own parser reads them: a token starting with `--` is an
 * option, and a value flag also consumes the token after it. Short tokens such
 * as `-1` are operands, as they are for the package. A `--` terminator is
 * skipped like an option; the operand after it is never flag-shaped in a call
 * that succeeds, because a shelf name cannot start with `-`.
 */
function firstOperand(argv) {
  for (let i = 1; i < argv.length; i++) {
    if (NB_VALUE_FLAGS.has(argv[i])) i++;
    else if (!argv[i].startsWith('--')) return argv[i];
  }
  return undefined;
}

function isMoveDryRun(argv) {
  if ((argv[0] ?? '').trim() !== 'move') return false;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--') return false;
    if (NB_VALUE_FLAGS.has(argv[i])) { i++; continue; }
    if (argv[i] === '--dry-run') return true;
  }
  return false;
}

/**
 * True when the call is a help request for a subcommand (`nb add <shelf> --help`
 * or `-h`). Since agent-notebook 0.8.0 such a call prints usage, exits 0 and
 * writes nothing, so nothing after it should treat it as a notebook change.
 * This follows the package's own scan (`helpRequest` in its cli.js): tokens after
 * the command word, up to a `--`, skipping the value of a value flag.
 */
function isHelpRequest(argv) {
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--') return false;
    if (NB_VALUE_FLAGS.has(argv[i])) i++;
    else if (argv[i] === '--help' || argv[i] === '-h') return true;
  }
  return false;
}

/**
 * One-line stderr advisories after a successful `nb add`. Never a refusal: the
 * lesson is already written and the shim stays fail-open. They only make a wrong
 * layer or another repo's shelf visible to the agent that just wrote it.
 */
async function adviseOnAdd(argv) {
  try {
    if ((argv[0] ?? '').trim() !== 'add') return;
    const shelf = firstOperand(argv);
    if (!shelf) return;
    // nb keeps the case of a shelf name and refuses only to create a case variant of a
    // shelf that already exists, so `nb add Fleet-Global` succeeds while no fleet-global
    // shelf exists. On a case-insensitive filesystem (macOS, Windows) that file is
    // fleet-global's, so any casing gets the advisory.
    if (shelf.toLowerCase() === GLOBAL_SHELF) {
      if (!process.env.KOOKR_NB_CURATOR) {
        console.error(
          `[nb] advisory: ${GLOBAL_SHELF} is written only by promotion (the curator run); ` +
            `add the lesson to <situation>@<slug> or the unscoped <situation> shelf instead.`,
        );
      }
      return;
    }
    const slug = (process.env.KOOKR_REPO_SLUG ?? '').trim();
    if (slug === '') return; // no repo slug to compare with
    const shelfSlug = await foreignProjectShelf(shelf, slug);
    if (shelfSlug !== null) {
      console.error(
        `[nb] advisory: shelf ${shelf} is scoped to '${shelfSlug}', but this repo's slug is '${slug}'; ` +
          `if the lesson is about this repo use <situation>@${slug}.`,
      );
    }
  } catch {
    /* an advisory must never fail an nb call */
  }
}

async function main() {
  // Pin the kookr notebooks location so dogfooding the package does not relocate
  // existing notebooks or the usage ring. Always store the resolved path: the
  // package and the auto-commit below must act on the same directory, and since
  // 0.8.0 the package expands a leading `~` that a raw NB_DIR would still carry.
  process.env.NB_DIR = notebooksDir();
  // Raise the default usage ring above the package's 5000-row default when the
  // caller did not specify NB_USAGE_RING (issue #4633). Explicit overrides stay intact.
  if (process.env.NB_USAGE_RING === undefined || process.env.NB_USAGE_RING.trim() === '') {
    process.env.NB_USAGE_RING = DEFAULT_NB_USAGE_RING;
  }

  // No command interception: the shim is a thin wrapper that only pins NB_DIR
  // and git-backs mutating writes. Discovery (`nb list` and its `ls`/`roles`
  // aliases, with per-shelf descriptions) is now the package's own, so every
  // command passes straight through to it — nothing kookr-local shadows it.

  let entry;
  try {
    entry = resolveNbCliEntry();
  } catch (e) {
    console.error(`[nb] ${e instanceof Error ? e.message : String(e)}`);
    console.error('[nb] Run `pnpm install` so the agent-notebook package is present.');
    process.exit(1);
  }

  const mod = await import(pathToFileURL(entry).href);
  const argv = process.argv.slice(2);
  const mutating = MUTATING.has((argv[0] ?? '').trim()) && !isHelpRequest(argv) && !isMoveDryRun(argv);
  // Snapshot the store before the call without writing any git objects.
  const before = mutating && autoCommitEnabled(process.env.NB_DIR) ? snapshotWorkingTree(process.env.NB_DIR) : null;
  const code = await mod.runNbCli(argv);
  process.exitCode = code;

  // A help request exits 0 but changed nothing: no advisory, and no commit (which
  // would otherwise sweep an unrelated uncommitted edit under this command's name).
  if (code !== 0 || isHelpRequest(argv)) return;

  await adviseOnAdd(argv);

  // One locked commit per successful notebook modification (Objective C).
  if (mutating) await autoCommit(process.env.NB_DIR, argv, before);
}

main().catch((e) => {
  const msg = e instanceof Error ? e.message : String(e);
  console.error(`nb: ${msg}`);
  process.exit(1);
});
