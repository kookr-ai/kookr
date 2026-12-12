import { describe, expect, test, vi } from 'vitest';

import { startRemoteChatTrigger, type TelegramTriggerModule } from './start-remote-chat-trigger.js';

describe('startRemoteChatTrigger', () => {
  test.each([
    ['http://127.0.0.1:8010', 'Qwen/Qwen3-ASR-0.6B'],
    ['http://localhost:8010/', 'Qwen/Qwen3-ASR-0.6B'],
    ['http://localhost:9010', undefined],
  ])('selects the bundled model only at its own endpoint: %s', async (url, expectedModel) => {
    const startTelegramTrigger = vi.fn(async () => ({ stop: vi.fn() }));
    await startRemoteChatTrigger({
      host: 'localhost', port: 4801, kookrDir: '/tmp/kookr',
      launchTask: vi.fn(), llmClient: null,
      sttTranscription: { url: 'http://127.0.0.1:8010', model: 'Qwen/Qwen3-ASR-0.6B' },
      env: {
        KOOKR_TELEGRAM_BOT_TOKEN: 'test', KOOKR_TELEGRAM_ALLOWED_USERS: '1',
        KOOKR_REMOTE_CHAT_PROJECTS: '/repo', KOOKR_STT_WHISPER_URL: url,
      },
      loadTelegramModule: async () => ({ startTelegramTrigger, probeWhisperReachability: async () => ({ ok: true, modelCount: 1 }) }),
      log: vi.fn(), warn: vi.fn(),
    });
    expect(startTelegramTrigger).toHaveBeenCalledWith(expect.objectContaining({ transcriptionModel: expectedModel }));
  });
  test.each([
    ['passes the ask answer port through when provided', true],
    ['leaves it out entirely when not provided (flag-off behaviour unchanged)', false],
  ])('%s', async (_name, withAsks) => {
    const startTelegramTrigger = vi.fn(async () => ({ stop: vi.fn() }));
    const asks = { answer: vi.fn(), findByMessage: vi.fn() };
    await startRemoteChatTrigger({
      host: 'localhost', port: 4801, kookrDir: '/tmp/kookr',
      launchTask: vi.fn(), llmClient: null,
      ...(withAsks ? { asks } : {}),
      env: { KOOKR_TELEGRAM_BOT_TOKEN: 'test', KOOKR_TELEGRAM_ALLOWED_USERS: '1', KOOKR_REMOTE_CHAT_PROJECTS: '/repo' },
      loadTelegramModule: async () => ({ startTelegramTrigger, probeWhisperReachability: async () => ({ ok: true, modelCount: 1 }) }),
      log: vi.fn(), warn: vi.fn(),
    });
    const passed = (startTelegramTrigger.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    if (withAsks) expect(passed.asks).toBe(asks);
    else expect('asks' in passed).toBe(false);
  });

  test('passes the operator inbox reader through for /brief (#3931)', async () => {
    const startTelegramTrigger = vi.fn(async () => ({ stop: vi.fn() }));
    const getOperatorInbox = vi.fn();
    await startRemoteChatTrigger({
      host: 'localhost', port: 4801, kookrDir: '/tmp/kookr',
      launchTask: vi.fn(), llmClient: null,
      getOperatorInbox,
      env: { KOOKR_TELEGRAM_BOT_TOKEN: 'test', KOOKR_TELEGRAM_ALLOWED_USERS: '1', KOOKR_REMOTE_CHAT_PROJECTS: '/repo' },
      loadTelegramModule: async () => ({ startTelegramTrigger, probeWhisperReachability: async () => ({ ok: true, modelCount: 1 }) }),
      log: vi.fn(), warn: vi.fn(),
    });
    const passed = (startTelegramTrigger.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(passed.getOperatorInbox).toBe(getOperatorInbox);
  });

  test('returns no handle when Telegram is disabled', async () => {
    const logs: string[] = [];
    const loadTelegramModule = vi.fn<() => Promise<TelegramTriggerModule>>();

    const result = await startRemoteChatTrigger({
      host: '127.0.0.1',
      port: 4800,
      kookrDir: '/tmp/kookr',
      launchTask: vi.fn(),
      llmClient: null,
      env: { KOOKR_REMOTE_CHAT_DISABLED: '1', KOOKR_TELEGRAM_BOT_TOKEN: 'token' },
      loadTelegramModule,
      log: (message) => logs.push(message),
    });

    expect(result.handle).toBeNull();
    expect(loadTelegramModule).not.toHaveBeenCalled();
    expect(logs).toEqual(['[telegram] disabled via KOOKR_REMOTE_CHAT_DISABLED']);
  });

  test('refuses to start when token is set without allowed users', async () => {
    const warnings: string[] = [];
    const loadTelegramModule = vi.fn(async (): Promise<TelegramTriggerModule> => ({
      startTelegramTrigger: vi.fn(),
      probeWhisperReachability: vi.fn(),
    }));

    const result = await startRemoteChatTrigger({
      host: '127.0.0.1',
      port: 4800,
      kookrDir: '/tmp/kookr',
      launchTask: vi.fn(),
      llmClient: null,
      env: {
        KOOKR_TELEGRAM_BOT_TOKEN: 'token',
        KOOKR_REMOTE_CHAT_PROJECTS: '/repo',
      },
      loadTelegramModule,
      warn: (message) => warnings.push(message),
    });

    expect(result.handle).toBeNull();
    expect(warnings[0]).toContain('KOOKR_TELEGRAM_ALLOWED_USERS empty');
  });

  test('refuses to start when token is set without allowed projects', async () => {
    const warnings: string[] = [];
    const loadTelegramModule = vi.fn(async (): Promise<TelegramTriggerModule> => ({
      startTelegramTrigger: vi.fn(),
      probeWhisperReachability: vi.fn(),
    }));

    const result = await startRemoteChatTrigger({
      host: '127.0.0.1',
      port: 4800,
      kookrDir: '/tmp/kookr',
      launchTask: vi.fn(),
      llmClient: null,
      env: {
        KOOKR_TELEGRAM_BOT_TOKEN: 'token',
        KOOKR_TELEGRAM_ALLOWED_USERS: '101',
      },
      loadTelegramModule,
      warn: (message) => warnings.push(message),
    });

    expect(result.handle).toBeNull();
    expect(warnings[0]).toContain('KOOKR_REMOTE_CHAT_PROJECTS empty');
  });

  test('starts Telegram with parsed environment and exposes permission callback', async () => {
    const onPermissionBlocked = vi.fn();
    const onTaskOutcome = vi.fn();
    const launchTask = vi.fn();
    const startTelegramTrigger = vi.fn(async () => ({
      stop: vi.fn(),
      onPermissionBlocked,
      onTaskOutcome,
    }));
    const probeWhisperReachability = vi.fn(async () => ({ ok: true as const, modelCount: 2 }));
    const logs: string[] = [];
    const warnings: string[] = [];

    const result = await startRemoteChatTrigger({
      host: '0.0.0.0',
      port: 4800,
      kookrDir: '/tmp/kookr',
      launchTask,
      llmClient: null,
      env: {
        KOOKR_TELEGRAM_BOT_TOKEN: 'token',
        KOOKR_TELEGRAM_ALLOWED_USERS: '101, bad, 202',
        KOOKR_REMOTE_CHAT_PROJECTS: '/repo/a, /repo/b',
        KOOKR_REMOTE_CHAT_DRY_RUN: '1',
        KOOKR_REMOTE_CHAT_ALLOW_CODEX: '1',
        KOOKR_STT_WHISPER_URL: 'http://127.0.0.1:8010',
      },
      loadTelegramModule: async () => ({
        startTelegramTrigger,
        probeWhisperReachability,
      }),
      log: (message) => logs.push(message),
      warn: (message) => warnings.push(message),
    });

    expect(result.handle).not.toBeNull();
    expect(result.onPermissionBlocked).toBe(onPermissionBlocked);
    expect(result.onTaskOutcome).toBe(onTaskOutcome);
    expect(startTelegramTrigger).toHaveBeenCalledWith(expect.objectContaining({
      token: 'token',
      allowedUserIds: new Set([101, 202]),
      allowedProjects: [
        { name: 'a', cwd: '/repo/a' },
        { name: 'b', cwd: '/repo/b' },
      ],
      dataDir: '/tmp/kookr',
      dryRun: true,
      allowCodexRemoteSpawn: true,
      dashboardBaseUrl: 'http://localhost:4800',
      dashboardUrlConfigured: false,
      llmClient: null,
      whisperUrl: 'http://127.0.0.1:8010',
      launchTask,
    }));
    expect(logs).toContain('[telegram] active — allowedUsers=2 projects=2 dryRun=true codex=enabled audio=enabled lucy=off');
    expect(warnings).toEqual([
      '[telegram] KOOKR_REMOTE_CHAT_DASHBOARD_URL is unset; Telegram dashboard links will use http://localhost:4800 and may not open from a phone.',
    ]);

    await vi.waitFor(() => {
      expect(probeWhisperReachability).toHaveBeenCalledWith('http://127.0.0.1:8010');
      expect(logs).toContain('[telegram] voice probe: 200 OK (2 models)');
    });
  });

  describe('Lucy answers free text (issue #4393)', () => {
    async function start(env: Record<string, string>, lucy?: { ask: () => never }) {
      const startTelegramTrigger = vi.fn(async (_deps: unknown) => ({ stop: vi.fn(), onPermissionBlocked: vi.fn(), onTaskOutcome: vi.fn() }));
      const logs: string[] = [];
      await startRemoteChatTrigger({
        host: '127.0.0.1', port: 4801, kookrDir: '/tmp/kookr', launchTask: vi.fn(), llmClient: null,
        ...(lucy ? { lucy } : {}),
        env: { KOOKR_TELEGRAM_BOT_TOKEN: 'token', KOOKR_TELEGRAM_ALLOWED_USERS: '101', KOOKR_REMOTE_CHAT_PROJECTS: '/repo', ...env },
        loadTelegramModule: async () => ({ startTelegramTrigger, probeWhisperReachability: vi.fn() }),
        log: (message) => logs.push(message), warn: () => {},
      });
      return { deps: startTelegramTrigger.mock.calls[0]![0] as { lucy?: unknown }, logs };
    }
    const lucy = { ask: (() => undefined) as never };

    test('is on when the variable is unset', async () => {
      const { deps, logs } = await start({}, lucy);
      expect(deps.lucy).toBe(lucy);
      expect(logs.some((line) => line.endsWith('lucy=on'))).toBe(true);
    });

    test.each(['0', 'false', 'OFF', ' no '])('KOOKR_TELEGRAM_LUCY=%j switches back to the rephrase path', async (value) => {
      const { deps, logs } = await start({ KOOKR_TELEGRAM_LUCY: value }, lucy);
      expect(deps.lucy).toBeUndefined();
      expect(logs.some((line) => line.endsWith('lucy=off'))).toBe(true);
    });

    test('stays on for any other value', async () => {
      expect((await start({ KOOKR_TELEGRAM_LUCY: '1' }, lucy)).deps.lucy).toBe(lucy);
    });
  });

  test('warns when unset dashboard URL falls back to loopback host', async () => {
    const warnings: string[] = [];
    const startTelegramTrigger = vi.fn(async () => ({
      stop: vi.fn(),
      onPermissionBlocked: vi.fn(),
      onTaskOutcome: vi.fn(),
    }));

    await startRemoteChatTrigger({
      host: '127.0.0.1',
      port: 4801,
      kookrDir: '/tmp/kookr',
      launchTask: vi.fn(),
      llmClient: null,
      env: {
        KOOKR_TELEGRAM_BOT_TOKEN: 'token',
        KOOKR_TELEGRAM_ALLOWED_USERS: '101',
        KOOKR_REMOTE_CHAT_PROJECTS: '/repo',
      },
      loadTelegramModule: async () => ({
        startTelegramTrigger,
        probeWhisperReachability: vi.fn(),
      }),
      warn: (message) => warnings.push(message),
    });

    expect(startTelegramTrigger).toHaveBeenCalledWith(expect.objectContaining({
      dashboardBaseUrl: 'http://127.0.0.1:4801',
    }));
    expect(warnings).toEqual([
      '[telegram] KOOKR_REMOTE_CHAT_DASHBOARD_URL is unset; Telegram dashboard links will use http://127.0.0.1:4801 and may not open from a phone.',
    ]);
  });

  test('uses configured phone-reachable dashboard origin for Telegram links', async () => {
    const warn = vi.fn();
    const startTelegramTrigger = vi.fn(async () => ({
      stop: vi.fn(),
      onPermissionBlocked: vi.fn(),
      onTaskOutcome: vi.fn(),
    }));

    await startRemoteChatTrigger({
      host: '0.0.0.0',
      port: 4800,
      kookrDir: '/tmp/kookr',
      launchTask: vi.fn(),
      llmClient: null,
      env: {
        KOOKR_TELEGRAM_BOT_TOKEN: 'token',
        KOOKR_TELEGRAM_ALLOWED_USERS: '101',
        KOOKR_REMOTE_CHAT_PROJECTS: '/repo',
        KOOKR_REMOTE_CHAT_DASHBOARD_URL: 'https://kookr.example.com/',
      },
      loadTelegramModule: async () => ({
        startTelegramTrigger,
        probeWhisperReachability: vi.fn(),
      }),
      warn,
    });

    expect(startTelegramTrigger).toHaveBeenCalledWith(expect.objectContaining({
      dashboardBaseUrl: 'https://kookr.example.com',
      // Only a configured URL lets kookr ask questions carry an "Open task" button (#3929).
      dashboardUrlConfigured: true,
    }));
    expect(warn).not.toHaveBeenCalled();
  });

  test('warns and falls back when configured dashboard URL is not an origin', async () => {
    const warnings: string[] = [];
    const startTelegramTrigger = vi.fn(async () => ({
      stop: vi.fn(),
      onPermissionBlocked: vi.fn(),
      onTaskOutcome: vi.fn(),
    }));

    await startRemoteChatTrigger({
      host: '127.0.0.1',
      port: 4801,
      kookrDir: '/tmp/kookr',
      launchTask: vi.fn(),
      llmClient: null,
      env: {
        KOOKR_TELEGRAM_BOT_TOKEN: 'token',
        KOOKR_TELEGRAM_ALLOWED_USERS: '101',
        KOOKR_REMOTE_CHAT_PROJECTS: '/repo',
        KOOKR_REMOTE_CHAT_DASHBOARD_URL: 'https://kookr.example.com/tasks',
      },
      loadTelegramModule: async () => ({
        startTelegramTrigger,
        probeWhisperReachability: vi.fn(),
      }),
      warn: (message) => warnings.push(message),
    });

    expect(startTelegramTrigger).toHaveBeenCalledWith(expect.objectContaining({
      dashboardBaseUrl: 'http://127.0.0.1:4801',
      dashboardUrlConfigured: false,
    }));
    expect(warnings).toEqual([
      '[telegram] KOOKR_REMOTE_CHAT_DASHBOARD_URL must be an http(s) origin like https://kookr.example.com; using local dashboard URL instead.',
    ]);
  });

  test('logs and continues when Telegram startup throws', async () => {
    const errors: Array<[string, unknown]> = [];

    const result = await startRemoteChatTrigger({
      host: '127.0.0.1',
      port: 4800,
      kookrDir: '/tmp/kookr',
      launchTask: vi.fn(),
      llmClient: null,
      env: {
        KOOKR_TELEGRAM_BOT_TOKEN: 'token',
        KOOKR_TELEGRAM_ALLOWED_USERS: '101',
        KOOKR_REMOTE_CHAT_PROJECTS: '/repo',
      },
      loadTelegramModule: async () => ({
        startTelegramTrigger: async () => { throw new Error('boom'); },
        probeWhisperReachability: vi.fn(),
      }),
      error: (message, err) => errors.push([message, err]),
    });

    expect(result.handle).toBeNull();
    expect(errors).toEqual([['[telegram] Failed to start integration:', 'boom']]);
  });
});
