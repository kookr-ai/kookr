#!/usr/bin/env node
// Antigravity (`agy`) reviewer lane for the independent-merge-review skill.
//
// Runs one read-only headless Antigravity review with all known CLI hazards
// handled up front:
//   1. stdin is closed (`</dev/null`) so headless execution never waits on EOF.
//   2. `--mode plan --sandbox --dangerously-skip-permissions` keeps the reviewer
//      read-only while allowing it to read the diff file and repository source
//      without failing on auto-denied tool permissions (do NOT combine with
//      `--disable-slash-commands`, which disables `--mode plan` in `agy`).
//   3. `-p <prompt>` is always placed LAST so flags are parsed before the
//      prompt text and dash-leading prompts (e.g. YAML front matter) are passed
//      verbatim.
//   4. A short low-effort preflight call verifies binary, auth, and model
//      before the full high-effort review runs.
//   5. The implementer's Kookr task-identity env vars (KOOKR_TASK_ID,
//      KOOKR_PARENT_TASK_ID, KOOKR_AGENT_ID, KOOKR_AGENT_TYPE) are stripped so
//      the reviewer runs in a clean, independent context.
//
// Usage:
//   node agy-review-lane.mjs --prompt-file <file> [--repo-dir <dir>]
//     [--artifact-out <file>] [--head-sha <sha>]
//   node agy-review-lane.mjs --verify-artifact <file>
//     [--expected-head <sha>] [--expected-output-file <file>]
//
// Provenance (#4473): when `--artifact-out <file>` is given, a successful run
// atomically writes an HMAC-SHA256-signed JSON artifact (mode 0600) binding
// `lane: "agy"`, `producer: "agy-review-lane"`, the prompt SHA-256, output
// SHA-256, and resolved HEAD SHA, using the local secret file
// `~/.kookr/review-lane-secret` (mode 0600, auto-created on first sign,
// mirroring `scripts/lib/review-marker-auth.sh`). Stdout remains verbatim
// reviewer output. `--verify-artifact` checks the signature and optional
// head/output bindings.
//
// Exit codes (stable; mirrors codex-review-lane.mjs):
//   0  review ran (stdout has final message), or --verify-artifact passed
//   1  --verify-artifact failed verification
//   2  usage error (bad arguments, unreadable or oversized prompt file)
//   3  Antigravity lane unusable (no agy binary, preflight rejected or timed
//      out, review run failed or timed out)
//
// Settings (environment):
//   KOOKR_AGY_BIN                        agy binary path or command name, default `agy`
//   KOOKR_AGY_REVIEW_MODEL               model passed as `--model`; unset = agy's own default
//   KOOKR_AGY_REVIEW_PREFLIGHT_TIMEOUT   seconds for the preflight call, default 60
//   KOOKR_AGY_REVIEW_TIMEOUT             seconds for the review call, default 540
//                                        (with the preflight, inside the skill's 10-minute budget)
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const EXIT_OK = 0;
export const EXIT_VERIFY_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_AGY_UNUSABLE = 3;

export const ARTIFACT_SCHEMA = 'kookr-review-lane-artifact.v1';
export const ARTIFACT_PRODUCER = 'agy-review-lane';
export const ARTIFACT_LANE = 'agy';

// The prompt travels as one argv entry; Linux caps a single argument at 128 KiB.
// Reference the diff by path in the prompt instead of inlining a large one.
export const MAX_PROMPT_BYTES = 100 * 1024;

const PREFLIGHT_PROMPT = 'Reply with exactly the word OK and nothing else.';

const STRIPPED_TASK_ENV_KEYS = [
  'KOOKR_TASK_ID',
  'KOOKR_PARENT_TASK_ID',
  'KOOKR_AGENT_ID',
  'KOOKR_AGENT_TYPE',
];

export function parseArgs(argv) {
  const out = {
    promptFile: null,
    repoDir: null,
    artifactOut: null,
    headSha: null,
    verifyArtifact: null,
    expectedHead: null,
    expectedOutputFile: null,
  };
  const eat = (flag, i) => {
    const val = argv[i + 1];
    if (val === undefined || val === '') throw new Error(`${flag} requires a value`);
    return val;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--prompt-file') { out.promptFile = eat(a, i); i++; }
    else if (a === '--repo-dir') { out.repoDir = eat(a, i); i++; }
    else if (a === '--artifact-out') { out.artifactOut = eat(a, i); i++; }
    else if (a === '--head-sha') { out.headSha = eat(a, i); i++; }
    else if (a === '--verify-artifact') { out.verifyArtifact = eat(a, i); i++; }
    else if (a === '--expected-head') { out.expectedHead = eat(a, i); i++; }
    else if (a === '--expected-output-file') { out.expectedOutputFile = eat(a, i); i++; }
    else throw new Error(`unknown argument: ${a}`);
  }
  if (out.verifyArtifact) {
    if (out.promptFile) throw new Error('--verify-artifact cannot be combined with --prompt-file');
    if (out.artifactOut) throw new Error('--verify-artifact cannot be combined with --artifact-out');
    return out;
  }
  if (!out.promptFile) throw new Error('--prompt-file is required');
  return out;
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function defaultLaneSecretPath(env = process.env) {
  return join(env.HOME || homedir(), '.kookr', 'review-lane-secret');
}

/**
 * Load the local lane signing secret, creating a 0600 32-byte hex file
 * atomically on first use (mirrors scripts/lib/review-marker-auth.sh).
 */
export function loadOrCreateLaneSecret(secretPath = defaultLaneSecretPath()) {
  mkdirSync(dirname(secretPath), { recursive: true });
  try {
    const secret = readFileSync(secretPath, 'utf8').trim();
    if (secret) return secret;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const generated = randomBytes(32).toString('hex');
  try {
    const fd = openSync(secretPath, 'wx', 0o600);
    try {
      writeSync(fd, `${generated}\n`, 'utf8');
    } finally {
      closeSync(fd);
    }
    return generated;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      const existing = readFileSync(secretPath, 'utf8').trim();
      if (existing) return existing;
    }
    throw err;
  }
}

function canonicalArtifactPayload(artifact) {
  return JSON.stringify([
    artifact.schema ?? '',
    artifact.lane ?? '',
    artifact.producer ?? '',
    artifact.producedAt ?? '',
    artifact.model ?? '',
    artifact.headSha ?? '',
    artifact.promptSha256 ?? '',
    artifact.outputSha256 ?? '',
  ]);
}

function hmacHex(payload, secret) {
  return createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
}

function resolveGitHead(repoDir) {
  if (!repoDir) return null;
  const r = spawnSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
    stdio: ['ignore', 'pipe', 'ignore'],
    encoding: 'utf8',
    timeout: 5000,
  });
  const sha = (r.stdout ?? '').trim().toLowerCase();
  return r.status === 0 && /^[0-9a-f]{7,64}$/.test(sha) ? sha : null;
}

/** Build and HMAC-sign a provenance artifact for one successful `agy` review run. */
export function createSignedLaneArtifact({
  prompt,
  stdout,
  model = null,
  headSha = null,
  producedAt = new Date().toISOString(),
  secretPath = defaultLaneSecretPath(),
}) {
  const secret = loadOrCreateLaneSecret(secretPath);
  const artifact = {
    schema: ARTIFACT_SCHEMA,
    lane: ARTIFACT_LANE,
    producer: ARTIFACT_PRODUCER,
    producedAt,
    model: model ?? null,
    headSha: headSha ? headSha.trim().toLowerCase() : null,
    promptSha256: sha256Hex(prompt),
    outputSha256: sha256Hex(stdout),
  };
  return {
    ...artifact,
    hmac: hmacHex(canonicalArtifactPayload(artifact), secret),
  };
}

/** Write a signed artifact atomically with mode 0600. */
export function writeSignedLaneArtifact(filePath, artifact) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmpPath, filePath);
}

/**
 * Verify a signed lane artifact against the local secret and optional bindings.
 * Returns `{ ok: true }` or `{ ok: false, reason }`.
 */
export function verifyLaneArtifact(
  artifact,
  {
    secretPath = defaultLaneSecretPath(),
    expectedLane = ARTIFACT_LANE,
    expectedHead = null,
    expectedOutput = null,
  } = {},
) {
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) {
    return { ok: false, reason: 'artifact must be a JSON object' };
  }
  if (artifact.schema !== ARTIFACT_SCHEMA) {
    return { ok: false, reason: `unexpected schema: ${String(artifact.schema)}` };
  }
  if (artifact.producer !== ARTIFACT_PRODUCER) {
    return { ok: false, reason: `unexpected producer: ${String(artifact.producer)}` };
  }
  if (expectedLane && artifact.lane !== expectedLane) {
    return { ok: false, reason: `expected lane '${expectedLane}', got '${String(artifact.lane)}'` };
  }
  if (typeof artifact.hmac !== 'string' || !/^[0-9a-f]{64}$/.test(artifact.hmac)) {
    return { ok: false, reason: 'missing or malformed hmac' };
  }
  let secret;
  try {
    secret = readFileSync(secretPath, 'utf8').trim();
  } catch {
    return { ok: false, reason: `signing secret not readable at ${secretPath}` };
  }
  if (!secret) return { ok: false, reason: `signing secret is empty at ${secretPath}` };
  const expectedHmac = hmacHex(canonicalArtifactPayload(artifact), secret);
  const actualBuf = Buffer.from(artifact.hmac, 'hex');
  const expectedBuf = Buffer.from(expectedHmac, 'hex');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: 'hmac verification failed (artifact was modified or signed with another key)' };
  }
  if (expectedHead) {
    const want = expectedHead.trim().toLowerCase();
    const have = typeof artifact.headSha === 'string' ? artifact.headSha.trim().toLowerCase() : '';
    if (!have || have !== want) {
      return { ok: false, reason: `headSha mismatch: expected '${want}', got '${have || 'none'}'` };
    }
  }
  if (expectedOutput !== null && expectedOutput !== undefined) {
    const wantHash = sha256Hex(expectedOutput);
    if (artifact.outputSha256 !== wantHash) {
      return { ok: false, reason: 'outputSha256 mismatch: reviewer output does not match artifact' };
    }
  }
  return { ok: true };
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
    bin: env.KOOKR_AGY_BIN?.trim() || 'agy',
    model: env.KOOKR_AGY_REVIEW_MODEL?.trim() || null,
    preflightTimeoutS: seconds(env.KOOKR_AGY_REVIEW_PREFLIGHT_TIMEOUT, 60),
    reviewTimeoutS: seconds(env.KOOKR_AGY_REVIEW_TIMEOUT, 540),
  };
}

// The review runs at high reasoning effort whatever the host config says (the
// skill's strength floor); the preflight only has to answer OK, so it runs low.
export function agyArgs(settings, prompt, { effort = 'high', timeoutS = settings.reviewTimeoutS } = {}) {
  const args = [
    '--mode', 'plan',
    '--sandbox',
    '--dangerously-skip-permissions',
    '--effort', effort,
    '--print-timeout', `${timeoutS}s`,
  ];
  if (settings.model) args.push('--model', settings.model);
  // `-p` MUST come last: agy takes the following argument as the prompt body.
  args.push('-p', prompt);
  return args;
}

/** Clone `env` without the implementer's Kookr task-identity variables. */
export function sanitizeReviewerEnv(env = process.env) {
  const out = { ...env };
  for (const key of STRIPPED_TASK_ENV_KEYS) delete out[key];
  return out;
}

/** Run agy with stdin closed and a hard timeout. */
function runAgy(agy, args, timeoutS, repoDir, env) {
  const r = spawnSync(agy, args, {
    cwd: repoDir || undefined,
    stdio: ['ignore', 'pipe', 'pipe'], // 'ignore' = </dev/null: never wait on stdin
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
 * Returns { code, stdout, reason }. `reason` explains an EXIT_AGY_UNUSABLE so
 * the caller can surface why the Antigravity lane failed.
 */
export function runLane({ prompt, repoDir = null, env = process.env }) {
  const settings = readSettings(env);
  const unusable = (reason) => ({ code: EXIT_AGY_UNUSABLE, stdout: '', reason });

  const agy = which(settings.bin, env.PATH ?? '');
  if (!agy) return unusable(`${settings.bin} binary not found or not executable`);

  const childEnv = sanitizeReviewerEnv(env);
  const model = settings.model ?? '(agy default)';
  const pre = runAgy(
    agy,
    agyArgs(settings, PREFLIGHT_PROMPT, { effort: 'low', timeoutS: settings.preflightTimeoutS }),
    settings.preflightTimeoutS,
    repoDir,
    childEnv,
  );
  if (pre.timedOut) return unusable(`preflight timed out after ${settings.preflightTimeoutS}s (model ${model})`);
  if (pre.error) return unusable(`preflight could not start agy: ${pre.error.message}`);
  // A line that is exactly OK: the prompt text itself contains the word, so an echo must not pass.
  if (pre.status !== 0 || !/^\s*OK\s*$/m.test(pre.stdout)) {
    return unusable(`preflight failed (model ${model}, exit ${pre.status}): ${tail(pre.stderr + pre.stdout)}`);
  }

  const rev = runAgy(
    agy,
    agyArgs(settings, prompt, { effort: 'high', timeoutS: settings.reviewTimeoutS }),
    settings.reviewTimeoutS,
    repoDir,
    childEnv,
  );
  if (rev.timedOut) return unusable(`review timed out after ${settings.reviewTimeoutS}s`);
  if (rev.error) return unusable(`review could not start agy: ${rev.error.message}`);
  if (rev.status !== 0 || !rev.stdout.trim()) {
    return unusable(`review failed (exit ${rev.status}): ${tail(rev.stderr + rev.stdout)}`);
  }
  return { code: EXIT_OK, stdout: rev.stdout, reason: null };
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    process.stderr.write(`agy-review-lane: ${e.message}\n`);
    process.exit(EXIT_USAGE);
  }
  if (args.verifyArtifact) {
    let artifact;
    let expectedOutput = null;
    try {
      artifact = JSON.parse(readFileSync(args.verifyArtifact, 'utf8'));
      if (args.expectedOutputFile) expectedOutput = readFileSync(args.expectedOutputFile, 'utf8');
    } catch (e) {
      process.stderr.write(`agy-review-lane: could not read verification input: ${e.message}\n`);
      process.exit(EXIT_VERIFY_FAILED);
    }
    const res = verifyLaneArtifact(artifact, {
      secretPath: defaultLaneSecretPath(process.env),
      expectedHead: args.expectedHead,
      expectedOutput,
    });
    if (!res.ok) {
      process.stderr.write(`agy-review-lane: artifact verification failed: ${res.reason}\n`);
      process.exit(EXIT_VERIFY_FAILED);
    }
    process.stderr.write(`agy-review-lane: artifact verified (lane=${artifact.lane}, head=${artifact.headSha ?? 'none'})\n`);
    process.exit(EXIT_OK);
  }
  let prompt;
  try {
    prompt = readFileSync(args.promptFile, 'utf8');
    const bytes = Buffer.byteLength(prompt);
    if (bytes > MAX_PROMPT_BYTES) {
      throw new Error(`prompt is ${bytes} bytes (max ${MAX_PROMPT_BYTES}); reference the diff file by path instead of inlining it`);
    }
  } catch (e) {
    process.stderr.write(`agy-review-lane: ${e.message}\n`);
    process.exit(EXIT_USAGE);
  }
  const r = runLane({ prompt, repoDir: args.repoDir });
  if (r.code === EXIT_OK) {
    // Emit the finished review text first so a signing or disk error never
    // discards a completed review or exits outside the 0/2/3 run contract.
    process.stdout.write(r.stdout);
    if (args.artifactOut) {
      try {
        const settings = readSettings(process.env);
        const headSha = args.headSha ?? resolveGitHead(args.repoDir);
        const artifact = createSignedLaneArtifact({
          prompt,
          stdout: r.stdout,
          model: settings.model,
          headSha,
          secretPath: defaultLaneSecretPath(process.env),
        });
        writeSignedLaneArtifact(args.artifactOut, artifact);
        process.stderr.write(
          `agy-review-lane: wrote signed artifact ${args.artifactOut} (head=${artifact.headSha ?? 'none'}, outputSha256=${artifact.outputSha256.slice(0, 12)})\n`,
        );
      } catch (e) {
        process.stderr.write(`agy-review-lane: warning: failed to write signed artifact ${args.artifactOut}: ${e.message}\n`);
      }
    }
  } else {
    process.stderr.write(`agy-review-lane: Antigravity lane unusable: ${r.reason}\n`);
  }
  process.exit(r.code);
}

// Compare real paths: import.meta.url resolves symlinks but argv[1] does not, so a
// symlinked plugin dir would otherwise skip main() and exit 0 with no output.
function invokedDirectly() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}
if (invokedDirectly()) main();
