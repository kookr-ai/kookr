import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGY_HELP_PROBE_TIMEOUT_MS,
  AGY_READY_TIMEOUT_MS,
  AGY_VERSION_PROBE_TIMEOUT_MS,
  AgyCliAdapter,
  AgyLaunchRefusedError,
} from './agy-cli-adapter.js';
import { FakeTerminalBackend } from './fake-terminal-backend.js';
import { LaunchAbortedError } from './launch-abort.js';
import { TaskStore } from '../core/tasks.js';
import type { AgentEvent, EventMeta } from '../core/types.js';

vi.mock('./git-info.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./git-info.js')>();
  return { ...actual, getGitInfo: vi.fn().mockResolvedValue(null) };
});

describe('AgyCliAdapter', () => {
  const tmpDirs: string[] = [];
  let sessionRoot: string;
  let backend: FakeTerminalBackend;
  let taskStore: TaskStore;

  beforeEach(() => {
    sessionRoot = mkdtempSync(join(tmpdir(), 'agy-adapter-test-'));
    tmpDirs.push(sessionRoot);
    backend = new FakeTerminalBackend();
    taskStore = new TaskStore();
  });

  afterEach(() => {
    for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test('preflight reports ok or absent with KOOKR_AGY_BIN metadata', async () => {
    const okAdapter = new AgyCliAdapter(backend, taskStore, {
      probeExec: async () => ({ stdout: '1.5.23\n', stderr: '' }),
    });
    const ok = await okAdapter.preflight();
    expect(ok.kind).toBe('ok');
    if (ok.kind === 'ok') expect(ok.version).toContain('1.5.23');

    const missingAdapter = new AgyCliAdapter(backend, taskStore, {
      agentBin: '/nonexistent/agy',
      probeExec: async () => {
        const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        throw err;
      },
    });
    const missing = await missingAdapter.preflight();
    expect(missing).toMatchObject({
      kind: 'absent',
      configuredVia: 'env',
      envVarName: 'KOOKR_AGY_BIN',
    });
  });

  test('preflight passes agy-sized probe timeouts for both --version and --help', async () => {
    const seen: Array<{ args: readonly string[]; timeout: number }> = [];
    const adapter = new AgyCliAdapter(backend, taskStore, {
      probeExec: async (_file, args, options) => {
        seen.push({ args, timeout: options.timeout });
        if (args[0] === '--version') {
          throw Object.assign(new Error('Command failed: agy --version'), {
            code: null,
            killed: true,
            signal: 'SIGTERM',
          });
        }
        return { stdout: 'Usage: agy\n', stderr: '' };
      },
    });
    const res = await adapter.preflight();
    expect(res.kind).toBe('ok');
    expect(seen).toEqual([
      { args: ['--version'], timeout: AGY_VERSION_PROBE_TIMEOUT_MS },
      { args: ['--help'], timeout: AGY_HELP_PROBE_TIMEOUT_MS },
    ]);
  });

  test('launches with --add-dir (~ prefix), --settings, --model, --effort, --dangerously-skip-permissions, and --resume', async () => {
    const transcriptFile = join(sessionRoot, 'prev-transcript.jsonl');
    writeFileSync(transcriptFile, '{"step_index":0,"type":"USER_INPUT"}\n');

    const adapter = new AgyCliAdapter(backend, taskStore, {
      agentBin: '/usr/local/bin/agy',
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: false,
      promptReadyTimeoutMs: 0,
    });

    const task = taskStore.createTask('Fix bug', '/workspace/repo', undefined, undefined, 'agy-cli');
    const sessionId = await adapter.launch(
      task.id,
      'Fix bug',
      '/workspace/repo',
      { sessionId: 'conv-prev-1', transcriptPath: transcriptFile },
      {
        tmuxName: 'kookr-agy-launch',
        bypassPermissions: true,
        model: 'gemini-4-carbon-low',
        effort: 'medium',
        extraEnv: { RALPH_ITERATION: '2' },
      },
    );

    expect(sessionId).toBe('kookr-agy-launch');
    const spec = backend.sessions.get(sessionId)!.spec;
    expect(spec.command).toBe('/usr/local/bin/agy');
    expect(spec.cwd).toBe('/workspace/repo');
    expect(spec.env?.RALPH_ITERATION).toBe('2');

    const addDirIdx = spec.args.indexOf('--add-dir');
    expect(addDirIdx).toBeGreaterThanOrEqual(0);
    const composedDir = spec.args[addDirIdx + 1];
    expect(composedDir).toContain('~kookr-agy-kookr-agy-launch-');
    expect(existsSync(join(composedDir, '.agents', 'hooks.json'))).toBe(true);
    expect(spec.args).toContain('--settings');
    expect(spec.args).toContain('--dangerously-skip-permissions');
    expect(spec.args).toContain('--model');
    expect(spec.args).toContain('gemini-4-carbon-low');
    expect(spec.args).toContain('--effort');
    expect(spec.args).toContain('medium');
    expect(spec.args).toContain('--resume');
    expect(spec.args).toContain('conv-prev-1');

    // Effective hook settings are exposed while session is active
    const eff = adapter.getEffectiveHookSettings(sessionId);
    expect(eff?.agentType).toBe('agy-cli');
    expect(eff?.settingsPath).toBe(join(composedDir, '.agents', 'hooks.json'));

    // Stopping cleans up ephemeral session dir
    await adapter.stop(sessionId);
    expect(existsSync(composedDir)).toBe(false);
    expect(adapter.getEffectiveHookSettings(sessionId)).toBeUndefined();
  });

  test('defaults to gemini-helium-xhigh and aligns effort without conflicting flags', async () => {
    const adapter = new AgyCliAdapter(backend, taskStore, {
      agentBin: '/usr/local/bin/agy',
      sessionRoot,
      pluginDir: '',
      env: {},
      promptBracketedPaste: false,
      promptReadyTimeoutMs: 0,
    });

    const tDefault = taskStore.createTask('Default launch', '/workspace/repo', undefined, undefined, 'agy-cli');
    const sDefault = await adapter.launch(tDefault.id, 'Default launch', '/workspace/repo', undefined, {
      tmuxName: 'kookr-agy-default-model',
    });
    const defaultArgs = backend.sessions.get(sDefault)!.spec.args;
    expect(defaultArgs[defaultArgs.indexOf('--model') + 1]).toBe('gemini-helium-xhigh');
    expect(defaultArgs).not.toContain('--effort');

    const tMed = taskStore.createTask('Medium effort', '/workspace/repo', undefined, undefined, 'agy-cli');
    const sMed = await adapter.launch(tMed.id, 'Medium effort', '/workspace/repo', undefined, {
      tmuxName: 'kookr-agy-medium-effort',
      effort: 'medium',
    });
    const medArgs = backend.sessions.get(sMed)!.spec.args;
    expect(medArgs[medArgs.indexOf('--model') + 1]).toBe('gemini-helium-medium');
    expect(medArgs[medArgs.indexOf('--effort') + 1]).toBe('medium');

    const tMax = taskStore.createTask('Max effort', '/workspace/repo', undefined, undefined, 'agy-cli');
    const sMax = await adapter.launch(tMax.id, 'Max effort', '/workspace/repo', undefined, {
      tmuxName: 'kookr-agy-max-effort',
      effort: 'max',
    });
    const maxArgs = backend.sessions.get(sMax)!.spec.args;
    expect(maxArgs[maxArgs.indexOf('--model') + 1]).toBe('gemini-helium-xhigh');
    expect(maxArgs[maxArgs.indexOf('--effort') + 1]).toBe('xhigh');

    // Explicit Helium pin with mismatched effort aligns to the model's suffix.
    const tPinned = taskStore.createTask('Pinned Helium', '/workspace/repo', undefined, undefined, 'agy-cli');
    const sPinned = await adapter.launch(tPinned.id, 'Pinned Helium', '/workspace/repo', undefined, {
      tmuxName: 'kookr-agy-pinned-helium',
      model: 'gemini-helium-xhigh',
      effort: 'max',
    });
    const pinnedArgs = backend.sessions.get(sPinned)!.spec.args;
    expect(pinnedArgs[pinnedArgs.indexOf('--model') + 1]).toBe('gemini-helium-xhigh');
    expect(pinnedArgs[pinnedArgs.indexOf('--effort') + 1]).toBe('xhigh');

    // Invalid opts.model falls back to default Helium with effort alignment.
    const tInvalid = taskStore.createTask('Invalid pin', '/workspace/repo', undefined, undefined, 'agy-cli');
    const sInvalid = await adapter.launch(tInvalid.id, 'Invalid pin', '/workspace/repo', undefined, {
      tmuxName: 'kookr-agy-invalid-pin',
      model: 'not-a-real-model',
      effort: 'low',
    });
    const invalidArgs = backend.sessions.get(sInvalid)!.spec.args;
    expect(invalidArgs[invalidArgs.indexOf('--model') + 1]).toBe('gemini-helium-low');
    expect(invalidArgs[invalidArgs.indexOf('--effort') + 1]).toBe('low');

    // --model-tier small (gemini-helium-low) under a configured default effort ('high')
    // must align effort to 'low' so `agy` does not exit 1 on mismatched flags.
    const adapterWithDefaultEffort = new AgyCliAdapter(backend, taskStore, {
      agentBin: '/usr/local/bin/agy',
      sessionRoot,
      pluginDir: '',
      env: {},
      resolveDefaultEffort: () => 'high',
      promptBracketedPaste: false,
      promptReadyTimeoutMs: 0,
    });
    const tSmall = taskStore.createTask('Small tier', '/workspace/repo', undefined, undefined, 'agy-cli');
    const sSmall = await adapterWithDefaultEffort.launch(tSmall.id, 'Small tier', '/workspace/repo', undefined, {
      tmuxName: 'kookr-agy-small-tier-default-effort',
      model: 'gemini-helium-low',
    });
    const smallArgs = backend.sessions.get(sSmall)!.spec.args;
    expect(smallArgs[smallArgs.indexOf('--model') + 1]).toBe('gemini-helium-low');
    expect(smallArgs[smallArgs.indexOf('--effort') + 1]).toBe('low');

    // Non-Helium KOOKR_AGY_MODEL preserves explicit effort (no Helium clamp).
    const adapterWithEnvModel = new AgyCliAdapter(backend, taskStore, {
      agentBin: '/usr/local/bin/agy',
      sessionRoot,
      pluginDir: '',
      env: { KOOKR_AGY_MODEL: 'gemini-4-neon-high' },
      promptBracketedPaste: false,
      promptReadyTimeoutMs: 0,
    });
    const tEnv = taskStore.createTask('Env model', '/workspace/repo', undefined, undefined, 'agy-cli');
    const sEnv = await adapterWithEnvModel.launch(tEnv.id, 'Env model', '/workspace/repo', undefined, {
      tmuxName: 'kookr-agy-env-model-max',
      effort: 'max',
    });
    const envArgs = backend.sessions.get(sEnv)!.spec.args;
    expect(envArgs[envArgs.indexOf('--model') + 1]).toBe('gemini-4-neon-high');
    expect(envArgs[envArgs.indexOf('--effort') + 1]).toBe('max');
  });

  test('auto-dismisses workspace trust prompt and refuses blocking auth screen', async () => {
    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: false,
      promptReadyTimeoutMs: 0,
    });
    const task = taskStore.createTask('Auth test', '/workspace/repo', undefined, undefined, 'agy-cli');
    const origCreate = backend.createSession.bind(backend);
    backend.createSession = async (spec) => {
      await origCreate(spec);
      backend.emit(spec.id, 'Please sign in with Google to continue');
    };
    await expect(adapter.launch(task.id, 'Auth test', '/workspace/repo')).rejects.toThrow(
      AgyLaunchRefusedError,
    );
  });

  test('injectHookEvent handles parentage, subagent isolation, lastMessage enrichment, and transcript token accounting', async () => {
    const transcriptFile = join(sessionRoot, 'transcript_full.jsonl');
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          model: 'gemini-4-carbon-low',
          input_tokens: 5000,
          cache_read_tokens: 1200,
          output_tokens: 250,
          content: 'All tests are now green.',
        }),
      ].join('\n') + '\n',
    );

    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: false,
      promptReadyTimeoutMs: 0,
    });

    const events: Array<{ event: AgentEvent; meta: EventMeta }> = [];
    adapter.onEvent((_tmux, event, meta) => events.push({ event, meta }));

    const task = taskStore.createTask('Run tests', '/workspace/repo', undefined, undefined, 'agy-cli');
    const sessionId = await adapter.launch(task.id, 'Run tests', '/workspace/repo', undefined, {
      tmuxName: 'kookr-agy-hooks',
    });

    // 1. Parent SessionStart
    const r1 = adapter.injectHookEvent(
      sessionId,
      JSON.stringify({
        conversationId: 'conv-parent-1',
        rootConversationId: 'conv-parent-1',
        hookEventName: 'SessionStart',
        cwd: '/workspace/repo',
        modelName: 'gemini-4-carbon-low',
        transcriptPath: transcriptFile,
      }),
    );
    expect(r1).toMatchObject({ parseStatus: 'ok', parentage: 'parent' });
    expect(taskStore.getTask(task.id)?.sessions[0].claudeSessionId).toBe('conv-parent-1');

    // 2. Subagent PreToolUse (conversationId !== rootConversationId -> child)
    const r2 = adapter.injectHookEvent(
      sessionId,
      JSON.stringify({
        conversationId: 'conv-subagent-9',
        rootConversationId: 'conv-parent-1',
        hookEventName: 'PreToolUse',
        cwd: '/workspace/repo',
        toolCall: { id: 'c1', name: 'read_file', args: { Path: '/workspace/repo/a.ts' } },
      }),
    );
    expect(r2).toMatchObject({ parseStatus: 'ok', parentage: 'child' });

    // 3. Parent Stop -> enriches lastMessage from transcript + updates tokenUsage
    const r3 = adapter.injectHookEvent(
      sessionId,
      JSON.stringify({
        conversationId: 'conv-parent-1',
        rootConversationId: 'conv-parent-1',
        hookEventName: 'Stop',
        cwd: '/workspace/repo',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        transcriptPath: transcriptFile,
      }),
    );
    expect(r3).toMatchObject({ parseStatus: 'ok', parentage: 'parent' });
    const stopEv = events.find((e) => e.event.type === 'stop');
    expect(stopEv?.event).toMatchObject({
      type: 'stop',
      lastMessage: 'All tests are now green.',
    });

    // Stop flushes token usage synchronously before returning
    await adapter.stop(sessionId);
    expect(taskStore.getTask(task.id)?.tokenUsage).toEqual({
      inputTokens: 5000,
      outputTokens: 250,
      cacheReadTokens: 1200,
      cacheWriteTokens: 0,
      costUsd: 0,
      model: 'gemini-4-carbon-low',
    });
  });

  test('carries early SessionStart conversationId and transcriptPath into addSession when hook fires during boot', async () => {
    const transcriptFile = join(sessionRoot, 'early-transcript.jsonl');
    writeFileSync(transcriptFile, '{"step_index":0,"type":"USER_INPUT"}\n');

    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: false,
      promptReadyTimeoutMs: 0,
    });
    const task = taskStore.createTask('Boot race test', '/workspace/repo', undefined, undefined, 'agy-cli');
    const origCreate = backend.createSession.bind(backend);
    backend.createSession = async (spec) => {
      await origCreate(spec);
      // Simulate SessionStart arriving from hook watcher before launch() calls taskStore.addSession().
      adapter.injectHookEvent(
        spec.id,
        JSON.stringify({
          conversationId: 'conv-early-1',
          rootConversationId: 'conv-early-1',
          hookEventName: 'SessionStart',
          cwd: '/workspace/repo',
          modelName: 'gemini-4-carbon-low',
          transcriptPath: transcriptFile,
        }),
      );
    };

    const sessionId = await adapter.launch(task.id, 'Boot race test', '/workspace/repo', undefined, {
      tmuxName: 'kookr-agy-early',
    });
    expect(sessionId).toBe('kookr-agy-early');
    const persisted = taskStore.getTask(task.id)?.sessions[0];
    expect(persisted?.claudeSessionId).toBe('conv-early-1');
    expect(persisted?.transcriptPath).toBe(transcriptFile);
  });

  test('refreshes git info when PostToolUse run_command switches branches, and cleans up sessionDir on createSession failure', async () => {
    const { getGitInfo } = await import('./git-info.js');
    const getGitInfoMock = vi.mocked(getGitInfo);
    getGitInfoMock.mockClear();

    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: false,
      promptReadyTimeoutMs: 0,
    });
    const task = taskStore.createTask('Git branch test', '/home/user/repo', undefined, undefined, 'agy-cli');
    const sessionId = await adapter.launch(task.id, 'Git branch test', '/home/user/repo', undefined, {
      tmuxName: 'kookr-agy-git',
    });
    getGitInfoMock.mockClear();

    adapter.injectHookEvent(
      sessionId,
      JSON.stringify({
        conversationId: 'conv-git-1',
        rootConversationId: 'conv-git-1',
        hookEventName: 'SessionStart',
        cwd: '/home/user/repo',
      }),
    );
    adapter.injectHookEvent(
      sessionId,
      JSON.stringify({
        conversationId: 'conv-git-1',
        rootConversationId: 'conv-git-1',
        hookEventName: 'PostToolUse',
        cwd: '/home/user/repo',
        toolCall: { id: 'g1', name: 'run_command', args: { CommandLine: 'git checkout -b feat/new' } },
        result: 'Switched to a new branch',
      }),
    );
    expect(getGitInfoMock).toHaveBeenCalledWith('/home/user/repo');
    await adapter.stop(sessionId);

    // Failed createSession must clean up ephemeral sessionDir and maps.
    const failingBackend = new FakeTerminalBackend();
    failingBackend.createSession = async () => {
      throw new Error('dtach spawn failed');
    };
    const failAdapter = new AgyCliAdapter(failingBackend, taskStore, {
      sessionRoot,
      pluginDir: '',
    });
    const t2 = taskStore.createTask('Fail launch', '/home/user/repo', undefined, undefined, 'agy-cli');
    await expect(
      failAdapter.launch(t2.id, 'Fail launch', '/home/user/repo', undefined, {
        tmuxName: 'kookr-agy-fail',
      }),
    ).rejects.toThrow('dtach spawn failed');
    expect(failAdapter.getEffectiveHookSettings('kookr-agy-fail')).toBeUndefined();
  });

  test('injectHookEvent never throws on malformed JSON', () => {
    const adapter = new AgyCliAdapter(backend, taskStore, { sessionRoot, pluginDir: '' });
    const res = adapter.injectHookEvent('kookr-agy-bad', '{not json');
    expect(res.parseStatus).toBe('malformed');
  });

  test('default readiness budget waits past 20 s for slow cold boot without premature paste', async () => {
    expect(AGY_READY_TIMEOUT_MS).toBe(90_000);
    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: true,
    });
    const task = taskStore.createTask('Cold boot test', '/workspace/repo', undefined, undefined, 'agy-cli');
    const prompt = 'Run 4-hour workflow';

    let onBoot!: () => void;
    const bootStarted = new Promise<void>((resolve) => {
      onBoot = resolve;
    });

    try {
      const launchPromise = adapter.launch(task.id, prompt, '/workspace/repo', undefined, {
        tmuxName: 'kookr-agy-cold',
        onPhase: (phase) => {
          if (phase === 'agent-boot') {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
            onBoot();
          }
        },
      });
      await bootStarted;

      // Advance 45 s while agy is still paging in / signing in (past the old 20 s timeout).
      await vi.advanceTimersByTimeAsync(45_000);
      const sessionBeforeReady = backend.sessions.get('kookr-agy-cold')!;
      const decoder = new TextDecoder();
      const writesBeforeReady = sessionBeforeReady.written.map((chunk) => decoder.decode(chunk)).join('');
      expect(writesBeforeReady).not.toContain(prompt);

      // Composer paints at 45 s; adapter pastes prompt + submits Enter after 500 ms settle.
      backend.emit('kookr-agy-cold', 'Antigravity CLI 1.5.30\n? for shortcuts   Gemini 4 Neon (XHigh)\n');
      await vi.advanceTimersByTimeAsync(700);
      const writesAfterReady = sessionBeforeReady.written.map((chunk) => decoder.decode(chunk)).join('');
      expect(writesAfterReady).toContain(prompt);

      // Confirm submission via PreInvocation (invocationNum: 0 + lastUserInput).
      adapter.injectHookEvent(
        'kookr-agy-cold',
        JSON.stringify({
          conversationId: 'conv-cold-1',
          rootConversationId: 'conv-cold-1',
          hookEventName: 'PreInvocation',
          invocationNum: 0,
          lastUserInput: prompt,
          cwd: '/workspace/repo',
        }),
      );

      await expect(launchPromise).resolves.toBe('kookr-agy-cold');
      expect(taskStore.getTask(task.id)?.sessions[0]?.promptDelivery).toMatchObject({
        status: 'confirmed',
        confirmationAttempts: 1,
        enterWrites: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('redelivers prompt once when composer paints after a fail-open readiness timeout', async () => {
    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: true,
      promptReadyTimeoutMs: 40,
      promptReadyPollMs: 10,
      promptSubmitConfirmTimeoutMs: 40,
      promptSubmitRetries: 0,
    });
    const task = taskStore.createTask('Late ready test', '/workspace/repo', undefined, undefined, 'agy-cli');
    const prompt = 'UNIQUE_PROMPT_BODY_LATE_READY';
    const decoder = new TextDecoder();
    let promptPasteCount = 0;

    const origWriteSeq = backend.writeSequence.bind(backend);
    backend.writeSequence = async (id, payloads) => {
      await origWriteSeq(id, payloads);
      const text = payloads.map((chunk) => decoder.decode(chunk)).join('');
      if (text.includes(prompt)) {
        promptPasteCount += 1;
        if (promptPasteCount === 1) {
          // Simulate agy finishing boot *after* the premature fail-open paste was dropped.
          backend.emit(id, '\nAntigravity CLI 1.5.30\n>\n? for shortcuts   Gemini 4 Neon (XHigh)\n');
        }
      }
    };
    const origWrite = backend.write.bind(backend);
    backend.write = async (id, data) => {
      await origWrite(id, data);
      if (promptPasteCount === 2 && decoder.decode(data) === '\r') {
        // Second submit Enter triggers PreInvocation in the now-ready composer.
        adapter.injectHookEvent(
          id,
          JSON.stringify({
            conversationId: 'conv-late-1',
            rootConversationId: 'conv-late-1',
            hookEventName: 'PreInvocation',
            invocationNum: 0,
            lastUserInput: prompt,
            cwd: '/workspace/repo',
          }),
        );
      }
    };

    const sessionId = await adapter.launch(task.id, prompt, '/workspace/repo', undefined, {
      tmuxName: 'kookr-agy-late-ready',
    });
    expect(sessionId).toBe('kookr-agy-late-ready');
    expect(promptPasteCount).toBe(2);
    expect(taskStore.getTask(task.id)?.sessions[0]?.promptDelivery).toMatchObject({
      status: 'confirmed',
      confirmationAttempts: 2,
      enterWrites: 2,
    });
  });

  test('does not double-paste when composer was already ready before the first paste', async () => {
    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: true,
      promptReadyTimeoutMs: 100,
      promptReadyPollMs: 10,
      promptSubmitConfirmTimeoutMs: 30,
      promptSubmitRetries: 0,
    });
    const task = taskStore.createTask('Already ready unconfirmed', '/workspace/repo', undefined, undefined, 'agy-cli');
    const prompt = 'UNIQUE_PROMPT_ALREADY_READY';
    const decoder = new TextDecoder();
    let promptPasteCount = 0;

    const origCreate = backend.createSession.bind(backend);
    backend.createSession = async (spec) => {
      await origCreate(spec);
      backend.emit(spec.id, 'Antigravity CLI 1.5.30\n? for shortcuts   Gemini 4 Neon (XHigh)\n');
    };
    const origWriteSeq = backend.writeSequence.bind(backend);
    backend.writeSequence = async (id, payloads) => {
      await origWriteSeq(id, payloads);
      const text = payloads.map((chunk) => decoder.decode(chunk)).join('');
      if (text.includes(prompt)) promptPasteCount += 1;
    };

    await expect(
      adapter.launch(task.id, prompt, '/workspace/repo', undefined, {
        tmuxName: 'kookr-agy-already-ready',
      }),
    ).rejects.toThrow(/did not acknowledge the initial prompt/);
    expect(promptPasteCount).toBe(1);
  });

  test('refuses late auth blocker without redelivering prompt after fail-open timeout', async () => {
    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: true,
      promptReadyTimeoutMs: 30,
      promptReadyPollMs: 10,
      promptSubmitConfirmTimeoutMs: 30,
      promptSubmitRetries: 0,
    });
    const task = taskStore.createTask('Late auth blocker', '/workspace/repo', undefined, undefined, 'agy-cli');
    const prompt = 'UNIQUE_PROMPT_LATE_AUTH';
    const decoder = new TextDecoder();
    let promptPasteCount = 0;

    const origWriteSeq = backend.writeSequence.bind(backend);
    backend.writeSequence = async (id, payloads) => {
      await origWriteSeq(id, payloads);
      const text = payloads.map((chunk) => decoder.decode(chunk)).join('');
      if (text.includes(prompt)) {
        promptPasteCount += 1;
        backend.emit(id, 'Sign in with Google to continue\n');
      }
    };

    await expect(
      adapter.launch(task.id, prompt, '/workspace/repo', undefined, {
        tmuxName: 'kookr-agy-late-auth',
      }),
    ).rejects.toThrow(AgyLaunchRefusedError);
    expect(promptPasteCount).toBe(1);
  });

  test('stops readiness polling promptly when launch AbortSignal fires', async () => {
    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: true,
      promptReadyTimeoutMs: 60_000,
      promptReadyPollMs: 10,
    });
    const task = taskStore.createTask('Abort poll test', '/workspace/repo', undefined, undefined, 'agy-cli');
    const controller = new AbortController();
    let captureCalls = 0;
    const origCapture = backend.captureBytes.bind(backend);
    backend.captureBytes = async (id) => {
      captureCalls += 1;
      return origCapture(id);
    };

    const launchPromise = adapter.launch(task.id, 'Abort me', '/workspace/repo', undefined, {
      tmuxName: 'kookr-agy-abort',
      signal: controller.signal,
    });

    setTimeout(() => controller.abort(), 30);
    await expect(launchPromise).rejects.toThrow(LaunchAbortedError);

    const callsAtAbort = captureCalls;
    await new Promise((r) => setTimeout(r, 50));
    expect(captureCalls).toBe(callsAtAbort);
  });

  test('does not redeliver when pane stays blank/non-composer after fail-open timeout', async () => {
    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: true,
      promptReadyTimeoutMs: 30,
      promptReadyPollMs: 10,
      promptSubmitConfirmTimeoutMs: 30,
      promptSubmitRetries: 0,
    });
    const task = taskStore.createTask('Blank pane fail-open', '/workspace/repo', undefined, undefined, 'agy-cli');
    const prompt = 'UNIQUE_PROMPT_BLANK_PANE';
    const decoder = new TextDecoder();
    let promptPasteCount = 0;

    const origWriteSeq = backend.writeSequence.bind(backend);
    backend.writeSequence = async (id, payloads) => {
      await origWriteSeq(id, payloads);
      const text = payloads.map((chunk) => decoder.decode(chunk)).join('');
      if (text.includes(prompt)) {
        promptPasteCount += 1;
        // Still booting (no composer chrome yet).
        backend.emit(id, '\n⣾ Signing in...\n');
      }
    };

    await expect(
      adapter.launch(task.id, prompt, '/workspace/repo', undefined, {
        tmuxName: 'kookr-agy-blank-fail-open',
      }),
    ).rejects.toThrow(/did not acknowledge the initial prompt/);
    expect(promptPasteCount).toBe(1);
  });

  test('breaks cleanly at exact deadline without a 0 ms spin loop under fake timers', async () => {
    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: true,
      promptReadyTimeoutMs: 100,
      promptReadyPollMs: 100,
      promptSubmitConfirmTimeoutMs: 30,
      promptSubmitRetries: 0,
    });
    const task = taskStore.createTask('Exact deadline break', '/workspace/repo', undefined, undefined, 'agy-cli');
    let captureCalls = 0;
    const origCapture = backend.captureBytes.bind(backend);
    backend.captureBytes = async (id) => {
      captureCalls += 1;
      if (captureCalls > 10) throw new Error('infinite 0 ms poll loop at deadline');
      return origCapture(id);
    };

    let onBoot!: () => void;
    const bootStarted = new Promise<void>((resolve) => {
      onBoot = resolve;
    });

    try {
      const launchPromise = adapter.launch(task.id, 'Exact deadline prompt', '/workspace/repo', undefined, {
        tmuxName: 'kookr-agy-exact-deadline',
        onPhase: (phase) => {
          if (phase === 'agent-boot') {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
            onBoot();
          }
        },
      });
      await bootStarted;

      // Advance exactly to `deadline` (Date.now() === deadline, remainingMs === 0).
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(600);
      await expect(launchPromise).rejects.toThrow(/did not acknowledge the initial prompt/);
      expect(captureCalls).toBeLessThanOrEqual(5);
    } finally {
      vi.useRealTimers();
    }
  });

  test('recognizes composer chrome painted right as final poll sleep overshoots deadline', async () => {
    const adapter = new AgyCliAdapter(backend, taskStore, {
      sessionRoot,
      pluginDir: '',
      promptBracketedPaste: true,
      promptReadyTimeoutMs: 100,
      promptReadyPollMs: 100,
      promptSubmitConfirmTimeoutMs: 30,
      promptSubmitRetries: 0,
    });
    const task = taskStore.createTask('Final tick overshoot', '/workspace/repo', undefined, undefined, 'agy-cli');
    const prompt = 'UNIQUE_PROMPT_FINAL_TICK';
    const decoder = new TextDecoder();
    let promptPasteCount = 0;
    let captureCalls = 0;

    const origWriteSeq = backend.writeSequence.bind(backend);
    backend.writeSequence = async (id, payloads) => {
      await origWriteSeq(id, payloads);
      if (payloads.map((chunk) => decoder.decode(chunk)).join('').includes(prompt)) {
        promptPasteCount += 1;
      }
    };
    const origCapture = backend.captureBytes.bind(backend);
    backend.captureBytes = async (id) => {
      captureCalls += 1;
      // On capture #1 (t=0) pane is empty; simulate timer overshooting deadline
      // by +5 ms while composer finishes painting before the post-loop capture #2.
      if (captureCalls === 1) {
        setTimeout(() => {
          vi.setSystemTime(Date.now() + 5);
          backend.emit(id, 'Antigravity CLI 1.5.30\n? for shortcuts   Gemini 4 Neon (XHigh)\n');
        }, 95);
      }
      return origCapture(id);
    };

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let onBoot!: () => void;
    const bootStarted = new Promise<void>((resolve) => {
      onBoot = resolve;
    });

    try {
      const launchPromise = adapter.launch(task.id, prompt, '/workspace/repo', undefined, {
        tmuxName: 'kookr-agy-final-tick',
        onPhase: (phase) => {
          if (phase === 'agent-boot') {
            vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
            onBoot();
          }
        },
      });
      await bootStarted;

      await vi.advanceTimersByTimeAsync(110);
      await vi.advanceTimersByTimeAsync(600);
      await expect(launchPromise).rejects.toThrow(/did not acknowledge the initial prompt/);

      // Must recognize composer as ready on the post-loop capture (no false
      // timeout warning and no double-paste).
      expect(promptPasteCount).toBe(1);
      expect(
        warnSpy.mock.calls.some(([msg]) => String(msg).includes('composer-ready poll timed out')),
      ).toBe(false);
    } finally {
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  test('assumes submitted without redelivering when fail-open pane turns busy, and handles busy fallback after late redelivery', async () => {
    const decoder = new TextDecoder();

    // Case 1: fail-open paste actually submitted and pane turned busy (no hook ack) -> no second paste.
    {
      const adapter = new AgyCliAdapter(backend, taskStore, {
        sessionRoot,
        pluginDir: '',
        promptBracketedPaste: true,
        promptReadyTimeoutMs: 30,
        promptReadyPollMs: 10,
        promptSubmitConfirmTimeoutMs: 30,
        promptSubmitRetries: 0,
      });
      const task = taskStore.createTask('Fail-open busy', '/workspace/repo', undefined, undefined, 'agy-cli');
      const prompt = 'UNIQUE_PROMPT_FAIL_OPEN_BUSY';
      let promptPasteCount = 0;

      const origWriteSeq = backend.writeSequence.bind(backend);
      backend.writeSequence = async (id, payloads) => {
        await origWriteSeq(id, payloads);
        if (payloads.map((chunk) => decoder.decode(chunk)).join('').includes(prompt)) {
          promptPasteCount += 1;
          backend.emit(id, '\n? for shortcuts\n⣷  Generating...\nesc to cancel\n');
        }
      };

      const sessionId = await adapter.launch(task.id, prompt, '/workspace/repo', undefined, {
        tmuxName: 'kookr-agy-fail-open-busy',
      });
      expect(sessionId).toBe('kookr-agy-fail-open-busy');
      expect(promptPasteCount).toBe(1);
      expect(taskStore.getTask(task.id)?.sessions[0]?.promptDelivery).toMatchObject({
        status: 'assumed-submitted',
        confirmationAttempts: 1,
        enterWrites: 1,
      });
    }

    // Case 2: late-ready redelivery gets no hook ack, but pane turns busy -> assumed-submitted with combined counts.
    {
      const backend2 = new FakeTerminalBackend();
      const adapter2 = new AgyCliAdapter(backend2, taskStore, {
        sessionRoot,
        pluginDir: '',
        promptBracketedPaste: true,
        promptReadyTimeoutMs: 30,
        promptReadyPollMs: 10,
        promptSubmitConfirmTimeoutMs: 30,
        promptSubmitRetries: 0,
      });
      const task2 = taskStore.createTask('Redelivery busy fallback', '/workspace/repo', undefined, undefined, 'agy-cli');
      const prompt2 = 'UNIQUE_PROMPT_REDELIVERY_BUSY';
      let pasteCount2 = 0;

      const origWriteSeq2 = backend2.writeSequence.bind(backend2);
      backend2.writeSequence = async (id, payloads) => {
        await origWriteSeq2(id, payloads);
        if (payloads.map((chunk) => decoder.decode(chunk)).join('').includes(prompt2)) {
          pasteCount2 += 1;
          if (pasteCount2 === 1) {
            backend2.emit(id, '\nAntigravity CLI 1.5.30\n>\n? for shortcuts   Gemini 4 Neon (XHigh)\n');
          } else if (pasteCount2 === 2) {
            backend2.emit(id, '\n⣷  Generating...\nesc to cancel\n');
          }
        }
      };

      const sessionId2 = await adapter2.launch(task2.id, prompt2, '/workspace/repo', undefined, {
        tmuxName: 'kookr-agy-redelivery-busy',
      });
      expect(sessionId2).toBe('kookr-agy-redelivery-busy');
      expect(pasteCount2).toBe(2);
      expect(taskStore.getTask(task2.id)?.sessions[0]?.promptDelivery).toMatchObject({
        status: 'assumed-submitted',
        confirmationAttempts: 2,
        enterWrites: 2,
      });
    }
  });
});
