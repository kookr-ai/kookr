#!/usr/bin/env node
// Logic for wisdom-store-write-guard.sh (issue #4316, slice M2b). Reads a
// Claude Code PreToolUse event from stdin and, in a Kookr task, denies a direct
// write inside the private wisdom store.
//
// Why: Kookr agents run with permission checks bypassed, and the store holds a
// locked core and approved entries. `wisdom apply <entry-file> --approval
// <approval.json>` (agent-wisdom 0.3.0) is the only sanctioned writer, and it
// requires an approval record. This guard closes the side doors: the edit
// tools and the common shell writes.
//
// The store is KOOKR_WISDOM_DIR, else WISDOM_DIR, else ~/.kookr/wisdom (blank
// counts as unset), the precedence of bin/wisdom.js. A path is "in the store"
// when it is the store or below it, compared both as written (after `~`
// expansion and `..` folding) and physically (symlinks followed, `..` taken
// after them, as the kernel does). A missing tail is kept as written, so a new
// file is caught too. A sibling such as `wisdom-backup` is outside.
//
// Edit, Write, MultiEdit (file_path) and NotebookEdit (notebook_path): denied
// when the target is in the store.
//
// Bash, per simple command (the word splitter of merge-retarget-guard.mjs; the
// directory follows `cd` and `pushd`, starting at the event's `cwd`). Denied:
//   - a redirection into the store (`>`, `>>`, `&>`, `>&`, `>|`, `2>`), even
//     on a `wisdom` command;
//   - tee, rm, unlink, rmdir, shred, truncate, touch, mkdir, mkfifo, mknod,
//     chmod, chown, chgrp, chattr, setfacl and mv with any operand in the
//     store; `rm -r` and mv also when an operand holds the store (an ancestor);
//   - cp, install, ln, rsync and mv whose destination (last operand, or
//     `-t`) is in the store, or is a parent of the store that receives a
//     source with the store's name (`cp -r /tmp/wisdom ~/.kookr/`); a source
//     in the store is a read for cp and rsync and is allowed;
//   - dd `of=`, `sed -i`, `perl -i`, `gawk -i inplace`, patch, unzip, tar (portability-ok)
//     extraction, curl and wget into the store;
//   - find over the store with `-delete` or `-exec <writer>`; `xargs <writer>`
//     when the command names the store;
//   - git run in the store (`-C`, `--git-dir`, `--work-tree`, GIT_DIR, the
//     current directory) with any subcommand outside a read-only list (log,
//     status, show, diff, grep, ls-files, `branch` listing, ...), and
//     `git clone`, `git init` and `git worktree add` into it;
//   - `bash -c` and `eval` are checked recursively; a python, node, perl or
//     ruby one-liner (`-c` / `-e` code) is denied when its code names the store
//     and contains a write call.
// Allowed: every `wisdom ...` command (bin/wisdom, `node bin/wisdom.js`, npx),
// reads (cat, ls, grep, cp out of the store, `git -C <store> log`), and text
// that only mentions the store (a commit message, a grep pattern).
// `$HOME`, `$KOOKR_WISDOM_DIR` and `$WISDOM_DIR` are expanded; a word that
// still holds a variable counts when its text contains the store's path.
//
// RESIDUAL RISK: a heuristic over free-form shell is not a sandbox. A script
// file, a heredoc fed to an interpreter, an alias, a variable this hook does not expand, a symlink created in an
// earlier command under another name, or a hard link gets past it, and Codex
// tasks do not run plugin hooks at all. That is why slice M2c adds a pinned
// fingerprint of the core layer, which the store checks before serving.
//
// The .sh wrapper checks the gates (KOOKR_TASK_ID, the
// KOOKR_WISDOM_STORE_WRITE_GUARD_SKIP=1 kill switch). Exit 0 always. A denial
// is the JSON PreToolUse decision on stdout. Any crash allows the call (fail
// open) and is logged to ~/.kookr/hook-errors.log.
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bothSplits, stripPrefixes } from './merge-retarget-guard.mjs';
import { withoutRedirects } from './lib/git-command.mjs';

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const MAX_DEPTH = 3;

function logError(home, message) {
  try {
    const dir = join(home, '.kookr');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'hook-errors.log'), `${new Date().toISOString()} ERROR wisdom-store-write-guard: ${message}\n`);
  } catch {
    // nothing else to do
  }
}

const filled = (v) => typeof v === 'string' && v.trim() !== '';
const base = (w) => (w ?? '').split('/').pop() ?? '';

// ── Paths ──────────────────────────────────────────────────────────────────

/** The configured store, as written: the precedence of bin/wisdom.js. */
export function storeSetting(env) {
  if (filled(env.KOOKR_WISDOM_DIR)) return env.KOOKR_WISDOM_DIR;
  if (filled(env.WISDOM_DIR)) return env.WISDOM_DIR;
  return '~/.kookr/wisdom';
}

/** `p` as an absolute path, `~` expanded, `..` NOT folded yet. */
function absoluteRaw(p, dir, home) {
  let e = p;
  if (e === '~') e = home;
  else if (e.startsWith('~/')) e = `${home}/${e.slice(2)}`;
  return isAbsolute(e) ? e : `${dir}/${e}`;
}

/**
 * The physical path of an absolute path: each component is resolved with
 * realpath before the next one, so `link/..` goes to the link target's parent,
 * as the kernel does. Components that do not exist are kept as written.
 * Errors other than "not found" (a symlink loop, no permission) are thrown,
 * and the hook then fails open.
 */
export function canonical(raw) {
  let cur = '/';
  for (const part of raw.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') { cur = dirname(cur); continue; }
    cur = cur === '/' ? `/${part}` : `${cur}/${part}`;
    try {
      cur = realpathSync(cur);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err;
    }
  }
  return cur;
}

const forms = (raw) => [...new Set([resolve(raw), canonical(raw)])];
const within = (p, root) => p === root || p.startsWith(root === '/' ? '/' : `${root}/`);

/** The store's path forms and the texts that name it in free-form code. */
export function storeInfo(env, cwd, home) {
  const paths = forms(absoluteRaw(storeSetting(env), cwd, home));
  const texts = new Set(paths);
  for (const p of paths) {
    if (home && home !== '/' && p.startsWith(`${home}/`)) {
      const rel = p.slice(home.length + 1);
      texts.add(`~/${rel}`);
      if (rel.includes('/')) texts.add(rel);
    }
  }
  return { paths, texts: [...texts] };
}

/** True when `word`, as a path from `dir`, is the store or inside it. */
function inStore(word, dir, ctx) {
  if (typeof word !== 'string' || word === '') return false;
  const ps = forms(absoluteRaw(word, dir, ctx.home));
  if (ps.some((p) => ctx.store.paths.some((s) => within(p, s)))) return true;
  return word.includes('$') && namesStore(word, ctx);
}

/** True when `word` is in the store or is one of its ancestors. */
function holdsStore(word, dir, ctx) {
  if (inStore(word, dir, ctx)) return true;
  const ps = forms(absoluteRaw(word, dir, ctx.home));
  return ps.some((p) => ctx.store.paths.some((s) => within(s, p)));
}

/**
 * True when free-form text names the store: one of its path texts not followed
 * by a name character (so `.kookr/wisdom-backup` does not count), or one of
 * its variables.
 */
function namesStore(text, ctx) {
  for (const t of ctx.store.texts) {
    for (let i = text.indexOf(t); i !== -1; i = text.indexOf(t, i + 1)) {
      if (!/[A-Za-z0-9_.-]/.test(text[i + t.length] ?? '')) return true;
    }
  }
  return /\b(?:KOOKR_)?WISDOM_DIR\b/.test(text);
}

// ── Shell words ────────────────────────────────────────────────────────────

/**
 * Rewrites the spellings that the word splitter would cut in two, before it
 * runs: `&>` and `>&file` become `>`, `>|` becomes `>` (the splitter ends a
 * command at `&` and `|`), and a backtick ends a command. This only changes
 * the words used for detection; text inside quotes is never executed here.
 */
function normalize(command) {
  return command
    .replace(/`/g, ';')
    .replace(/>\|/g, '>')
    .replace(/&>/g, '>')
    .replace(/>&(?=\s*[^\s\d-])/g, '>');
}

const VAR = /\$\{(HOME|KOOKR_WISDOM_DIR|WISDOM_DIR)\}|\$(HOME|KOOKR_WISDOM_DIR|WISDOM_DIR)(?![A-Za-z0-9_])/g;

function expandVars(word, ctx) {
  if (!word.includes('$')) return word;
  return word.replace(VAR, (_, a, b) => {
    const name = a ?? b;
    if (name === 'HOME') return ctx.home;
    return ctx.env[name] ?? '';
  });
}

function stripSudo(words) {
  if (words[0] !== 'sudo' && words[0] !== 'doas') return words;
  let i = 1;
  while (i < words.length && words[i].startsWith('-')) {
    i += ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-T'].includes(words[i]) ? 2 : 1;
  }
  return stripPrefixes(words.slice(i));
}

/**
 * Options and operands of a command's arguments. `valued` lists the options
 * whose value is the next word; `--opt=value` is split at `=`.
 */
function parseArgs(args, valued = []) {
  const operands = [];
  const opts = [];
  let ended = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!ended && a === '--') { ended = true; continue; }
    if (!ended && a.startsWith('-') && a !== '-') {
      const eq = a.indexOf('=');
      if (a.startsWith('--') && eq !== -1) opts.push([a.slice(0, eq), a.slice(eq + 1)]);
      else if (valued.includes(a)) { opts.push([a, args[i + 1] ?? '']); i++; }
      else opts.push([a, null]);
      continue;
    }
    operands.push(a);
  }
  const has = (...names) => opts.some(([n]) => names.includes(n));
  const values = (...names) => opts.filter(([n, v]) => names.includes(n) && v !== null).map(([, v]) => v);
  const shortHas = (letter) => opts.some(([n]) => /^-[A-Za-z]+$/.test(n) && n.includes(letter));
  return { operands, opts, has, values, shortHas };
}

// ── Writers ────────────────────────────────────────────────────────────────

// Every operand is written or removed. Value: the options that take a value.
const ANY_OPERAND = new Map([
  ['rm', []], ['unlink', []], ['rmdir', []], ['tee', []],
  ['shred', ['-n', '-s', '--iterations', '--size', '--random-source']],
  ['truncate', ['-s', '--size', '-r', '--reference']],
  ['touch', ['-d', '-r', '-t', '--date', '--reference']],
  ['mkdir', ['-m', '--mode']], ['mkfifo', ['-m', '--mode']], ['mknod', ['-m', '--mode']],
  ['chmod', []], ['chown', []], ['chgrp', []], ['chattr', ['-v', '-p']],
  ['setfacl', ['-m', '-M', '-x', '-X', '--modify', '--modify-file', '--remove', '--remove-file', '--set', '--set-file']],
  ['mv', ['-S', '--suffix', '-t', '--target-directory']],
]);

// Only the destination is written: `-t DIR`, else the last operand.
const DEST_ONLY = new Set(['cp', 'install', 'ln', 'rsync']);

/** The paths that an in-place editor (`sed -i`, `perl -i`, `gawk -i inplace`) rewrites, or null. (portability-ok) */
function inPlaceTargets(name, args) {
  if (name === 'sed' || name === 'gsed') {
    const p = parseArgs(args, ['-e', '-f', '--expression', '--file', '-l', '--line-length']);
    if (!p.opts.some(([n]) => /^-[A-Za-z]*i/.test(n) || n === '--in-place')) return null;
    return p.has('-e', '-f', '--expression', '--file') ? p.operands : p.operands.slice(1);
  }
  if (name === 'perl') {
    const p = parseArgs(args, ['-e', '-E', '-I', '-M', '-m']);
    if (!p.opts.some(([n]) => /^-[a-zA-Z]*i/.test(n) && !/^-[MmI]/.test(n))) return null;
    return p.has('-e', '-E') || p.opts.some(([n]) => /^-[a-zA-Z]*[eE]$/.test(n)) ? p.operands : p.operands.slice(1);
  }
  if (name === 'gawk' || name === 'awk') {
    const p = parseArgs(args, ['-f', '-v', '-F', '-i', '--include', '--file', '--assign', '--field-separator']);
    const inplace = p.values('-i', '--include').includes('inplace') || p.opts.some(([n]) => n === '-iinplace');
    if (!inplace) return null;
    return p.has('-f', '--file') ? p.operands : p.operands.slice(1);
  }
  return null;
}

/** True when a command name always writes its operands (used for find -exec and xargs). */
function writesItsOperands(words) {
  const name = base(words[0]);
  return ANY_OPERAND.has(name) || inPlaceTargets(name, words.slice(1)) !== null;
}

/**
 * Options and operands, getopt style. `short` holds the letters that take a
 * value: in a cluster the first of them takes the rest of the word, or the
 * next word (`-tDIR`, `-ft DIR`, `-avze ssh`). `long` lists the long options
 * whose value is the next word; `--opt=value` is split at `=`.
 */
function walkArgs(args, short, long) {
  const operands = [];
  const opts = [];
  let ended = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!ended && a === '--') { ended = true; continue; }
    if (!ended && a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) opts.push([a.slice(0, eq), a.slice(eq + 1)]);
      else if (long.includes(a)) opts.push([a, args[++i] ?? '']);
      else opts.push([a, null]);
      continue;
    }
    if (!ended && a.startsWith('-') && a !== '-') {
      for (let k = 1; k < a.length; k++) {
        if (short.includes(a[k])) { opts.push([`-${a[k]}`, a.slice(k + 1) || (args[++i] ?? '')]); break; }
        opts.push([`-${a[k]}`, null]);
      }
      continue;
    }
    operands.push(a);
  }
  return { operands, opts };
}

// The options that take a value, for mv and the copy commands: [short letters, long options].
const TARGET_SUFFIX = ['tS', ['--target-directory', '--suffix']];
const COPY_VALUED = new Map([
  ['mv', TARGET_SUFFIX], ['ln', TARGET_SUFFIX],
  ['cp', ['tS', ['--target-directory', '--suffix', '--sparse', '--no-preserve']]],
  ['install', ['tSmog', ['--target-directory', '--suffix', '--mode', '--owner', '--group', '--strip-program']]],
  // rsync has no target-directory option: its -t is --times.
  ['rsync', ['efBTM@', [
    '--exclude', '--include', '--filter', '--rsh', '--exclude-from', '--include-from', '--files-from',
    '--rsync-path', '--temp-dir', '--partial-dir', '--backup-dir', '--suffix', '--compare-dest',
    '--copy-dest', '--link-dest', '--chmod', '--chown', '--usermap', '--groupmap', '--log-file',
    '--log-file-format', '--out-format', '--password-file', '--block-size', '--bwlimit', '--max-size',
    '--min-size', '--timeout', '--contimeout', '--port', '--address', '--sockopts', '--max-delete',
    '--modify-window', '--iconv', '--checksum-choice', '--compress-choice', '--compress-level',
    '--skip-compress', '--info', '--debug', '--remote-option', '--outbuf', '--max-alloc',
    '--stop-after', '--stop-at', '--write-batch', '--only-write-batch', '--read-batch',
    '--protocol', '--checksum-seed', '--confine-root', '--copy-as', '--early-input', '--stderr',
    // aliases that `rsync --help` does not list
    '--log-format', '--zl', '--cc', '--zc', '--time-limit',
  ]]],
]);

/**
 * The sources and destination of mv, cp, install, ln or rsync. Option values
 * (`--exclude wisdom`, `-m 644`, `-S .bak`) are neither. The destination is the
 * `-t` value (`-t DIR`, `-tDIR`, `-ft DIR`, `--target-directory[=]DIR`; not for
 * rsync), else the last operand; with a `-t` form every operand is a source.
 * `install -d` creates every operand, and `rsync --remove-source-files` also
 * removes its sources, so there every operand counts as a destination.
 */
function copyOperands(name, args) {
  const [short, long] = COPY_VALUED.get(name);
  const { operands, opts } = walkArgs(args, short, long);
  const has = (...names) => opts.some(([n]) => names.includes(n));
  if (name === 'install' && has('-d', '--directory')) return { sources: [], dest: operands };
  if (name === 'rsync' && has('--remove-source-files')) return { sources: operands.slice(0, -1), dest: operands };
  const dest = name === 'rsync' ? [] : opts.filter(([n]) => n === '-t' || n === '--target-directory').map(([, v]) => v);
  if (dest.length > 0) return { sources: operands, dest };
  // A lone operand: ln links it into `.`, mv keeps the old reading (it is the
  // destination), and `rsync DIR` only lists, as `cp FILE` only fails.
  if (operands.length === 1) {
    if (name === 'ln') return { sources: operands, dest: ['.'] };
    return name === 'mv' ? { sources: [], dest: operands } : { sources: [], dest: [] };
  }
  return { sources: operands.slice(0, -1), dest: operands.slice(-1) };
}

/**
 * True when copying or moving `sources` to `dest` writes in the store: `dest`
 * is in it, or `dest` is a directory above it that receives a source with the
 * store's own name (`cp -r /tmp/wisdom ~/.kookr/`). A source with a trailing
 * slash keeps its name except for rsync, which copies its contents.
 */
function receivesIntoStore(dest, sources, name, dir, ctx) {
  if (inStore(dest, dir, ctx)) return true;
  return sources.some((src) => {
    const b = base(name === 'rsync' ? src : src.replace(/\/+$/, ''));
    return b !== '' && b !== '.' && b !== '..' && inStore(`${dest}/${b}`, dir, ctx);
  });
}

/** tar: the archive it creates, or the directory it extracts into. */
function tarTargets(args, dir) {
  const first = args[0] ?? '';
  const oldStyle = first !== '' && !first.startsWith('-') ? first : '';
  const p = parseArgs(oldStyle ? args.slice(1) : args, ['-f', '--file', '-C', '--directory']);
  const cluster = oldStyle + p.opts.filter(([n]) => /^-[A-Za-z]+$/.test(n)).map(([n]) => n.slice(1)).join('');
  const extract = /x/.test(cluster) || p.has('--extract', '--get');
  const create = /[cruA]/.test(cluster) || p.has('--create', '--append', '--update', '--concatenate');
  const out = [];
  if (extract) out.push(...(p.values('-C', '--directory').length ? p.values('-C', '--directory') : [dir]));
  if (create) {
    const files = p.values('-f', '--file');
    if (files.length === 0 && /f/.test(cluster)) {
      // `tar czf out.tgz dir`, `tar -czf out.tgz dir`: f's value is the next word.
      const ops = p.operands;
      if (ops.length > 0) files.push(ops[0]);
    }
    out.push(...files);
  }
  return out;
}

/** Paths that a known downloader, archiver or patcher writes into. */
function toolTargets(name, args, dir) {
  if (name === 'tar' || name === 'bsdtar') return tarTargets(args, dir);
  if (name === 'unzip') {
    const p = parseArgs(args, ['-d', '-x']);
    if (p.has('-l', '-v', '-t', '-Z', '-p', '-z')) return [];
    return p.values('-d').length ? p.values('-d') : [dir];
  }
  if (name === 'curl') {
    const p = parseArgs(args, ['-o', '--output', '--output-dir', '-H', '-d', '--data', '-X', '-u', '-A', '-e', '-b', '-c', '-F', '-T', '-w', '-x']);
    const out = p.values('-o', '--output');
    if (p.has('-O', '--remote-name', '--remote-name-all') || p.shortHas('O')) out.push(...(p.values('--output-dir').length ? p.values('--output-dir') : [dir]));
    return out.filter((o) => o !== '-');
  }
  if (name === 'wget') {
    const p = parseArgs(args, ['-O', '--output-document', '-P', '--directory-prefix', '-o', '--output-file', '-a', '--append-output', '-U', '--header']);
    if (p.has('--spider')) return [];
    const doc = p.values('-O', '--output-document');
    if (doc.length) return doc.filter((o) => o !== '-');
    return p.values('-P', '--directory-prefix').length ? p.values('-P', '--directory-prefix') : [dir];
  }
  if (name === 'patch') {
    const p = parseArgs(args, ['-p', '-i', '--input', '-o', '--output', '-d', '--directory', '-B', '-r', '-D', '-F', '-z', '-V', '-g', '-Y']);
    if (p.has('--dry-run')) return [];
    if (p.values('-o', '--output').length) return p.values('-o', '--output');
    return [...p.operands.slice(0, 1), ...(p.values('-d', '--directory').length ? p.values('-d', '--directory') : [dir])];
  }
  return [];
}

// ── git ────────────────────────────────────────────────────────────────────

const GIT_READ = new Set([
  'log', 'status', 'show', 'diff', 'rev-parse', 'ls-files', 'ls-tree', 'ls-remote', 'cat-file', 'blame',
  'annotate', 'grep', 'describe', 'shortlog', 'rev-list', 'for-each-ref', 'name-rev', 'check-ignore',
  'check-attr', 'check-ref-format', 'show-ref', 'show-branch', 'count-objects', 'var', 'version', 'help',
  'whatchanged', 'merge-base', 'diff-tree', 'diff-files', 'diff-index', 'cherry', 'range-diff',
  'verify-commit', 'verify-tag', 'verify-pack', 'archive',
]);

/** True when `git <sub> <args>` only reads the repository. */
function gitReadOnly(sub, args) {
  if (GIT_READ.has(sub)) return true;
  const p = parseArgs(args);
  switch (sub) {
    // Listing only: no name operand and no option that creates, moves or deletes.
    case 'branch':
      if (p.has('--list', '-l', '--show-current')) return true;
      return p.operands.length === 0
        && !p.opts.some(([n]) => /^-[A-Za-z]*[dDmMcCfu]/.test(n) || /^--(delete|move|copy|force|set-upstream|unset-upstream|edit-description)/.test(n));
    case 'tag':
      if (p.has('--list', '-l')) return true;
      return p.operands.length === 0
        && !p.opts.some(([n]) => /^-[A-Za-z]*[asudfmFe]/.test(n) || /^--(delete|force|annotate|sign|message|file|edit)/.test(n));
    case 'remote':
      return args.length === 0 || ['-v', '--verbose', 'show', 'get-url'].includes(args[0]);
    case 'config':
      if (['get', 'list'].includes(args[0])) return true;
      if (p.has('--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l')) return true;
      return p.operands.length === 1 && !p.opts.some(([n]) => /^--(unset|add|replace-all|rename-section|remove-section|edit)/.test(n) || n === '-e');
    case 'stash':
      return ['list', 'show'].includes(args[0]);
    case 'worktree':
      return args[0] === 'list';
    case 'reflog':
      return !['expire', 'delete', 'drop'].includes(args[0]);
    case 'notes':
      return args.length === 0 || ['list', 'show'].includes(args[0]);
    case 'submodule':
      return args.length === 0 || args[0] === 'status';
    case 'fsck':
      return !p.has('--lost-found');
    default:
      return false;
  }
}

/** True when a git command writes in the store. `w0` still holds its `VAR=` prefixes. */
function gitWrites(w0, dir, ctx) {
  const roots = [];
  for (const word of w0) {
    const m = /^(GIT_DIR|GIT_WORK_TREE)=(.*)$/.exec(word);
    if (m) roots.push(m[2]);
  }
  const w = withoutRedirects(stripSudo(stripPrefixes(w0)));
  if (base(w[0]) !== 'git') return false;
  let repo = dir;
  let i = 1;
  while (i < w.length && w[i].startsWith('-')) {
    const a = w[i];
    if (a === '-C' && i + 1 < w.length) { repo = resolve(absoluteRaw(w[i + 1], repo, ctx.home)); i += 2; continue; }
    if ((a === '--git-dir' || a === '--work-tree') && i + 1 < w.length) { roots.push(w[i + 1]); i += 2; continue; }
    if (a.startsWith('--git-dir=') || a.startsWith('--work-tree=')) { roots.push(a.slice(a.indexOf('=') + 1)); i++; continue; }
    if (['-c', '--namespace', '--super-prefix', '--config-env'].includes(a)) { i += 2; continue; }
    i++;
  }
  if (i >= w.length) return false;
  const sub = w[i];
  const args = w.slice(i + 1);
  if (gitReadOnly(sub, args)) return false;
  if ([repo, ...roots].some((r) => inStore(r, repo, ctx))) return true;
  // Writes into the store from a repository elsewhere.
  if (sub === 'clone') {
    const p = parseArgs(args, ['-b', '--branch', '-o', '--origin', '-c', '--config', '--depth', '--reference', '-u', '--upload-pack', '--template', '-j', '--jobs', '--filter', '--shallow-since', '--shallow-exclude', '--separate-git-dir']);
    return p.values('--separate-git-dir').some((v) => inStore(v, repo, ctx))
      || (p.operands.length >= 2 && inStore(p.operands[p.operands.length - 1], repo, ctx));
  }
  if (sub === 'init') return parseArgs(args, ['--template', '--separate-git-dir', '-b', '--initial-branch']).operands.some((o) => inStore(o, repo, ctx));
  if (sub === 'worktree' && args[0] === 'add') {
    const p = parseArgs(args.slice(1), ['-b', '-B', '--reason']);
    return p.operands.length > 0 && inStore(p.operands[0], repo, ctx);
  }
  return false;
}

// ── Interpreters ───────────────────────────────────────────────────────────

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const INTERPRETER = /^(?:python[0-9.]*|node|nodejs|ruby|php|bun|deno|perl)$/;
// A call that writes, renames or removes a file: a function word, a write mode
// argument (`, 'w'`, `mode="ab"`), or a Perl `open(F, ">file")`. Each
// alternative is a plain word or a single bounded class, so the scan stays
// linear.
const WRITE_CALL = /\b(?:write\w*|append\w*|unlink\w*|remove\w*|rmtree|rmdir\w*|rmSync|rm|rename\w*|copy\w*|move|mkdir\w*|truncate\w*|chmod\w*|chown\w*|symlink\w*|touch)\b|,\s*(?:mode\s*=\s*)?['"][rb]*[wax][bt+]*['"]|open\s*\([^)]*['"]\s*>/;

/**
 * The inline code of an interpreter call (`python3 -c CODE`, `node -e CODE`),
 * or null. A script file, a heredoc and stdin are not read: a heredoc that
 * edits docs which mention the store is common and would be denied.
 */
function interpreterCode(name, args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-') || a === '-') return null;
    const isCodeFlag = name.startsWith('python')
      ? /^-[A-Za-z]*c$/.test(a)
      : ['-e', '-E', '--eval', '-p', '--print', '-r'].includes(a) || ((name === 'perl' || name === 'ruby') && /^-[A-Za-z]*[eE]$/.test(a));
    if (isCodeFlag) return args[i + 1] ?? null;
  }
  return null;
}

/** `bash -c SCRIPT`: the script, or null. */
function shellScript(args) {
  let c = false;
  for (const a of args) {
    if (a.startsWith('-') && !a.startsWith('--') && a.includes('c')) { c = true; continue; }
    if (a.startsWith('-')) continue;
    return c ? a : null;
  }
  return null;
}

/** True for a `wisdom` invocation: bin/wisdom, `node bin/wisdom.js`, npx or pnpm exec. */
function isWisdom(w) {
  const name = base(w[0]);
  if (name === 'wisdom' || name === 'wisdom.js') return true;
  if (['node', 'bun'].includes(name)) return ['wisdom', 'wisdom.js'].includes(base(w[1]));
  if (['npx', 'bunx', 'pnpm', 'yarn'].includes(name)) {
    const ops = w.slice(1).filter((a) => !a.startsWith('-') && a !== 'exec' && a !== 'dlx');
    return ['wisdom', 'agent-wisdom'].includes(ops[0]) || /^agent-wisdom@/.test(ops[0] ?? '');
  }
  return false;
}

// ── Decision ───────────────────────────────────────────────────────────────

/** The blocked simple command as text, or null. `state.dir` follows `cd`. */
function examine(w0, state, ctx) {
  const s = stripPrefixes(w0);
  if (s[0] === 'cd' || s[0] === 'pushd') {
    const target = s.slice(1).find((a) => !a.startsWith('-'));
    state.dir = target ? resolve(absoluteRaw(target, state.dir, ctx.home)) : ctx.home;
    return null;
  }
  const dir = state.dir;
  const text = w0.join(' ');

  // 1. Redirections write whatever the command is, a wisdom command included.
  for (let i = 0; i < w0.length; i++) {
    const t = w0[i];
    if (/^[0-9]*(?:>>?|<>)$/.test(t)) {
      if (inStore(w0[i + 1], dir, ctx)) return text;
      i++;
      continue;
    }
    const m = /^[0-9]*(?:>>?|<>)(.+)$/.exec(t);
    if (m && inStore(m[1], dir, ctx)) return text;
  }

  const w = withoutRedirects(stripSudo(s));
  if (w.length === 0 || isWisdom(w)) return null;
  const name = base(w[0]);
  const args = w.slice(1);
  const sub = (script) => (ctx.depth < MAX_DEPTH ? decideBash(script, { ...ctx, cwd: dir, depth: ctx.depth + 1 }) : null);

  if (SHELLS.has(name)) {
    const script = shellScript(args);
    return script === null ? null : sub(script);
  }
  if (name === 'eval') return sub(args.join(' '));
  if (name === 'xargs') {
    const valued = ['-I', '-n', '-P', '-L', '-l', '-d', '-E', '-s', '-a', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-lines', '--replace', '--eof', '--max-chars'];
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += valued.includes(args[i]) ? 2 : 1;
    const inner = args.slice(i);
    if (inner.length === 0) return null;
    // The paths arrive on stdin: deny a writer when the command names the store.
    if (writesItsOperands(inner) && (namesStore(ctx.raw, ctx) || inStore(dir, dir, ctx))) return text;
    return examine(inner, { dir }, ctx);
  }
  if (name === 'git') return gitWrites(w0, dir, ctx) ? text : null;
  if (name === 'find') {
    let i = 0;
    while (i < args.length && ['-H', '-L', '-P'].includes(args[i])) i++;
    const starts = [];
    while (i < args.length && !args[i].startsWith('-') && args[i] !== '(' && args[i] !== '!') starts.push(args[i++]);
    if (starts.length === 0) starts.push('.');
    const expr = args.slice(i);
    let writes = expr.includes('-delete');
    for (let j = 0; j < expr.length; j++) {
      if (['-exec', '-execdir', '-ok', '-okdir'].includes(expr[j])) {
        let end = j + 1;
        while (end < expr.length && expr[end] !== ';' && expr[end] !== '+') end++;
        if (writesItsOperands(expr.slice(j + 1, end))) writes = true;
        j = end;
      } else if (['-fprint', '-fprint0', '-fprintf', '-fls'].includes(expr[j]) && inStore(expr[j + 1], dir, ctx)) {
        return text;
      }
    }
    return writes && starts.some((p) => holdsStore(p, dir, ctx)) ? text : null;
  }

  if (ANY_OPERAND.has(name)) {
    const p = parseArgs(args, ANY_OPERAND.get(name));
    if (name === 'mv') {
      // A source that holds the store moves it; the destination only receives.
      const { sources, dest } = copyOperands(name, args);
      return sources.some((o) => holdsStore(o, dir, ctx)) || dest.some((o) => receivesIntoStore(o, sources, name, dir, ctx)) ? text : null;
    }
    const recursive = name === 'rm' && (p.has('--recursive') || p.shortHas('r') || p.shortHas('R'));
    const hit = recursive ? p.operands.some((o) => holdsStore(o, dir, ctx)) : p.operands.some((o) => inStore(o, dir, ctx));
    return hit ? text : null;
  }
  if (DEST_ONLY.has(name)) {
    const { sources, dest } = copyOperands(name, args);
    return dest.some((o) => receivesIntoStore(o, sources, name, dir, ctx)) ? text : null;
  }
  if (name === 'dd') return args.some((a) => a.startsWith('of=') && inStore(a.slice(3), dir, ctx)) ? text : null;

  const edited = inPlaceTargets(name, args);
  if (edited && edited.some((o) => inStore(o, dir, ctx))) return text;

  if (toolTargets(name, args, dir).some((o) => inStore(o, dir, ctx))) return text;

  if (INTERPRETER.test(name)) {
    const code = interpreterCode(name, args);
    return code !== null && namesStore(code, ctx) && WRITE_CALL.test(code) ? text : null;
  }
  return null;
}

/**
 * The first simple command of a Bash command that writes in the store, as
 * text, or null to allow. `ctx`: { env, home, cwd, store, depth }.
 */
export function decideBash(command, ctx) {
  const src = normalize(command);
  const c = { ...ctx, raw: src, depth: ctx.depth ?? 0 };
  for (const commands of bothSplits(src)) {
    const state = { dir: c.cwd };
    for (const words of commands) {
      const found = examine(words.map((w) => expandVars(w, c)), state, c);
      if (found) return found;
    }
  }
  return null;
}

/** The edit tool's target path when it is in the store, or null. */
export function decideEdit(tool, input, ctx) {
  const p = tool === 'NotebookEdit' ? input?.notebook_path : input?.file_path;
  if (typeof p !== 'string' || p === '') return null;
  return inStore(p, ctx.cwd, ctx) ? p : null;
}

/** Builds the context for one event. */
export function contextFor(env, cwd, home) {
  return { env, home, cwd, store: storeInfo(env, cwd, home), depth: 0 };
}

export function denialMessage(tool, found, storePath) {
  const shown = found.length > 200 ? `${found.slice(0, 200)}…` : found;
  const what = tool === 'Bash' ? `\`${shown}\`` : `${tool} of ${shown}`;
  return [
    `wisdom-store-write-guard (issue #4316): blocked ${what} in a Kookr task.`,
    `It writes inside the wisdom store (${storePath}), which only \`wisdom apply\` may change.`,
    'Write the entry file outside the store, then run `wisdom apply <entry-file> --approval <approval.json>` (agent-wisdom 0.3.0 or later); it requires an approval record.',
    'Reading the store is allowed: cat, ls, grep, `wisdom list|show|lookup`, `git -C <store> log`.',
    'See docs/reference/wisdom-store.md, "Writing to the store", in kookr-ai/kookr.',
  ].join(' ');
}

function main(home) {
  let event;
  try {
    event = JSON.parse(readFileSync(0, 'utf-8'));
  } catch {
    return;
  }
  const tool = String(event?.tool_name ?? '');
  if (tool !== 'Bash' && !EDIT_TOOLS.has(tool)) return;
  const cwd = typeof event?.cwd === 'string' && isAbsolute(event.cwd) ? event.cwd : process.cwd();
  const ctx = contextFor(process.env, cwd, home);
  const found = tool === 'Bash'
    ? decideBash(String(event?.tool_input?.command ?? ''), ctx)
    : decideEdit(tool, event?.tool_input, ctx);
  if (found === null) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: denialMessage(tool, found, ctx.store.paths[0]),
    },
  }));
}

const invokedDirectly = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  const home = filled(process.env.HOME) ? process.env.HOME : homedir();
  try {
    main(home);
  } catch (err) {
    logError(home, err instanceof Error ? err.message : String(err));
  }
}
