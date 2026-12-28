import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  ARTIFACT_LANE,
  ARTIFACT_PRODUCER,
  ARTIFACT_SCHEMA,
  EXIT_AGY_UNUSABLE,
  EXIT_OK,
  EXIT_USAGE,
  EXIT_VERIFY_FAILED,
  MAX_PROMPT_BYTES,
  agyArgs,
  createSignedLaneArtifact,
  parseArgs,
  readSettings,
  runLane,
  sanitizeReviewerEnv,
  verifyLaneArtifact,
} from './agy-review-lane.mjs';

const SCRIPT = fileURLToPath(new URL('./agy-review-lane.mjs', import.meta.url));

// A fake `agy` on PATH. FAKE_AGY_MODE picks its behaviour; every call appends
// its argv, cwd, and task-env presence to FAKE_AGY_LOG so tests can inspect
// exactly what the lane passed.
const FAKE_AGY = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({
  args,
  cwd: process.cwd(),
  taskId: process.env.KOOKR_TASK_ID ?? null,
  agentType: process.env.KOOKR_AGENT_TYPE ?? null,
}) + '\\n');
const pIdx = args.indexOf('-p');
if (pIdx < 0 || pIdx !== args.length - 2) {
  process.stderr.write('error: -p <prompt> must be last\\n');
  process.exit(2);
}
const prompt = args[args.length - 1];
const preflight = prompt.startsWith('Reply with exactly the word OK');
const mode = process.env.FAKE_AGY_MODE;
if (mode === 'reject') {
  process.stderr.write('ERROR: model_not_found\\n');
  process.exit(1);
}
if (mode === 'reject-exit0') {
  process.stderr.write('stream error: model_not_found\\n');
  process.exit(0);
}
if (mode === 'hang' || (mode === 'review-hangs' && !preflight)) setInterval(() => {}, 1000);
else if (mode === 'review-empty' && !preflight) process.exit(0);
else if (mode === 'echo-prompt' && preflight) process.stdout.write(prompt + '\\n');
else if (mode === 'review-fails' && !preflight) { process.stderr.write('quota exceeded\\n'); process.exit(1); }
else {
  const answer = () => process.stdout.write(preflight ? 'OK\\n' : 'VERDICT: PASS\\nno confirmed findings\\n');
  if (mode === 'stdin') { process.stdin.resume(); process.stdin.on('end', answer); }
  else answer();
}
`;

let dir, bin, log, promptFile;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agy-lane-'));
  bin = join(dir, 'bin');
  log = join(dir, 'calls.log');
  promptFile = join(dir, 'prompt.md');
  writeFileSync(promptFile, 'Review the diff and return VERDICT: PASS or BLOCK.');
  mkdirSync(bin);
  writeFileSync(join(bin, 'agy'), FAKE_AGY);
  chmodSync(join(bin, 'agy'), 0o755);
  writeFileSync(log, '');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Run the lane CLI with stdin left OPEN (a pipe never written or closed). */
function runCli({ mode, env = {}, args = ['--prompt-file', promptFile], script = SCRIPT }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [script, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: bin, FAKE_AGY_MODE: mode, FAKE_AGY_LOG: log, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr, ms: Date.now() - started }));
  });
}

const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

describe('agy-review-lane CLI', () => {
  test('the exit codes match SKILL.md and codex-review-lane', () => {
    expect(EXIT_OK).toBe(0);
    expect(EXIT_USAGE).toBe(2);
    expect(EXIT_AGY_UNUSABLE).toBe(3);
  });

  test('a model the API rejects exits with code 3 before any review call', async () => {
    const r = await runCli({ mode: 'reject', env: { KOOKR_AGY_REVIEW_MODEL: 'bad-model' } });
    expect(r.code).toBe(EXIT_AGY_UNUSABLE);
    expect(r.stderr).toMatch(/preflight failed \(model bad-model/);
    expect(r.stderr).toMatch(/model_not_found/);
    expect(r.stdout).toBe('');
    expect(calls()).toHaveLength(1);
  });

  test('a rejected model is caught even when agy exits 0 without answering OK', async () => {
    const r = await runCli({ mode: 'reject-exit0' });
    expect(r.code).toBe(EXIT_AGY_UNUSABLE);
    expect(r.stderr).toMatch(/preflight failed .*model_not_found/s);
    expect(calls()).toHaveLength(1);
  });

  test('a preflight that only echoes the prompt (which contains OK) does not pass', async () => {
    const r = await runCli({ mode: 'echo-prompt' });
    expect(r.code).toBe(EXIT_AGY_UNUSABLE);
    expect(r.stderr).toMatch(/preflight failed/);
  });

  test('a hung preflight is killed at the preflight timeout', async () => {
    const r = await runCli({ mode: 'hang', env: { KOOKR_AGY_REVIEW_PREFLIGHT_TIMEOUT: '1' } });
    expect(r.code).toBe(EXIT_AGY_UNUSABLE);
    expect(r.stderr).toMatch(/preflight timed out after 1s/);
    expect(r.ms).toBeLessThan(10_000);
  });

  test('a review that hangs after a good preflight is killed at the review timeout', async () => {
    const r = await runCli({ mode: 'review-hangs', env: { KOOKR_AGY_REVIEW_PREFLIGHT_TIMEOUT: '10', KOOKR_AGY_REVIEW_TIMEOUT: '1' } });
    expect(r.code).toBe(EXIT_AGY_UNUSABLE);
    expect(r.stderr).toMatch(/review timed out after 1s/);
  });

  test('a review that exits 0 with no output is unusable', async () => {
    const r = await runCli({ mode: 'review-empty' });
    expect(r.code).toBe(EXIT_AGY_UNUSABLE);
    expect(r.stderr).toMatch(/review failed \(exit 0\)/);
  });

  test('a working run returns reviewer output, runs in repoDir, enforces plan+sandbox+high effort, and strips task env', async () => {
    const repoDir = join(dir, 'repo');
    mkdirSync(repoDir);
    const r = await runCli({
      mode: 'answer',
      env: {
        KOOKR_AGY_REVIEW_MODEL: 'gemini-4-neon-high',
        KOOKR_TASK_ID: 'impl-task-1',
        KOOKR_AGENT_TYPE: 'claude-code',
      },
      args: ['--prompt-file', promptFile, '--repo-dir', repoDir],
    });
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toBe('VERDICT: PASS\nno confirmed findings\n');
    const [pre, review] = calls();
    expect(pre.cwd).toBe(realpathSync(repoDir));
    expect(review.cwd).toBe(realpathSync(repoDir));
    expect(pre.taskId).toBeNull();
    expect(pre.agentType).toBeNull();
    expect(review.taskId).toBeNull();
    expect(review.agentType).toBeNull();
    expect(pre.args).toEqual([
      '--mode', 'plan',
      '--sandbox',
      '--dangerously-skip-permissions',
      '--effort', 'low',
      '--print-timeout', '60s',
      '--model', 'gemini-4-neon-high',
      '-p', expect.stringMatching(/^Reply with exactly the word OK/),
    ]);
    expect(review.args).toEqual([
      '--mode', 'plan',
      '--sandbox',
      '--dangerously-skip-permissions',
      '--effort', 'high',
      '--print-timeout', '540s',
      '--model', 'gemini-4-neon-high',
      '-p', 'Review the diff and return VERDICT: PASS or BLOCK.',
    ]);
    // Never pass --disable-slash-commands alongside --mode plan (agy ignores plan mode then).
    expect(review.args).not.toContain('--disable-slash-commands');
  });

  test('a prompt starting with front matter dashes works with -p last', async () => {
    writeFileSync(promptFile, '---\nrole: reviewer\n---\nReview the diff.');
    const r = await runCli({ mode: 'answer' });
    expect(r.code).toBe(EXIT_OK);
    expect(calls()[1].args.slice(-2)).toEqual(['-p', '---\nrole: reviewer\n---\nReview the diff.']);
  });

  test('an oversized prompt is a usage error before any agy call', async () => {
    writeFileSync(promptFile, 'x'.repeat(MAX_PROMPT_BYTES + 1));
    const r = await runCli({ mode: 'answer' });
    expect(r.code).toBe(EXIT_USAGE);
    expect(r.stderr).toMatch(/reference the diff file by path/);
    expect(calls()).toHaveLength(0);
  });

  test('never waits on stdin: an agy that reads stdin to EOF still answers while caller keeps stdin open', async () => {
    const r = await runCli({ mode: 'stdin', env: { KOOKR_AGY_REVIEW_PREFLIGHT_TIMEOUT: '10', KOOKR_AGY_REVIEW_TIMEOUT: '10' } });
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toContain('VERDICT: PASS');
  }, 30_000);

  test('a review run that fails after a good preflight is reported as unusable', async () => {
    const r = await runCli({ mode: 'review-fails' });
    expect(r.code).toBe(EXIT_AGY_UNUSABLE);
    expect(r.stderr).toMatch(/review failed \(exit 1\): quota exceeded/);
  });

  test('no agy binary on PATH is unusable', async () => {
    rmSync(join(bin, 'agy'));
    const r = await runCli({ mode: 'answer' });
    expect(r.code).toBe(EXIT_AGY_UNUSABLE);
    expect(r.stderr).toMatch(/agy binary not found/);
  });

  test('KOOKR_AGY_BIN accepts an explicit absolute binary path', async () => {
    const customBin = join(dir, 'custom-agy');
    writeFileSync(customBin, FAKE_AGY);
    chmodSync(customBin, 0o755);
    rmSync(join(bin, 'agy'));
    const r = await runCli({ mode: 'answer', env: { KOOKR_AGY_BIN: customBin } });
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toContain('VERDICT: PASS');
  });

  test('runs when reached through a symlinked directory', async () => {
    const real = join(dir, 'real');
    mkdirSync(real);
    copyFileSync(SCRIPT, join(real, 'agy-review-lane.mjs'));
    symlinkSync(real, join(dir, 'link'));
    const r = await runCli({ mode: 'answer', script: join(dir, 'link', 'agy-review-lane.mjs') });
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toContain('VERDICT: PASS');
  });

  test('a missing prompt file is a usage error, not an unusable-lane signal', async () => {
    const r = await runCli({ mode: 'answer', args: ['--prompt-file', join(dir, 'nope.md')] });
    expect(r.code).toBe(EXIT_USAGE);
    expect(calls()).toHaveLength(0);
  });

  test('writes a 0600 HMAC-signed provenance artifact with --artifact-out while keeping stdout verbatim', async () => {
    const fakeHome = join(dir, 'home');
    const artifactPath = join(dir, 'artifacts', 'agy.json');
    const outputFile = join(dir, 'out.md');
    const headSha = '0123456789abcdef0123456789abcdef01234567';
    const r = await runCli({
      mode: 'answer',
      env: { HOME: fakeHome, KOOKR_AGY_REVIEW_MODEL: 'gemini-4-neon-high' },
      args: ['--prompt-file', promptFile, '--artifact-out', artifactPath, '--head-sha', headSha],
    });
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toBe('VERDICT: PASS\nno confirmed findings\n');
    expect(r.stderr).toMatch(/wrote signed artifact/);
    const artifact = JSON.parse(readFileSync(artifactPath, 'utf8'));
    expect(artifact).toMatchObject({
      schema: ARTIFACT_SCHEMA,
      lane: ARTIFACT_LANE,
      producer: ARTIFACT_PRODUCER,
      model: 'gemini-4-neon-high',
      headSha,
    });
    expect(artifact.hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(artifactPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(fakeHome, '.kookr', 'review-lane-secret')).mode & 0o777).toBe(0o600);

    writeFileSync(outputFile, r.stdout);
    const verifyOk = await runCli({
      mode: 'answer',
      env: { HOME: fakeHome },
      args: ['--verify-artifact', artifactPath, '--expected-head', headSha, '--expected-output-file', outputFile],
    });
    expect(verifyOk.code).toBe(EXIT_OK);
    expect(verifyOk.stderr).toMatch(/artifact verified/);

    // Tampered lane fails verification.
    const tamperedPath = join(dir, 'artifacts', 'tampered.json');
    writeFileSync(tamperedPath, JSON.stringify({ ...artifact, lane: 'claude' }));
    const verifyTampered = await runCli({
      mode: 'answer',
      env: { HOME: fakeHome },
      args: ['--verify-artifact', tamperedPath],
    });
    expect(verifyTampered.code).toBe(EXIT_VERIFY_FAILED);
    expect(verifyTampered.stderr).toMatch(/expected lane 'agy'/);

    // Wrong expected head fails verification.
    const verifyHead = await runCli({
      mode: 'answer',
      env: { HOME: fakeHome },
      args: ['--verify-artifact', artifactPath, '--expected-head', 'deadbeefdeadbeef'],
    });
    expect(verifyHead.code).toBe(EXIT_VERIFY_FAILED);
    expect(verifyHead.stderr).toMatch(/headSha mismatch/);

    // Modified reviewer output fails verification.
    writeFileSync(outputFile, 'VERDICT: PASS\nmodified\n');
    const verifyOut = await runCli({
      mode: 'answer',
      env: { HOME: fakeHome },
      args: ['--verify-artifact', artifactPath, '--expected-output-file', outputFile],
    });
    expect(verifyOut.code).toBe(EXIT_VERIFY_FAILED);
    expect(verifyOut.stderr).toMatch(/outputSha256 mismatch/);
  });

  test('still prints reviewer output and exits 0 when artifact signing or write fails', async () => {
    const blockedParent = join(dir, 'not-a-dir');
    writeFileSync(blockedParent, 'file');
    const r = await runCli({
      mode: 'answer',
      env: { HOME: join(dir, 'home-empty-secret') },
      args: ['--prompt-file', promptFile, '--artifact-out', join(blockedParent, 'agy.json')],
    });
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toBe('VERDICT: PASS\nno confirmed findings\n');
    expect(r.stderr).toMatch(/warning: failed to write signed artifact/);
  });

  test('verifyLaneArtifact rejects tampered fields, wrong secret, and malformed objects', () => {
    const secretPath = join(dir, 'secret');
    const artifact = createSignedLaneArtifact({
      prompt: 'prompt text',
      stdout: 'VERDICT: PASS\n',
      model: 'gemini-4-neon-high',
      headSha: 'abc1234',
      secretPath,
    });
    expect(verifyLaneArtifact(artifact, { secretPath, expectedHead: 'abc1234', expectedOutput: 'VERDICT: PASS\n' })).toEqual({ ok: true });
    expect(verifyLaneArtifact({ ...artifact, headSha: 'def5678' }, { secretPath }).ok).toBe(false);
    expect(verifyLaneArtifact({ ...artifact, model: 'other' }, { secretPath }).ok).toBe(false);
    expect(verifyLaneArtifact(artifact, { secretPath: join(dir, 'missing-secret') }).ok).toBe(false);
    expect(verifyLaneArtifact(null, { secretPath }).ok).toBe(false);
  });
});

describe('agy-review-lane helpers', () => {
  test('parseArgs requires --prompt-file and rejects unknown flags', () => {
    expect(() => parseArgs([])).toThrow(/--prompt-file is required/);
    expect(() => parseArgs(['--prompt-file', 'p', '--model', 'x'])).toThrow(/unknown argument: --model/);
    expect(() => parseArgs(['--prompt-file'])).toThrow(/--prompt-file requires a value/);
    expect(() => parseArgs(['--verify-artifact', 'a.json', '--prompt-file', 'p.md'])).toThrow(/cannot be combined/);
  });

  test('readSettings defaults and an unset model leaves --model off', () => {
    const s = readSettings({ KOOKR_AGY_REVIEW_PREFLIGHT_TIMEOUT: 'junk' });
    expect(s).toEqual({ bin: 'agy', model: null, preflightTimeoutS: 60, reviewTimeoutS: 540 });
    expect(agyArgs(s, 'p')).toEqual([
      '--mode', 'plan',
      '--sandbox',
      '--dangerously-skip-permissions',
      '--effort', 'high',
      '--print-timeout', '540s',
      '-p', 'p',
    ]);
  });

  test('sanitizeReviewerEnv strips Kookr task identity vars while preserving other env', () => {
    const cleaned = sanitizeReviewerEnv({
      PATH: '/usr/bin',
      KOOKR_TASK_ID: 't1',
      KOOKR_PARENT_TASK_ID: 'p1',
      KOOKR_AGENT_ID: 'kookr-1234',
      KOOKR_AGENT_TYPE: 'claude-code',
      KOOKR_AGY_REVIEW_MODEL: 'gemini-4-neon-high',
    });
    expect(cleaned).toEqual({
      PATH: '/usr/bin',
      KOOKR_AGY_REVIEW_MODEL: 'gemini-4-neon-high',
    });
  });

  test('runLane returns unusable when KOOKR_AGY_BIN points to a missing path', () => {
    const r = runLane({ prompt: 'p', env: { PATH: bin, KOOKR_AGY_BIN: join(dir, 'missing-agy') } });
    expect(r.code).toBe(EXIT_AGY_UNUSABLE);
    expect(r.reason).toMatch(/not found or not executable/);
  });
});
