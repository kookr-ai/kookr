/**
 * E2E test server — starts Kookr with FakeTerminalBackend (no dtach required)
 * and adds test-only API endpoints for event injection and state reset.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createKookrServerInternal } from '../src/server/index.js';
import type { KookrServerInternal } from '../src/server/server-test-helpers.js';
import { FakeTerminalBackend } from '../src/adapters/fake-terminal-backend.js';
import { FakeTerminalBridge } from '../src/server/fake-terminal-bridge.js';
import { getProjectSummaries, getSnapshotAgentsForClient } from '../src/server/use-cases/get-snapshot.js';
import { CodexRolloutScanner } from '../src/adapters/codex-rollout-scanner.js';
import { CLAUDE_ACCOUNTS_FILE_ENV } from '../src/core/claude-accounts.js';
import { clearLastCompletedSweepForTests } from '../src/server/use-cases/cross-project-cleanup-sweep.js';
import type { Playbook } from '../src/core/playbook.js';
import { createRelayServer, type RelayServerHandle } from '../relay/server.js';

/** Playbook override — when set, listPlaybooks returns these instead of reading from disk. */
let playbookOverrides: Map<string, Playbook[]> | null = null;

const PORT = process.env.E2E_PORT !== undefined ? Number(process.env.E2E_PORT) : 4802;
const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'terminated']);
const tempDir = mkdtempSync(join(tmpdir(), 'kookr-e2e-'));
const claudeDir = join(tempDir, 'claude');
const terminal = new FakeTerminalBackend();
const injectedSessionIds = new Map<string, string>();
let relayHandle: RelayServerHandle | null = null;
let runtimeRelayCredentials: { relayUrl: string; nodeId: string; nodeToken: string } | null = null;

process.env.KOOKR_PROMPT_SUBMIT_BRACKETED_PASTE ??= '0';
// The disk admission floors (5% / 2 GiB free by default) would refuse every
// task launch on a nearly full developer disk, which has nothing to do with
// what an e2e spec checks. Off by default here; a spec that tests disk
// admission can still set them through the fixture env (issue #3619).
process.env.KOOKR_ADMISSION_DATA_DIR_FREE_PERCENT ??= '0';
process.env.KOOKR_ADMISSION_DATA_DIR_FREE_BYTES ??= '0';
// Isolate the named Claude account registry from the host's
// ~/.kookr/claude-accounts.json so a developer machine with registered accounts
// does not leak an account-switcher chip into the nav footer (or risk mutating
// the operator's real registry during tests).
if (!process.env[CLAUDE_ACCOUNTS_FILE_ENV]?.trim()) {
  process.env[CLAUDE_ACCOUNTS_FILE_ENV] = join(tempDir, 'claude-accounts.json');
}

function stableInjectedSessionId(tmuxName: string): string {
  return `e2e-${tmuxName.replace(/[^A-Za-z0-9_-]/g, '_')}`;
}

function normalizeInjectedEvent(tmuxName: string, event: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...event };
  const sessionId = normalized.session_id;
  if (typeof sessionId !== 'string' || !sessionId.startsWith('sess-')) {
    return normalized;
  }

  const stableSessionId = injectedSessionIds.get(tmuxName) ?? stableInjectedSessionId(tmuxName);
  injectedSessionIds.set(tmuxName, stableSessionId);
  normalized.session_id = stableSessionId;
  return normalized;
}

async function main() {
  mkdirSync(claudeDir, { recursive: true });

  if (process.env.E2E_PROMPT_SUBMIT_AUTO_HOOK === '1') {
    const originalCreateSession = terminal.createSession.bind(terminal);
    terminal.createSession = (async (...args: unknown[]) => {
      await (originalCreateSession as (...innerArgs: unknown[]) => Promise<void>)(...args);
      const firstArg = args[0];
      const tmuxName =
        typeof firstArg === 'string'
          ? firstArg
          : typeof firstArg === 'object'
            && firstArg !== null
            && 'id' in firstArg
            && typeof firstArg.id === 'string'
            ? firstArg.id
            : null;
      if (!tmuxName) return;
      // Production waits for paste mode to be enabled and the footer to be rendered.
      terminal.emit(tmuxName, '\x1b[?2004hClaude Code\n❯ \n? for shortcuts');
    }) as typeof terminal.createSession;
  }

  if (process.env.E2E_WITH_RELAY === '1') {
    relayHandle = createRelayServer({ adminToken: 'admin-secret' });
    await new Promise<void>((resolve) => relayHandle!.httpServer.listen(0, '127.0.0.1', () => resolve()));
    const { nodeId, nodeToken } = relayHandle.registerNode({ displayName: 'E2E node' });
    if (process.env.E2E_RELAY_CREDENTIAL_MODE === 'runtime') {
      runtimeRelayCredentials = { relayUrl: relayHandle.url(), nodeId, nodeToken };
      delete process.env.KOOKR_RELAY_URL;
      delete process.env.KOOKR_RELAY_TOKEN;
    } else if (process.env.E2E_RELAY_CREDENTIAL_MODE === 'stored') {
      writeFileSync(join(tempDir, 'relay-connection.json'), JSON.stringify({
        schemaVersion: 'relay-connection.v1',
        relayUrl: relayHandle.url(),
        nodeId,
        relayToken: nodeToken,
        displayName: 'E2E node',
        updatedAt: new Date().toISOString(),
      }, null, 2));
      delete process.env.KOOKR_RELAY_URL;
      delete process.env.KOOKR_RELAY_TOKEN;
    } else {
      process.env.KOOKR_RELAY_URL = relayHandle.url();
      process.env.KOOKR_RELAY_TOKEN = nodeToken;
      writeFileSync(join(tempDir, 'node-id'), `${nodeId}\n`);
    }
  }

  const server = await createKookrServerInternal({
    port: PORT,
    host: '127.0.0.1',
    kookrDir: tempDir,
    tasksFile: join(tempDir, 'tasks.json'),
    hooksDir: join(tempDir, 'hooks'),
    settingsDir: join(tempDir, 'settings'),
    serverCwd: '/home/user/projects',
    frontendDir: process.env.E2E_FRONTEND_DIR ?? './dist/frontend',
    saveIntervalMs: 600_000,
    livenessIntervalMs: 600_000,
    terminalBackend: terminal,
    useFakeTerminalBridge: true,
    claudeDir,
    // Worker option `bypassAllPermissions` (e2e/fixtures.ts): the dashboard
    // then shows the Bypass mode chip, as with KOOKR_BYPASS_ALL_PERMISSIONS.
    bypassAllPermissions: process.env.E2E_BYPASS_ALL_PERMISSIONS === '1',
    // FakeTerminalBackend never runs these commands. Fixed preflight results
    // keep the agent picker independent of the operator's installed binaries.
    agentBin: '/e2e/claude',
    codexBin: '/e2e/codex',
    grokBin: '/e2e/grok',
    agyBin: '/e2e/agy',
    agentPreflight: {
      claudeProbeExec: async () => ({ stdout: 'claude 1.0.0\n', stderr: '' }),
      codexProbeExec: async () => ({ stdout: 'codex 1.0.0\n', stderr: '' }),
      agyProbeExec: async () => ({ stdout: '1.5.23\n', stderr: '' }),
      grokInstalledState: {
        kind: 'ok',
        version: '1.0.0',
        buildId: 'e2e-fixture',
        identity: {
          configured: '/e2e/grok',
          launcherPath: '/e2e/grok',
          canonicalPath: '/e2e/grok',
          sha256: '0'.repeat(64),
          sizeBytes: 0,
          mode: 0o755,
          uid: 0,
          gid: 0,
        },
        qualification: {
          status: 'tested',
          reason: 'Fake terminal backend fixture',
          evidenceBuildId: 'e2e-fixture',
        },
      },
    },
    costComparisonScanner: new CodexRolloutScanner({ codexHome: join(tempDir, 'codex-sessions') }),
    // Default to a dummy endpoint; local audio checks may supply a real sidecar.
    sttUrl: process.env.E2E_STT_URL ?? 'ws://localhost:9999',
    // Specs launch tasks into the fictional /test/project. Nothing is ever
    // spawned there (FakeTerminalBackend), so skip the RFC F12 cwd existence
    // check that would otherwise 400 every launch.
    validateLaunchCwd: async () => {},
  });

  function broadcastTestSnapshot(): void {
    // Use the dashboard's metadata enrichment so fixture updates preserve task
    // names, project identities, and task status between server ticks.
    server.broadcastToAll({
      type: 'snapshot',
      agents: getSnapshotAgentsForClient({ monitor: server.monitor }),
      serverCwd: '/home/user/projects',
    });
  }

  if (process.env.E2E_PROMPT_SUBMIT_AUTO_HOOK === '1') {
    const originalWrite = terminal.write.bind(terminal);
    const confirmed = new Set<string>();
    terminal.write = async (tmuxName, data) => {
      await originalWrite(tmuxName, data);
      if (confirmed.has(tmuxName)) return;
      const text = terminal.getWrittenText(tmuxName);
      if (!text.includes('\x1b[200~') || !text.endsWith('\r')) return;

      confirmed.add(tmuxName);
      const sessionId = stableInjectedSessionId(tmuxName);
      const transcriptPath = `/tmp/e2e-${tmuxName}.jsonl`;
      server.adapter.injectHookEvent(tmuxName, JSON.stringify({
        session_id: sessionId,
        transcript_path: transcriptPath,
        cwd: '/test/project',
        hook_event_name: 'SessionStart',
      }));
      server.adapter.injectHookEvent(tmuxName, JSON.stringify({
        session_id: sessionId,
        transcript_path: transcriptPath,
        cwd: '/test/project',
        hook_event_name: 'UserPromptSubmit',
        prompt: text,
      }));
    };
  }

  // --- Test-only API routes ---

  // Inject a hook event for a given tmux session.
  // Returns the post-injection snapshot so tests can verify state without racing WS delivery.
  server.app.post('/api/test/inject-event', async (c) => {
    const { tmuxName, event } = await c.req.json();
    server.adapter.injectHookEvent(tmuxName, JSON.stringify(normalizeInjectedEvent(tmuxName, event)));
    const snapshot = server.monitor.getSnapshot();
    const findingCount = snapshot.filter(
      (a) => a.anomaly
        && !a.snoozedUntil
        && !a.suppressed
        && a.taskStatus !== 'pending'
        && !TERMINAL_STATUSES.has(a.taskStatus ?? ''),
    ).length;
    return c.json({ ok: true, agentCount: snapshot.length, findingCount });
  });

  server.app.get('/api/test/relay-credentials', (c) => {
    if (!runtimeRelayCredentials) return c.json({ error: 'relay credentials unavailable' }, 404);
    return c.json(runtimeRelayCredentials);
  });

  // Get the interaction log path (for tests to read or verify)
  server.app.get('/api/test/interaction-log', async (c) => {
    return c.json({ path: server.interactionLog.getFilePath() });
  });

  // Session option inspection was a tmux-era test endpoint (mouse mode
  // remediation). V8 removed tmux — dtach has no equivalent, so the route
  // always returns 410 Gone. Any E2E still hitting it is a stale test.
  server.app.get('/api/test/session-option/:tmuxName/:option', (c) => {
    return c.json({ error: 'session-option endpoint removed in V8 (dtach backend has no tmux options)' }, 410);
  });

  // Broadcast an alert to all connected WebSocket clients (for toast tests)
  server.app.post('/api/test/broadcast-alert', async (c) => {
    const { agentId, summary, severity } = await c.req.json();
    server.broadcastToAll({
      type: 'alert',
      agentId: agentId ?? 'test-agent',
      summary,
      details: '',
      severity: severity ?? 'info',
    });
    return c.json({ ok: true });
  });

  // Broadcast a github_update to all connected WebSocket clients
  server.app.post('/api/test/broadcast-github', async (c) => {
    const { taskId, prs, issues, changes } = await c.req.json();
    server.broadcastToAll({
      type: 'githubUpdate',
      taskId,
      prs: prs ?? [],
      issues: issues ?? [],
      changes: changes ?? [],
    });
    return c.json({ ok: true });
  });

  // Complete a task (for lifecycle tests)
  server.app.post('/api/test/complete-task/:taskId', (c) => {
    const taskId = c.req.param('taskId');
    try {
      server.taskStore.completeTask(taskId);
      broadcastTestSnapshot();
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: String(err) }, 400);
    }
  });

  // Give a task many child task records without launching sessions (#3939):
  // the launch API's spawn burst limit allows 30 per 10 minutes. The first
  // `running` children stay in progress; every tenth of the rest is cancelled
  // and the others are completed.
  server.app.post('/api/test/create-child-tasks', async (c) => {
    const { parentTaskId, count, running = 0 } = await c.req.json() as { parentTaskId: string; count: number; running?: number };
    try {
      const childIds: string[] = [];
      for (let i = 0; i < count; i++) {
        const child = server.taskStore.createTask({ prompt: `Child task ${i}`, cwd: '/test/children', parentTaskId });
        server.taskStore.startTask(child.id);
        if (i >= running) {
          if ((i - running) % 10 === 9) server.taskStore.cancelTask(child.id);
          else server.taskStore.completeTask(child.id);
        }
        childIds.push(child.id);
      }
      broadcastTestSnapshot();
      return c.json({ ok: true, childIds });
    } catch (err) {
      return c.json({ error: String(err) }, 400);
    }
  });

  // Cancel a task (for lifecycle tests)
  server.app.post('/api/test/cancel-task/:taskId', (c) => {
    const taskId = c.req.param('taskId');
    try {
      server.taskStore.cancelTask(taskId);
      broadcastTestSnapshot();
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: String(err) }, 400);
    }
  });

  // Archive endpoint removed — archived state no longer exists in TaskStatus

  // Reopen a task (for lifecycle tests)
  server.app.post('/api/test/reopen-task/:taskId', (c) => {
    const taskId = c.req.param('taskId');
    try {
      server.taskStore.reopenTask(taskId);
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: String(err) }, 400);
    }
  });

  // Set projectId on a task (for project tracking tests)
  server.app.post('/api/test/set-project-id', async (c) => {
    const { taskId, projectId } = await c.req.json();
    server.taskStore.setProjectId(taskId, projectId);
    broadcastTestSnapshot();
    return c.json({ ok: true });
  });

  // Set agentType on a task (used by the demo recorder to mix a Codex agent
  // in alongside Claude agents — see demo/record.ts Act 1).
  server.app.post('/api/test/set-agent-type', async (c) => {
    const { taskId, agentType } = await c.req.json();
    if (agentType !== 'claude-code' && agentType !== 'codex-cli') {
      return c.json({ error: `invalid agentType: ${String(agentType)}` }, 400);
    }
    server.taskStore.setAgentType(taskId, agentType);
    broadcastTestSnapshot();
    return c.json({ ok: true });
  });

  // Attach loop state directly for compact-control tests without exposing the
  // removed generic Ralph API.
  server.app.post('/api/test/set-ralph-loop/:taskId', async (c) => {
    const taskId = c.req.param('taskId');
    const task = server.taskStore.getTaskForMutation(taskId);
    if (!task) return c.json({ error: `Task not found: ${taskId}` }, 404);

    const body = await c.req.json().catch(() => ({})) as {
      status?: 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
      iterationCap?: number;
      currentIteration?: number;
    };
    const iterationCap =
      Number.isInteger(body.iterationCap) && body.iterationCap! > 0 ? body.iterationCap! : 12;
    const currentIteration =
      Number.isInteger(body.currentIteration) && body.currentIteration! >= 0 ? body.currentIteration! : 2;

    task.ralphLoop = {
      prompt: task.prompt,
      iterationCap,
      currentIteration,
      status: body.status ?? 'running',
      lastIterationStartedAt: Date.now(),
      cumulativeIterations: currentIteration,
    };
    task.updatedAt = new Date();

    broadcastTestSnapshot();
    return c.json({ ok: true, ralphLoop: task.ralphLoop });
  });

  // Add a contribution record (for project tracking tests).
  // Maps the legacy ContributionRecord shape used by E2E fixtures onto the
  // unified OssAttemptStore. Seeds both the attempts list (so open-PR count
  // and last-contribution timestamp are correct) and the in-memory ledger
  // entries (so `getTodayCount`/`getWeekCount` — which source the
  // rate-limit badge — see the injected PR as `pr_created` today).
  server.app.post('/api/test/add-contribution', async (c) => {
    const record = await c.req.json() as {
      project: string;
      prUrl: string;
      prNumber: number;
      title?: string;
      createdAt: string;
      status: 'open' | 'merged' | 'closed';
    };
    const repo = record.project.replace(/^github\.com\//, '');
    const state = record.status === 'open' ? 'pr_open' : record.status;
    server.ossAttemptStore.upsertPr({
      repo,
      prNumber: record.prNumber,
      prUrl: record.prUrl,
      prTitle: record.title ?? '',
      state,
      at: record.createdAt,
      source: 'backfill',
    });
    // Also append to the ledger (append-only JSONL) and reload it so the
    // in-memory `ledgerEntries` array picks up the new pr_created record.
    try {
      await server.ossAttemptStore.appendLedgerEntry({
        timestamp: record.createdAt,
        repo,
        action: 'pr_created',
        prUrl: record.prUrl,
      });
      await server.ossAttemptStore.loadFromLedger();
    } catch (e) {
      console.warn('[test-server] ledger append failed:', e);
    }
    return c.json({ ok: true });
  });

  // Set project config (for project tracking tests)
  server.app.post('/api/test/set-project-config', async (c) => {
    const { project, ...config } = await c.req.json();
    server.projectConfigStore.setConfig(project, config);
    return c.json({ ok: true });
  });

  // Broadcast project summaries (for project tracking tests)
  server.app.post('/api/test/broadcast-project-summaries', async (c) => {
    const { LedgerAnalytics } = await import('../src/core/ledger-analytics.js');
    const summaries = getProjectSummaries({
      monitor: server.monitor,
      ledgerAnalytics: new LedgerAnalytics(server.ossAttemptStore),
      projectConfigStore: server.projectConfigStore,
    });
    server.broadcastToAll({ type: 'projectSummaries', projects: summaries });
    return c.json({ ok: true, count: summaries.length });
  });

  // Broadcast a synthetic workspace view — lets the cleanup panel tests
  // seed candidates with enrichment fields without running real git.
  server.app.post('/api/test/broadcast-workspace-view', async (c) => {
    const view = await c.req.json();
    server.broadcastToAll({ type: 'workspaceView', view });
    return c.json({ ok: true });
  });

  // Get keys received by a fake terminal session (for verifying message delivery)
  server.app.get('/api/test/keys-received/:tmuxName', (c) => {
    const tmuxName = c.req.param('tmuxName');
    const session = terminal.sessions.get(tmuxName);
    if (!session) {
      return c.json({ error: `Session not found: ${tmuxName}` }, 404);
    }
    return c.json({ tmuxName, keysReceived: session.keysReceived });
  });

  // Get all UTF-8 terminal input written to a fake terminal session. This is
  // byte-shape inspection for E2E tests that need to distinguish raw input
  // from structured bracketed-paste delivery.
  server.app.get('/api/test/written-text/:tmuxName', (c) => {
    const tmuxName = c.req.param('tmuxName');
    const session = terminal.sessions.get(tmuxName);
    if (!session) {
      return c.json({ error: `Session not found: ${tmuxName}` }, 404);
    }
    return c.json({ tmuxName, writtenText: terminal.getWrittenText(tmuxName) });
  });

  // Get the raw write-call payloads for a fake terminal session. This catches
  // prompt-submit regressions that a concatenated string cannot: Codex and
  // Claude must receive the message bytes and the submitting Enter as distinct
  // ordered writes.
  server.app.get('/api/test/written-chunks/:tmuxName', (c) => {
    const tmuxName = c.req.param('tmuxName');
    const session = terminal.sessions.get(tmuxName);
    if (!session) {
      return c.json({ error: `Session not found: ${tmuxName}` }, 404);
    }
    return c.json({
      tmuxName,
      chunks: terminal.getWrittenBytes(tmuxName).map((bytes) => ({
        text: Buffer.from(bytes).toString('utf8'),
        hex: Buffer.from(bytes).toString('hex'),
      })),
    });
  });

  // Backdate an anomaly's detectedAt (for age badge tests)
  server.app.post('/api/test/backdate-anomaly', async (c) => {
    const { agentId, minutesAgo } = await c.req.json();
    const detectedAt = new Date(Date.now() - minutesAgo * 60_000);
    const ok = server.queue.backdateAnomaly(agentId, detectedAt);
    if (!ok) return c.json({ error: `No active anomaly for ${agentId}` }, 404);
    // Broadcast updated snapshot so frontend sees the new detectedAt
    broadcastTestSnapshot();
    return c.json({ ok: true });
  });

  server.app.post('/api/test/backdate-session/:taskId', async (c) => {
    const taskId = c.req.param('taskId');
    const { minutesAgo } = await c.req.json() as { minutesAgo?: number };
    const task = server.taskStore.getTaskForMutation(taskId);
    if (!task) return c.json({ error: `Task not found: ${taskId}` }, 404);
    const createdAt = new Date(Date.now() - (minutesAgo ?? 60) * 60_000);
    for (const session of task.sessions) {
      if (session.lastStatus !== 'completed' && session.lastStatus !== 'aborted') {
        session.createdAt = createdAt;
      }
    }
    task.updatedAt = createdAt;
    broadcastTestSnapshot();
    return c.json({ ok: true });
  });

  // Reset all server state (clean slate between tests)
  server.app.post('/api/test/reset', async (c) => {
    // Unregister all agents from monitor
    const snapshot = server.monitor.getSnapshot();
    for (const agent of snapshot) {
      server.monitor.unregisterAgent(agent.agentId);
    }

    // Clear attention queue directly (catches orphaned entries not in monitor)
    server.queue.clear();

    // Clear task store
    server.taskStore.loadTasks([]);
    server.spawnRateLimiter.clear();
    clearLastCompletedSweepForTests();

    // Clear OSS/project stores so project sidebar tests do not inherit state
    // from earlier tests sharing the same worker-scoped server.
    server.projectConfigStore.clearForTests();
    await server.projectConfigStore.save();
    server.projectSidebarStore.setState({ version: 1, ordered: [], pinned: [], hidden: [], catalog: {} });
    await server.projectSidebarStore.save();
    await server.ossAttemptStore.clearForTests();

    // Stop all hook watchers
    server.hookWatcher.stopAll();

    // Clear watchdog state
    server.watchdog.clear();

    // Clear fake terminal sessions and content
    terminal.sessions.clear();
    FakeTerminalBridge.clearContent();
    injectedSessionIds.clear();
    // Prior replies otherwise keep the live-friction footer visible in later
    // tests, changing the available terminal height on mobile.
    const interactionPath = server.interactionLog.getFilePath();
    if (interactionPath) rmSync(interactionPath, { force: true });
    rmSync(join(tempDir, 'coordinator-suppressions.json'), { force: true });
    rmSync(join(tempDir, 'coordinator-feedback.jsonl'), { force: true });

    broadcastTestSnapshot();
    server.broadcastToAll({ type: 'projectSummaries', projects: [] });

    return c.json({ ok: true });
  });

  // Set pane content on a FakeTerminalManager session (used by capturePane/captureDisplay)
  server.app.post('/api/test/set-pane-content', async (c) => {
    const { tmuxName, content } = await c.req.json();
    const session = terminal.sessions.get(tmuxName);
    if (!session) return c.json({ error: `Session not found: ${tmuxName}` }, 404);
    session.paneContent = content;
    return c.json({ ok: true });
  });

  // Get last keystroke sent via sendKeystroke (for permission button tests)
  server.app.get('/api/test/last-keystroke', (c) => {
    return c.json({ lastKeystroke: terminal.lastKeystroke });
  });

  // Broadcast a suggestion to all connected WebSocket clients (for demo recording)
  server.app.post('/api/test/broadcast-suggestion', async (c) => {
    const { agentId, suggestions, quickActions } = await c.req.json();
    server.broadcastToAll({
      type: 'suggestion',
      agentId,
      suggestions: suggestions ?? [],
      quickActions: quickActions ?? [],
    });
    return c.json({ ok: true });
  });

  // Broadcast playbooks to all connected WebSocket clients (for demo recording)
  server.app.post('/api/test/broadcast-playbooks', async (c) => {
    const { cwd, playbooks } = await c.req.json();
    server.broadcastToAll({
      type: 'playbooks',
      cwd: cwd ?? '/home/user/projects',
      playbooks: playbooks ?? [],
    });
    return c.json({ ok: true });
  });

  // Create playbook files on disk so listPlaybooks discovers them.
  // Body: { cwd, playbooks: [{ filename, content }] }
  // Creates <cwd>/.kookr/playbooks/<filename> for each playbook.
  server.app.post('/api/test/create-playbook-files', async (c) => {
    const { cwd, playbooks } = await c.req.json() as {
      cwd: string;
      playbooks: Array<{ filename: string; content: string }>;
    };
    const pbDir = join(cwd, '.kookr', 'playbooks');
    mkdirSync(pbDir, { recursive: true });
    for (const { filename, content } of playbooks) {
      writeFileSync(join(pbDir, filename), content);
    }
    return c.json({ ok: true, dir: pbDir, count: playbooks.length });
  });

  // Disable achievements server-side (prevents toasts from firing during demo recording).
  // Achievement watcher isn't exposed on the server object, so we use a WebSocket message
  // approach: the recording script should hide achievement toasts via CSS instead.

  // Broadcast a plan-quota sample to connected dashboards (the real one comes
  // from a provider poll the test server never runs). Not replayed on reload.
  server.app.post('/api/test/broadcast-quota', async (c) => {
    const body = await c.req.json() as { fiveHour?: number; sevenDay?: number };
    const resetsAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
    server.broadcastToAll({
      type: 'quotaStatus',
      quota: {
        fiveHour: body.fiveHour === undefined ? null : { utilization: body.fiveHour, resetsAt },
        sevenDay: body.sevenDay === undefined ? null : { utilization: body.sevenDay, resetsAt },
        updatedAt: Date.now(),
      },
    });
    return c.json({ ok: true });
  });

  // Set lifetime spend and per-task token usage (for demo recording)
  server.app.post('/api/test/set-spend', async (c) => {
    const { lifetimeSpendUsd, tasks: taskCosts } = await c.req.json() as {
      lifetimeSpendUsd?: number;
      tasks?: Array<{ taskId: string; costUsd: number; inputTokens?: number; outputTokens?: number }>;
    };
    // Set per-task token usage
    if (taskCosts) {
      for (const { taskId, costUsd, inputTokens, outputTokens } of taskCosts) {
        server.taskStore.updateTokenUsage(taskId, {
          inputTokens: inputTokens ?? Math.round(costUsd * 10000),
          outputTokens: outputTokens ?? Math.round(costUsd * 2000),
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          costUsd,
        });
      }
    }
    // Override lifetime spend if provided (loadTasks sets it)
    if (lifetimeSpendUsd !== undefined) {
      const allTasks = server.taskStore.getAllTasks();
      server.taskStore.loadTasks(allTasks, lifetimeSpendUsd);
    }
    // Broadcast updated snapshot so frontend sees the new spend
    broadcastTestSnapshot();
    return c.json({ ok: true });
  });

  // Set completion digest on a task (for demo recording)
  server.app.post('/api/test/set-completion-digest/:taskId', async (c) => {
    const taskId = c.req.param('taskId');
    const digest = await c.req.json();
    try {
      server.taskStore.setCompletionDigest(taskId, digest);
      // Broadcast updated snapshot
      broadcastTestSnapshot();
      return c.json({ ok: true });
    } catch (err) {
      return c.json({ error: String(err) }, 400);
    }
  });

  // Set fake terminal content for a tmux session (used by demo recording)
  // Body: { tmuxName, content: { text, mode?, lineDelayMs?, loop? } }
  // Shorthand: { tmuxName, text } sets streaming mode with default speed
  server.app.post('/api/test/set-terminal-content', async (c) => {
    const body = await c.req.json();
    const { tmuxName } = body;
    if (body.content) {
      FakeTerminalBridge.setContent(tmuxName, body.content);
    } else if (body.text) {
      FakeTerminalBridge.setContent(tmuxName, { text: body.text });
    }
    return c.json({ ok: true });
  });

  // Print actual port (may differ from PORT when E2E_PORT=0 requests an ephemeral port).
  // The per-worker fixture in fixtures.ts parses this line to discover the port.
  const addr = server.httpServer.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
  console.log(`E2E_PORT=${actualPort}`);
  console.log(`E2E test server ready on http://127.0.0.1:${actualPort}`);

  async function cleanup() {
    await server.close();
    if (relayHandle) {
      await relayHandle.close();
      relayHandle = null;
    }
    rmSync(tempDir, { recursive: true, force: true });
    process.exit(0);
  }

  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
}

main().catch((err) => {
  console.error('E2E test server failed:', err);
  process.exit(1);
});
