import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  EXIT_CLAUDE_UNUSABLE,
  EXIT_OK,
  EXIT_USAGE,
  MAX_PROMPT_BYTES,
  claudeArgs,
  parseArgs,
  readSettings,
  runLane,
  sanitizeReviewerEnv,
} from './claude-review-lane.mjs';

const SCRIPT = fileURLToPath(new URL('./claude-review-lane.mjs', import.meta.url));

// A fake `claude` on PATH. FAKE_CLAUDE_MODE picks its behaviour; every call appends
// its argv, stdin prompt, cwd, and task-env presence to FAKE_CLAUDE_LOG so tests
// can inspect exactly what the lane passed.
const FAKE_CLAUDE = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({
  args,
  prompt,
  cwd: process.cwd(),
  taskId: process.env.KOOKR_TASK_ID ?? null,
  agentType: process.env.KOOKR_AGENT_TYPE ?? null,
  claudecode: process.env.CLAUDECODE ?? null,
  entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT ?? null,
}) + '\\n');
if (args[args.length - 1] !== '-p') {
  process.stderr.write('error: -p must be last\\n');
  process.exit(2);
}
const preflight = prompt.startsWith('Reply with exactly the word OK');
const mode = process.env.FAKE_CLAUDE_MODE;
if (mode === 'reject') {
  process.stderr.write('ERROR: model_not_found\\n');
  process.exit(1);
}
if (mode === 'reject-exit0') {
  process.stderr.write('stream error: quota_exceeded\\n');
  process.exit(0);
}
if (mode === 'hang' || (mode === 'review-hangs' && !preflight)) setInterval(() => {}, 1000);
else if (mode === 'review-empty' && !preflight) process.exit(0);
else if (mode === 'echo-prompt' && preflight) process.stdout.write(prompt + '\\n');
else if (mode === 'review-fails' && !preflight) { process.stderr.write('rate_limit_error\\n'); process.exit(1); }
else {
  process.stdout.write(preflight ? 'OK\\n' : 'VERDICT: PASS\\nno confirmed findings\\n');
}
`;

let dir, bin, log, promptFile;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'claude-lane-'));
  bin = join(dir, 'bin');
  log = join(dir, 'calls.log');
  promptFile = join(dir, 'prompt.md');
  writeFileSync(promptFile, 'Review the diff and return VERDICT: PASS or BLOCK.');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), FAKE_CLAUDE);
  chmodSync(join(bin, 'claude'), 0o755);
  writeFileSync(log, '');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Run the lane CLI with stdin left OPEN (a pipe never written or closed). */
function runCli({ mode, env = {}, args = ['--prompt-file', promptFile], script = SCRIPT }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [script, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: bin, FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_LOG: log, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
  });
}

const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

describe('claude-review-lane CLI', () => {
  test('the exit codes match SKILL.md, agy-review-lane, and codex-review-lane', () => {
    expect(EXIT_OK).toBe(0);
    expect(EXIT_USAGE).toBe(2);
    expect(EXIT_CLAUDE_UNUSABLE).toBe(3);
  });

  test('a model the API rejects exits with code 3 before any review call', async () => {
    const r = await runCli({ mode: 'reject', env: { KOOKR_CLAUDE_REVIEW_MODEL: 'bad-model' } });
    expect(r.code).toBe(EXIT_CLAUDE_UNUSABLE);
    expect(r.stderr).toMatch(/preflight failed \(model bad-model/);
    expect(r.stderr).toMatch(/model_not_found/);
    expect(r.stdout).toBe('');
    expect(calls()).toHaveLength(1);
  });

  test('a quota failure is caught even when claude exits 0 without answering OK', async () => {
    const r = await runCli({ mode: 'reject-exit0' });
    expect(r.code).toBe(EXIT_CLAUDE_UNUSABLE);
    expect(r.stderr).toMatch(/preflight failed .*quota_exceeded/s);
    expect(calls()).toHaveLength(1);
  });

  test('a preflight that only echoes the prompt (which contains OK) does not pass', async () => {
    const r = await runCli({ mode: 'echo-prompt' });
    expect(r.code).toBe(EXIT_CLAUDE_UNUSABLE);
    expect(r.stderr).toMatch(/preflight failed/);
  });

  test('a hanging preflight is killed and exits 3 within the timeout', async () => {
    const r = await runCli({ mode: 'hang', env: { KOOKR_CLAUDE_REVIEW_PREFLIGHT_TIMEOUT: '1' } });
    expect(r.code).toBe(EXIT_CLAUDE_UNUSABLE);
    expect(r.stderr).toMatch(/preflight timed out after 1s/);
    expect(r.ms).toBeLessThan(8000);
    expect(calls()).toHaveLength(1);
  });

  test('runs preflight at low effort and review at high effort in safe read-only mode', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    const r = await runCli({
      mode: 'answer',
      args: ['--prompt-file', promptFile, '--repo-dir', repo],
      env: {
        KOOKR_TASK_ID: 'task-123',
        KOOKR_AGENT_TYPE: 'agy-cli',
        CLAUDECODE: '1',
        CLAUDE_CODE_ENTRYPOINT: 'cli',
      },
    });
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toBe('VERDICT: PASS\nno confirmed findings\n');
    const c = calls();
    expect(c).toHaveLength(2);
    expect(c[0].cwd).toBe(realpathSync(repo));
    expect(c[0].taskId).toBeNull();
    expect(c[0].agentType).toBeNull();
    expect(c[0].claudecode).toBeNull();
    expect(c[0].entrypoint).toBeNull();
    expect(c[0].args).toContain('--safe-mode');
    expect(c[0].args).toContain('--restricted');
    expect(c[0].args).toContain('--no-session-persistence');
    expect(c[0].args).toContain('--disable-slash-commands');
    expect(c[0].args).toContain('--permission-mode');
    expect(c[0].args[c[0].args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    expect(c[0].args[c[0].args.indexOf('--effort') + 1]).toBe('low');
    expect(c[1].args[c[1].args.indexOf('--effort') + 1]).toBe('high');
    expect(c[1].args).toContain('--restricted');
    expect(c[1].args).toContain('--add-dir');
    expect(c[1].prompt).toBe('Review the diff and return VERDICT: PASS or BLOCK.');
    // No --model when KOOKR_CLAUDE_REVIEW_MODEL is unset.
    expect(c[0].args).not.toContain('--model');
    expect(c[1].args).not.toContain('--model');
  });

  test('dash-leading prompts (e.g. YAML front matter) travel via stdin without flag collisions', async () => {
    const yamlPrompt = '---\nname: correctness\n---\nReview this diff.';
    writeFileSync(promptFile, yamlPrompt);
    const r = await runCli({ mode: 'answer' });
    expect(r.code).toBe(EXIT_OK);
    expect(calls()[1].prompt).toBe(yamlPrompt);
  });

  test('passes --model when KOOKR_CLAUDE_REVIEW_MODEL is set', async () => {
    const r = await runCli({ mode: 'answer', env: { KOOKR_CLAUDE_REVIEW_MODEL: 'claude-opus-4-6' } });
    expect(r.code).toBe(EXIT_OK);
    for (const c of calls()) {
      expect(c.args).toContain('--model');
      expect(c.args[c.args.indexOf('--model') + 1]).toBe('claude-opus-4-6');
    }
  });

  test('a review that exits non-zero or returns empty output exits 3', async () => {
    const failed = await runCli({ mode: 'review-fails' });
    expect(failed.code).toBe(EXIT_CLAUDE_UNUSABLE);
    expect(failed.stderr).toMatch(/review failed \(exit 1\): rate_limit_error/);
    expect(failed.stdout).toBe('');

    const empty = await runCli({ mode: 'review-empty' });
    expect(empty.code).toBe(EXIT_CLAUDE_UNUSABLE);
    expect(empty.stderr).toMatch(/review failed \(exit 0\)/);
  });

  test('a hanging review is killed and exits 3 within the timeout', async () => {
    const r = await runCli({ mode: 'review-hangs', env: { KOOKR_CLAUDE_REVIEW_TIMEOUT: '1' } });
    expect(r.code).toBe(EXIT_CLAUDE_UNUSABLE);
    expect(r.stderr).toMatch(/review timed out after 1s/);
    expect(r.ms).toBeLessThan(8000);
  });

  test('a missing claude binary exits 3 cleanly', async () => {
    const r = await runCli({ mode: 'answer', env: { PATH: '' } });
    expect(r.code).toBe(EXIT_CLAUDE_UNUSABLE);
    expect(r.stderr).toMatch(/claude binary not found/);
  });

  test('KOOKR_CLAUDE_BIN accepts an explicit executable path', async () => {
    const r = await runCli({ mode: 'answer', env: { PATH: '', KOOKR_CLAUDE_BIN: join(bin, 'claude') } });
    expect(r.code).toBe(EXIT_OK);
  });

  test('usage errors and oversized prompts exit 2 without touching claude', async () => {
    const missing = await runCli({ mode: 'answer', args: [] });
    expect(missing.code).toBe(EXIT_USAGE);
    expect(missing.stderr).toMatch(/--prompt-file is required/);

    const huge = join(dir, 'huge.md');
    writeFileSync(huge, 'x'.repeat(MAX_PROMPT_BYTES + 1));
    const over = await runCli({ mode: 'answer', args: ['--prompt-file', huge] });
    expect(over.code).toBe(EXIT_USAGE);
    expect(over.stderr).toMatch(/reference the diff file by path/);
    expect(calls()).toHaveLength(0);
  });

  test('runs when invoked through a symlinked plugin directory', async () => {
    const real = join(dir, 'real');
    mkdirSync(real);
    copyFileSync(SCRIPT, join(real, 'claude-review-lane.mjs'));
    symlinkSync(real, join(dir, 'link'));
    const r = await runCli({ mode: 'answer', script: join(dir, 'link', 'claude-review-lane.mjs') });
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toMatch(/VERDICT: PASS/);
  });
});

describe('claude-review-lane helpers', () => {
  test('readSettings defaults match SKILL.md and fall back on invalid timeouts', () => {
    expect(readSettings({})).toEqual({
      bin: 'claude',
      model: null,
      preflightTimeoutS: 60,
      reviewTimeoutS: 540,
    });
    expect(readSettings({ KOOKR_CLAUDE_REVIEW_PREFLIGHT_TIMEOUT: '0', KOOKR_CLAUDE_REVIEW_TIMEOUT: 'nope' }))
      .toMatchObject({ preflightTimeoutS: 60, reviewTimeoutS: 540 });
  });

  test('claudeArgs enforces --restricted and read-only file tools without Bash/Edit/Write', () => {
    const args = claudeArgs(readSettings({ KOOKR_CLAUDE_REVIEW_MODEL: 'opus' }), { effort: 'high', addDirs: ['/tmp', '/tmp'] });
    expect(args.at(-1)).toBe('-p');
    expect(args).toContain('--safe-mode');
    expect(args).toContain('--restricted');
    expect(args).toContain('--permission-mode');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    const tools = args[args.indexOf('--tools') + 1];
    expect(tools).toBe('Read,Grep,Glob');
    expect(tools).not.toMatch(/\b(Bash|Edit|Write|NotebookEdit|WebFetch|WebSearch|Agent)\b/);
    const allowed = args[args.indexOf('--allowedTools') + 1];
    expect(allowed).toBe('Read,Grep,Glob');
    expect(allowed).not.toContain('Bash');
    expect(allowed).not.toContain('--output');
    // Deduplicates --add-dir entries.
    expect(args.filter((a) => a === '--add-dir')).toHaveLength(1);
    expect(args[args.indexOf('--add-dir') + 1]).toBe('/tmp');
  });

  test('parseArgs accepts repeatable --add-dir and rejects missing value or unknown flags', () => {
    expect(parseArgs(['--prompt-file', 'a', '--add-dir', '/tmp', '--add-dir', '/var/tmp'])).toEqual({
      promptFile: 'a',
      repoDir: null,
      addDirs: ['/tmp', '/var/tmp'],
    });
    expect(() => parseArgs(['--prompt-file', 'a', '--add-dir'])).toThrow(/--add-dir requires a directory/);
    expect(() => parseArgs(['--prompt-file', 'a', '--bogus'])).toThrow(/unknown argument: --bogus/);
  });

  test('sanitizeReviewerEnv removes Kookr task-identity and nested-Claude vars while keeping PATH', () => {
    const clean = sanitizeReviewerEnv({
      PATH: '/usr/bin',
      HOME: '/home/user',
      KOOKR_TASK_ID: 't1',
      KOOKR_PARENT_TASK_ID: 'p1',
      KOOKR_AGENT_ID: 'a1',
      KOOKR_AGENT_TYPE: 'agy-cli',
      CLAUDECODE: '1',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
    });
    expect(clean).toEqual({ PATH: '/usr/bin', HOME: '/home/user' });
  });

  test('runLane surfaces spawn errors as EXIT_CLAUDE_UNUSABLE', () => {
    const r = runLane({ prompt: 'hi', env: { PATH: '' } });
    expect(r.code).toBe(EXIT_CLAUDE_UNUSABLE);
    expect(r.reason).toMatch(/claude binary not found/);
  });
});
