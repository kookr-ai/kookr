#!/usr/bin/env node
// Logic for wisdom-lookup-record.sh (issue #4316, slice U1). Reads a Claude Code
// PreToolUse event (Bash tool) from stdin. When the command is a `git commit` or
// a `gh pr create`, it runs `wisdom lookup "<query>" --point <commit|pr-create>
// --role hook` and throws the answer away. The `wisdom` command appends one line
// per call to the store's `lookups.jsonl` (task, repo, query, returned ids), so
// the log shows what the store would have returned at each decision point and
// how often it returns nothing. This hook injects nothing and never blocks.
//
// Ported from the example hook of the `agent-wisdom` package (0.1.1,
// examples/hooks/claude-code/wisdom-pretooluse.mjs) and its rules FR-HOOK-001..003
// (docs/requirements.md of github.com/jeanibarz/agent-wisdom). Kept as written
// there: the tokenizer, the query builder, the limits. Changed for Kookr: only
// the two decision points of U1 (`gh pr merge` is not one), git and gh are read
// with the prefix rules of merge-retarget-guard.mjs (`env`, `command`,
// `timeout N`, `FOO=1`, a path to git), the output is discarded, and failures
// go to ~/.kookr/hook-errors.log.
//
// PRIVACY RULE: no text taken from the Bash command ever reaches `wisdom` or the
// lookup log. A shell command can carry secrets and cannot be parsed safely
// enough to pick a "safe" part of it, so the command is scanned only to decide
// WHETHER and WHICH decision point this is, and detection fails closed (an
// unterminated quote means no record). The query is built from:
//   1. the decision point's fixed words ("commit", "open pull request"), and
//   2. git state in the event's `cwd`, read with git run without a shell and a
//      2 s timeout: for a commit, the staged paths (`git diff --cached
//      --name-only -z`, at most 20); for a pull request, the current branch.
//      Both are split into words.
// The query is at most 200 characters. When git fails, is slow or `cwd` is no
// repository, the query is the fixed words alone. `cwd` is the session's
// directory, not where a `cd dir && git commit` runs: the command is not read
// for a directory either.
//
// The lookup runs synchronously with a 3 s timeout (git 2 s + lookup 3 s keeps
// the whole hook under 5 s; a lookup normally takes ~150 ms). Synchronous
// because the staged paths must be read before the commit runs anyway, every
// other Kookr PreToolUse hook is synchronous, and nothing outlives the hook.
//
// The .sh wrapper checks the gates (KOOKR_TASK_ID, the kill switch, the task's
// own session) and discards this script's output. Exit 0 always; any crash or
// failed lookup is logged to ~/.kookr/hook-errors.log, without the command.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripPrefixes } from './merge-retarget-guard.mjs';
import { gitInvocation, trackDir } from './lib/git-command.mjs';

const MAX_QUERY = 200;
const MAX_PATHS = 20;
const GIT_TIMEOUT_MS = 2_000;
const LOOKUP_TIMEOUT_MS = 3_000;
const PREFIX = { commit: 'commit', 'pr-create': 'open pull request' };
const SEP = '\0';

function logError(message) {
  try {
    const dir = join(homedir(), '.kookr');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'hook-errors.log'), `${new Date().toISOString()} ERROR wisdom-lookup-record: ${message}\n`);
  } catch {
    // nothing else to do
  }
}

/**
 * Split a shell command into words for DETECTION only (agent-wisdom 0.1.1,
 * unchanged). Every unquoted newline, `;`, `|`, `&`, `(`, `)` and backtick
 * separates commands (over-splitting only makes detection stricter). A
 * backslash outside quotes makes the next character literal, `$'...'` is an
 * escaped quote, a `#` that starts a word begins a comment, and heredoc bodies
 * are skipped. Returns null when unsure (an unterminated quote), and the caller
 * then does nothing.
 */
function tokenize(command) {
  const tokens = [];
  const heredocs = []; // pending { delim, strip } to consume after the current line
  let cur = null;
  let quote = '';
  const push = () => { if (cur !== null) tokens.push(cur); cur = null; };
  const n = command.length;
  for (let i = 0; i < n; i++) {
    const c = command[i];
    if (quote) {
      if (c === (quote === "$'" ? "'" : quote)) quote = '';
      else if (c === '\\' && (quote === '"' || quote === "$'") && i + 1 < n) cur += command[++i];
      else cur += c;
      continue;
    }
    if (c === '\\') { if (i + 1 < n) { cur = (cur ?? '') + command[++i]; } continue; }
    if (c === '"') { quote = '"'; cur ??= ''; continue; }
    if (c === "'") { quote = "'"; cur ??= ''; continue; }
    if (c === '$' && command[i + 1] === "'") { quote = "$'"; cur ??= ''; i++; continue; }
    if (c === '#' && cur === null) { while (i + 1 < n && command[i + 1] !== '\n') i++; continue; }
    if (c === '<' && command[i + 1] === '<' && command[i + 2] !== '<') {
      let j = i + 2;
      const strip = command[j] === '-';
      if (strip) j++;
      while (command[j] === ' ' || command[j] === '\t') j++;
      let delim = '';
      let q = '';
      for (; j < n; j++) {
        const d = command[j];
        if (q) { if (d === q) q = ''; else delim += d; }
        else if (d === '"' || d === "'") q = d;
        else if (d === '\\') { if (j + 1 < n) delim += command[++j]; }
        else if (/[\s;|&()<>`]/.test(d)) break;
        else delim += d;
      }
      if (delim) heredocs.push({ delim, strip });
      push();
      tokens.push(SEP);
      i = j - 1;
      continue;
    }
    if (c === '\n') {
      push();
      tokens.push(SEP);
      // Skip the body of every heredoc opened on the line that just ended.
      let pos = i + 1;
      for (const h of heredocs.splice(0)) {
        while (pos < n) {
          let end = command.indexOf('\n', pos);
          if (end < 0) end = n;
          const line = command.slice(pos, end);
          pos = end + 1;
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) break;
        }
      }
      i = pos - 1;
      continue;
    }
    if (/\s/.test(c)) { push(); continue; }
    if (c === ';' || c === '|' || c === '&' || c === '(' || c === ')' || c === '`') { push(); tokens.push(SEP); continue; }
    cur = (cur ?? '') + c;
  }
  if (quote) return null;
  push();
  return tokens;
}

// Privacy rule note: decisionTargetFor resolves only the local git cwd
// from `cd` / `pushd` / `git -C` (approved in #4320); never logged or queried.

/**
 * The decision point and local target directory a shell command runs in, or
 * null. Approved under #4320: only the local git cwd is resolved from `cd` /
 * `pushd` / `git -C` so staged paths and branch names come from the right
 * worktree; the directory path itself never enters the query or logs.
 */
export function decisionTargetFor(command, fallbackCwd = process.cwd()) {
  const tokens = tokenize(command);
  if (!tokens) return null;
  const dirState = { dir: fallbackCwd };
  const seg = [];
  for (const t of [...tokens, SEP]) {
    if (t !== SEP) { seg.push(t); continue; }
    if (seg.length > 0) {
      const cmdDir = trackDir(seg, dirState);
      if (cmdDir !== null) {
        const w = stripPrefixes(seg);
        const gitInv = gitInvocation(seg, cmdDir);
        if (gitInv?.sub === 'commit') {
          return { point: 'commit', cwd: gitInv.dir };
        }
        if (w.length >= 3 && w[0].split('/').pop() === 'gh' && w[1] === 'pr' && w[2] === 'create') {
          return { point: 'pr-create', cwd: cmdDir };
        }
      }
    }
    seg.length = 0;
  }
  return null;
}

/**
 * The decision point a shell command is at (`commit` or `pr-create`), or null.
 * Used only to decide whether and which; nothing from the command is used
 * afterwards. `echo git commit`, `git merge` and `gh pr merge` are not
 * decision points.
 */
export function pointFor(command) {
  return decisionTargetFor(command)?.point ?? null;
}

/** Run git without a shell; returns raw stdout, or '' on any failure. */
function git(args, cwd, env) {
  try {
    // maxBuffer: a large staged set must not kill git and drop every path word.
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    return r.status === 0 ? (r.stdout ?? '') : '';
  } catch {
    return '';
  }
}

/** Words of a path or branch name: split on `/`, `.`, `-`, `_`, whitespace and quote characters. */
function wordsOf(text) {
  return text.split(/[\/._\-\s"'`]+/).filter(Boolean);
}

/**
 * The lookup query for a decision point: its fixed words plus words from git
 * state in `cwd` (staged paths for a commit, the branch for a pull request),
 * at most 200 characters. It never contains any text from the command.
 */
export function queryFor(point, cwd = process.cwd(), env = process.env) {
  const words = [];
  if (point === 'commit') {
    // -z: NUL-separated, unquoted names, so unusual characters arrive as themselves.
    const paths = git(['diff', '--cached', '--name-only', '-z'], cwd, env).split('\0').filter(Boolean).slice(0, MAX_PATHS);
    for (const p of paths) words.push(...wordsOf(p));
  } else {
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, env).trim();
    if (branch && branch !== 'HEAD') words.push(...wordsOf(branch));
  }
  const unique = [...new Set(words)];
  return `${PREFIX[point]} ${unique.join(' ')}`.trim().slice(0, MAX_QUERY);
}

/**
 * Records one PreToolUse event: when it is a decision point, runs the lookup and
 * discards its answer. Returns the point recorded, or null. Never throws for a
 * failed lookup; the failure is logged without the command.
 */
export function record(event, env = process.env) {
  const command = event?.tool_input?.command;
  if ((event?.tool_name ?? 'Bash') !== 'Bash' || typeof command !== 'string') return null;
  const baseCwd = typeof event.cwd === 'string' && event.cwd ? event.cwd : process.cwd();
  const target = decisionTargetFor(command, baseCwd);
  if (!target) return null;
  const { point, cwd } = target;
  const r = spawnSync('wisdom', ['lookup', queryFor(point, cwd, env), '--point', point, '--role', 'hook'], {
    env, stdio: 'ignore', timeout: LOOKUP_TIMEOUT_MS,
  });
  if (r.error) logError(`wisdom lookup at ${point} did not run: ${r.error.code ?? r.error.message}`);
  else if (r.status !== 0) logError(`wisdom lookup at ${point} exited ${r.status ?? r.signal}`);
  return point;
}

function main() {
  let event;
  try {
    event = JSON.parse(readFileSync(0, 'utf-8'));
  } catch {
    return;
  }
  record(event);
}

// Run only as the entry point. Compare real paths: through a symlink argv[1]
// keeps the link path while import.meta.url is real.
const invokedDirectly = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    logError(err instanceof Error ? err.message : String(err));
  }
}
