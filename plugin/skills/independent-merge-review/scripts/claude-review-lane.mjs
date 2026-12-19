#!/usr/bin/env node
// Claude Code (`claude`) reviewer lane for the independent-merge-review skill.
//
// Runs one strictly read-only headless Claude Code review with all known CLI
// and sandbox hazards handled up front:
//   1. The prompt is piped on stdin (`input: prompt`) so stdin always reaches
//      EOF cleanly and dash-leading prompts (e.g. YAML front matter) never
//      collide with CLI flags.
//   2. `--safe-mode --restricted` skips hooks, installed plugins, MCP servers,
//      AND ignores user/project/local settings files (preventing ~/.claude/settings.json
//      or an untrusted PR's .claude/settings.json from widening permissions).
//   3. `--permission-mode dontAsk --tools Read,Grep,Glob --allowedTools Read,Grep,Glob`
//      removes Bash, Edit, Write, and all other mutating/shell tools entirely —
//      the reviewer has file-read/search tools only, with `--add-dir` granting
//      read access to the staged diff directory (e.g. /tmp).
//   4. `--no-session-persistence --disable-slash-commands` keeps each review
//      ephemeral and clean.
//   5. A short low-effort preflight call verifies binary, auth, quota, and
//      model before the full high-effort review runs.
//   6. The implementer's Kookr task-identity env vars (KOOKR_TASK_ID,
//      KOOKR_PARENT_TASK_ID, KOOKR_AGENT_ID, KOOKR_AGENT_TYPE) and nested
//      Claude guard vars (CLAUDECODE, CLAUDE_CODE_ENTRYPOINT) are stripped so
//      the reviewer runs in a clean, independent context.
//
// Usage: node claude-review-lane.mjs --prompt-file <file> [--repo-dir <dir>] [--add-dir <dir>...]
//
// Exit codes (stable; mirrors agy-review-lane.mjs and codex-review-lane.mjs):
//   0  review ran; the reviewer's final message is on stdout
//   2  usage error (bad arguments, unreadable or oversized prompt file)
//   3  Claude lane unusable (no claude binary, preflight rejected or timed
//      out, quota/auth error, review run failed or timed out)
//
// Settings (environment):
//   KOOKR_CLAUDE_BIN                        claude binary path or command name, default `claude`
//   KOOKR_CLAUDE_REVIEW_MODEL               model passed as `--model`; unset = claude's own default
//   KOOKR_CLAUDE_REVIEW_PREFLIGHT_TIMEOUT   seconds for the preflight call, default 60
//   KOOKR_CLAUDE_REVIEW_TIMEOUT             seconds for the review call, default 540
//                                           (with the preflight, inside the skill's 10-minute budget)
import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const EXIT_OK = 0;
export const EXIT_USAGE = 2;
export const EXIT_CLAUDE_UNUSABLE = 3;

// Match agy/codex lane scripts: prompts must name the diff file by path rather
// than inlining a huge diff.
export const MAX_PROMPT_BYTES = 100 * 1024;

const PREFLIGHT_PROMPT = 'Reply with exactly the word OK and nothing else.';

// Strictly read-only file inspection tools only: no Bash, Edit, Write, WebFetch,
// or subagent tools. Combined with `--restricted`, the reviewer cannot execute
// shell commands or write files anywhere on disk.
const READ_ONLY_TOOLS = 'Read,Grep,Glob';

const STRIPPED_TASK_ENV_KEYS = [
  'KOOKR_TASK_ID',
  'KOOKR_PARENT_TASK_ID',
  'KOOKR_AGENT_ID',
  'KOOKR_AGENT_TYPE',
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
];

export function parseArgs(argv) {
  const out = { promptFile: null, repoDir: null, addDirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--prompt-file') out.promptFile = argv[++i] ?? null;
    else if (a === '--repo-dir') out.repoDir = argv[++i] ?? null;
    else if (a === '--add-dir') {
      const dir = argv[++i];
      if (!dir) throw new Error('--add-dir requires a directory');
      out.addDirs.push(dir);
    } else throw new Error(`unknown argument: ${a}`);
  }
  if (!out.promptFile) throw new Error('--prompt-file is required');
  return out;
}

/** First executable named `name` on PATH (or direct path when `name` contains a slash), or null. */
export function which(name, pathEnv = '') {
  if (!name) return null;
  if (isAbsolute(name) || name.includes('/') || name.includes('\\')) {
    try { accessSync(name, constants.X_OK); return name; } catch { return null; }
  }
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    try { accessSync(p, constants.X_OK); return p; } catch { /* keep looking */ }
  }
  return null;
}

function seconds(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function readSettings(env = process.env) {
  return {
    bin: env.KOOKR_CLAUDE_BIN?.trim() || 'claude',
    model: env.KOOKR_CLAUDE_REVIEW_MODEL?.trim() || null,
    preflightTimeoutS: seconds(env.KOOKR_CLAUDE_REVIEW_PREFLIGHT_TIMEOUT, 60),
    reviewTimeoutS: seconds(env.KOOKR_CLAUDE_REVIEW_TIMEOUT, 540),
  };
}

// The review runs at high reasoning effort whatever the host config says (the
// skill's strength floor); the preflight only has to answer OK, so it runs low.
export function claudeArgs(settings, { effort = 'high', addDirs = [] } = {}) {
  const args = [
    '--safe-mode',
    '--restricted',
    '--permission-mode', 'dontAsk',
    '--tools', READ_ONLY_TOOLS,
    '--allowedTools', READ_ONLY_TOOLS,
    '--effort', effort,
    '--no-session-persistence',
    '--disable-slash-commands',
  ];
  const uniqueDirs = [...new Set(addDirs.filter(Boolean))];
  for (const dir of uniqueDirs) args.push('--add-dir', dir);
  if (settings.model) args.push('--model', settings.model);
  args.push('-p');
  return args;
}

/** Clone `env` without the implementer's Kookr task-identity and nested-Claude variables. */
export function sanitizeReviewerEnv(env = process.env) {
  const out = { ...env };
  for (const key of STRIPPED_TASK_ENV_KEYS) delete out[key];
  return out;
}

/** Run claude with prompt delivered on stdin and a hard timeout. */
function runClaude(claude, args, prompt, timeoutS, repoDir, env) {
  const r = spawnSync(claude, args, {
    cwd: repoDir || undefined,
    input: prompt,
    stdio: ['pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: timeoutS * 1000,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024 * 1024,
    env,
  });
  const timedOut = r.error?.code === 'ETIMEDOUT';
  return { status: r.status, timedOut, error: r.error, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function tail(s, n = 400) {
  const t = s.trim();
  return t.length > n ? `...${t.slice(-n)}` : t;
}

/**
 * Returns { code, stdout, reason }. `reason` explains an EXIT_CLAUDE_UNUSABLE
 * so the caller can surface why the Claude lane failed.
 */
export function runLane({ prompt, repoDir = null, addDirs = [], env = process.env }) {
  const settings = readSettings(env);
  const unusable = (reason) => ({ code: EXIT_CLAUDE_UNUSABLE, stdout: '', reason });

  const claude = which(settings.bin, env.PATH ?? '');
  if (!claude) return unusable(`${settings.bin} binary not found or not executable`);

  const childEnv = sanitizeReviewerEnv(env);
  const model = settings.model ?? '(claude default)';
  const pre = runClaude(
    claude,
    claudeArgs(settings, { effort: 'low' }),
    PREFLIGHT_PROMPT,
    settings.preflightTimeoutS,
    repoDir,
    childEnv,
  );
  if (pre.timedOut) return unusable(`preflight timed out after ${settings.preflightTimeoutS}s (model ${model})`);
  if (pre.error) return unusable(`preflight could not start claude: ${pre.error.message}`);
  // A line that is exactly OK: the prompt text itself contains the word, so an echo must not pass.
  if (pre.status !== 0 || !/^\s*OK\s*$/m.test(pre.stdout)) {
    return unusable(`preflight failed (model ${model}, exit ${pre.status}): ${tail(pre.stderr + pre.stdout)}`);
  }

  // Under `--restricted`, file tools are confined to cwd and `--add-dir` paths.
  // Always include the system tmpdir (where `/tmp/kookr-review-*.diff` is staged)
  // plus any caller-supplied directories.
  const effectiveAddDirs = [...new Set([tmpdir(), ...addDirs].filter(Boolean))];
  const rev = runClaude(
    claude,
    claudeArgs(settings, { effort: 'high', addDirs: effectiveAddDirs }),
    prompt,
    settings.reviewTimeoutS,
    repoDir,
    childEnv,
  );
  if (rev.timedOut) return unusable(`review timed out after ${settings.reviewTimeoutS}s`);
  if (rev.error) return unusable(`review could not start claude: ${rev.error.message}`);
  if (rev.status !== 0 || !rev.stdout.trim()) {
    return unusable(`review failed (exit ${rev.status}): ${tail(rev.stderr + rev.stdout)}`);
  }
  return { code: EXIT_OK, stdout: rev.stdout, reason: null };
}

function main() {
  let args;
  let prompt;
  try {
    args = parseArgs(process.argv.slice(2));
    prompt = readFileSync(args.promptFile, 'utf8');
    const bytes = Buffer.byteLength(prompt);
    if (bytes > MAX_PROMPT_BYTES) {
      throw new Error(`prompt is ${bytes} bytes (max ${MAX_PROMPT_BYTES}); reference the diff file by path instead of inlining it`);
    }
  } catch (e) {
    process.stderr.write(`claude-review-lane: ${e.message}\n`);
    process.exit(EXIT_USAGE);
  }
  const promptDir = dirname(resolve(args.promptFile));
  const r = runLane({ prompt, repoDir: args.repoDir, addDirs: [promptDir, ...args.addDirs] });
  if (r.code === EXIT_OK) process.stdout.write(r.stdout);
  else process.stderr.write(`claude-review-lane: Claude lane unusable: ${r.reason}\n`);
  process.exit(r.code);
}

// Compare real paths: import.meta.url resolves symlinks but argv[1] does not, so a
// symlinked plugin dir would otherwise skip main() and exit 0 with no output.
function invokedDirectly() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}
if (invokedDirectly()) main();
