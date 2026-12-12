import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TaskStore } from '../core/tasks.js';
import { resolveAgentLauncherBinDir } from '../core/hook-writer-paths.js';
import {
  LaunchOutcomeMetrics,
  PASTE_READINESS_TIMEOUT_REASON,
  bindLaunchOutcomeMetrics,
} from '../core/launch-outcome-metrics.js';
import { FakeTerminalBackend } from './fake-terminal-backend.js';
import {
  buildAgentLaunchContext,
  deriveRepoSlug,
  resolveGitCommonDirBounded,
  deliverInitialPromptToSession,
  resolveBracketedPasteSubmit,
  isClaudeComposerReady,
  isBracketedPasteModeEnabled,
  isClaudeBusyOrResponding,
  PromptDeliveryBlockedError,
  PROMPT_BRACKETED_PASTE_ENV,
  DEFAULT_PROMPT_SUBMIT_CONFIRM_TIMEOUT_MS,
  DEFAULT_PROMPT_SUBMIT_DELAY_MS,
  DEFAULT_PROMPT_SUBMIT_RETRIES,
  DEFAULT_PROMPT_READY_SETTLE_MS,
  DEFAULT_PROMPT_READY_TIMEOUT_MS,
  INITIAL_PROMPT_CHUNK_BYTES,
  toPromptDeliveryHealth,
} from './agent-launch-context.js';

/**
 * Composer chrome as Claude Code actually paints it: every word positioned by
 * its own cursor-forward escape, so the footer text contains no spaces once
 * the escapes are stripped. Readiness detection must survive that shape.
 */
const COMPOSER_PAINT =
  '\r\x1b[2C\x1b[1B⏵⏵\x1b[6Gbypass\x1b[13Gpermissions\x1b[25Gon\x1b[28G(shift+tab\x1b[39Gto\x1b[42Gcycle)';

const decoder = new TextDecoder();

function concatPayloads(payloads: Uint8Array[]): Uint8Array {
  const total = payloads.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of payloads) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

afterEach(() => {
  bindLaunchOutcomeMetrics(undefined);
});

describe('agent-launch-context', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    vi.unstubAllEnvs();
  });

  test('injects task and API context for child-task workflows', async () => {
    const taskStore = new TaskStore();
    const parent = taskStore.createTask('Parent task', '/repo');
    const child = taskStore.createTask('Child task', '/repo', undefined, parent.id);
    const repoDir = makeTempDir();
    mkdirSync(join(repoDir, '.git'));

    // Hermetic env: production forwards a small set of ambient vars from
    // process.env when set (CLAUDE_CODE_DISABLE_AUTO_MEMORY and
    // KOOKR_NUDGE_DISABLED — see the dedicated forward/omit tests below). This
    // exact-env assertion covers the default (unset) case, so clear any value
    // inherited from the ambient shell. Both are set on a machine running a
    // live Kookr instance (KOOKR_NUDGE_DISABLED) or inside a Claude Code
    // session (CLAUDE_CODE_DISABLE_AUTO_MEMORY); leaving either would break the
    // exact `toEqual` in a local dev worktree (#1179).
    vi.stubEnv('CLAUDE_CODE_DISABLE_AUTO_MEMORY', undefined);
    vi.stubEnv('KOOKR_NUDGE_DISABLED', undefined);

    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: child.id,
      cwd: repoDir,
      serverPort: 4801,
      // Pin the launcher dir + base PATH so the asserted env is deterministic
      // (production resolves these from the real bin/ and process.env.PATH).
      agentLauncherBinDir: '/opt/kookr/bin',
      basePath: '/usr/bin:/bin',
      // Pin the project id so the derived per-repo slug is deterministic
      // (production runs `git remote get-url origin` on the real cwd).
      resolveProjectIdImpl: async () => 'github.com/acme/widgets',
    });

    expect(context.env).toEqual({
      KOOKR_TASK_ID: child.id,
      KOOKR_AGENT_TYPE: 'claude-code',
      // Agent Notebook co-access session: the task id groups this task's `nb`
      // calls (main agent + inherited by subagents) so surfacing is measurable.
      NB_SESSION: child.id,
      TERM: 'xterm-256color',
      KOOKR_PARENT_TASK_ID: parent.id,
      // A child spawn is `parent` provenance (issue #1583); surfaced to the
      // agent so headless playbooks can report-and-exit (issue #1714).
      KOOKR_LAUNCH_PROVENANCE: 'parent',
      KOOKR_PORT: '4801',
      KOOKR_API_BASE_URL: 'http://127.0.0.1:4801',
      KOOKR_GIT_COMMON_DIR: join(repoDir, '.git'),
      // Bare per-repo notebook slug — addresses repo-scoped shelves such as the
      // reviewer fan-out's `code-review@<slug>`. The notebook hooks themselves
      // are role-agnostic (they inject the `nb list` index, not this slug).
      KOOKR_REPO_SLUG: 'acme-widgets',
      // Launcher dir prepended so a bare `kookr` resolves for agents (issue #786).
      PATH: '/opt/kookr/bin:/usr/bin:/bin',
    });
    expect(context.permissionAllowlist).toEqual([
      'Bash(git *)',
      'Bash(curl *KOOKR_API_BASE_URL*api/tasks*)',
      'Bash(curl *http://127.0.0.1:4801/api/tasks*)',
      'Bash(curl *http://localhost:4801/api/tasks*)',
      `Read(//${join(repoDir, '.git').slice(1)}/**)`,
      `Write(//${join(repoDir, '.git').slice(1)}/**)`,
    ]);
  });

  test('keeps a user relaunch interactive while retaining persisted lineage', async () => {
    const taskStore = new TaskStore();
    const parent = taskStore.createTask('Original task', '/repo');
    const successor = taskStore.createTask({
      prompt: 'Supervised retry',
      cwd: '/repo',
      parentTaskId: parent.id,
      metadata: { userInitiatedRelaunch: true },
    });

    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: successor.id,
      cwd: makeTempDir(),
    });

    expect(successor.parentTaskId).toBe(parent.id);
    expect(successor.provenance).toEqual({ kind: 'parent', sourceId: parent.id });
    expect(context.env.KOOKR_PARENT_TASK_ID).toBeUndefined();
    expect(context.env.KOOKR_LAUNCH_PROVENANCE).toBe('manual');
    expect(context.permissionDenylist).toEqual([]);
  });

  // issue #1562: unattended/autonomous tasks hard-deny interactive tools so a
  // blocking call fails fast instead of hanging on an unanswerable prompt.
  test('adds interactive-tool deny rules for unattended tasks', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'Autonomous task', cwd: '/repo', unattended: true });
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
    });

    expect(context.permissionDenylist).toEqual(['AskUserQuestion', 'ask_question']);
  });

  test('does not add deny rules for attended tasks', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'Interactive task', cwd: '/repo' });
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
    });

    expect(context.permissionDenylist).toEqual([]);
  });

  // issue #1714: surface launch provenance so headless playbooks can branch on
  // it (report-and-exit on empty backlog instead of stranding on a prompt).
  test('exposes schedule provenance as KOOKR_LAUNCH_PROVENANCE for scheduled runs', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({
      prompt: 'Scheduled batch',
      cwd: '/repo',
      launchSource: 'schedule',
      scheduleId: 'sched-1',
    });
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
    });

    expect(context.env.KOOKR_LAUNCH_PROVENANCE).toBe('schedule');
    expect(context.env.KOOKR_UNATTENDED).toBeUndefined();
  });

  test('exposes manual provenance for a plain API/UI/CLI launch', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'Manual run', cwd: '/repo', launchSource: 'ui' });
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
    });

    expect(context.env.KOOKR_LAUNCH_PROVENANCE).toBe('manual');
    // A plain manual launch is attended: no unattended marker (symmetry with the
    // schedule case above — HEADLESS must not trip on a supervised manual run).
    expect(context.env.KOOKR_UNATTENDED).toBeUndefined();
  });

  test('exposes unknown provenance for a bare launch with no signals', async () => {
    const taskStore = new TaskStore();
    // No parent, no launchSource ⇒ deriveTaskProvenance defaults to unknown; the
    // adapter still surfaces it explicitly rather than omitting the var.
    const task = taskStore.createTask({ prompt: 'Bare task', cwd: '/repo' });
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
    });

    expect(context.env.KOOKR_LAUNCH_PROVENANCE).toBe('unknown');
  });

  test('marks KOOKR_UNATTENDED for unattended runs so headless playbooks report-and-exit', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'Autonomous task', cwd: '/repo', unattended: true });
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
    });

    expect(context.env.KOOKR_UNATTENDED).toBe('1');
  });

  test('maps linked worktrees back to the shared git common dir', async () => {
    const rootDir = makeTempDir();
    const mainGitDir = join(rootDir, 'repo', '.git');
    const worktreeDir = join(rootDir, 'repo-worktree');
    mkdirSync(join(mainGitDir, 'worktrees', 'issue-231'), { recursive: true });
    mkdirSync(worktreeDir, { recursive: true });
    writeFileSync(
      join(worktreeDir, '.git'),
      `gitdir: ${join(mainGitDir, 'worktrees', 'issue-231')}\n`,
    );

    const taskStore = new TaskStore();
    const task = taskStore.createTask('Fix issue', worktreeDir);
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: worktreeDir,
    });

    expect(context.env.KOOKR_GIT_COMMON_DIR).toBe(mainGitDir);
    expect(context.permissionAllowlist).toContain(`Write(//${mainGitDir.slice(1)}/**)`);
  });

  // issue #786: a bare `kookr` must resolve on the agent PATH so the agent's
  // `kookr signal completion-ready` does not fail with exit 127.
  test('prepends the launcher bin dir to the agent PATH', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Task', '/repo');
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
      agentLauncherBinDir: '/opt/kookr/bin',
      basePath: '/usr/local/bin:/usr/bin:/bin',
    });

    expect(context.env.PATH).toBe('/opt/kookr/bin:/usr/local/bin:/usr/bin:/bin');
  });

  test('uses the launcher dir alone when the base PATH is empty', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Task', '/repo');
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
      agentLauncherBinDir: '/opt/kookr/bin',
      basePath: '',
    });

    expect(context.env.PATH).toBe('/opt/kookr/bin');
  });

  test('omits PATH when the launcher cannot be resolved (null opt-out)', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Task', '/repo');
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
      agentLauncherBinDir: null,
      basePath: '/usr/bin',
    });

    expect(context.env.PATH).toBeUndefined();
  });

  test('defaults to the real bundled launcher and prepends its dir to PATH', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Task', '/repo');
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
      basePath: '/usr/bin',
    });

    // The committed bin/kookr shim exists in this checkout, so the default
    // resolver finds it and prepends exactly its dir (not just any `…/bin`).
    const launcherDir = resolveAgentLauncherBinDir();
    expect(launcherDir).toBeDefined();
    expect(context.env.PATH).toBe(`${launcherDir}:/usr/bin`);
  });

  test('propagates CLAUDE_CODE_DISABLE_AUTO_MEMORY when set so memory stays disabled under --setting-sources ""', async () => {
    vi.stubEnv('CLAUDE_CODE_DISABLE_AUTO_MEMORY', '1');
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Task', '/repo');
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
      basePath: '/usr/bin',
    });

    expect(context.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBe('1');
  });

  test('omits CLAUDE_CODE_DISABLE_AUTO_MEMORY when unset so default auto-memory behavior is unchanged', async () => {
    vi.stubEnv('CLAUDE_CODE_DISABLE_AUTO_MEMORY', undefined);
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Task', '/repo');
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
      basePath: '/usr/bin',
    });

    expect(context.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY).toBeUndefined();
  });

  test('propagates KOOKR_NUDGE_DISABLED when set so the baked Stop hook can read the kill switch', async () => {
    vi.stubEnv('KOOKR_NUDGE_DISABLED', '1');
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Task', '/repo');
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
      basePath: '/usr/bin',
    });

    expect(context.env.KOOKR_NUDGE_DISABLED).toBe('1');
  });

  test('omits KOOKR_NUDGE_DISABLED when unset so a live-Kookr ambient value does not leak into agents', async () => {
    vi.stubEnv('KOOKR_NUDGE_DISABLED', undefined);
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Task', '/repo');
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
      basePath: '/usr/bin',
    });

    expect(context.env.KOOKR_NUDGE_DISABLED).toBeUndefined();
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-agent-launch-'));
    tempDirs.push(dir);
    return dir;
  }
});

describe('deriveRepoSlug', () => {
  test('github project id → owner-repo', () => {
    expect(deriveRepoSlug('github.com/kookr-ai/kookr')).toBe('kookr-ai-kookr');
  });

  test('local fallback id → local-<dir>', () => {
    expect(deriveRepoSlug('local/my-repo')).toBe('local-my-repo');
  });

  test('sanitizes illegal characters and trims to the notebook-name charset', () => {
    // A local dir with spaces/slashes flattens to the nb core name charset.
    expect(deriveRepoSlug('local/My Weird Dir!')).toBe('local-my-weird-dir');
  });

  test('collapses `..` so the slug never trips the package path-traversal guard', () => {
    expect(deriveRepoSlug('github.com/owner/re..po')).toBe('owner-re.po');
  });

  test('returns null when no safe slug can be formed (slug then omitted)', () => {
    // Defensive: a pathological id with no alphanumerics sanitizes to empty.
    // (In practice getProjectId always yields a `local/`- or `github.com/`-
    // prefixed id, so the `local` prefix survives — this is the guard path.)
    expect(deriveRepoSlug('!!!')).toBeNull();
  });
});

describe('buildAgentLaunchContext — KOOKR_REPO_SLUG (repo-scoped shelves)', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kookr-repo-slug-'));
    tempDirs.push(dir);
    return dir;
  }

  test('sets a per-repo KOOKR_REPO_SLUG from the resolved project id', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'work', cwd: '/repo' });
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
      agentLauncherBinDir: null,
      resolveProjectIdImpl: async () => 'github.com/kookr-ai/kookr',
    });
    expect(context.env.KOOKR_REPO_SLUG).toBe('kookr-ai-kookr');
  });

  test('omits KOOKR_REPO_SLUG (fail-open) when the probe throws', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'work', cwd: '/repo' });
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: makeTempDir(),
      agentLauncherBinDir: null,
      resolveProjectIdImpl: async () => {
        throw new Error('probe boom');
      },
    });
    expect(context.env.KOOKR_REPO_SLUG).toBeUndefined();
  });
});

describe('deliverInitialPromptToSession', () => {
  test('without bracketed paste, delivers prompt and Enter in one writeSequence (legacy path)', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s1', 'claude');
    const writeSeqSpy = vi.spyOn(backend, 'writeSequence');
    const writeSpy = vi.spyOn(backend, 'write');

    // The function picks the delivery path purely from `options.bracketedPaste`
    // (omitted here) — it never reads the env var; only the adapter does, via
    // resolveBracketedPasteSubmit.
    await deliverInitialPromptToSession(backend, 's1', 'do the thing');

    expect(writeSeqSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).not.toHaveBeenCalled();
    // No bracketed-paste markers; body + CR delivered together.
    expect(backend.getWrittenText('s1')).toBe('do the thing\r');
  });

  test('bracketed-paste mode wraps the body and submits Enter after the closing marker', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s2', 'claude');
    const writeSeqSpy = vi.spyOn(backend, 'writeSequence');
    const writeSpy = vi.spyOn(backend, 'write');
    const sleep = vi.fn(async (_ms: number) => {});

    await deliverInitialPromptToSession(backend, 's2', 'submit me', {
      bracketedPaste: true,
      submitDelayMs: 120,
      sleep,
    });

    // The body is wrapped in ANSI bracketed-paste markers and delivered as
    // one block; the Enter is a separate write after the closing marker, so
    // a UI that supports bracketed paste parses it as a keystroke.
    expect(writeSeqSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(120);

    const block = decoder.decode(concatPayloads(writeSeqSpy.mock.calls[0][1]));
    expect(block).toBe('\x1b[200~submit me\x1b[201~');
    // The separate write delivers exactly the Enter (CR, 0x0d) byte.
    expect(Array.from(writeSpy.mock.calls[0][1])).toEqual([0x0d]);

    // Ordering: paste block -> delay -> Enter.
    expect(writeSeqSpy.mock.invocationCallOrder[0]).toBeLessThan(
      sleep.mock.invocationCallOrder[0],
    );
    expect(sleep.mock.invocationCallOrder[0]).toBeLessThan(
      writeSpy.mock.invocationCallOrder[0],
    );

    // End-to-end the session receives the wrapped prompt then the CR.
    expect(backend.getWrittenText('s2')).toBe('\x1b[200~submit me\x1b[201~\r');
  });

  test('bracketed-paste mode chunks a large prompt between the markers', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s3', 'claude');
    const writeSeqSpy = vi.spyOn(backend, 'writeSequence');
    const large = 'x'.repeat(200_000);
    const sleep = vi.fn(async (_ms: number) => {});

    await deliverInitialPromptToSession(backend, 's3', large, {
      bracketedPaste: true,
      submitDelayMs: 0,
      sleep,
    });

    expect(sleep).toHaveBeenCalledWith(0);
    // Inspect the writeSequence payloads directly: the opening marker first,
    // the closing marker last, and the body split into multiple
    // INITIAL_PROMPT_CHUNK_BYTES chunks in between.
    const payloads = writeSeqSpy.mock.calls[0][1];
    expect(decoder.decode(payloads[0])).toBe('\x1b[200~');
    expect(decoder.decode(payloads[payloads.length - 1])).toBe('\x1b[201~');
    const bodyChunks = payloads.slice(1, -1);
    expect(bodyChunks.length).toBeGreaterThan(1);
    expect(bodyChunks.every((c) => c.length <= INITIAL_PROMPT_CHUNK_BYTES)).toBe(true);
    expect(backend.getWrittenText('s3')).toBe(`\x1b[200~${large}\x1b[201~\r`);
  });

  test('bracketed-paste mode strips paste markers embedded in the prompt body', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s4', 'claude');
    const sleep = vi.fn(async (_ms: number) => {});

    // A prompt that itself contains bracketed-paste markers must not be able
    // to prematurely close the synthetic paste — the markers are stripped.
    const hostile = 'before\x1b[201~after\x1b[200~end';
    await deliverInitialPromptToSession(backend, 's4', hostile, {
      bracketedPaste: true,
      submitDelayMs: 0,
      sleep,
    });

    expect(backend.getWrittenText('s4')).toBe('\x1b[200~beforeafterend\x1b[201~\r');
  });

  test('bracketed-paste mode uses the default submit delay when none is given', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s5', 'claude');
    const sleep = vi.fn(async (_ms: number) => {});

    await deliverInitialPromptToSession(backend, 's5', 'hi', {
      bracketedPaste: true,
      sleep,
    });

    expect(DEFAULT_PROMPT_SUBMIT_DELAY_MS).toBe(500);
    expect(sleep).toHaveBeenCalledWith(500);
    expect(backend.getWrittenText('s5')).toBe('\x1b[200~hi\x1b[201~\r');
  });

  test('bracketed-paste mode waits for paste-mode enable, not just the painted composer', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s6', 'claude');
    const writeSeqSpy = vi.spyOn(backend, 'writeSequence');
    const writeSpy = vi.spyOn(backend, 'write');
    let sleepCalls = 0;
    const sleep = vi.fn(async (_ms: number) => {
      sleepCalls += 1;
      if (sleepCalls === 1) {
        // The composer can paint before Claude Code enables bracketed-paste
        // handling; this must not release the paste block.
        backend.emit('s6', COMPOSER_PAINT);
      } else if (sleepCalls === 2) {
        backend.emit('s6', '\x1b[?2004h');
      }
    });

    await deliverInitialPromptToSession(backend, 's6', 'ready submit', {
      bracketedPaste: true,
      waitForReady: true,
      readyTimeoutMs: DEFAULT_PROMPT_READY_TIMEOUT_MS,
      readyPollMs: 10,
      submitDelayMs: 0,
      sleep,
    });

    expect(sleep.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(sleep).toHaveBeenCalledWith(10);
    expect(writeSeqSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSeqSpy.mock.invocationCallOrder[0]).toBeGreaterThan(
      sleep.mock.invocationCallOrder[1],
    );
    expect(backend.getWrittenText('s6')).toBe('\x1b[200~ready submit\x1b[201~\r');
  });

  test('bracketed-paste ready wait proceeds after timeout if paste-mode enable never appears', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-timeout', 'claude');
    const writeSeqSpy = vi.spyOn(backend, 'writeSequence');
    const sleep = vi.fn(async (_ms: number) => {
      backend.emit('s-timeout', COMPOSER_PAINT);
    });

    await deliverInitialPromptToSession(backend, 's-timeout', 'timeout submit', {
      bracketedPaste: true,
      waitForReady: true,
      readyTimeoutMs: 25,
      readyPollMs: 10,
      submitDelayMs: 0,
      sleep,
    });

    expect(sleep).toHaveBeenCalled();
    expect(writeSeqSpy).toHaveBeenCalledTimes(1);
    expect(backend.getWrittenText('s-timeout')).toBe('\x1b[200~timeout submit\x1b[201~\r');
  });

  test('paste-readiness timeout notes paste_readiness_timeout and still delivers (#3310)', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-timeout-metrics', 'claude');
    const metrics = new LaunchOutcomeMetrics();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sleep = vi.fn(async (_ms: number) => {});

    try {
      await deliverInitialPromptToSession(backend, 's-timeout-metrics', 'timeout submit', {
        bracketedPaste: true,
        waitForReady: true,
        readyTimeoutMs: 25,
        readyPollMs: 10,
        submitDelayMs: 0,
        sleep,
        agentType: 'claude-code',
        launchOutcomeMetrics: metrics,
      });

      expect(backend.getWrittenText('s-timeout-metrics')).toBe('\x1b[200~timeout submit\x1b[201~\r');
      expect(metrics.snapshot().byAgentType[0]).toEqual({
        agentType: 'claude-code',
        attempts: 0,
        successes: 0,
        failures: 0,
        failureRate: 0,
        lastFailureReason: PASTE_READINESS_TIMEOUT_REASON,
      });
      metrics.record({ agentType: 'claude-code', outcome: 'success' });
      expect(metrics.snapshot().byAgentType[0]).toEqual({
        agentType: 'claude-code',
        attempts: 1,
        successes: 1,
        failures: 0,
        failureRate: 0,
        lastFailureReason: PASTE_READINESS_TIMEOUT_REASON,
      });
      expect(warn.mock.calls.flat().join('\n')).toMatch(/paste-readiness wait timed out/);
    } finally {
      warn.mockRestore();
    }
  });

  test('paste-readiness timeout records through the process bind when no sink is injected (#3310)', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-timeout-bound', 'claude');
    const metrics = new LaunchOutcomeMetrics();
    bindLaunchOutcomeMetrics(metrics);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sleep = vi.fn(async (_ms: number) => {});

    try {
      await deliverInitialPromptToSession(backend, 's-timeout-bound', 'timeout submit', {
        bracketedPaste: true,
        waitForReady: true,
        readyTimeoutMs: 25,
        readyPollMs: 10,
        submitDelayMs: 0,
        sleep,
        agentType: 'claude-code',
      });
      expect(metrics.snapshot().byAgentType[0]?.lastFailureReason).toBe(
        PASTE_READINESS_TIMEOUT_REASON,
      );
    } finally {
      bindLaunchOutcomeMetrics(undefined);
      warn.mockRestore();
    }
  });

  test('paste-readiness timeout without agentType still delivers and skips the metric (#3310)', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-timeout-no-type', 'claude');
    const metrics = new LaunchOutcomeMetrics();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sleep = vi.fn(async (_ms: number) => {});

    try {
      await deliverInitialPromptToSession(backend, 's-timeout-no-type', 'timeout submit', {
        bracketedPaste: true,
        waitForReady: true,
        readyTimeoutMs: 25,
        readyPollMs: 10,
        submitDelayMs: 0,
        sleep,
        launchOutcomeMetrics: metrics,
      });

      expect(backend.getWrittenText('s-timeout-no-type')).toBe('\x1b[200~timeout submit\x1b[201~\r');
      expect(metrics.snapshot()).toEqual(expect.objectContaining({
        totalAttempts: 0,
        byAgentType: [],
      }));
    } finally {
      warn.mockRestore();
    }
  });

  test('a ready paste wait does not record paste_readiness_timeout (#3310)', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-ready-metrics', 'claude');
    const metrics = new LaunchOutcomeMetrics();
    const sleep = vi.fn(async (_ms: number) => {
      backend.emit('s-ready-metrics', `\x1b[?2004h${COMPOSER_PAINT}`);
    });

    await deliverInitialPromptToSession(backend, 's-ready-metrics', 'go', {
      bracketedPaste: true,
      waitForReady: true,
      readyTimeoutMs: DEFAULT_PROMPT_READY_TIMEOUT_MS,
      readyPollMs: 10,
      readySettleMs: 0,
      submitDelayMs: 0,
      sleep,
      agentType: 'claude-code',
      launchOutcomeMetrics: metrics,
    });

    expect(metrics.snapshot()).toEqual(expect.objectContaining({
      totalAttempts: 0,
      byAgentType: [],
    }));
    expect(backend.getWrittenText('s-ready-metrics')).toContain('go');
  });
});

describe('resolveBracketedPasteSubmit', () => {
  test('explicit boolean wins over the env var', () => {
    expect(resolveBracketedPasteSubmit(false, { [PROMPT_BRACKETED_PASTE_ENV]: '1' })).toBe(false);
    expect(resolveBracketedPasteSubmit(true, { [PROMPT_BRACKETED_PASTE_ENV]: '0' })).toBe(true);
  });

  test('falls back to the env var, recognising every documented token', () => {
    for (const off of ['0', 'false', 'no', 'off']) {
      expect(resolveBracketedPasteSubmit(undefined, { [PROMPT_BRACKETED_PASTE_ENV]: off })).toBe(false);
    }
    for (const on of ['1', 'true', 'yes', 'on']) {
      expect(resolveBracketedPasteSubmit(undefined, { [PROMPT_BRACKETED_PASTE_ENV]: on })).toBe(true);
    }
  });

  test('normalises case and surrounding whitespace in the env value', () => {
    expect(resolveBracketedPasteSubmit(undefined, { [PROMPT_BRACKETED_PASTE_ENV]: '  FALSE  ' })).toBe(false);
    expect(resolveBracketedPasteSubmit(undefined, { [PROMPT_BRACKETED_PASTE_ENV]: 'On' })).toBe(true);
  });

  test('defaults to enabled when there is no explicit value or env var', () => {
    expect(resolveBracketedPasteSubmit(undefined, {})).toBe(true);
    // An unrecognised env value falls through to the default rather than
    // silently disabling the fix.
    expect(resolveBracketedPasteSubmit(undefined, { [PROMPT_BRACKETED_PASTE_ENV]: 'garbage' })).toBe(true);
  });
});

describe('isBracketedPasteModeEnabled', () => {
  const encoder = new TextEncoder();
  test('returns true when the DECSET sequence appears anywhere in the raw bytes', () => {
    expect(isBracketedPasteModeEnabled(encoder.encode('boot\x1b[?2004hready'))).toBe(true);
    // Sequence at end-of-buffer (after the visual composer has painted) still matches.
    expect(isBracketedPasteModeEnabled(encoder.encode('Claude Code\n❯ \x1b[?2004h'))).toBe(true);
  });
  test('returns false on a painted composer that has not yet enabled paste mode', () => {
    // This is exactly the race the new detector exists to close: visually
    // ready but paste-mode-disable would still misparse ESC[200~ as content.
    expect(isBracketedPasteModeEnabled(encoder.encode('Claude Code\n❯ '))).toBe(false);
    expect(isBracketedPasteModeEnabled(encoder.encode(''))).toBe(false);
  });
});

describe('isClaudeBusyOrResponding', () => {
  const encoder = new TextEncoder();
  test('detects the streaming-response "esc to interrupt" indicator', () => {
    expect(isClaudeBusyOrResponding(encoder.encode('Generating… esc to interrupt'))).toBe(true);
    expect(isClaudeBusyOrResponding(encoder.encode('Generating… Esc to interrupt'))).toBe(true);
    expect(isClaudeBusyOrResponding(encoder.encode('Generating… ESC to interrupt'))).toBe(true);
  });
  test('detects numbered permission-prompt options', () => {
    expect(isClaudeBusyOrResponding(encoder.encode('Allow tool?\n❯ 1. Yes\n  2. No'))).toBe(true);
    expect(isClaudeBusyOrResponding(encoder.encode('  1. Allow once\n  2. Deny'))).toBe(true);
    expect(isClaudeBusyOrResponding(encoder.encode('  1. Approve\n  2. Reject'))).toBe(true);
  });
  test('returns false for an idle composer or empty display', () => {
    // The exact state the retry loop must be willing to resend into:
    // composer painted with no busy / response indicators.
    expect(isClaudeBusyOrResponding(encoder.encode('Claude Code\n❯ '))).toBe(false);
    expect(isClaudeBusyOrResponding(encoder.encode(''))).toBe(false);
  });
  test('does not false-positive on bare numbers or the ❯ glyph', () => {
    // The permission-prompt regex is intentionally narrow (must follow a
    // line break, must match Yes/Allow/Approve/Continue) so prompts that
    // mention "1." in passing or echo the composer cursor do not trip it.
    expect(isClaudeBusyOrResponding(encoder.encode('see step 1. then step 2.'))).toBe(false);
    expect(isClaudeBusyOrResponding(encoder.encode('❯ '))).toBe(false);
  });

  test('detects Grok Thinking chrome (hook-silent busy sessions)', () => {
    expect(isClaudeBusyOrResponding(encoder.encode('┃◆ Thinking…┃'))).toBe(true);
    expect(isClaudeBusyOrResponding(encoder.encode('Thinking...'))).toBe(true);
    expect(isClaudeBusyOrResponding(encoder.encode('Allow once\nNo, and tell Grok what to do differently'))).toBe(true);
  });
});

describe('deliverInitialPromptToSession with awaitSubmit', () => {
  test('sends exactly one Enter when awaitSubmit confirms on the first attempt', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-confirm', 'claude');
    const writeSpy = vi.spyOn(backend, 'write');
    const sleep = vi.fn(async (_ms: number) => {});
    const awaitSubmit = vi.fn(async (_timeoutMs: number) => true);

    const result = await deliverInitialPromptToSession(backend, 's-confirm', 'go', {
      bracketedPaste: true,
      submitDelayMs: 0,
      submitRetries: 2,
      submitConfirmTimeoutMs: 1234,
      sleep,
      awaitSubmit,
    });

    // One Enter total — no retry needed when the hook ack arrives.
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(Array.from(writeSpy.mock.calls[0][1])).toEqual([0x0d]);
    expect(awaitSubmit).toHaveBeenCalledTimes(1);
    expect(awaitSubmit).toHaveBeenCalledWith(1234);
    expect(result).toEqual({ status: 'confirmed', confirmationAttempts: 1, enterWrites: 1 });
  });

  test('resends Enter on every timeout up to submitRetries, then stops', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-retry-all', 'claude');
    const writeSpy = vi.spyOn(backend, 'write');
    const sleep = vi.fn(async (_ms: number) => {});
    // Three awaits expected: initial submit + two retry loops. All return
    // false so the launch falls through after exhausting submitRetries.
    const awaitSubmit = vi.fn(async (_timeoutMs: number) => false);

    const result = await deliverInitialPromptToSession(backend, 's-retry-all', 'go', {
      bracketedPaste: true,
      submitDelayMs: 0,
      submitRetries: 2,
      submitConfirmTimeoutMs: 50,
      sleep,
      awaitSubmit,
    });

    // 1 initial Enter + submitRetries (2) resends = 3 Enter writes total.
    expect(writeSpy).toHaveBeenCalledTimes(3);
    for (const call of writeSpy.mock.calls) {
      expect(Array.from(call[1])).toEqual([0x0d]);
    }
    // `submitRetries + 1` awaits — one per loop iteration.
    expect(awaitSubmit).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ status: 'unconfirmed', confirmationAttempts: 3, enterWrites: 3 });
  });

  test('with submitRetries=0, awaits once but never resends Enter', async () => {
    // Regression guard for the "skip the retries entirely" caller intent:
    // the helper still issues exactly one confirmation await (so a hook
    // that does arrive is observed), but writes no retry Enter.
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-no-retry', 'claude');
    const writeSpy = vi.spyOn(backend, 'write');
    const sleep = vi.fn(async (_ms: number) => {});
    const awaitSubmit = vi.fn(async (_timeoutMs: number) => false);

    const result = await deliverInitialPromptToSession(backend, 's-no-retry', 'go', {
      bracketedPaste: true,
      submitDelayMs: 0,
      submitRetries: 0,
      submitConfirmTimeoutMs: 5,
      sleep,
      awaitSubmit,
    });

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(awaitSubmit).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: 'unconfirmed', confirmationAttempts: 1, enterWrites: 1 });
  });


  test('skips the retry Enter when the post-await display shows Claude is busy', async () => {
    // The hazard: the initial Enter actually submitted the prompt, but the
    // `UserPromptSubmit` hook is slow to round-trip. A blind retry at the
    // confirm timeout could confirm a tool-permission dialog that has
    // since appeared. When the captured display proves Claude has already
    // accepted the prompt, treat the submission as confirmed and stop.
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-busy', 'claude');
    const writeSpy = vi.spyOn(backend, 'write');
    const sleep = vi.fn(async (_ms: number) => {});
    const awaitSubmit = vi.fn(async () => {
      // Between the initial Enter and the would-be retry, Claude starts
      // streaming — the display now carries the "esc to interrupt" marker.
      backend.emit('s-busy', ' (esc to interrupt) ');
      return false;
    });

    const result = await deliverInitialPromptToSession(backend, 's-busy', 'go', {
      bracketedPaste: true,
      submitDelayMs: 0,
      submitRetries: 2,
      submitConfirmTimeoutMs: 5,
      sleep,
      awaitSubmit,
    });

    // Only the initial Enter — no retry written despite the timed-out await.
    expect(writeSpy).toHaveBeenCalledTimes(1);
    // Exactly one confirmation attempt; the busy check short-circuits the loop.
    expect(awaitSubmit).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: 'assumed-submitted', confirmationAttempts: 1, enterWrites: 1 });
  });

  test('stops resending the moment awaitSubmit returns true', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-retry-mid', 'claude');
    const writeSpy = vi.spyOn(backend, 'write');
    const sleep = vi.fn(async (_ms: number) => {});
    // First await times out; second confirms — so we expect 2 Enter writes total.
    let calls = 0;
    const awaitSubmit = vi.fn(async (_timeoutMs: number) => {
      calls += 1;
      return calls >= 2;
    });

    const result = await deliverInitialPromptToSession(backend, 's-retry-mid', 'go', {
      bracketedPaste: true,
      submitDelayMs: 0,
      submitRetries: 3,
      submitConfirmTimeoutMs: 10,
      sleep,
      awaitSubmit,
    });

    // Initial Enter + 1 retry = 2 writes; the second await returns true so
    // the loop exits before a third Enter is sent.
    expect(writeSpy).toHaveBeenCalledTimes(2);
    expect(awaitSubmit).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ status: 'confirmed', confirmationAttempts: 2, enterWrites: 2 });
  });

  test('without awaitSubmit, sends exactly one Enter (open-loop, prior behaviour)', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-no-await', 'claude');
    const writeSpy = vi.spyOn(backend, 'write');
    const sleep = vi.fn(async (_ms: number) => {});

    const result = await deliverInitialPromptToSession(backend, 's-no-await', 'go', {
      bracketedPaste: true,
      submitDelayMs: 0,
      sleep,
    });

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(Array.from(writeSpy.mock.calls[0][1])).toEqual([0x0d]);
    expect(result).toEqual({ status: 'open-loop', confirmationAttempts: 0, enterWrites: 1 });
  });

  test('exposes documented defaults for submit confirmation tuning', () => {
    expect(DEFAULT_PROMPT_SUBMIT_CONFIRM_TIMEOUT_MS).toBe(2_000);
    expect(DEFAULT_PROMPT_SUBMIT_RETRIES).toBe(2);
    expect(DEFAULT_PROMPT_READY_SETTLE_MS).toBe(1_500);
  });
});

describe('toPromptDeliveryHealth (#2792)', () => {
  const observedAt = new Date('2026-09-02T12:00:00.000Z');

  test('confirmed delivery carries no failure reason', () => {
    expect(
      toPromptDeliveryHealth(
        { status: 'confirmed', confirmationAttempts: 1, enterWrites: 1 },
        observedAt,
      ),
    ).toEqual({
      status: 'confirmed',
      confirmationAttempts: 1,
      enterWrites: 1,
      observedAt: '2026-09-02T12:00:00.000Z',
    });
  });

  test('open-loop delivery carries no failure reason', () => {
    const health = toPromptDeliveryHealth(
      { status: 'open-loop', confirmationAttempts: 0, enterWrites: 1 },
      observedAt,
    );
    expect(health.failureReason).toBeUndefined();
    expect(health.status).toBe('open-loop');
  });

  test('assumed-submitted maps to the assumed-after-timeout reason', () => {
    expect(
      toPromptDeliveryHealth(
        { status: 'assumed-submitted', confirmationAttempts: 3, enterWrites: 2 },
        observedAt,
      ),
    ).toEqual({
      status: 'assumed-submitted',
      confirmationAttempts: 3,
      enterWrites: 2,
      observedAt: '2026-09-02T12:00:00.000Z',
      failureReason: 'submit-assumed-after-timeout',
    });
  });

  test('unconfirmed maps to the not-confirmed reason', () => {
    expect(
      toPromptDeliveryHealth(
        { status: 'unconfirmed', confirmationAttempts: 3, enterWrites: 3 },
        observedAt,
      ).failureReason,
    ).toBe('submit-not-confirmed');
  });

  test('is deterministic for the same result and clock', () => {
    const result = { status: 'assumed-submitted' as const, confirmationAttempts: 2, enterWrites: 2 };
    expect(toPromptDeliveryHealth(result, observedAt)).toEqual(
      toPromptDeliveryHealth(result, observedAt),
    );
  });

  test('records the observed time as an ISO-8601 string', () => {
    const health = toPromptDeliveryHealth(
      { status: 'confirmed', confirmationAttempts: 1, enterWrites: 1 },
      observedAt,
    );
    expect(health.observedAt).toBe(observedAt.toISOString());
  });
});

describe('waitForReady needs paste-mode AND a painted composer (#2977)', () => {
  test('the ESC[?2004h DECSET alone does not release the paste block', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-pasteready', 'claude');
    // Record the state of the world at the moment the paste is written, so the
    // assertion is about intent — "the composer was up first" — rather than
    // about how many times the ready loop happened to poll.
    let composerPainted = false;
    let composerPaintedAtWrite: boolean | undefined;
    const originalWriteSequence = backend.writeSequence.bind(backend);
    const writeSeqSpy = vi.spyOn(backend, 'writeSequence').mockImplementation(async (...args) => {
      composerPaintedAtWrite ??= composerPainted;
      return originalWriteSequence(...args);
    });
    let polls = 0;
    const sleep = vi.fn(async (_ms: number) => {
      polls += 1;
      // Claude Code emits the DECSET during terminal setup and then spends
      // seconds loading, dropping everything written in that window. Emit it
      // alone first, and only paint the composer later.
      if (polls === 1) backend.emit('s-pasteready', '\x1b[?2004h');
      if (polls === 4) {
        composerPainted = true;
        backend.emit('s-pasteready', COMPOSER_PAINT);
      }
    });

    await deliverInitialPromptToSession(backend, 's-pasteready', 'go', {
      bracketedPaste: true,
      waitForReady: true,
      readyTimeoutMs: DEFAULT_PROMPT_READY_TIMEOUT_MS,
      readyPollMs: 10,
      readySettleMs: 0,
      submitDelayMs: 0,
      sleep,
    });

    expect(writeSeqSpy).toHaveBeenCalledTimes(1);
    expect(composerPaintedAtWrite).toBe(true);
  });

  test('the settle cushion is awaited after both signals, before the paste', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-settle', 'claude');
    const writeSeqSpy = vi.spyOn(backend, 'writeSequence');
    const sleep = vi.fn(async (_ms: number) => {
      backend.emit('s-settle', `\x1b[?2004h${COMPOSER_PAINT}`);
    });

    await deliverInitialPromptToSession(backend, 's-settle', 'go', {
      bracketedPaste: true,
      waitForReady: true,
      readyTimeoutMs: DEFAULT_PROMPT_READY_TIMEOUT_MS,
      readyPollMs: 10,
      readySettleMs: 1234,
      submitDelayMs: 0,
      sleep,
    });

    expect(sleep).toHaveBeenCalledWith(1234);
    const settleCall = sleep.mock.calls.findIndex(([ms]) => ms === 1234);
    expect(writeSeqSpy.mock.invocationCallOrder[0]).toBeGreaterThan(
      sleep.mock.invocationCallOrder[settleCall],
    );
  });

  test('a timed-out ready wait skips the settle cushion and still delivers', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-nosettle', 'claude');
    const sleep = vi.fn(async (_ms: number) => {});

    await deliverInitialPromptToSession(backend, 's-nosettle', 'go', {
      bracketedPaste: true,
      waitForReady: true,
      readyTimeoutMs: 25,
      readyPollMs: 10,
      readySettleMs: 9_999,
      submitDelayMs: 0,
      sleep,
    });

    expect(sleep).not.toHaveBeenCalledWith(9_999);
    expect(backend.getWrittenText('s-nosettle')).toBe('\x1b[200~go\x1b[201~\r');
  });

  test('a blocking startup dialog is not treated as ready and fails closed on timeout (#3295)', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-trust', 'claude');
    backend.emit(
      's-trust',
      '\x1b[?2004hWARNING: Bypass Permissions mode\n❯ No, exit\n  Yes, I accept',
    );
    const writeSeqSpy = vi.spyOn(backend, 'writeSequence');
    const sleep = vi.fn(async (_ms: number) => {});
    const metrics = new LaunchOutcomeMetrics();

    await expect(
      deliverInitialPromptToSession(backend, 's-trust', 'go', {
        bracketedPaste: true,
        waitForReady: true,
        readyTimeoutMs: 25,
        readyPollMs: 10,
        readySettleMs: 0,
        submitDelayMs: 0,
        sleep,
        agentType: 'claude-code',
        launchOutcomeMetrics: metrics,
        isBlocked: (bytes) => new TextDecoder().decode(bytes).includes('Yes, I accept'),
        onBlocked: async () => {},
      }),
    ).rejects.toBeInstanceOf(PromptDeliveryBlockedError);
    expect(writeSeqSpy).not.toHaveBeenCalled();
    expect(metrics.snapshot()).toEqual(expect.objectContaining({
      totalAttempts: 0,
      byAgentType: [],
    }));
  });

  test('onBlocked runs while the dialog is up, then paste waits for the composer (#3295)', async () => {
    const backend = new FakeTerminalBackend();
    await backend.createSession('s-dismiss', 'claude');
    const blockedCalls: number[] = [];
    let polls = 0;
    const sleep = vi.fn(async (_ms: number) => {
      polls += 1;
      if (polls === 1) {
        backend.emit('s-dismiss', '\x1b[?2004h❯ No, exit\n  Yes, I trust this folder');
      }
      if (polls === 3) {
        // Production captureBytes is an append-only PTY ring: dialog labels
        // remain after the composer paints.
        backend.emit('s-dismiss', `\x1b[?2004h${COMPOSER_PAINT}`);
      }
    });

    await deliverInitialPromptToSession(backend, 's-dismiss', 'go', {
      bracketedPaste: true,
      waitForReady: true,
      readyTimeoutMs: DEFAULT_PROMPT_READY_TIMEOUT_MS,
      readyPollMs: 10,
      readySettleMs: 0,
      submitDelayMs: 0,
      sleep,
      isBlocked: (bytes) => {
        const text = new TextDecoder().decode(bytes);
        return text.includes('Yes, I trust this folder') && !text.includes('shift+tab');
      },
      onBlocked: async () => {
        blockedCalls.push(polls);
      },
    });

    expect(blockedCalls.length).toBeGreaterThan(0);
    expect(backend.getWrittenText('s-dismiss')).toContain('go');
  });
});

describe('isClaudeComposerReady (#2977)', () => {
  const encode = (text: string) => new TextEncoder().encode(text);

  test('matches the footer even though each word carries its own cursor escape', () => {
    // Verbatim shape of a real Claude Code footer capture.
    expect(isClaudeComposerReady(encode(COMPOSER_PAINT))).toBe(true);
  });

  test('matches the default "? for shortcuts" footer', () => {
    expect(isClaudeComposerReady(encode('❯ \n  ?\x1b[5Gfor\x1b[9Gshortcuts'))).toBe(true);
  });

  test('is false for the boot window — setup escapes with no composer painted', () => {
    expect(isClaudeComposerReady(encode(
      '\x1b[H\x1b[J\x1b7\x1b[r\x1b8\x1b[?25h\x1b[?25l\x1b[?2004h\x1b[?1004h\x1b[?2031h\x1b[>0q\x1b[c',
    ))).toBe(false);
  });
});

describe('resolveGitCommonDirBounded (issue #1526 Phase C / #1528)', () => {
  test('a hung probe times out and degrades to null with a warning', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await resolveGitCommonDirBounded('/some/cwd', {
        timeoutMs: 20,
        resolver: () => new Promise<string | null>(() => { /* hung git probe */ }),
      });
      expect(result).toBeNull();
      expect(warnSpy.mock.calls.some(([msg]) => String(msg).includes('timed out'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('a rejecting probe degrades to null with a warning (never fails the launch)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const result = await resolveGitCommonDirBounded('/some/cwd', {
        timeoutMs: 5_000,
        resolver: () => Promise.reject(new Error('EACCES: probe blew up')),
      });
      expect(result).toBeNull();
      expect(warnSpy.mock.calls.some(([msg]) => String(msg).includes('probe failed'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('a fast probe wins the race and returns its value (settle-once)', async () => {
    const result = await resolveGitCommonDirBounded('/some/cwd', {
      timeoutMs: 5_000,
      resolver: () => Promise.resolve('/some/cwd/.git'),
    });
    expect(result).toBe('/some/cwd/.git');
  });

  test('buildAgentLaunchContext proceeds WITHOUT KOOKR_GIT_COMMON_DIR when the probe hangs', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask('Timeout task', '/repo');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const context = await buildAgentLaunchContext({
        taskStore,
        taskId: task.id,
        cwd: '/repo',
        agentLauncherBinDir: null,
        gitCommonDirTimeoutMs: 20,
        resolveGitCommonDirImpl: () => new Promise<string | null>(() => { /* hung */ }),
      });
      // Degraded launch context: task env still present, git env absent.
      expect(context.env.KOOKR_TASK_ID).toBe(task.id);
      expect(context.env.KOOKR_GIT_COMMON_DIR).toBeUndefined();
      expect(context.permissionAllowlist).toEqual(['Bash(git *)']);
      expect(warnSpy.mock.calls.some(([msg]) => String(msg).includes('timed out'))).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('injects KOOKR_AGENT_ID from sessionName (RFC PR 1b)', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'p', cwd: '/repo' });
    const context = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: '/repo',
      agentLauncherBinDir: null,
      sessionName: 'kookr-deadbeef',
    });
    expect(context.env.KOOKR_AGENT_ID).toBe('kookr-deadbeef');
    expect(context.env.KOOKR_TASK_ID).toBe(task.id);
  });

  test('injects KOOKR_AGENT_TYPE from explicit option or falls back to task.agentType', async () => {
    const taskStore = new TaskStore();
    const task = taskStore.createTask({ prompt: 'p', cwd: '/repo', agentType: 'claude-code' });
    const fromTask = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: '/repo',
      agentLauncherBinDir: null,
    });
    expect(fromTask.env.KOOKR_AGENT_TYPE).toBe('claude-code');

    const overridden = await buildAgentLaunchContext({
      taskStore,
      taskId: task.id,
      cwd: '/repo',
      agentLauncherBinDir: null,
      agentType: 'agy-cli',
    });
    expect(overridden.env.KOOKR_AGENT_TYPE).toBe('agy-cli');
  });
});

