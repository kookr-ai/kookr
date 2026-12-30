// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TopBar } from './TopBar.js';
import { useKookrStore } from '../store/useStore.js';

let root: Root;
let container: HTMLDivElement;

function fetchResponse(body: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    json: () => Promise.resolve(body),
  } as Response;
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function renderTopBar(): void {
  act(() => {
    root.render(
      React.createElement(TopBar, {
        findings: 0,
        currentIndex: -1,
        totalFindings: 0,
        onLaunch: vi.fn(),
        onCommandPalette: vi.fn(),
        onOperations: vi.fn(),
        onCoordinatorFindings: vi.fn(),
        onTerminalFocusToggle: vi.fn(),
      }),
    );
  });
}

describe('TopBar plugin update UX', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useKookrStore.setState({
      connected: true,
      buildInfo: {
        commitHash: 'abc123def456',
        commitShort: 'abc123d',
        branch: 'main',
        buildTimestamp: '2026-05-29T12:00:00.000Z',
        version: '0.0.0',
      },
      serverStartedAt: '2026-05-29T12:00:00.000Z',
      totalSpendUsd: 0,
      agents: [],
      circuitBreakers: [],
      diagnosticReport: null,
      coordinator: null,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  test('runs the backend plugin update and keeps manual commands in details', async () => {
    const stalePlugin = {
      pluginId: 'kookr-toolkit@kookr',
      installedVersion: '0.4.1',
      availableVersion: '0.7.4',
      stale: true,
    };
    // The toolkit install/stale status now comes from /api/plugins (slice 1d).
    const updatedManaged = {
      id: 'kookr-toolkit@kookr',
      installedVersion: '0.7.4',
      availableVersion: '0.7.4',
      enablement: 'enabled',
      staleness: { state: 'current', source: 'git', observedAt: '2026-11-07T00:00:00.000Z' },
      loadSource: 'marketplace',
      alwaysOnTokens: null,
      uninstallGuard: true,
    };
    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/deploy/status') {
        return Promise.resolve(fetchResponse({
          configured: true,
          available: false,
          runningPort: 4800,
          prodPort: 4800,
        }));
      }
      if (url === '/api/plugins' && (init?.method ?? 'GET') === 'GET') {
        return Promise.resolve(fetchResponse({ plugins: [], toolkit: stalePlugin }));
      }
      if (url === '/api/plugins/kookr-toolkit%40kookr/update' && init?.method === 'POST') {
        return Promise.resolve(fetchResponse({ status: 'updated', plugin: updatedManaged }));
      }
      return Promise.resolve(fetchResponse({}, false, 404));
    });
    vi.stubGlobal('fetch', fetchMock);

    renderTopBar();
    await flush();
    await act(async () => {
      container.querySelector<HTMLElement>('.system-indicator')?.click();
    });

    expect(container.textContent).toContain('Toolkit plugin update available');
    expect(container.textContent).toContain('/plugin marketplace update kookr');

    const updateButton = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent === 'Update plugin') as HTMLButtonElement | undefined;
    expect(updateButton).toBeDefined();
    await act(async () => {
      updateButton?.click();
    });
    await flush();

    expect(fetchMock).toHaveBeenCalledWith('/api/plugins/kookr-toolkit%40kookr/update', { method: 'POST' });
    expect(container.textContent).toContain('Toolkit plugin updated. Restart Claude Code sessions to load it.');
    expect(container.textContent).toContain('claude plugin update kookr-toolkit@kookr');
  });

  test('labels the health dot with the current dashboard connection state', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(fetchResponse({ configured: false }))));

    renderTopBar();
    await flush();

    const connectedDot = container.querySelector<HTMLElement>('.health-dot-connected');
    expect(connectedDot?.getAttribute('role')).toBe('img');
    expect(connectedDot?.getAttribute('aria-label')).toBe('Dashboard WebSocket connected');
    expect(connectedDot?.getAttribute('title')).toBe('Dashboard WebSocket connected');

    useKookrStore.setState({ connected: false });
    renderTopBar();

    const disconnectedDot = container.querySelector<HTMLElement>('.health-dot-disconnected');
    expect(disconnectedDot?.getAttribute('aria-label')).toBe('Dashboard WebSocket disconnected');
    expect(disconnectedDot?.getAttribute('title')).toBe('Dashboard WebSocket disconnected');
  });

  test('command palette trigger hint matches the detected platform', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(fetchResponse({ configured: false }))));
    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux x86_64' });

    renderTopBar();
    await flush();

    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="command-trigger"]');
    expect(trigger?.getAttribute('title')).toBe('Search actions & tasks (Ctrl+K)');
    expect(trigger?.querySelector('.command-trigger-kbd')?.textContent).toBe('Ctrl+K');

    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    renderTopBar();
    await flush();

    const macTrigger = container.querySelector<HTMLButtonElement>('[data-testid="command-trigger"]');
    expect(macTrigger?.getAttribute('title')).toBe('Search actions & tasks (⌘K)');
    expect(macTrigger?.querySelector('.command-trigger-kbd')?.textContent).toBe('⌘K');

    Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
  });
});

describe('TopBar lastRestart blackout display (issue #1979)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useKookrStore.setState({
      connected: true,
      buildInfo: {
        commitHash: 'abc123def456',
        commitShort: 'abc123d',
        branch: 'main',
        buildTimestamp: '2026-05-29T12:00:00.000Z',
        version: '0.0.0',
      },
      serverStartedAt: '2026-05-29T12:00:00.000Z',
      totalSpendUsd: 0,
      agents: [],
      circuitBreakers: [],
      diagnosticReport: null,
      coordinator: null,
      deploying: false,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function openPopoverWithStatus(body: unknown): Promise<void> {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(fetchResponse(body))));
    renderTopBar();
    await flush();
    await act(async () => {
      container.querySelector<HTMLElement>('.system-indicator')?.click();
    });
    await flush();
  }

  test('with fixture lastRestart, popover shows blackout seconds and phase timings', async () => {
    await openPopoverWithStatus({
      configured: true,
      available: false,
      runningPort: 4800,
      prodPort: 4800,
      lastRestart: {
        at: '2026-08-03T12:00:00Z',
        m1Seconds: 5,
        m2Seconds: 40,
        apiBlackoutSeconds: 3,
        dominantPhase: 'M2-ready',
      },
    });

    const block = container.querySelector('[data-testid="deploy-last-restart"]');
    expect(block).not.toBeNull();
    expect(block?.className).toContain('deploy-blackout--warn');
    expect(container.querySelector('[data-testid="deploy-api-blackout"]')?.textContent).toBe('3s');
    expect(container.textContent).toContain('API blackout');
    expect(container.querySelector('[data-testid="deploy-phase-timings"]')?.textContent).toContain(
      'M1 5s',
    );
    expect(container.querySelector('[data-testid="deploy-phase-timings"]')?.textContent).toContain(
      'M2 40s',
    );
    expect(container.querySelector('[data-testid="deploy-phase-timings"]')?.textContent).toContain(
      'dominant M2-ready',
    );
  });

  test('uses green tier when blackout is under 1s', async () => {
    await openPopoverWithStatus({
      configured: true,
      available: false,
      runningPort: 4800,
      prodPort: 4800,
      lastRestart: {
        at: '2026-08-03T12:00:00Z',
        m1Seconds: 1,
        m2Seconds: 10,
        apiBlackoutSeconds: 0.4,
        dominantPhase: 'M1-listen',
      },
    });

    const block = container.querySelector('[data-testid="deploy-last-restart"]');
    expect(block?.className).toContain('deploy-blackout--ok');
    expect(container.querySelector('[data-testid="deploy-api-blackout"]')?.textContent).toBe('0.4s');
  });

  test('uses red tier when blackout is at or above 5s', async () => {
    await openPopoverWithStatus({
      configured: true,
      available: false,
      runningPort: 4800,
      prodPort: 4800,
      lastRestart: {
        at: '2026-08-03T12:00:00Z',
        m1Seconds: 2,
        m2Seconds: 30,
        apiBlackoutSeconds: 9,
        dominantPhase: 'M2-ready',
      },
    });

    const block = container.querySelector('[data-testid="deploy-last-restart"]');
    expect(block?.className).toContain('deploy-blackout--bad');
    expect(container.querySelector('[data-testid="deploy-api-blackout"]')?.textContent).toBe('9s');
  });

  test('without lastRestart field, blackout UI is omitted (UI otherwise unchanged)', async () => {
    await openPopoverWithStatus({
      configured: true,
      available: false,
      runningPort: 4800,
      prodPort: 4800,
    });

    expect(container.querySelector('[data-testid="deploy-last-restart"]')).toBeNull();
    expect(container.querySelector('[data-testid="deploy-phase-timings"]')).toBeNull();
    expect(container.textContent).not.toContain('API blackout');
    expect(container.textContent).toContain('Production is up to date');
  });
});

describe('TopBar triage-queue indicator (#2684)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useKookrStore.setState({
      connected: true,
      totalSpendUsd: 0,
      agents: [],
      circuitBreakers: [],
      diagnosticReport: null,
      coordinator: null,
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function baseProps(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      findings: 0,
      currentIndex: -1,
      totalFindings: 0,
      onLaunch: vi.fn(),
      onCommandPalette: vi.fn(),
      onOperations: vi.fn(),
      onCoordinatorFindings: vi.fn(),
      onTerminalFocusToggle: vi.fn(),
      ...overrides,
    };
  }

  test('clicking the queue indicator invokes onFocusQueue', () => {
    const onFocusQueue = vi.fn();
    act(() => {
      root.render(
        React.createElement(TopBar, baseProps({
          findings: 3,
          currentIndex: 2,
          totalFindings: 3,
          onFocusQueue,
        })),
      );
    });

    const button = container.querySelector('button.queue-info') as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    expect(button?.disabled).toBe(false);
    expect(button?.getAttribute('aria-hidden')).toBeNull();

    act(() => {
      button?.click();
    });
    expect(onFocusQueue).toHaveBeenCalledTimes(1);
  });

  test('the queue label has a full and a short form, and the button keeps the full words (R7-F8)', () => {
    act(() => {
      root.render(React.createElement(TopBar, baseProps({ findings: 7, currentIndex: -1, totalFindings: 7 })));
    });
    const button = container.querySelector('button.queue-info') as HTMLButtonElement;
    expect(button.querySelector('.queue-text-full')?.textContent).toBe('7 findings waiting');
    const short = button.querySelector('.queue-text-short');
    expect(short?.textContent).toBe('7 waiting');
    expect(short?.getAttribute('aria-hidden')).toBe('true');
    expect(button.getAttribute('aria-label')).toBe('7 findings waiting');

    act(() => {
      root.render(React.createElement(TopBar, baseProps({ findings: 7, currentIndex: 2, totalFindings: 7 })));
    });
    expect(container.querySelector('.queue-text-full')?.textContent).toBe('Triaging 3 of 7 findings');
    expect(container.querySelector('.queue-text-short')?.textContent).toBe('3 of 7');
  });

  test('empty queue renders a disabled, non-interactive indicator', () => {
    const onFocusQueue = vi.fn();
    act(() => {
      root.render(
        React.createElement(TopBar, baseProps({ onFocusQueue })),
      );
    });

    const button = container.querySelector('button.queue-info') as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    expect(button?.disabled).toBe(true);
    expect(button?.className).toContain('queue-info-reserved');
    expect(button?.getAttribute('aria-hidden')).toBe('true');

    act(() => {
      button?.click();
    });
    expect(onFocusQueue).not.toHaveBeenCalled();
  });
});

describe('TopBar spend and the System Usage section (issue #3561 slice 5b)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useKookrStore.setState({
      connected: true,
      totalSpendUsd: 0,
      agents: [],
      circuitBreakers: [],
      diagnosticReport: null,
      coordinator: null,
    });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(fetchResponse({ configured: false }))));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function render(overrides: Record<string, unknown> = {}): void {
    act(() => {
      root.render(
        React.createElement(TopBar, {
          findings: 0,
          currentIndex: -1,
          totalFindings: 0,
          onLaunch: vi.fn(),
          onCommandPalette: vi.fn(),
          onOperations: vi.fn(),
          onCoordinatorFindings: vi.fn(),
          onTerminalFocusToggle: vi.fn(),
          ...overrides,
        }),
      );
    });
  }

  test('all-time spend is no longer a top-bar figure, even when non-zero', () => {
    useKookrStore.setState({ totalSpendUsd: 12.3 });
    render();

    expect(container.querySelector('.topbar-spend')).toBeNull();
    expect(container.querySelector('.topbar')?.textContent).not.toContain('$12.30');
  });

  test('System shows the Usage slot', () => {
    render({ usage: React.createElement('div', { 'data-testid': 'usage-slot' }, 'usage here') });
    expect(container.querySelector('[data-testid="usage-slot"]')).toBeNull();

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="system-indicator"]')!.click();
    });

    const popover = container.querySelector('#system-popover');
    expect(popover?.querySelector('[data-testid="usage-slot"]')?.textContent).toBe('usage here');
  });


  test('Escape closes the System popover without reaching the global Escape shortcut', () => {
    render();
    // Registered before the popover opens, like the app's window-level shortcut.
    const globalShortcutSpy = vi.fn();
    window.addEventListener('keydown', globalShortcutSpy);
    try {
      act(() => {
        container.querySelector<HTMLButtonElement>('[data-testid="system-indicator"]')!.click();
      });
      expect(container.querySelector('#system-popover')).not.toBeNull();

      act(() => {
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      });

      expect(container.querySelector('#system-popover')).toBeNull();
      expect(globalShortcutSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', globalShortcutSpy);
    }
  });

  test('Help & shortcuts in System closes the detail and opens the help', () => {
    const onShowShortcuts = vi.fn();
    render({ onShowShortcuts });
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="system-indicator"]')!.click();
    });

    const help = container.querySelector<HTMLButtonElement>('[data-testid="system-help-shortcuts"]');
    expect(help?.textContent).toBe('Help & shortcuts');
    act(() => help!.click());

    expect(onShowShortcuts).toHaveBeenCalledOnce();
    expect(container.querySelector('#system-popover')).toBeNull();
  });
});

describe('TopBar 4-zone I-04 overhaul', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useKookrStore.setState({
      connected: true,
      bypassAllPermissions: false,
      circuitBreakers: [],
      diagnosticReport: null,
      coordinator: null,
      resourceStatus: null,
      resourceStatusReceivedAtMs: null,
      resourceWatchdog: null,
      fleetVitals: null,
      fleetVitalsReceivedAtMs: null,
    });
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(fetchResponse({ configured: false }))));
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  function renderOverhaul(overrides: Record<string, unknown> = {}): void {
    act(() => {
      root.render(
        React.createElement(TopBar, {
          findings: 0,
          currentIndex: -1,
          totalFindings: 0,
          onLaunch: vi.fn(),
          onCommandPalette: vi.fn(),
          onOpenPluginManager: vi.fn(),
          onOperations: vi.fn(),
          onCoordinatorFindings: vi.fn(),
          onTerminalFocusToggle: vi.fn(),
          ...overrides,
        }),
      );
    });
  }

  test('renders 4-zone layout with breadcrumb, SVG search pill (zero emoji), Zen Focus, and + Launch CTA', () => {
    renderOverhaul({ routeLabel: 'Tasks', projectLabel: 'tactiswarm-jepa' });

    expect(container.querySelector('[data-testid="topbar-breadcrumb"]')?.textContent).toContain('Tasks');
    expect(container.querySelector('[data-testid="topbar-breadcrumb"]')?.textContent).toContain('tactiswarm-jepa');
    expect(container.textContent).not.toContain('🔍');
    expect(container.querySelector('[data-testid="command-trigger"] svg')).not.toBeNull();
    expect(container.querySelector('[data-testid="terminal-focus-trigger"]')?.textContent).toContain('Zen Focus');
    expect(container.querySelector('[data-testid="topbar-launch-btn"]')?.textContent).toContain('+ Launch');
  });

  test('Worst-Of Health Pill escalates disconnected -> critical and relay/breaker/CPU >= 90% -> degraded', () => {
    renderOverhaul();
    const pill = () => container.querySelector<HTMLButtonElement>('[data-testid="system-indicator"]')!;
    expect(pill().getAttribute('data-health-tier')).toBe('ok');
    expect(pill().textContent).toContain('Healthy');

    renderOverhaul({ relayStatus: 'error' });
    expect(pill().getAttribute('data-health-tier')).toBe('degraded');
    expect(pill().textContent).toContain('Degraded · Relay error');

    useKookrStore.setState({
      resourceStatusReceivedAtMs: Date.now(),
      resourceStatus: {
        source: { kind: 'server-host' },
        sampledAt: new Date().toISOString(),
        sampleGapMs: null,
        timerDriftMs: null,
        host: {
          cpuUsagePercent: 99,
          memoryUsedPercent: 50,
          memoryFreeBytes: 10_000_000_000,
          memoryTotalBytes: 20_000_000_000,
          dataDirectory: { path: '/data', diskFreeBytes: 100, diskTotalBytes: 200, diskFreePercent: 50 },
        },
        server: {
          eventLoopDelayP95Ms: 10,
          processRssBytes: 100_000_000,
          processHeapUsedBytes: 50_000_000,
          processHeapTotalBytes: 80_000_000,
        },
        unavailable: [],
      },
    });
    renderOverhaul({ relayStatus: 'ok' });
    expect(pill().getAttribute('data-health-tier')).toBe('degraded');
    expect(pill().textContent).toContain('Degraded · CPU 99%');

    useKookrStore.setState({ connected: false });
    renderOverhaul({ relayStatus: 'error' });
    expect(pill().getAttribute('data-health-tier')).toBe('critical');
    expect(pill().textContent).toContain('Critical · Disconnected');
  });

  test('Autonomy/Bypass Pill displays Bypass: Global and opens popover with Pause All action', () => {
    const onPauseAll = vi.fn();
    useKookrStore.setState({ bypassAllPermissions: true });
    renderOverhaul({ onPauseAll });

    const chip = container.querySelector<HTMLButtonElement>('[data-testid="permission-mode-chip"]')!;
    expect(chip.textContent).toContain('Bypass: Global');
    expect(chip.getAttribute('aria-label')).toBe('Bypass: Global');
    expect(chip.querySelector('.mode-chip-label')?.textContent).toBe('Bypass: Global');

    act(() => chip.click());
    const popover = container.querySelector('[data-testid="bypass-popover"]')!;
    expect(popover).not.toBeNull();
    const pauseBtn = container.querySelector<HTMLButtonElement>('[data-testid="bypass-pause-all"]')!;
    act(() => pauseBtn.click());
    expect(onPauseAll).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="bypass-popover"]')).toBeNull();
  });

  test('wraps logo wordmark for compact visual hiding without prohibited aria-label on span', () => {
    renderOverhaul({ compact: true });

    const logo = container.querySelector('.logo')!;
    expect(logo.getAttribute('aria-label')).toBeNull();
    expect(logo.querySelector('.logo-wordmark')?.textContent).toBe('KOOKR');
  });

  test('renders inline SVG logo mark without baked bitmap text and avoids double dots when degraded', () => {
    renderOverhaul({ compact: true, relayStatus: 'error' });

    const logo = container.querySelector('.logo')!;
    expect(logo.querySelector('svg.logo-mark')).not.toBeNull();
    expect(logo.querySelector('img')).toBeNull();

    const pill = container.querySelector<HTMLButtonElement>('[data-testid="system-indicator"]')!;
    expect(pill.getAttribute('data-health-tier')).toBe('degraded');
    expect(pill.querySelector('.health-dot-connected')).not.toBeNull();
    expect(pill.querySelector('svg')).not.toBeNull();
    expect(pill.querySelector('.system-attention-dot')).toBeNull();
  });

  test('renders Degraded severity verbatim on mobile compact TopBar', () => {
    renderOverhaul({ compact: true, relayStatus: 'error' });

    const pill = container.querySelector<HTMLButtonElement>('[data-testid="system-indicator"]')!;
    expect(pill.getAttribute('data-health-tier')).toBe('degraded');
    expect(pill.querySelector('.system-indicator-label')?.textContent).toBe('Degraded');
  });

  test('keeps plugin manager accessible inside the System popover Quick Controls', () => {
    const onOpenPluginManager = vi.fn();
    renderOverhaul({ onOpenPluginManager });
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="system-indicator"]')!.click());
    const pluginBtn = container.querySelector<HTMLButtonElement>('[data-testid="plugin-manager-trigger"]')!;
    expect(pluginBtn).not.toBeNull();
    act(() => pluginBtn.click());
    expect(onOpenPluginManager).toHaveBeenCalledTimes(1);
  });
});
