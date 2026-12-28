import { createHash } from 'node:crypto';
import { describe, test, expect, beforeEach, vi } from 'vitest';
import { TaskStore } from '../core/tasks.js';
import { HookIngestion } from '../server/hook-ingestion.js';
import { AdapterRegistry, type AgentAdapter } from './agent-adapter.js';
import { RoutingAgentAdapter } from './routing-agent-adapter.js';
import type { AgentType } from '../core/agent-types.js';

function createMockAdapter(agentType: AgentType): AgentAdapter {
  const eventHandlers: Array<(tmuxName: string, event: any, meta?: any) => void> = [];
  const refreshHandlers: Array<() => void> = [];
  return {
    agentType,
    launch: vi.fn().mockResolvedValue('mock-session'),
    sendInput: vi.fn().mockResolvedValue(undefined),
    sendKeystroke: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    captureDisplay: vi.fn().mockResolvedValue('display content'),
    onEvent: vi.fn((handler) => { eventHandlers.push(handler); }),
    onRefreshNeeded: vi.fn((handler) => { refreshHandlers.push(handler); }),
    injectHookEvent: vi.fn(),
    getEffectiveHookSettings: vi.fn(() => undefined),
    getActiveHookSettings: vi.fn(() => undefined),
    // Expose for testing
    _emitEvent: (tmuxName: string, event: any, meta?: any) => {
      for (const h of eventHandlers) h(tmuxName, event, meta);
    },
    _emitRefresh: () => {
      for (const h of refreshHandlers) h();
    },
  } as AgentAdapter & { _emitEvent: (t: string, e: any) => void; _emitRefresh: () => void };
}

describe('RoutingAgentAdapter', () => {
  let taskStore: TaskStore;
  let claudeAdapter: ReturnType<typeof createMockAdapter>;
  let codexAdapter: ReturnType<typeof createMockAdapter>;
  let registry: AdapterRegistry;
  let router: RoutingAgentAdapter;

  beforeEach(() => {
    taskStore = new TaskStore();
    claudeAdapter = createMockAdapter('claude-code');
    codexAdapter = createMockAdapter('codex-cli');
    registry = new AdapterRegistry();
    registry.register(claudeAdapter);
    registry.register(codexAdapter);
    router = new RoutingAgentAdapter(taskStore, registry);
  });

  test('forwards events and refreshes once from an agent registered after the router was built', () => {
    const agyAdapter = createMockAdapter('agy-cli') as ReturnType<typeof createMockAdapter> & {
      _emitEvent: (t: string, e: any, meta?: any) => void;
      _emitRefresh: () => void;
    };
    const onEvent = vi.fn();
    const onRefresh = vi.fn();
    router.onEvent(onEvent);
    router.onRefreshNeeded(onRefresh);

    registry.register(agyAdapter);
    registry.register(agyAdapter);
    registry.register(createMockAdapter('agy-cli'));
    registry.register(agyAdapter);
    agyAdapter._emitEvent('kookr-agy-1', { type: 'session_start' }, { sequence: 7 });
    agyAdapter._emitRefresh();

    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(onEvent).toHaveBeenCalledWith('kookr-agy-1', { type: 'session_start' }, { sequence: 7 });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  describe('resolve routing', () => {
    test('routes to correct adapter based on session agentType', async () => {
      const task = taskStore.createTask({ prompt: 'test', cwd: '/cwd', agentType: 'codex-cli' });
      taskStore.addSession(task.id, {
        tmuxSession: 'kookr-codex-1',
        agentType: 'codex-cli',
        cwd: '/cwd',
        createdAt: new Date(),
      });

      await router.sendInput('kookr-codex-1', 'hello');

      expect(codexAdapter.sendInput).toHaveBeenCalledWith('kookr-codex-1', 'hello');
      expect(claudeAdapter.sendInput).not.toHaveBeenCalled();
    });

    test('reports programmatic input after it was delivered, so an unsent draft there can be dropped', async () => {
      const onInput = vi.fn();
      const withHook = new RoutingAgentAdapter(taskStore, registry, onInput);
      const task = taskStore.createTask({ prompt: 'test', cwd: '/cwd' });
      taskStore.addSession(task.id, {
        tmuxSession: 'kookr-claude-9',
        agentType: 'claude-code',
        cwd: '/cwd',
        createdAt: new Date(),
      });

      await withHook.sendInput('kookr-claude-9', 'reply text');
      expect(onInput).toHaveBeenCalledWith('kookr-claude-9');

      (claudeAdapter.sendInput as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('write failed'));
      onInput.mockClear();
      await expect(withHook.sendInput('kookr-claude-9', 'again')).rejects.toThrow('write failed');
      expect(onInput).not.toHaveBeenCalled();
    });

    test('routes to claude-code adapter for claude sessions', async () => {
      const task = taskStore.createTask({ prompt: 'test', cwd: '/cwd' });
      taskStore.addSession(task.id, {
        tmuxSession: 'kookr-claude-1',
        agentType: 'claude-code',
        cwd: '/cwd',
        createdAt: new Date(),
      });

      await router.stop('kookr-claude-1');

      expect(claudeAdapter.stop).toHaveBeenCalledWith('kookr-claude-1');
      expect(codexAdapter.stop).not.toHaveBeenCalled();
    });

    test('falls back to default adapter for unknown session', async () => {
      await router.captureDisplay('unknown-session');

      expect(claudeAdapter.captureDisplay).toHaveBeenCalledWith('unknown-session');
    });

    test('routes sendKeystroke correctly', async () => {
      const task = taskStore.createTask({ prompt: 'test', cwd: '/cwd', agentType: 'codex-cli' });
      taskStore.addSession(task.id, {
        tmuxSession: 'kookr-codex-2',
        agentType: 'codex-cli',
        cwd: '/cwd',
        createdAt: new Date(),
      });

      await router.sendKeystroke('kookr-codex-2', 'y');

      expect(codexAdapter.sendKeystroke).toHaveBeenCalledWith('kookr-codex-2', 'y');
    });

    test('routes injectHookEvent correctly', () => {
      const task = taskStore.createTask({ prompt: 'test', cwd: '/cwd', agentType: 'codex-cli' });
      taskStore.addSession(task.id, {
        tmuxSession: 'kookr-codex-3',
        agentType: 'codex-cli',
        cwd: '/cwd',
        createdAt: new Date(),
      });

      router.injectHookEvent('kookr-codex-3', '{"event":"test"}');

      // Third arg is the optional Kookr-side sequence threaded by HookIngestion;
      // RoutingAgentAdapter forwards it as-is. The test driver doesn't pass one,
      // so the adapter sees `undefined` and falls back to its own counter.
      expect(codexAdapter.injectHookEvent).toHaveBeenCalledWith('kookr-codex-3', '{"event":"test"}', undefined);
    });

    test('routes an in-flight session from generated hook settings before TaskStore registration', () => {
      codexAdapter.getActiveHookSettings.mockReturnValue({
        content: { hooks: {} },
        agentType: 'codex-cli',
        settingsPath: '/tmp/kookr-codex-settings.json',
      });

      router.injectHookEvent('kookr-codex-in-flight', '{"event":"test"}');

      expect(codexAdapter.injectHookEvent).toHaveBeenCalledWith(
        'kookr-codex-in-flight',
        '{"event":"test"}',
        undefined,
      );
      expect(claudeAdapter.injectHookEvent).not.toHaveBeenCalled();
    });

    test('routes getEffectiveHookSettings to the correct adapter by session agentType', () => {
      const task = taskStore.createTask({ prompt: 'x', cwd: '/cwd', agentType: 'codex-cli' });
      taskStore.addSession(task.id, {
        tmuxSession: 'kookr-codex-4',
        agentType: 'codex-cli',
        cwd: '/cwd',
        createdAt: new Date(),
      });

      router.getEffectiveHookSettings('kookr-codex-4');

      expect(codexAdapter.getEffectiveHookSettings).toHaveBeenCalledWith('kookr-codex-4');
      expect(claudeAdapter.getEffectiveHookSettings).not.toHaveBeenCalled();
    });

    test('falls back to default adapter when session is unknown', () => {
      // Claude was registered first in beforeEach, so it remains the default
      // when no adapter has generated settings for the session.
      router.getEffectiveHookSettings('never-seen');
      router.captureDisplay('never-seen');

      expect(claudeAdapter.getActiveHookSettings).toHaveBeenCalledWith('never-seen');
      expect(codexAdapter.getActiveHookSettings).toHaveBeenCalledWith('never-seen');
      expect(claudeAdapter.getEffectiveHookSettings).toHaveBeenCalledWith('never-seen');
      expect(codexAdapter.getEffectiveHookSettings).toHaveBeenCalledWith('never-seen');
      expect(claudeAdapter.captureDisplay).toHaveBeenCalledWith('never-seen');
      expect(codexAdapter.captureDisplay).not.toHaveBeenCalled();
    });
  });

  describe('event fan-in', () => {
    test('fans in events from all adapters', () => {
      const events: Array<{ sessionId: string; event: any }> = [];
      router.onEvent((sessionId, event) => {
        events.push({ sessionId, event });
      });

      const claudeWithEmit = claudeAdapter as AgentAdapter & { _emitEvent: (t: string, e: any) => void };
      const codexWithEmit = codexAdapter as AgentAdapter & { _emitEvent: (t: string, e: any) => void };

      claudeWithEmit._emitEvent('kookr-claude-1', { type: 'tool_use', toolName: 'Read' });
      codexWithEmit._emitEvent('kookr-codex-1', { type: 'tool_use', toolName: 'Write' });

      expect(events).toHaveLength(2);
      expect(events[0].sessionId).toBe('kookr-claude-1');
      expect(events[1].sessionId).toBe('kookr-codex-1');
    });

    test('fans in refresh events from all adapters', () => {
      let refreshCount = 0;
      router.onRefreshNeeded(() => { refreshCount++; });

      const claudeWithEmit = claudeAdapter as AgentAdapter & { _emitRefresh: () => void };
      const codexWithEmit = codexAdapter as AgentAdapter & { _emitRefresh: () => void };

      claudeWithEmit._emitRefresh();
      codexWithEmit._emitRefresh();

      expect(refreshCount).toBe(2);
    });
  });

  describe('launch', () => {
    test('delegates to default adapter', async () => {
      await router.launch('task-1', 'test prompt', '/cwd');

      expect(claudeAdapter.launch).toHaveBeenCalledWith('task-1', 'test prompt', '/cwd', undefined, undefined);
    });

    test('forwards ResumeContext to default adapter', async () => {
      const resume = { sessionId: 'session-xyz', transcriptPath: '/tmp/t.jsonl' };
      await router.launch('task-1', 'test prompt', '/cwd', resume);

      expect(claudeAdapter.launch).toHaveBeenCalledWith('task-1', 'test prompt', '/cwd', resume, undefined);
    });

    test('forwards AdapterLaunchOptions (incl. extraEnv) to default adapter — PR4', async () => {
      // The routing adapter is on the AgentAdapter interface; any future
      // caller passing opts through it must reach the underlying adapter.
      // Pins the contract: env vars (e.g. RALPH_VERDICT_FILE) cannot be
      // silently dropped at the routing layer.
      const opts = { extraEnv: { RALPH_VERDICT_FILE: '/tmp/.ralph-verdict-aaaa.json' } };
      await router.launch('task-1', 'test prompt', '/cwd', undefined, opts);

      expect(claudeAdapter.launch).toHaveBeenCalledWith('task-1', 'test prompt', '/cwd', undefined, opts);
    });
  });

  describe('deferred hooks for late-registered agents (#4568)', () => {
    test('buffers hook events for a known unregistered agent and replays them in order on registration', () => {
      const task = taskStore.createTask({ prompt: 'test', cwd: '/cwd', agentType: 'agy-cli' });
      taskStore.addSession(task.id, {
        tmuxSession: 'kookr-agy-late',
        agentType: 'agy-cli',
        cwd: '/cwd',
        createdAt: new Date(),
      });

      const first = router.injectHookEvent('kookr-agy-late', '{"n":1}', 10, { origin: 'replay' });
      // Duplicate from dual-delivery (HTTP + file) should not be replayed twice.
      router.injectHookEvent('kookr-agy-late', '{"n":1}', 11, { origin: 'live' });
      const second = router.injectHookEvent('kookr-agy-late', '{"n":2}', 12, { origin: 'live' });

      expect(first).toEqual({
        parseStatus: 'dropped',
        agentType: 'agy-cli',
        error: 'deferred_agent_unregistered',
        origin: 'replay',
      });
      expect(second.parseStatus).toBe('dropped');
      expect(claudeAdapter.injectHookEvent).not.toHaveBeenCalled();

      const agyAdapter = createMockAdapter('agy-cli') as ReturnType<typeof createMockAdapter> & {
        _emitEvent: (t: string, e: any, meta?: any) => void;
      };
      const received: Array<{ sessionId: string; event: any }> = [];
      router.onEvent((sessionId, event) => { received.push({ sessionId, event }); });
      (agyAdapter.injectHookEvent as ReturnType<typeof vi.fn>).mockImplementation((tmux: string, raw: string) => {
        agyAdapter._emitEvent(tmux, JSON.parse(raw));
        return { parseStatus: 'ok', agentType: 'agy-cli' };
      });

      registry.register(agyAdapter);

      expect(agyAdapter.injectHookEvent).toHaveBeenCalledTimes(2);
      expect(agyAdapter.injectHookEvent).toHaveBeenNthCalledWith(1, 'kookr-agy-late', '{"n":1}', 10, { origin: 'replay' });
      expect(agyAdapter.injectHookEvent).toHaveBeenNthCalledWith(2, 'kookr-agy-late', '{"n":2}', 12, { origin: 'live' });
      expect(received).toEqual([
        { sessionId: 'kookr-agy-late', event: { n: 1 } },
        { sessionId: 'kookr-agy-late', event: { n: 2 } },
      ]);
    });

    test('caps deferred events per session so a missing agent cannot grow unbounded', () => {
      const task = taskStore.createTask({ prompt: 'test', cwd: '/cwd', agentType: 'grok-build' });
      taskStore.addSession(task.id, {
        tmuxSession: 'kookr-grok-cap',
        agentType: 'grok-build',
        cwd: '/cwd',
        createdAt: new Date(),
      });

      for (let i = 0; i < 205; i += 1) {
        router.injectHookEvent('kookr-grok-cap', JSON.stringify({ i }), i);
      }

      const grokAdapter = createMockAdapter('grok-build');
      registry.register(grokAdapter);

      expect(grokAdapter.injectHookEvent).toHaveBeenCalledTimes(200);
      expect(grokAdapter.injectHookEvent).toHaveBeenNthCalledWith(1, 'kookr-grok-cap', JSON.stringify({ i: 5 }), 5);
      expect(grokAdapter.injectHookEvent).toHaveBeenNthCalledWith(200, 'kookr-grok-cap', JSON.stringify({ i: 204 }), 204);
    });

    test('still throws for non-launchable identity-only agent types', () => {
      const task = taskStore.createTask({ prompt: 'test', cwd: '/cwd', agentType: 'hermes-fleet' });
      taskStore.addSession(task.id, {
        tmuxSession: 'kookr-hermes-1',
        agentType: 'hermes-fleet',
        cwd: '/cwd',
        createdAt: new Date(),
      });

      expect(() => router.injectHookEvent('kookr-hermes-1', '{"n":1}')).toThrow('Unknown agent type: hermes-fleet');
    });

    test('replays deferred events through HookIngestion so dedup cache and activityMeta stay accurate', () => {
      const task = taskStore.createTask({ prompt: 'test', cwd: '/cwd', agentType: 'agy-cli' });
      taskStore.addSession(task.id, {
        tmuxSession: 'kookr-agy-ingest',
        agentType: 'agy-cli',
        cwd: '/cwd',
        createdAt: new Date(),
      });

      const activityLedger = { append: vi.fn().mockResolvedValue(undefined) };
      const ingestion = new HookIngestion({ adapter: router, activityLedger: activityLedger as never });
      const raw = '{"n":1}';
      const first = ingestion.ingestFromHttp('kookr-agy-ingest', raw);
      expect(first.dispatched).toBe(false);
      expect(first.reason).toBe('deferred');
      // Not recorded as a permanent drop while waiting for registration.
      expect(ingestion.getActivityMeta('kookr-agy-ingest')).toBeUndefined();
      expect(activityLedger.append).not.toHaveBeenCalled();

      const agyAdapter = createMockAdapter('agy-cli');
      (agyAdapter.injectHookEvent as ReturnType<typeof vi.fn>).mockImplementation((_t: string, _r: string, sequence?: number) => ({
        parseStatus: 'ok',
        agentType: 'agy-cli',
        parentage: 'parent',
        sequence,
      }));
      registry.register(agyAdapter);

      expect(agyAdapter.injectHookEvent).toHaveBeenCalledTimes(1);
      expect(ingestion.getActivityMeta('kookr-agy-ingest')).toMatchObject({
        totalEventsSeen: 1,
        parentEventCount: 1,
        droppedRecordCount: 0,
      });
      expect(activityLedger.append).toHaveBeenCalledTimes(1);
      expect(activityLedger.append).toHaveBeenCalledWith(expect.objectContaining({
        envelope: expect.objectContaining({
          parseStatus: 'ok',
          provider: 'agy-cli',
          source: 'http',
          sequence: 1,
        }),
        projection: 'parent_activity',
      }));

      // A second copy arriving right after registration hits the dedup cache.
      const dup = ingestion.injectHookEvent('kookr-agy-ingest', raw);
      expect(dup.parseStatus).toBe('ok');
      expect(agyAdapter.injectHookEvent).toHaveBeenCalledTimes(1);
    });

    test('preserves hydrated entries on restart replay and writes diagnostic_only on late registration', async () => {
      const task = taskStore.createTask({ prompt: 'test', cwd: '/cwd', agentType: 'agy-cli' });
      taskStore.addSession(task.id, {
        tmuxSession: 'kookr-agy-restart',
        agentType: 'agy-cli',
        cwd: '/cwd',
        createdAt: new Date(),
      });

      const raw = '{"n":42}';
      const contentHash = createHash('sha256').update(raw).digest('hex');
      const ledgerRow = {
        envelope: {
          schemaVersion: 'hook-envelope.v1' as const,
          kookrSessionId: 'kookr-agy-restart',
          sequence: 7,
          source: 'http' as const,
          provider: 'agy-cli' as const,
          parentage: 'parent' as const,
          parseStatus: 'ok' as const,
          contentHash,
          rawBytes: raw.length,
          observedAt: '2026-12-28T12:00:00.000Z',
        },
        projection: 'parent_activity' as const,
        rawJson: raw,
      };
      const activityLedger = {
        readAll: vi.fn().mockResolvedValue([ledgerRow]),
        append: vi.fn().mockResolvedValue(undefined),
      };
      const ingestion = new HookIngestion({ adapter: router, activityLedger: activityLedger as never });

      // Hydrate without yet registering agy-cli: replayLiveState defers without
      // overwriting the pinned hydrated cache entry or recording a drop.
      const hydration = await ingestion.hydrateFromLedger('kookr-agy-restart', activityLedger as never, { replayLiveState: true });
      expect(hydration.liveStateReplayed).toBe(false);
      expect(ingestion.getActivityMeta('kookr-agy-restart')).toBeUndefined();
      expect(activityLedger.append).not.toHaveBeenCalled();

      // A file-watcher replay while still unregistered also leaves the hydrated entry intact.
      const replayed = ingestion.injectHookEvent('kookr-agy-restart', raw, undefined, { startupReplay: true });
      expect(replayed.parseStatus).toBe('dropped');
      expect(replayed.error).toBe('deferred_agent_unregistered');
      expect(ingestion.getActivityMeta('kookr-agy-restart')).toBeUndefined();
      expect(activityLedger.append).not.toHaveBeenCalled();

      // Once agy-cli registers, replayDeferred re-dispatches with sequence 7 and diagnostic_only.
      const agyAdapter = createMockAdapter('agy-cli');
      (agyAdapter.injectHookEvent as ReturnType<typeof vi.fn>).mockImplementation((_t: string, _r: string, sequence?: number) => ({
        parseStatus: 'ok',
        agentType: 'agy-cli',
        parentage: 'parent',
        sequence,
      }));
      registry.register(agyAdapter);

      expect(agyAdapter.injectHookEvent).toHaveBeenCalledTimes(1);
      expect(agyAdapter.injectHookEvent).toHaveBeenCalledWith('kookr-agy-restart', raw, 7, { origin: 'replay' });
      expect(ingestion.getActivityMeta('kookr-agy-restart')).toMatchObject({
        totalEventsSeen: 1,
        parentEventCount: 1,
        droppedRecordCount: 0,
      });
      expect(activityLedger.append).toHaveBeenCalledTimes(1);
      expect(activityLedger.append).toHaveBeenCalledWith(expect.objectContaining({
        envelope: expect.objectContaining({
          parseStatus: 'ok',
          sequence: 7,
          provider: 'agy-cli',
        }),
        projection: 'diagnostic_only',
      }));
    });
  });
});
