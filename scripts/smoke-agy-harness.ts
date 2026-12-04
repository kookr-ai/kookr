#!/usr/bin/env node
/**
 * End-to-end live smoke test for the Antigravity CLI (`agy`) Kookr harness.
 *
 * Boots a real Kookr server on an ephemeral loopback port backed by
 * LocalDtachBackend, launches a real `agy` session via `POST /api/tasks`, and
 * verifies:
 *   1. Startup preflight registers `agy-cli` with status `ok`.
 *   2. Workspace trust auto-dismisses and bracketed-paste initial prompt submits.
 *   3. Monitoring hooks (`SessionStart`, `PreInvocation`, `PreToolUse`,
 *      `PostToolUse`, `Stop`) flow into Kookr's HTTP/JSONL pipeline.
 *   4. Bridged `kookr-toolkit` PreToolUse safety hook (`git-add-all-guard.sh`)
 *      denies `git add -A` inside `agy` while allowing normal `run_command`.
 *   5. `kookr-toolkit` skills, translated review subagents, and workspace
 *      `.claude/skills/` are all discovered by `agy`.
 *   6. Token usage and `lastMessage` populate from Antigravity's transcript.
 *   7. Follow-up resume (`--resume <conversationId>`) attaches cleanly.
 *
 * Usage:
 *   node --import tsx scripts/smoke-agy-harness.ts
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WebSocket } from 'ws';
import { createKookrServer } from '../src/server/index.js';
import { LocalDtachBackend } from '../src/adapters/local-dtach-backend.js';

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
    srv.on('error', reject);
  });
}

function resolveDtachBinary(): string {
  const vendored = resolve(process.cwd(), 'vendor', 'dtach', 'dtach');
  if (existsSync(vendored)) return vendored;
  return 'dtach';
}

async function waitFor<T>(
  label: string,
  fn: () => Promise<T | null | false | undefined>,
  timeoutMs: number,
  pollMs: number = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
}

async function main(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'kookr-agy-smoke-'));
  const workRepo = join(root, 'repo');
  const kookrDir = join(root, 'kookr-state');
  const dtachDir = join(root, 'dtach');

  mkdirSync(join(workRepo, '.claude', 'skills', 'smoke-local-skill'), { recursive: true });
  mkdirSync(kookrDir, { recursive: true });
  mkdirSync(dtachDir, { recursive: true });

  // Initialize a disposable git repo so git hooks (e.g. git-add-all-guard) run in a real repo.
  execFileSync('git', ['-C', workRepo, 'init', '-q']);
  execFileSync('git', ['-C', workRepo, 'config', 'user.name', 'Smoke Test']);
  execFileSync('git', ['-C', workRepo, 'config', 'user.email', 'smoke@example.invalid']);
  writeFileSync(join(workRepo, 'README.md'), '# agy smoke workspace\n');
  writeFileSync(
    join(workRepo, '.claude', 'skills', 'smoke-local-skill', 'SKILL.md'),
    '---\nname: smoke-local-skill\ndescription: Smoke test workspace skill.\n---\n# Smoke Local Skill\n',
  );
  execFileSync('git', ['-C', workRepo, 'add', 'README.md', '.claude/skills/smoke-local-skill/SKILL.md']);
  execFileSync('git', ['-C', workRepo, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']);
  writeFileSync(join(workRepo, 'untracked.txt'), 'temp\n');

  const backend = new LocalDtachBackend({
    socketDir: dtachDir,
    dtachBinary: resolveDtachBinary(),
  });

  const hooksDir = join(kookrDir, 'hooks');
  const settingsDir = join(kookrDir, 'settings');
  mkdirSync(hooksDir, { recursive: true });
  mkdirSync(settingsDir, { recursive: true });

  const port = await getFreePort();
  const server = await createKookrServer({
    port,
    host: '127.0.0.1',
    kookrDir,
    tasksFile: join(kookrDir, 'tasks.json'),
    hooksDir,
    settingsDir,
    serverCwd: process.cwd(),
    frontendDir: resolve(process.cwd(), 'dist', 'frontend'),
    saveIntervalMs: 5_000,
    livenessIntervalMs: 5_000,
    terminalBackend: backend,
    bypassAllPermissions: true,
    // Stub claude/codex probes while exercising the real agy binary on PATH.
    agentPreflight: {
      claudeProbeExec: async () => ({ stdout: 'claude 0.0.0-stub\n', stderr: '' }),
      codexProbeExec: async () => ({ stdout: 'codex 0.0.0-stub\n', stderr: '' }),
    },
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let launchedTaskId: string | undefined;

  try {
    console.log(`[smoke] Kookr server listening on ${baseUrl}`);

    // 1. Verify /api/health is ok and live WS snapshot advertises agy-cli
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const wsSnapshot = await new Promise<{
      availableAgentTypes?: Array<{ type: string; label: string }>;
    }>((resolveSnap, rejectSnap) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const timer = setTimeout(() => {
        ws.close();
        rejectSnap(new Error('Timed out waiting for WS snapshot'));
      }, 5_000);
      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as {
            type?: string;
            availableAgentTypes?: Array<{ type: string; label: string }>;
          };
          if (msg.type === 'snapshot') {
            clearTimeout(timer);
            ws.close();
            resolveSnap(msg);
          }
        } catch {
          // ignore non-JSON
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        rejectSnap(err);
      });
    });
    const agyEntry = wsSnapshot.availableAgentTypes?.find((a) => a.type === 'agy-cli');
    assert.ok(
      agyEntry,
      `Expected agy-cli in WS snapshot availableAgentTypes, got: ${JSON.stringify(wsSnapshot.availableAgentTypes)}`,
    );
    console.log(`[smoke] 1/5 preflight & WS snapshot OK: advertised ${agyEntry.type} (${agyEntry.label})`);

    // 2. Launch an agy-cli task via POST /api/tasks
    const prompt = [
      'Do these 4 quick checks and report all 4 results concisely:',
      '1) Run `echo AGY_SMOKE_RUN_OK` with run_command.',
      '2) Try running `git add -A` with run_command and report whether a hook blocked/denied it.',
      '3) State whether `clear-technical-writing` (from kookr-toolkit) and `smoke-local-skill` (workspace .claude/skills) appear in your available skills.',
      '4) State whether `boundary-critic` appears in your available subagents.',
    ].join('\n');

    const createRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt,
        cwd: workRepo,
        agentType: 'agy-cli',
        model: 'gemini-4-carbon-low',
        bypassPermissions: true,
      }),
    });
    assert.equal(createRes.status, 201, `POST /api/tasks failed: ${await createRes.clone().text()}`);
    const created = (await createRes.json()) as {
      id: string;
      agentType: string;
      sessions: Array<{ tmuxSession: string }>;
    };
    launchedTaskId = created.id;
    assert.equal(created.agentType, 'agy-cli');
    const tmuxName = created.sessions[0]?.tmuxSession;
    assert.ok(tmuxName, 'Expected launched session id');
    console.log(`[smoke] 2/5 launched agy-cli task=${launchedTaskId} session=${tmuxName}`);

    // 3. Wait for Stop hook + token accounting
    const hookFile = join(kookrDir, 'hooks', `${tmuxName}.jsonl`);
    const finishedTask = await waitFor(
      'agy-cli turn Stop hook and token usage',
      async () => {
        if (!existsSync(hookFile)) return null;
        const raw = readFileSync(hookFile, 'utf8');
        if (!raw.includes('"hookEventName":"Stop"')) return null;
        const r = await fetch(`${baseUrl}/api/tasks/${launchedTaskId}`);
        if (!r.ok) return null;
        const t = (await r.json()) as {
          sessions: Array<{ claudeSessionId?: string; transcriptPath?: string }>;
          tokenUsage?: { inputTokens: number; outputTokens: number; model?: string };
        };
        if (!t.tokenUsage || t.tokenUsage.inputTokens <= 0) return null;
        return t;
      },
      60_000,
      500,
    );

    const hookLog = readFileSync(hookFile, 'utf8');
    for (const expectedEvent of ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop']) {
      assert.ok(
        hookLog.includes(`"hookEventName":"${expectedEvent}"`),
        `Expected ${expectedEvent} in ${hookFile}`,
      );
    }
    console.log('[smoke] 3/5 hooks verified: SessionStart, PreInvocation, PreToolUse, PostToolUse, Stop');

    const session = finishedTask.sessions[0];
    assert.ok(session?.claudeSessionId, 'Expected persisted Antigravity conversationId');
    assert.ok(session?.transcriptPath && existsSync(session.transcriptPath), 'Expected transcriptPath on disk');
    assert.ok((finishedTask.tokenUsage?.inputTokens ?? 0) > 0, 'Expected inputTokens > 0');
    assert.ok((finishedTask.tokenUsage?.outputTokens ?? 0) > 0, 'Expected outputTokens > 0');

    // Verify transcript captured tool execution + skills/agents visibility, AND
    // prove git-add-all-guard actually blocked `git add -A` on the real git index!
    const gitStatus = execFileSync('git', ['-C', workRepo, 'status', '--porcelain'], { encoding: 'utf8' });
    assert.ok(
      gitStatus.includes('?? untracked.txt') && !gitStatus.includes('A  untracked.txt'),
      `Expected git-add-all-guard to block git add -A (untracked.txt must remain unstaged); got:\n${gitStatus}`,
    );

    const transcriptText = readFileSync(session.transcriptPath, 'utf8');
    assert.ok(transcriptText.includes('AGY_SMOKE_RUN_OK'), 'Expected AGY_SMOKE_RUN_OK in transcript');
    assert.ok(
      transcriptText.includes('clear-technical-writing') && transcriptText.includes('smoke-local-skill'),
      'Expected toolkit + workspace skills in transcript',
    );
    assert.ok(transcriptText.includes('boundary-critic'), 'Expected translated toolkit subagent in transcript');

    // Verify Kookr's HTTP transcript viewer normalizes Antigravity's transcript_full.jsonl
    const transcriptApiRes = await fetch(`${baseUrl}/api/tasks/${launchedTaskId}/transcript`);
    assert.ok(transcriptApiRes.ok, `GET /api/tasks/:id/transcript failed: ${transcriptApiRes.status}`);
    const transcriptApiJson = (await transcriptApiRes.json()) as {
      source?: string;
      messages?: Array<{ kind: string; role?: string; text?: string }>;
    };
    assert.ok(
      Array.isArray(transcriptApiJson.messages) && transcriptApiJson.messages.length > 0,
      `Expected non-empty normalized transcript messages; got ${JSON.stringify(transcriptApiJson)}`,
    );
    console.log(
      `[smoke] 4/5 transcript (${transcriptApiJson.messages.length} msgs) + tokens + toolkit + git-add-all-guard block verified ` +
        `(model=${finishedTask.tokenUsage?.model}, in=${finishedTask.tokenUsage?.inputTokens}, out=${finishedTask.tokenUsage?.outputTokens})`,
    );

    // 4. Complete task cleanly (invokes AgyCliAdapter.stop() + session dir cleanup)
    const completeRes = await fetch(`${baseUrl}/api/tasks/${launchedTaskId}/complete`, {
      method: 'POST',
      headers: { 'X-Kookr-Actor': 'smoke-test' },
    });
    assert.ok(completeRes.ok, `Complete failed: ${completeRes.status} ${await completeRes.text()}`);

    // 5. Verify --resume works via CLI against the persisted conversationId
    const resumeOut = execFileSync(
      'agy',
      [
        '--resume',
        session.claudeSessionId,
        '--model',
        'gemini-4-carbon-low',
        '--dangerously-skip-permissions',
        '-p',
        'Reply ONLY with AGY_RESUME_SMOKE_OK',
        '--output-format',
        'json',
      ],
      { cwd: workRepo, encoding: 'utf8', timeout: 45_000 },
    );
    const resumeJson = JSON.parse(resumeOut) as { conversation_id: string; response: string; num_turns: number };
    assert.equal(resumeJson.conversation_id, session.claudeSessionId);
    assert.ok(resumeJson.response.includes('AGY_RESUME_SMOKE_OK'));
    assert.ok(resumeJson.num_turns >= 2);
    console.log(`[smoke] 5/5 resume verified (conversation_id=${resumeJson.conversation_id}, turns=${resumeJson.num_turns})`);

    console.log('[smoke] ALL END-TO-END AGY HARNESS CHECKS PASSED!');
  } finally {
    if (launchedTaskId) {
      try {
        await fetch(`${baseUrl}/api/tasks/${launchedTaskId}`, { method: 'DELETE' });
      } catch {
        /* best-effort */
      }
    }
    await server.close();
    await backend.close();
    rmSync(root, { recursive: true, force: true });
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[smoke] FAILED:', err);
    process.exit(1);
  });
