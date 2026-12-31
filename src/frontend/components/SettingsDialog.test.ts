// @vitest-environment jsdom

import React from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { SettingsDialog } from './SettingsDialog.js';
import { __resetSoundPreferenceForTests, getSoundPreferenceState } from '../audio/sound.js';
import type { AgentSelection } from '../../shared/protocol.js';
import { AVAILABLE_AGENT_TYPES } from '../../shared/protocol.js';
import { useKookrStore } from '../store/useStore.js';
import { AVATAR_PANEL_KEY, updateAvatarPanelPrefs } from '../store/avatar-panel-prefs.js';
import {
  TERMINAL_EMPTY_ENTER_ADVANCE_KEY,
  getTerminalEmptyEnterAdvance,
  setTerminalEmptyEnterAdvance,
} from '../store/terminal-empty-enter-pref.js';

interface MockSettings {
  githubPollingEnabled: boolean;
  githubPollingIntervalSec: number;
  autoWatchOssSources: boolean;
  watchdogStaleThresholdSec: number;
  repeatedErrorThreshold: number;
  maxActiveTasks: number;
  defaultAgentType: AgentSelection;
  cleanupWorktreeOnComplete: boolean;
  shortcutBindings: Record<string, Record<string, string>>;
}

function relayStatusWithAction(
  kind: 'fixEnv' | 'restartRelay' | 'repairRelayPairing' | 'restartKookr',
  reason: string,
  command: string,
) {
  return {
    configured: kind === 'repairRelayPairing',
    source: kind === 'repairRelayPairing' ? 'stored' : 'none',
    relayUrl: kind === 'repairRelayPairing' ? 'http://relay.test' : undefined,
    connectionState: kind === 'repairRelayPairing' ? 'authFailed' : 'localOnly',
    relayConnected: false,
    setupDiagnosis: {
      envState: kind === 'fixEnv' ? 'missing-env' : kind === 'restartRelay' ? 'restart-required' : 'ok',
      envMessage: reason,
      requiresRelayRestart: kind === 'restartRelay',
      envFilePath: '/tmp/kookr/.env',
      localRelayCommands: {
        start: 'pnpm relay:start',
        status: 'pnpm relay:status',
        logs: 'pnpm relay:logs',
        restart: 'pnpm relay:restart',
        stop: 'pnpm relay:stop',
        doctor: 'pnpm relay:doctor',
      },
      recommendedAction: { kind, command, reason },
    },
    hostedRelay: {
      configured: false,
      relayUrl: 'https://share.kookr.dev',
      defaultEnabled: false,
      operationalGatesMet: false,
      mode: 'notConfigured',
      message: 'Hosted relay is not enabled.',
      checkedAt: '2026-05-17T00:00:00.000Z',
      gates: {
        deploymentOwner: false,
        environment: false,
        tlsDomain: false,
        tenantIsolation: false,
        accountDeviceAuth: false,
        nodePairingAuth: false,
        dataRetention: false,
        rateLimitAbuse: false,
        emergencyMaintenance: false,
        metricsAlerts: false,
        privacyNotice: false,
        syntheticProbes: false,
        perTenantKillSwitch: false,
        logEvidenceRedaction: false,
        incidentEscalation: false,
      },
      terminalViewing: {
        enabled: false,
        blockReason: 'hosted-relay-production-gate',
        disabledTenants: 0,
      },
    },
  };
}

const DEFAULT_SETTINGS: MockSettings = {
  githubPollingEnabled: true,
  githubPollingIntervalSec: 60,
  autoWatchOssSources: true,
  watchdogStaleThresholdSec: 30,
  repeatedErrorThreshold: 3,
  maxActiveTasks: 10,
  defaultAgentType: 'claude-code',
  cleanupWorktreeOnComplete: true,
  shortcutBindings: {},
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { await Promise.resolve(); });
}

function changeInput(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function sectionByTitle(container: HTMLElement, title: string): HTMLElement | undefined {
  return Array.from(container.querySelectorAll<HTMLElement>('.settings-section')).find(
    (section) => section.querySelector('.settings-section-title')?.textContent?.trim() === title,
  );
}

function renderDialog(container: HTMLElement, onClose = vi.fn()): Root {
  const root = createRoot(container);
  act(() => {
    root.render(React.createElement(SettingsDialog, { onClose }));
  });
  return root;
}

describe('SettingsDialog tabs', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => DEFAULT_SETTINGS,
    })));
    __resetSoundPreferenceForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = renderDialog(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      root.unmount();
    });
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
    localStorage.clear();
    __resetSoundPreferenceForTests();
  });

  test('defaults to the General tab and hides the hook inventory', async () => {
    await flush();

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual(['General', 'Accounts', 'Sharing', 'Hooks', 'Dictation corpus']);

    const generalTab = tabs[0];
    const sharingTab = tabs[2];
    const hooksTab = tabs[3];
    expect(generalTab?.getAttribute('aria-selected')).toBe('true');
    expect(sharingTab?.getAttribute('aria-selected')).toBe('false');
    expect(hooksTab?.getAttribute('aria-selected')).toBe('false');

    expect(container.textContent).toContain('Enable polling');
    expect(container.textContent).not.toContain('SessionStart');
  });

  test('clicking the Hooks tab isolates the hook inventory from general settings', async () => {
    await flush();

    const hooksTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Hooks');
    expect(hooksTab).toBeDefined();

    await act(async () => {
      hooksTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(hooksTab?.getAttribute('aria-selected')).toBe('true');
    expect(container.textContent).toContain('SessionStart');
    expect(container.textContent).toContain('Want to add your own hooks?');
    expect(container.textContent).not.toContain('Enable polling');
  });

  test('arrow keys move between tabs and update the active panel', async () => {
    await flush();

    const generalTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'General');
    expect(generalTab).toBeDefined();

    generalTab!.focus();
    await act(async () => {
      generalTab!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    await flush();

    const accountsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Accounts');
    expect(accountsTab?.getAttribute('aria-selected')).toBe('true');
    await act(async () => {
      accountsTab!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    await flush();

    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    expect(sharingTab?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(sharingTab);

    await act(async () => {
      sharingTab!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    await flush();

    const hooksTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Hooks');
    expect(hooksTab?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(hooksTab);
    expect(container.textContent).toContain('SessionStart');

    await act(async () => {
      hooksTab!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    await flush();

    expect(sharingTab?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(sharingTab);

    await act(async () => {
      sharingTab!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    await flush();
    expect(accountsTab?.getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      accountsTab!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    await flush();

    expect(generalTab?.getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(generalTab);
    expect(container.textContent).toContain('Enable polling');
    expect(container.textContent).not.toContain('SessionStart');
  });

  test('persists the default agent setting from Task Management', async () => {
    await flush();

    expect(container.textContent).toContain('Default agent');
    const select = container.querySelector<HTMLSelectElement>('.settings-agent-select select');
    expect(select).not.toBeNull();
    expect(select!.value).toBe('claude-code');

    await act(async () => {
      select!.value = 'codex-cli';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    const fetchMock = vi.mocked(fetch);
    const putCall = fetchMock.mock.calls.find(([url, init]) =>
      url === '/api/settings' && init && init.method === 'PUT'
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(String(putCall![1]!.body))).toMatchObject({
      defaultAgentType: 'codex-cli',
    });
    expect(localStorage.getItem('kookr:defaultAgentType')).toBeNull();
  });

  /** Mount the dialog again with a speech service that reports `health` on GET /api/health/tts. */
  async function remountWithSpeechHealth(health: unknown, settings: object = DEFAULT_SETTINGS) {
    await act(async () => {
      root.unmount();
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/health/tts') return { ok: true, status: 200, json: async () => health };
      if (init?.method === 'PUT') return { ok: true, status: 200, json: async () => JSON.parse(String(init.body)) };
      return { ok: true, status: 200, json: async () => settings };
    }));
    root = renderDialog(container);
    await flush();
  }
  const voiceOptions = () => Array.from(
    container.querySelector<HTMLSelectElement>('select[aria-label="Voice"]')!.options,
  ).map((o) => o.textContent);
  const KOKORO_HEALTH = { status: 'ok', kokoro_voices: ['af_heart', 'af_sky', 'af_sarah'] };

  test('persists the speak voice, and clears it again with Install default', async () => {
    await remountWithSpeechHealth(KOKORO_HEALTH);

    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Voice"]');
    expect(select).not.toBeNull();
    expect(select!.value).toBe('');
    expect(container.textContent).toContain('Heart, Sky and Sarah need a GPU to respond quickly.');
    expect(Array.from(select!.options).map((o) => o.textContent)).toEqual([
      'Install default', 'Heart', 'Sky', 'Sarah', 'Matilda',
    ]);

    const choose = async (value: string) => {
      await act(async () => {
        select!.value = value;
        select!.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flush();
    };
    const lastPutBody = () => {
      const puts = vi.mocked(fetch).mock.calls.filter(([url, init]) => url === '/api/settings' && init?.method === 'PUT');
      return JSON.parse(String(puts[puts.length - 1]![1]!.body)) as Record<string, unknown>;
    };

    await choose('af_sky');
    expect(lastPutBody()).toMatchObject({ speakVoice: 'af_sky' });

    await choose('');
    expect('speakVoice' in lastPutBody()).toBe(false);
  });

  // Issue #3656: an older bundled service, another speech server, or no speech service at all.
  test.each<[string, unknown]>([
    ['a service that does not list them', { status: 'ok' }],
    ['speech turned off', { status: 'disabled' }],
    ['an unreachable service', { status: 'unavailable' }],
    ['a malformed list', { status: 'ok', kokoro_voices: 'af_sky' }],
  ])('hides the Kokoro voices for %s', async (_label, health) => {
    await remountWithSpeechHealth(health);
    expect(voiceOptions()).toEqual(['Install default', 'Matilda']);
    expect(container.textContent).toContain('Heart, Sky and Sarah appear here when the speech service in use can speak them.');
    expect(container.textContent).not.toContain('need a GPU');
  });

  test('offers only the Kokoro voices the speech service lists', async () => {
    await remountWithSpeechHealth({ status: 'ok', kokoro_voices: ['af_heart', 3, { id: 'af_sky' }] });
    expect(voiceOptions()).toEqual(['Install default', 'Heart', 'Matilda']);
  });

  test('hides the Kokoro voices when the speech health request fails', async () => {
    await act(async () => {
      root.unmount();
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/health/tts') throw new TypeError('network down');
      return { ok: true, status: 200, json: async () => DEFAULT_SETTINGS };
    }));
    root = renderDialog(container);
    await flush();
    expect(voiceOptions()).toEqual(['Install default', 'Matilda']);
  });

  test('keeps a saved Kokoro voice visible, marked, when the speech service cannot speak it', async () => {
    await remountWithSpeechHealth({ status: 'ok' }, { ...DEFAULT_SETTINGS, speakVoice: 'af_sky' });
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Voice"]')!;
    expect(select.value).toBe('af_sky');
    expect(voiceOptions()).toEqual(['Install default', 'Sky (this speech service cannot speak it)', 'Matilda']);
  });

  test('blacklists an agent with a struck-through label and persists the list', async () => {
    await flush();

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (init && init.method === 'PUT') {
        return {
          ok: true,
          status: 200,
          json: async () => JSON.parse(String(init.body)),
        };
      }
      return { ok: true, status: 200, json: async () => DEFAULT_SETTINGS };
    });

    expect(container.textContent).toContain('Blacklisted agents');
    const checkbox = container.querySelector<HTMLInputElement>(
      'input[aria-label="Blacklist Claude Code"]',
    );
    expect(checkbox).not.toBeNull();
    expect(checkbox!.checked).toBe(false);

    await act(async () => {
      checkbox!.closest('label')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const fetchMock = vi.mocked(fetch);
    const putCall = fetchMock.mock.calls.find(([url, init]) =>
      url === '/api/settings' && init && init.method === 'PUT'
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(String(putCall![1]!.body))).toMatchObject({
      blacklistedAgentTypes: ['claude-code'],
      defaultAgentType: 'round-robin',
    });
    expect(container.querySelector('.settings-agent-blacklist-item.is-blacklisted')).not.toBeNull();
    expect(container.querySelector<HTMLInputElement>(
      'input[aria-label="Blacklist Claude Code"]',
    )?.checked).toBe(true);
  });

  test('offers opencode effort and blacklist controls only when the server registered opencode', async () => {
    const prior = useKookrStore.getState().availableAgentTypes;
    try {
      await act(async () => {
        useKookrStore.setState({ availableAgentTypes: AVAILABLE_AGENT_TYPES.filter((a) => a.type !== 'opencode') });
      });
      await flush();
      expect(container.querySelector('input[aria-label="Blacklist Claude Code"]')).not.toBeNull();
      expect(container.querySelector('select[aria-label="Claude Code reasoning effort"]')).not.toBeNull();
      expect(container.querySelector('input[aria-label="Blacklist opencode"]')).toBeNull();
      expect(container.querySelector('select[aria-label="opencode reasoning effort"]')).toBeNull();
      await act(async () => {
        useKookrStore.setState({ availableAgentTypes: AVAILABLE_AGENT_TYPES });
      });
      await flush();
      expect(container.querySelector('input[aria-label="Blacklist opencode"]')).not.toBeNull();
      expect(container.querySelector('select[aria-label="opencode reasoning effort"]')).not.toBeNull();
    } finally {
      useKookrStore.setState({ availableAgentTypes: prior });
    }
  });

  test('persists the task completion cleanup default', async () => {
    await flush();

    const toggle = container.querySelector<HTMLButtonElement>(
      '[aria-label="Toggle worktree cleanup on task completion"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle!.classList.contains('active')).toBe(true);

    await act(async () => {
      toggle!.click();
    });
    await flush();

    const putCall = vi.mocked(fetch).mock.calls.find(([url, init]) =>
      url === '/api/settings' && init && init.method === 'PUT'
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(String(putCall![1]!.body))).toMatchObject({
      cleanupWorktreeOnComplete: false,
    });
  });

  test('updates client-local audio volume and chime preferences from controls', async () => {
    await flush();

    const volumeInput = container.querySelector<HTMLInputElement>('input[aria-label="Alert volume"]');
    const chimeSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Chime sound"]');
    expect(volumeInput).not.toBeNull();
    expect(chimeSelect).not.toBeNull();

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(volumeInput, '0.35');
      volumeInput!.dispatchEvent(new Event('input', { bubbles: true }));
      chimeSelect!.value = 'soft';
      chimeSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    expect(getSoundPreferenceState()).toMatchObject({
      volume: 0.35,
      chimeSound: 'soft',
    });
    expect(localStorage.getItem('kookr-sound-volume')).toBe('0.35');
    expect(localStorage.getItem('kookr-chime-sound')).toBe('soft');
  });

  test('offers and persists the round-robin default agent', async () => {
    await flush();

    const select = container.querySelector<HTMLSelectElement>('.settings-agent-select select');
    expect(select).not.toBeNull();
    const optionValues = Array.from(select!.options).map((o) => o.value);
    expect(optionValues).toContain('round-robin');

    await act(async () => {
      select!.value = 'round-robin';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();

    const fetchMock = vi.mocked(fetch);
    const putCall = fetchMock.mock.calls.find(([url, init]) =>
      url === '/api/settings' && init && init.method === 'PUT'
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(String(putCall![1]!.body))).toMatchObject({
      defaultAgentType: 'round-robin',
    });
  });

  test('serializes shortcut saves so older responses do not roll back newer edits', async () => {
    const onSettingsSaved = vi.fn();
    const firstPut = deferred<Response>();
    const secondPut = deferred<Response>();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation((async (url, init) => {
      if (url === '/api/settings' && !init) {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/settings' && init?.method === 'PUT') {
        const putIndex = fetchMock.mock.calls.filter(([callUrl, callInit]) =>
          callUrl === '/api/settings' && callInit?.method === 'PUT'
        ).length;
        return putIndex === 1 ? firstPut.promise : secondPut.promise;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    }) as typeof fetch);

    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    act(() => {
      root.render(React.createElement(SettingsDialog, { onClose: vi.fn(), onSettingsSaved }));
    });
    await flush();

    const quickLaunch = container.querySelector<HTMLInputElement>('input[aria-label="Quick launch shortcut"]');
    const nextTask = container.querySelector<HTMLInputElement>('input[aria-label="Next task shortcut"]');
    expect(quickLaunch).not.toBeNull();
    expect(nextTask).not.toBeNull();

    await act(async () => {
      changeInput(quickLaunch!, 'Ctrl+Shift+L');
    });
    await flush();
    await act(async () => {
      quickLaunch!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();

    await act(async () => {
      changeInput(nextTask!, 'Ctrl+Shift+J');
    });
    await flush();
    await act(async () => {
      nextTask!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    await flush();

    expect(fetchMock.mock.calls.filter(([url, init]) => url === '/api/settings' && init?.method === 'PUT')).toHaveLength(1);
    const firstPutCall = fetchMock.mock.calls.find(([url, init]) => url === '/api/settings' && init?.method === 'PUT');
    expect(JSON.parse(String(firstPutCall![1]!.body)).shortcutBindings).toEqual({
      default: { quick_launch: 'Ctrl+Shift+L' },
    });

    await act(async () => {
      firstPut.resolve({
        ok: true,
        json: async () => ({
          ...DEFAULT_SETTINGS,
          shortcutBindings: { default: { quick_launch: 'Ctrl+Shift+L' } },
        }),
      } as Response);
      await firstPut.promise;
    });
    await flush();

    expect(onSettingsSaved).not.toHaveBeenCalled();
    expect(quickLaunch!.value).toBe('Ctrl+Shift+L');
    expect(nextTask!.value).toBe('Ctrl+Shift+J');
    const putCalls = fetchMock.mock.calls.filter(([url, init]) => url === '/api/settings' && init?.method === 'PUT');
    expect(putCalls).toHaveLength(2);
    expect(JSON.parse(String(putCalls[1]![1]!.body)).shortcutBindings).toEqual({
      default: {
        quick_launch: 'Ctrl+Shift+L',
        next_task: 'Ctrl+Shift+J',
      },
    });

    await act(async () => {
      secondPut.resolve({
        ok: true,
        json: async () => ({
          ...DEFAULT_SETTINGS,
          shortcutBindings: {
            default: {
              quick_launch: 'Ctrl+Shift+L',
              next_task: 'Ctrl+Shift+J',
            },
          },
        }),
      } as Response);
      await secondPut.promise;
    });
    await flush();

    expect(onSettingsSaved).toHaveBeenCalledTimes(1);
    expect(onSettingsSaved).toHaveBeenLastCalledWith(expect.objectContaining({
      shortcutBindings: {
        default: {
          quick_launch: 'Ctrl+Shift+L',
          next_task: 'Ctrl+Shift+J',
        },
      },
    }));
  });

  test('debounced numeric saves use the latest settings including reply snippets', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings' && !init) {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/settings' && init?.method === 'PUT') {
        return { ok: true, json: async () => JSON.parse(String(init.body)) } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });

    await flush();
    const staleTimeout = container.querySelector<HTMLInputElement>('input[aria-label="Stale agent timeout"]');
    expect(staleTimeout).not.toBeNull();

    await act(async () => {
      changeInput(staleTimeout!, '45');
    });

    const addSnippet = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Add snippet');
    expect(addSnippet).toBeDefined();
    await act(async () => {
      addSnippet!.click();
    });
    await flush();

    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    await flush();

    const putCalls = fetchMock.mock.calls.filter(([url, init]) => url === '/api/settings' && init?.method === 'PUT');
    expect(putCalls.length).toBeGreaterThanOrEqual(2);
    const lastBody = JSON.parse(String(putCalls.at(-1)![1]!.body));
    expect(lastBody.watchdogStaleThresholdSec).toBe(45);
    expect(lastBody.replySnippets).toEqual([{ label: 'New reply', text: 'continue' }]);
  });

  test('opened at quotaHeadroomThreshold, General is active and the headroom field is focused (#3408)', async () => {
    await act(async () => {
      root.unmount();
    });
    // jsdom has no layout, so no scrollIntoView; the deep link calls it.
    const scrollIntoView = vi.fn();
    Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
    try {
      root = createRoot(container);
      act(() => {
        root.render(React.createElement(SettingsDialog, { onClose: vi.fn(), focusField: 'quotaHeadroomThreshold' }));
      });
      await flush();
    } finally {
      delete (Element.prototype as Element & { scrollIntoView?: unknown }).scrollIntoView;
    }
    expect(scrollIntoView).toHaveBeenCalledTimes(1);

    const generalTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'General');
    expect(generalTab?.getAttribute('aria-selected')).toBe('true');
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Claude quota headroom"]');
    expect(input).not.toBeNull();
    expect(document.activeElement).toBe(input);
    // The server omitted the field, so the box shows today's default.
    expect(input!.value).toBe('90');
    expect(input!.min).toBe('0');
    expect(input!.max).toBe('100');
  });

  test('opened at claudeAccounts, the Accounts tab shows once and a later settings change does not pull it back', async () => {
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    act(() => {
      root.render(React.createElement(SettingsDialog, { onClose: vi.fn(), focusField: 'claudeAccounts' }));
    });
    await flush();
    const tab = (label: string) => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((t) => t.textContent?.trim() === label)!;
    expect(tab('Accounts').getAttribute('aria-selected')).toBe('true');

    await act(async () => {
      tab('General').click();
    });
    await flush();
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Toggle GitHub polling"]');
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
    });
    await flush();
    expect(tab('General').getAttribute('aria-selected')).toBe('true');
    expect(tab('Accounts').getAttribute('aria-selected')).toBe('false');
  });

  test('saving quota headroom 0 turns the check off and 90 restores the default (#3408)', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings' && !init) {
        return { ok: true, json: async () => ({ ...DEFAULT_SETTINGS, quotaHeadroomThreshold: 75 }) } as Response;
      }
      if (url === '/api/settings' && init?.method === 'PUT') {
        return { ok: true, json: async () => JSON.parse(String(init.body)) } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await act(async () => {
      root.unmount();
    });
    root = renderDialog(container);
    await flush();

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Claude quota headroom"]');
    expect(input?.value).toBe('75');
    const lastPutBody = () => {
      const puts = fetchMock.mock.calls.filter(([url, init]) => url === '/api/settings' && init?.method === 'PUT');
      return JSON.parse(String(puts.at(-1)![1]!.body));
    };

    for (const [typed, saved] of [['0', 0], ['90', 90], ['250', 100]] as const) {
      await act(async () => {
        changeInput(input!, typed);
      });
      await act(async () => {
        vi.advanceTimersByTime(500);
        await Promise.resolve();
      });
      await flush();
      expect(lastPutBody().quotaHeadroomThreshold).toBe(saved);
      expect(useKookrStore.getState().quotaHeadroomThreshold).toBe(saved);
    }
  });

  test('the relay status poll does not put the saved value back over what the operator is typing', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings') {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) } as Response;
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: true,
              source: 'stored',
              relayUrl: 'http://saved-relay.test',
              nodeId: 'saved-node',
              connectionState: 'connected',
              relayConnected: true,
            },
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await flush();

    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    await act(async () => {
      sharingTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    await flush();

    const relayUrlInput = () =>
      Array.from(container.querySelectorAll<HTMLInputElement>('.settings-field input'))[0]!;
    // The first load fills the form from the saved connection.
    expect(relayUrlInput().value).toBe('http://saved-relay.test');

    await act(async () => {
      changeInput(relayUrlInput(), 'http://new-relay.test');
    });
    const pollsBefore = fetchMock.mock.calls.filter(([url, init]) => url === '/api/relay-connection' && !init).length;
    await act(async () => {
      vi.advanceTimersByTime(2_100);
      await Promise.resolve();
    });
    await flush();
    await flush();

    const pollsAfter = fetchMock.mock.calls.filter(([url, init]) => url === '/api/relay-connection' && !init).length;
    expect(pollsAfter).toBeGreaterThan(pollsBefore);
    expect(relayUrlInput().value).toBe('http://new-relay.test');
  });

  test('the relay status poll waits while the tab is hidden and resumes when it is shown', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings') {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) } as Response;
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: { configured: true, source: 'stored', relayUrl: 'http://saved-relay.test', connectionState: 'connected', relayConnected: true },
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await flush();
    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    await act(async () => {
      sharingTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();
    await flush();
    const polls = () => fetchMock.mock.calls.filter(([url, init]) => url === '/api/relay-connection' && !init).length;
    const advance = async (ms: number) => {
      await act(async () => {
        vi.advanceTimersByTime(ms);
        await Promise.resolve();
      });
      await flush();
    };

    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      const pollsWhenHidden = polls();
      await advance(10_000);
      expect(polls()).toBe(pollsWhenHidden);

      hidden.mockReturnValue(false);
      await advance(2_100);
      expect(polls()).toBeGreaterThan(pollsWhenHidden);
    } finally {
      hidden.mockRestore();
    }
  });

  test('connects relay credentials from the Sharing tab with the share CSRF token', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings') {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) } as Response;
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: false,
              source: 'none',
              connectionState: 'localOnly',
              relayConnected: false,
            },
          }),
        } as Response;
      }
      if (url === '/api/relay-connection/connect' && init?.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: true,
              source: 'stored',
              relayUrl: 'http://relay.test',
              nodeId: 'kookr-node-test',
              connectionState: 'connected',
              relayConnected: true,
            },
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await flush();

    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    await act(async () => {
      sharingTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const inputs = Array.from(container.querySelectorAll<HTMLInputElement>('.settings-field input'));
    await act(async () => {
      changeInput(inputs[0]!, 'http://relay.test');
      changeInput(inputs[1]!, 'kookr-node-test');
      changeInput(inputs[2]!, 'node-token-secret');
    });
    await flush();

    const connect = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Connect');
    expect(connect?.disabled).toBe(false);
    await act(async () => {
      connect!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const connectCall = fetchMock.mock.calls.find(([url, init]) =>
      url === '/api/relay-connection/connect' && init?.method === 'POST'
    );
    expect(connectCall).toBeDefined();
    expect(connectCall![1]!.headers).toMatchObject({ 'x-kookr-csrf': 'csrf-relay' });
    expect(JSON.parse(String(connectCall![1]!.body))).toEqual({
      relayUrl: 'http://relay.test',
      nodeId: 'kookr-node-test',
      relayToken: 'node-token-secret',
    });
  });

  test.each([
    ['fixEnv', 'Fix env', 'No .env file or process relay admin token was found.', 'Set KOOKR_RELAY_ADMIN_TOKEN in /tmp/kookr/.env'] as const,
    ['restartRelay', 'Restart relay', 'Relay env changed after the relay process started.', 'pnpm relay:restart'] as const,
    ['repairRelayPairing', 'Reconnect node', 'Relay rejected the configured node credential.', 'Open Settings > Sharing and pair this node again.'] as const,
    ['restartKookr', 'Restart Kookr', 'The relay admin token is present in .env but the running Kookr process has not loaded it.', 'pnpm prod:restart'] as const,
  ])('surfaces %s relay setup diagnosis in Settings', async (kind, label, reason, command) => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings') {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) } as Response;
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: relayStatusWithAction(kind, reason, command),
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await flush();

    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    await act(async () => {
      sharingTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(container.textContent).toContain(label);
    expect(container.textContent).toContain(reason);
    expect(container.textContent).toContain(command);
  });

  test('makes relay admin-token-only setup actionable through Pair instead of Connect', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings') {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) } as Response;
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: false,
              source: 'none',
              connectionState: 'localOnly',
              relayConnected: false,
            },
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await flush();

    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    await act(async () => {
      sharingTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const inputs = Array.from(container.querySelectorAll<HTMLInputElement>('.settings-field input'));
    await act(async () => {
      changeInput(inputs[0]!, 'http://relay.test');
      changeInput(inputs[3]!, 'admin-token-secret');
    });
    await flush();

    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    const connect = buttons.find((button) => button.textContent?.trim() === 'Connect');
    const pair = buttons.find((button) => button.textContent?.trim() === 'Pair');
    expect(connect?.disabled).toBe(true);
    expect(pair?.disabled).toBe(false);
    expect(container.textContent).toContain('Use Pair with a relay admin token to create this node ID and token.');
    expect(container.textContent).toContain('Use Connect only when you already have both.');
  });

  test('pairs a custom relay with an admin token without sending a node token', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings') {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) } as Response;
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: false,
              source: 'none',
              connectionState: 'localOnly',
              relayConnected: false,
            },
          }),
        } as Response;
      }
      if (url === '/api/relay-connection/pair' && init?.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: true,
              source: 'stored',
              relayUrl: 'http://relay.test',
              nodeId: 'kookr-node-paired',
              displayName: 'Desk',
              connectionState: 'connected',
              relayConnected: true,
            },
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await flush();

    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    await act(async () => {
      sharingTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const inputs = Array.from(container.querySelectorAll<HTMLInputElement>('.settings-field input'));
    await act(async () => {
      changeInput(inputs[0]!, 'http://relay.test');
      changeInput(inputs[3]!, 'admin-token-secret');
      changeInput(inputs[4]!, 'Desk');
    });
    await flush();

    const pair = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Pair');
    expect(pair?.disabled).toBe(false);
    await act(async () => {
      pair!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const pairCall = fetchMock.mock.calls.find(([url, init]) =>
      url === '/api/relay-connection/pair' && init?.method === 'POST'
    );
    expect(pairCall).toBeDefined();
    expect(pairCall![1]!.headers).toMatchObject({ 'x-kookr-csrf': 'csrf-relay' });
    expect(JSON.parse(String(pairCall![1]!.body))).toEqual({
      relayUrl: 'http://relay.test',
      relayAdminToken: 'admin-token-secret',
      displayName: 'Desk',
    });
  });

  test('pairs the hosted relay when the operational gate is ready', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings') {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) } as Response;
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: false,
              source: 'none',
              connectionState: 'localOnly',
              relayConnected: false,
              hostedRelay: {
                configured: true,
                relayUrl: 'https://share.kookr.dev',
                defaultEnabled: true,
                operationalGatesMet: true,
                mode: 'available',
                message: 'Hosted relay is ready.',
                checkedAt: '2026-05-16T00:00:00.000Z',
                gates: {
                  deploymentOwner: true,
                  environment: true,
                  tlsDomain: true,
                  tenantIsolation: true,
                  accountDeviceAuth: true,
                  nodePairingAuth: true,
                  dataRetention: true,
                  rateLimitAbuse: true,
                  emergencyMaintenance: true,
                  metricsAlerts: true,
                  privacyNotice: true,
                  syntheticProbes: true,
                  perTenantKillSwitch: true,
                  logEvidenceRedaction: true,
                  incidentEscalation: true,
                },
                terminalViewing: {
                  enabled: false,
                  blockReason: 'hosted-relay-maintenance',
                  disabledTenants: 0,
                },
              },
            },
          }),
        } as Response;
      }
      if (url === '/api/relay-connection/hosted/pair' && init?.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: true,
              source: 'hosted',
              relayUrl: 'https://share.kookr.dev',
              nodeId: 'kookr-node-hosted',
              connectionState: 'connected',
              relayConnected: true,
              hostedRelay: {
                configured: true,
                relayUrl: 'https://share.kookr.dev',
                defaultEnabled: true,
                operationalGatesMet: true,
                mode: 'available',
                message: 'Hosted relay is ready.',
                checkedAt: '2026-05-16T00:00:00.000Z',
                gates: {
                  deploymentOwner: true,
                  environment: true,
                  tlsDomain: true,
                  tenantIsolation: true,
                  accountDeviceAuth: true,
                  nodePairingAuth: true,
                  dataRetention: true,
                  rateLimitAbuse: true,
                  emergencyMaintenance: true,
                  metricsAlerts: true,
                  privacyNotice: true,
                  syntheticProbes: true,
                  perTenantKillSwitch: true,
                  logEvidenceRedaction: true,
                  incidentEscalation: true,
                },
                terminalViewing: { enabled: true, disabledTenants: 0 },
              },
            },
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await flush();

    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    await act(async () => {
      sharingTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(container.textContent).toContain('Hosted relay · Ready');
    const accountInput = Array.from(container.querySelectorAll<HTMLInputElement>('.settings-field input'))
      .find((input) => input.placeholder === 'Hosted relay account token');
    expect(accountInput).toBeDefined();
    await act(async () => {
      changeInput(accountInput!, 'account-token-secret');
    });
    await flush();

    const pairHosted = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Pair hosted relay');
    expect(pairHosted?.disabled).toBe(false);
    await act(async () => {
      pairHosted!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const pairCall = fetchMock.mock.calls.find(([url, init]) =>
      url === '/api/relay-connection/hosted/pair' && init?.method === 'POST'
    );
    expect(pairCall).toBeDefined();
    expect(pairCall![1]!.headers).toMatchObject({ 'x-kookr-csrf': 'csrf-relay' });
    expect(JSON.parse(String(pairCall![1]!.body))).toEqual({
      accountToken: 'account-token-secret',
    });
  });

  test('shows hosted relay maintenance without hiding local settings', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings') {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) } as Response;
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: false,
              source: 'none',
              connectionState: 'localOnly',
              relayConnected: false,
              hostedRelay: {
                configured: true,
                relayUrl: 'https://share.kookr.dev',
                defaultEnabled: true,
                operationalGatesMet: true,
                mode: 'maintenance',
                message: 'Hosted relay is in maintenance mode.',
                checkedAt: '2026-05-16T00:00:00.000Z',
                gates: {
                  deploymentOwner: true,
                  environment: true,
                  tlsDomain: true,
                  tenantIsolation: true,
                  accountDeviceAuth: true,
                  nodePairingAuth: true,
                  dataRetention: true,
                  rateLimitAbuse: true,
                  emergencyMaintenance: true,
                  metricsAlerts: true,
                  privacyNotice: true,
                  syntheticProbes: true,
                  perTenantKillSwitch: true,
                  logEvidenceRedaction: true,
                  incidentEscalation: true,
                },
                terminalViewing: { enabled: true, disabledTenants: 0 },
              },
            },
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await flush();

    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    await act(async () => {
      sharingTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(container.textContent).toContain('Hosted relay · Maintenance');
    expect(container.textContent).toContain('Local Kookr remains available');
    expect(container.textContent).toContain('Relay URL');
  });

  test('rotates a saved relay node token with a fresh admin token', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings') {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) } as Response;
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: true,
              source: 'stored',
              relayUrl: 'http://relay.test',
              nodeId: 'kookr-node-paired',
              connectionState: 'connected',
              relayConnected: true,
            },
          }),
        } as Response;
      }
      if (url === '/api/relay-connection/rotate' && init?.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: true,
              source: 'stored',
              relayUrl: 'http://relay.test',
              nodeId: 'kookr-node-paired',
              connectionState: 'connected',
              relayConnected: true,
            },
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await flush();

    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    await act(async () => {
      sharingTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const inputs = Array.from(container.querySelectorAll<HTMLInputElement>('.settings-field input'));
    await act(async () => {
      changeInput(inputs[3]!, 'admin-token-secret');
    });
    await flush();

    const rotate = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Rotate token');
    expect(rotate?.disabled).toBe(false);
    await act(async () => {
      rotate!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const rotateCall = fetchMock.mock.calls.find(([url, init]) =>
      url === '/api/relay-connection/rotate' && init?.method === 'POST'
    );
    expect(rotateCall).toBeDefined();
    expect(rotateCall![1]!.headers).toMatchObject({ 'x-kookr-csrf': 'csrf-relay' });
    expect(JSON.parse(String(rotateCall![1]!.body))).toEqual({
      relayAdminToken: 'admin-token-secret',
    });
  });

  test('announces failed recovery results as errors', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings') {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) } as Response;
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: true,
              source: 'stored',
              relayUrl: 'http://relay.test',
              nodeId: 'kookr-node-paired',
              connectionState: 'connected',
              relayConnected: true,
            },
          }),
        } as Response;
      }
      if (url === '/api/session-sharing/recovery/revokeAllShares' && init?.method === 'POST') {
        return {
          ok: true,
          json: async () => ({
            result: {
              action: 'revokeAllShares',
              auditId: 'audit-1',
              state: 'partial',
              message: 'Revoked 1 shares; 1 revocations failed.',
              affected: [],
              verification: 'Some relay revoke calls failed; retry after checking relay logs.',
            },
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await flush();

    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    await act(async () => {
      sharingTab!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const revokeAll = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Revoke all shares');
    expect(revokeAll?.disabled).toBe(false);
    await act(async () => {
      revokeAll!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('Revoked 1 shares; 1 revocations failed.');
    expect(container.textContent).not.toContain('Relay logs are at');
    confirmSpy.mockRestore();
  });

  test('the terminal empty-Enter switch sits under Keyboard Shortcuts, defaults on, and saves per browser', async () => {
    await flush();
    await act(async () => {
      setTerminalEmptyEnterAdvance(true);
    });
    try {
      const toggle = container.querySelector<HTMLButtonElement>('button[aria-labelledby="terminal-empty-enter-label"]');
      expect(toggle).not.toBeNull();
      expect(toggle!.closest('.settings-section')?.querySelector('.settings-section-title')?.textContent)
        .toBe('Keyboard Shortcuts');
      expect(container.querySelector('#terminal-empty-enter-label')?.textContent?.trim())
        .toBe('Enter in an empty terminal goes to the next task');
      // The help text names the dedicated shortcuts that still navigate when it is off.
      const desc = container.querySelector('#terminal-empty-enter-desc')?.textContent ?? '';
      expect(desc).toContain('(next task)');
      expect(desc).toContain('(next finding)');
      expect(toggle!.getAttribute('aria-pressed')).toBe('true');

      await act(async () => {
        toggle!.click();
      });

      expect(toggle!.getAttribute('aria-pressed')).toBe('false');
      expect(getTerminalEmptyEnterAdvance()).toBe(false);
      expect(localStorage.getItem(TERMINAL_EMPTY_ENTER_ADVANCE_KEY)).toBe('false');
      expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
    } finally {
      await act(async () => {
        setTerminalEmptyEnterAdvance(true);
      });
    }
  });

  test('switching the avatar panel on always opens it, even if it was left minimised', async () => {
    await flush();
    await act(async () => {
      updateAvatarPanelPrefs({ enabled: false, minimized: true, width: 450 });
    });
    try {
      const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Toggle avatar panel"]');
      expect(toggle).not.toBeNull();
      expect(toggle!.getAttribute('aria-pressed')).toBe('false');

      await act(async () => {
        toggle!.click();
      });

      expect(toggle!.getAttribute('aria-pressed')).toBe('true');
      // Per-browser preference: it goes to localStorage, not to the server settings.
      expect(JSON.parse(localStorage.getItem(AVATAR_PANEL_KEY) ?? 'null')).toEqual({
        enabled: true,
        minimized: false,
        width: 450,
      });
      expect(vi.mocked(fetch).mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);

      await act(async () => {
        toggle!.click();
      });
      expect(toggle!.getAttribute('aria-pressed')).toBe('false');
      expect(JSON.parse(localStorage.getItem(AVATAR_PANEL_KEY) ?? 'null').enabled).toBe(false);
    } finally {
      await act(async () => {
        updateAvatarPanelPrefs({ enabled: false, minimized: false, width: undefined });
      });
    }
  });

  test('Lucy interaction log toggle sits under the avatar panel toggle, defaults on, and persists the off switch', async () => {
    await flush();

    const avatarToggle = container.querySelector<HTMLButtonElement>('[aria-label="Toggle avatar panel"]');
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-labelledby="lucy-log-label"]');
    expect(toggle).not.toBeNull();
    // The accessible name is the visible label, and the helper text is the description.
    expect(container.querySelector('#lucy-log-label')?.textContent).toBe("Keep a local log of Lucy's interactions");
    expect(toggle!.getAttribute('aria-describedby')).toBe('lucy-log-desc');
    expect(container.querySelector('#lucy-log-desc')?.textContent).toContain('Saved on this machine only');
    expect(toggle!.hasAttribute('aria-label')).toBe(false);
    const avatarRow = avatarToggle!.closest('.settings-row');
    expect(avatarRow!.nextElementSibling).toBe(toggle!.closest('.settings-row'));
    const row = toggle!.closest('.settings-row')!;
    expect(row.textContent).toContain("Keep a local log of Lucy's interactions");
    expect(row.textContent).toContain(
      'Saved on this machine only (~/.kookr/lucy-interactions.jsonl). Used to improve how she talks.',
    );
    // The mock server omits the field; absent means the server default (on).
    expect(toggle!.getAttribute('aria-pressed')).toBe('true');

    vi.mocked(fetch).mockImplementation(async (_input, init) => {
      if (init && init.method === 'PUT') {
        return { ok: true, status: 200, json: async () => JSON.parse(String(init.body)) };
      }
      return { ok: true, status: 200, json: async () => DEFAULT_SETTINGS };
    });
    await act(async () => {
      toggle!.click();
    });
    await flush();
    expect(toggle!.getAttribute('aria-pressed')).toBe('false');

    const putCall = vi.mocked(fetch).mock.calls.find(([url, init]) =>
      url === '/api/settings' && init && init.method === 'PUT'
    );
    expect(putCall).toBeDefined();
    expect(JSON.parse(String(putCall![1]!.body))).toMatchObject({ lucyInteractionLog: false });
  });

  test('muted kinds of Lucy\'s own lines are listed and can be turned back on through the one-kind route', async () => {
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (input === '/api/lucy/says-mute') return { ok: true, status: 200, json: async () => ({ mutedKinds: ['task_failed'] }) } as Response;
      return { ok: true, status: 200, json: async () => ({ ...DEFAULT_SETTINGS, lucySaysMutedKinds: ['task_stalled', 'task_failed'] }) } as Response;
    });
    await act(async () => { root.unmount(); });
    root = renderDialog(container);
    await flush();
    const list = container.querySelector('[data-testid="lucy-says-muted"]')!;
    const buttons = Array.from(list.querySelectorAll('button'));
    expect(buttons.map((b) => b.textContent)).toEqual(['Turn back on: tasks going quiet', 'Turn back on: tasks that fail']);
    await act(async () => { buttons[0]!.click(); });
    await flush();
    const call = vi.mocked(fetch).mock.calls.find(([url]) => url === '/api/lucy/says-mute')!;
    expect(JSON.parse(String(call[1]!.body))).toEqual({ kind: 'task_stalled', muted: false });
    expect(Array.from(container.querySelectorAll('[data-testid="lucy-says-muted"] button')).map((b) => b.textContent)).toEqual(['Turn back on: tasks that fail']);
  });

  test('Lucy autonomy: three levels, and Hands-off needs the warning step before anything is saved', async () => {
    await flush();
    const radios = () => Array.from(container.querySelectorAll<HTMLInputElement>('input[name="lucyAutonomy"]'));
    expect(radios().map((r) => r.value)).toEqual(['careful', 'balanced', 'hands-off']);
    expect(radios().find((r) => r.checked)!.value).toBe('balanced');
    const text = container.textContent ?? '';
    expect(text).toContain('Tasks Lucy starts always ask for permission, even if this install bypasses permissions. She shows a card and waits for your go.');
    expect(text).toContain('Tasks Lucy starts run exactly like a task started from the Launch tab. She shows a card and waits for your go.');
    expect(text).toContain('Tasks Lucy starts run with every permission bypassed. A clear request starts after a short window in which you can say cancel.');

    vi.mocked(fetch).mockImplementation(async (_input, init) => {
      if (init && init.method === 'PUT') return { ok: true, status: 200, json: async () => JSON.parse(String(init.body)) };
      return { ok: true, status: 200, json: async () => DEFAULT_SETTINGS };
    });
    const puts = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => url === '/api/settings' && init?.method === 'PUT');
    const click = async (el: HTMLElement) => { await act(async () => { el.click(); }); await flush(); };

    await click(radios().find((r) => r.value === 'hands-off')!);
    const warning = container.querySelector('[data-testid="lucy-autonomy-warning"]');
    expect(warning).not.toBeNull();
    expect(warning!.textContent).toContain('--dangerously-skip-permissions');
    expect(warning!.textContent).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(puts()).toHaveLength(0);

    await click(Array.from(warning!.querySelectorAll('button')).find((b) => b.textContent === 'Turn on hands-off')!);
    expect(puts()).toHaveLength(1);
    expect(JSON.parse(String(puts()[0]![1]!.body))).toMatchObject({ lucyAutonomy: 'hands-off' });
    expect(container.querySelector('[data-testid="lucy-autonomy-warning"]')).toBeNull();

    // Going back to a safer level saves at once, with no warning.
    await click(radios().find((r) => r.value === 'careful')!);
    expect(JSON.parse(String(puts()[1]![1]!.body))).toMatchObject({ lucyAutonomy: 'careful' });
  });

  test('Lucy autonomy: declining the Hands-off warning saves nothing', async () => {
    await flush();
    const radio = container.querySelector<HTMLInputElement>('input[name="lucyAutonomy"][value="hands-off"]')!;
    await act(async () => { radio.click(); });
    await flush();
    const keep = Array.from(container.querySelectorAll('[data-testid="lucy-autonomy-warning"] button')).find((b) => b.textContent?.startsWith('Keep'))!;
    await act(async () => { (keep as HTMLElement).click(); });
    await flush();
    expect(container.querySelector('[data-testid="lucy-autonomy-warning"]')).toBeNull();
    expect(vi.mocked(fetch).mock.calls.filter(([url, init]) => url === '/api/settings' && init?.method === 'PUT')).toHaveLength(0);
  });

  test('search filters General settings to matching rows and hides other sections', async () => {
    await flush();

    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search settings"]');
    expect(search).not.toBeNull();

    await act(async () => {
      changeInput(search!, 'Quiet hours');
    });
    await flush();

    const notifications = sectionByTitle(container, 'Notifications & Alerts');
    const taskManagement = sectionByTitle(container, 'Task Management');
    expect(notifications).toBeDefined();
    expect(taskManagement).toBeDefined();
    // The section owning the matched row stays visible; unrelated sections hide.
    expect(notifications!.style.display).not.toBe('none');
    expect(taskManagement!.style.display).toBe('none');

    // Within the matched section, the matching row stays while a sibling hides.
    const quietHoursRow = container
      .querySelector('.settings-quiet-hours')
      ?.closest<HTMLElement>('.settings-row');
    const soundRow = container
      .querySelector('[aria-label="Toggle sound alerts"]')
      ?.closest<HTMLElement>('.settings-row');
    expect(quietHoursRow).toBeDefined();
    expect(soundRow).toBeDefined();
    expect(quietHoursRow!.style.display).not.toBe('none');
    expect(soundRow!.style.display).toBe('none');
  });

  test('clearing the search query restores every section', async () => {
    await flush();

    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search settings"]');
    await act(async () => {
      changeInput(search!, 'Quiet hours');
    });
    await flush();
    expect(sectionByTitle(container, 'Task Management')!.style.display).toBe('none');

    await act(async () => {
      changeInput(search!, '');
    });
    await flush();

    for (const section of Array.from(container.querySelectorAll<HTMLElement>('.settings-section'))) {
      expect(section.style.display).not.toBe('none');
    }
    for (const row of Array.from(container.querySelectorAll<HTMLElement>('.settings-row'))) {
      expect(row.style.display).not.toBe('none');
    }
  });

  test('search switches to the Hooks tab when the only match lives there', async () => {
    await flush();

    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search settings"]');
    await act(async () => {
      changeInput(search!, 'SessionStart');
    });
    await flush();

    const hooksTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Hooks');
    expect(hooksTab?.getAttribute('aria-selected')).toBe('true');
    expect(container.textContent).toContain('SessionStart');

    // Guard against a "switched but shows nothing" regression: jsdom textContent
    // includes display:none nodes, so also assert the Hooks section is actually
    // visible and that a non-matching hook row was filtered out.
    const hooksSection = sectionByTitle(container, 'Hooks (read-only)');
    expect(hooksSection).toBeDefined();
    expect(hooksSection!.style.display).not.toBe('none');
    const rows = Array.from(container.querySelectorAll<HTMLElement>('.hook-inventory-row'));
    const nonMatchingRow = rows.find((row) => !row.textContent?.includes('SessionStart'));
    expect(nonMatchingRow).toBeDefined();
    expect(nonMatchingRow!.style.display).toBe('none');
  });

  test('search switches to the Accounts tab for account terms', async () => {
    await flush();

    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search settings"]');
    await act(async () => {
      changeInput(search!, 'setup-token');
    });
    await flush();

    const accountsTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Accounts');
    expect(accountsTab?.getAttribute('aria-selected')).toBe('true');
    const addSection = sectionByTitle(container, 'Add your second account');
    expect(addSection).toBeDefined();
    expect(addSection!.style.display).not.toBe('none');
  });

  test('search switches to the Sharing tab when the only match lives there', async () => {
    const fetchMock = vi.mocked(fetch);
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/settings') {
        return { ok: true, json: async () => DEFAULT_SETTINGS } as Response;
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) } as Response;
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: false,
              source: 'none',
              connectionState: 'localOnly',
              relayConnected: false,
            },
          }),
        } as Response;
      }
      throw new Error(`unexpected fetch ${String(url)}`);
    });
    await flush();

    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search settings"]');
    // "Node ID" is a Sharing field label that is NOT part of the section's
    // first title — it exercises the structure-agnostic filter (the Sharing
    // panel is one section, two titles, zero .settings-row elements).
    await act(async () => {
      changeInput(search!, 'Node ID');
    });
    await flush();

    const sharingTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent?.trim() === 'Sharing');
    expect(sharingTab?.getAttribute('aria-selected')).toBe('true');
    // The Sharing section stays visible (not force-hidden into a false "no
    // results"), and the empty-state message is absent.
    const relaySection = sectionByTitle(container, 'Relay Connection');
    expect(relaySection).toBeDefined();
    expect(relaySection!.style.display).not.toBe('none');
    expect(container.textContent).not.toContain('No settings match');
  });

  test('search reports when nothing matches on any tab', async () => {
    await flush();

    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search settings"]');
    await act(async () => {
      changeInput(search!, 'zzzznotasetting');
    });
    await flush();

    expect(container.textContent).toContain('No settings match');
    for (const section of Array.from(container.querySelectorAll<HTMLElement>('.settings-section'))) {
      expect(section.style.display).toBe('none');
    }
  });
});

describe('SettingsDialog desktop-notification permission row', () => {
  let container: HTMLDivElement;
  let root: Root;

  function stubNotification(
    permission: NotificationPermission,
    requestPermission?: ReturnType<typeof vi.fn>,
  ): void {
    const ctor = vi.fn() as unknown as {
      permission: NotificationPermission;
      requestPermission: () => Promise<NotificationPermission>;
    };
    ctor.permission = permission;
    ctor.requestPermission = requestPermission ?? vi.fn(async () => permission);
    vi.stubGlobal('Notification', ctor);
  }

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => DEFAULT_SETTINGS,
    })));
    __resetSoundPreferenceForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => {
      root.unmount();
    });
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
    localStorage.clear();
    __resetSoundPreferenceForTests();
  });

  test('shows an On indicator and no enable button when permission is granted', async () => {
    stubNotification('granted');
    root = renderDialog(container);
    await flush();

    const status = container.querySelector('.settings-permission-status.granted');
    expect(status).not.toBeNull();
    expect(status!.textContent).toContain('On');
    expect(container.querySelector('[aria-label="Enable desktop notifications"]')).toBeNull();
    expect(container.textContent).not.toContain('Re-enable them in your');
  });

  test('offers a working enable action when permission is default', async () => {
    const requestPermission = vi.fn(async () => 'granted' as NotificationPermission);
    stubNotification('default', requestPermission);
    root = renderDialog(container);
    await flush();

    const enableButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable desktop notifications"]',
    );
    expect(enableButton).not.toBeNull();
    expect(container.querySelector('.settings-permission-status')).toBeNull();

    await act(async () => {
      enableButton!.click();
    });
    await flush();

    expect(requestPermission).toHaveBeenCalledTimes(1);
    // After granting, the row flips to the On indicator and the button is gone.
    const status = container.querySelector('.settings-permission-status.granted');
    expect(status).not.toBeNull();
    expect(container.querySelector('[aria-label="Enable desktop notifications"]')).toBeNull();
  });

  test('flips to blocked guidance when the enable prompt is dismissed', async () => {
    const requestPermission = vi.fn(async () => 'denied' as NotificationPermission);
    stubNotification('default', requestPermission);
    root = renderDialog(container);
    await flush();

    const enableButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable desktop notifications"]',
    );
    expect(enableButton).not.toBeNull();

    await act(async () => {
      enableButton!.click();
    });
    await flush();

    expect(requestPermission).toHaveBeenCalledTimes(1);
    // A dismissed/blocked prompt resolves to 'denied'; the row must surface the
    // re-enable guidance and drop the now-dead Enable button.
    const status = container.querySelector('.settings-permission-status.denied');
    expect(status).not.toBeNull();
    expect(container.querySelector('[aria-label="Enable desktop notifications"]')).toBeNull();
    expect(container.textContent).toContain('Re-enable them in your');
  });

  test('keeps reflecting reality when requestPermission rejects', async () => {
    // Legacy callback-style implementations can throw when awaited. The handler
    // must fall back to re-reading the current permission rather than crashing.
    const requestPermission = vi.fn(async () => {
      throw new Error('legacy callback API');
    });
    stubNotification('default', requestPermission as unknown as ReturnType<typeof vi.fn>);
    root = renderDialog(container);
    await flush();

    const enableButton = container.querySelector<HTMLButtonElement>(
      '[aria-label="Enable desktop notifications"]',
    );
    expect(enableButton).not.toBeNull();

    await act(async () => {
      enableButton!.click();
    });
    await flush();

    expect(requestPermission).toHaveBeenCalledTimes(1);
    // Permission stayed 'default', so the row keeps offering the enable action
    // instead of getting stuck or throwing.
    expect(container.querySelector('[aria-label="Enable desktop notifications"]')).not.toBeNull();
    expect(container.querySelector('.settings-permission-status')).toBeNull();
  });

  test('shows re-enable guidance and no dead button when permission is denied', async () => {
    stubNotification('denied');
    root = renderDialog(container);
    await flush();

    const status = container.querySelector('.settings-permission-status.denied');
    expect(status).not.toBeNull();
    expect(status!.textContent).toContain('Blocked');
    expect(container.querySelector('[aria-label="Enable desktop notifications"]')).toBeNull();
    expect(container.textContent).toContain('Re-enable them in your');
  });

  test('renders no permission row when the Notification API is unavailable', async () => {
    vi.stubGlobal('Notification', undefined);
    root = renderDialog(container);
    await flush();

    expect(container.textContent).toContain('Notifications & Alerts');
    expect(container.querySelector('.settings-permission')).toBeNull();
    expect(container.querySelector('[aria-label="Enable desktop notifications"]')).toBeNull();
  });

  function stubSettingsWith(extra: Record<string, unknown>) {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ ...DEFAULT_SETTINGS, ...extra }),
    })));
  }

  test('names where server alerts go (issue #3924)', async () => {
    stubSettingsWith({ alertDestination: { channels: ['telegram_owner_chat'], label: 'Telegram (owner chat)' } });
    root = renderDialog(container);
    await flush();

    const row = sectionByTitle(container, 'Notifications & Alerts')
      ?.querySelector('[data-testid="alert-destination"]');
    expect(row).toBeTruthy();
    expect(row!.querySelector('[role="status"]')?.textContent).toBe('Telegram (owner chat)');
    expect(row!.querySelector('[role="note"]')).toBeNull();
  });

  test('warns once when server alerts go nowhere outside the dashboard (issue #3924)', async () => {
    stubSettingsWith({
      alertDestination: {
        channels: [],
        label: 'nowhere outside the dashboard',
        reason: 'no alert channel is configured and the Telegram bot is not set up',
      },
    });
    root = renderDialog(container);
    await flush();

    const notes = container.querySelectorAll('[data-testid="alert-destination"] [role="note"]');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.textContent).toContain('never leave this machine');
    expect(notes[0]!.textContent).toContain('the Telegram bot is not set up');
    expect(notes[0]!.textContent).toContain('KOOKR_SIGNAL_TELEGRAM_CHAT_ID');
  });

  test('keeps the alert row after a save (issue #3924)', async () => {
    const destination = {
      channels: [],
      label: 'nowhere outside the dashboard',
      reason: 'no alert channel is configured and the Telegram bot is not set up',
    };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      // PUT echoes the committed settings without the read-only field, as an
      // older server would; GET carries it.
      if (url === '/api/settings' && init?.method === 'PUT') {
        return { ok: true, status: 200, json: async () => ({ ...DEFAULT_SETTINGS, hungTaskReapEnabled: true, warnings: [] }) };
      }
      return { ok: true, json: async () => ({ ...DEFAULT_SETTINGS, alertDestination: destination }) };
    }));
    root = renderDialog(container);
    await flush();
    expect(container.querySelector('[data-testid="alert-destination"] [role="note"]')).not.toBeNull();

    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Toggle hung-task reaper"]');
    expect(toggle).not.toBeNull();
    await act(async () => { toggle!.click(); });
    await flush();

    expect(vi.mocked(fetch).mock.calls.some(([u, i]) => u === '/api/settings' && i?.method === 'PUT')).toBe(true);
    const row = container.querySelector('[data-testid="alert-destination"]');
    expect(row?.querySelector('[role="status"]')?.textContent).toBe('nowhere outside the dashboard');
    expect(row?.querySelector('[role="note"]')).not.toBeNull();
  });

  test('shows no alert row for an older server without the field (issue #3924)', async () => {
    root = renderDialog(container);
    await flush();
    expect(container.querySelector('[data-testid="alert-destination"]')).toBeNull();
  });

  test('changing another setting after editing claudeAccountFailoverOrder on the Accounts tab does not erase the failover list', async () => {
    let persisted: Record<string, unknown> = { ...DEFAULT_SETTINGS };
    const putBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/claude-accounts') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            accounts: [
              { name: 'host', isDefault: true },
              { name: 'pro', isDefault: false, tokenHint: 'wxyz' },
            ],
            default: 'host',
          }),
        };
      }
      if (url === '/api/settings' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        putBodies.push(body);
        persisted = { ...body };
        return { ok: true, status: 200, json: async () => ({ ...persisted, warnings: [] }) };
      }
      if (url === '/api/settings') {
        return { ok: true, status: 200, json: async () => ({ ...persisted }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    }));

    root = renderDialog(container);
    await flush();

    // Switch to Accounts tab and add `pro` to automatic failover.
    const accountsTab = container.querySelector<HTMLButtonElement>('#settings-tab-accounts');
    expect(accountsTab).not.toBeNull();
    await act(async () => { accountsTab!.click(); });
    await flush();
    const addPro = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="claude-failover-order"] button'))
      .find((b) => b.textContent?.trim() === 'Add pro');
    expect(addPro).not.toBeNull();
    await act(async () => { addPro!.click(); });
    await flush();
    expect(persisted.claudeAccountFailoverOrder).toEqual(['pro']);

    // Switch back to General tab and toggle an unrelated setting.
    const generalTab = container.querySelector<HTMLButtonElement>('#settings-tab-general');
    expect(generalTab).not.toBeNull();
    await act(async () => { generalTab!.click(); });
    await flush();
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Toggle hung-task reaper"]');
    expect(toggle).not.toBeNull();
    await act(async () => { toggle!.click(); });
    await flush();

    // The dialog's PUT must preserve `claudeAccountFailoverOrder` instead of overwriting it with stale state.
    expect(putBodies.at(-1)?.claudeAccountFailoverOrder).toEqual(['pro']);
    expect(persisted.claudeAccountFailoverOrder).toEqual(['pro']);
  });
});

describe('SettingsDialog R3 structural & persistence clarity (I-02)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/settings' && !init) {
        return { ok: true, json: async () => DEFAULT_SETTINGS };
      }
      if (url === '/api/share/csrf-token') {
        return { ok: true, json: async () => ({ csrfToken: 'csrf-relay' }) };
      }
      if (url === '/api/relay-connection' && !init) {
        return {
          ok: true,
          json: async () => ({
            status: {
              configured: false,
              source: 'none',
              connectionState: 'localOnly',
              relayConnected: false,
              setupDiagnosis: {
                envState: 'missing-env',
                envMessage: 'Missing token',
                requiresRelayRestart: false,
                envFilePath: '/tmp/.env',
                localRelayCommands: {
                  start: 'pnpm relay:start',
                  status: 'pnpm relay:status',
                  logs: 'pnpm relay:logs',
                  restart: 'pnpm relay:restart',
                  stop: 'pnpm relay:stop',
                  doctor: 'pnpm relay:doctor',
                },
                recommendedAction: { kind: 'none', reason: '' },
              },
            },
          }),
        };
      }
      if (url === '/api/claude-accounts') {
        return {
          ok: true,
          json: async () => ({ accounts: [{ name: 'host', isDefault: true }], default: 'host' }),
        };
      }
      return { ok: true, json: async () => ({}) };
    }));
    __resetSoundPreferenceForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = renderDialog(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
    localStorage.clear();
    __resetSoundPreferenceForTests();
  });

  test('shows Auto-saved + Close when General is clean, and Cancel + Save changes only when dirty', async () => {
    await flush();

    const footer = () => container.querySelector('[data-testid="settings-dialog-footer"]')!;
    const footerButtons = () => Array.from(footer().querySelectorAll('button')).map((b) => b.textContent?.trim());

    expect(footer().querySelector('[role="status"]')?.textContent).toBe('Auto-saved');
    expect(footerButtons()).toEqual(['Close']);

    const quickLaunch = container.querySelector<HTMLInputElement>('input[aria-label="Quick launch shortcut"]')!;
    await act(async () => {
      changeInput(quickLaunch, 'Ctrl+Shift+Y');
    });
    await flush();

    expect(footer().querySelector('[role="status"]')?.textContent).toContain('1 unsaved change');
    expect(footerButtons()).toEqual(['Cancel', 'Save changes']);
  });

  test('shows calm direct-action or read-only readout with Close on non-General tabs', async () => {
    await flush();

    const footer = () => container.querySelector('[data-testid="settings-dialog-footer"]')!;
    const footerButtons = () => Array.from(footer().querySelectorAll('button')).map((b) => b.textContent?.trim());
    const clickTab = async (tabId: string) => {
      await act(async () => {
        container.querySelector<HTMLButtonElement>(`#settings-tab-${tabId}`)!.click();
      });
      await flush();
    };

    await clickTab('accounts');
    expect(footer().querySelector('[role="status"]')?.textContent).toBe('Direct actions — changes apply immediately');
    expect(footerButtons()).toEqual(['Close']);

    await clickTab('sharing');
    expect(footer().querySelector('[role="status"]')?.textContent).toBe('Direct actions — changes apply immediately');
    expect(footerButtons()).toEqual(['Close']);

    await clickTab('hooks');
    expect(footer().querySelector('[role="status"]')?.textContent).toBe('Read-only — injected into launched agents');
    expect(footerButtons()).toEqual(['Close']);
  });

  test('Sharing tab renders preflight banner, isolates Danger Zone actions, and moves Relay logs out', async () => {
    await flush();
    await act(async () => {
      container.querySelector<HTMLButtonElement>('#settings-tab-sharing')!.click();
    });
    await flush();

    const preflight = container.querySelector('[data-testid="relay-disabled-preflight"]');
    expect(preflight).not.toBeNull();
    expect(preflight!.textContent).toContain('Relay sharing is off (local-only mode)');

    const dangerZone = container.querySelector('[data-testid="sharing-danger-zone"]');
    expect(dangerZone).not.toBeNull();
    expect(dangerZone!.textContent).toContain('Recovery controls — these actions');

    const dangerButtons = Array.from(dangerZone!.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(dangerButtons).toEqual([
      'Revoke all shares',
      'Disable terminal sharing',
      'Rotate credential',
      'Reset relay state',
      'Forget',
    ]);

    const forgetBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Forget');
    expect(forgetBtn).toBeDefined();
    expect(dangerZone!.contains(forgetBtn!)).toBe(true);

    const relayLogs = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Relay logs');
    expect(relayLogs).toBeDefined();
    expect(dangerZone!.contains(relayLogs!)).toBe(false);
  });

  test('Forget requires confirmation before calling DELETE /api/relay-connection/credentials', async () => {
    const deleteCalls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('/api/relay-connection/credentials') && init?.method === 'DELETE') {
        deleteCalls.push(url);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.includes('/api/relay-connection') && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            status: {
              configured: true,
              source: 'stored',
              relayUrl: 'https://relay.example.com',
              nodeId: 'node-1',
              displayName: 'Test Node',
              connectionState: 'connected',
              relayConnected: true,
              envManaged: false,
            },
            capabilities: { enabled: true },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return origFetch(input as Parameters<typeof origFetch>[0], init);
    }) as typeof globalThis.fetch;

    const confirmSpy = vi.spyOn(window, 'confirm');
    try {
      await act(async () => {
        container.querySelector<HTMLButtonElement>('#settings-tab-sharing')!.click();
      });
      await flush();

      const forgetBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button'))
        .find((b) => b.textContent?.trim() === 'Forget');
      expect(forgetBtn).toBeDefined();
      expect(forgetBtn!.disabled).toBe(false);

      // Cancelling confirmation must not send DELETE.
      confirmSpy.mockReturnValueOnce(false);
      await act(async () => {
        forgetBtn!.click();
      });
      await flush();
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(deleteCalls).toHaveLength(0);

      // Accepting confirmation sends DELETE /api/relay-connection/credentials.
      confirmSpy.mockReturnValueOnce(true);
      await act(async () => {
        forgetBtn!.click();
      });
      await flush();
      expect(confirmSpy).toHaveBeenCalledTimes(2);
      expect(deleteCalls).toHaveLength(1);
    } finally {
      confirmSpy.mockRestore();
      globalThis.fetch = origFetch;
    }
  });

  test('exposes stable #notifications and #maintenance anchors and jumps back to General from another tab', async () => {
    await flush();

    const notifications = container.querySelector('#notifications[data-settings-anchor="notifications"]');
    const maintenance = container.querySelector('#maintenance[data-settings-anchor="maintenance"]');
    expect(notifications).not.toBeNull();
    expect(maintenance).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('#settings-tab-hooks')!.click();
    });
    await flush();
    expect(container.querySelector('#notifications')).toBeNull();

    const notificationsNavBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.settings-nav-anchors__btn'))
      .find((b) => b.textContent?.trim() === 'Notifications');
    expect(notificationsNavBtn).toBeDefined();

    await act(async () => {
      notificationsNavBtn!.click();
    });
    await flush();

    const targeted = container.querySelector('#notifications[data-settings-anchor="notifications"]');
    expect(targeted).not.toBeNull();
    expect(targeted!.classList.contains('settings-anchor--targeted')).toBe(true);
  });

  test('keeps unsaved General count visible on Hooks tab and cancels pending debounced save on Close', async () => {
    await flush();
    vi.useFakeTimers();
    try {
      const fetchSpy = globalThis.fetch as unknown as ReturnType<typeof vi.fn>;
      const input = container.querySelector<HTMLInputElement>('input[type="number"]');
      expect(input).not.toBeNull();
      const saveCallsBefore = fetchSpy.mock.calls.filter(([, init]) => {
        const method = (init as RequestInit | undefined)?.method;
        return method === 'PUT' || method === 'PATCH';
      }).length;

      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, '45');
        input!.dispatchEvent(new Event('input', { bubbles: true }));
        input!.dispatchEvent(new Event('change', { bubbles: true }));
      });

      await act(async () => {
        container.querySelector<HTMLButtonElement>('#settings-tab-hooks')!.click();
      });
      await vi.advanceTimersByTimeAsync(50);

      const footer = container.querySelector('[data-testid="settings-dialog-footer"]');
      expect(footer?.textContent).toContain('Read-only');
      expect(footer?.textContent).toContain('unsaved on General');

      const closeBtn = Array.from(footer!.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent === 'Close');
      expect(closeBtn).toBeDefined();
      await act(async () => {
        closeBtn!.click();
      });

      await vi.advanceTimersByTimeAsync(1000);
      const saveCallsAfter = fetchSpy.mock.calls.filter(([, init]) => {
        const method = (init as RequestInit | undefined)?.method;
        return method === 'PUT' || method === 'PATCH';
      }).length;
      expect(saveCallsAfter).toBe(saveCallsBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  test('renders optional Plugins & skills button outside the tablist without altering the 5 settings tabs', async () => {
    const onOpenPlugins = vi.fn();
    await act(async () => {
      root.unmount();
    });
    root = createRoot(container);
    act(() => {
      root.render(React.createElement(SettingsDialog, { onClose: vi.fn(), onOpenPlugins }));
    });
    await flush();

    const tabs = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]'));
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      'General',
      'Accounts',
      'Sharing',
      'Hooks',
      'Dictation corpus',
    ]);

    const pluginsBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.settings-dialog-nav button'))
      .find((btn) => btn.textContent?.trim() === 'Plugins & skills');
    expect(pluginsBtn).toBeDefined();
    expect(pluginsBtn!.closest('[role="tablist"]')).toBeNull();

    await act(async () => {
      pluginsBtn!.click();
    });
    expect(onOpenPlugins).toHaveBeenCalledTimes(1);
  });
});
