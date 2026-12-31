// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PluginManagerDialog, __resetPluginsClientCacheForTests } from './PluginManagerDialog.js';
import { getPlugins } from '../api/index.js';
import type { ManagedPlugin, PluginsReadModel } from '../../shared/contracts/plugins.js';

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}

function plugin(overrides: Partial<ManagedPlugin> = {}): ManagedPlugin {
  return {
    id: 'kookr-toolkit@kookr',
    installedVersion: '0.16.81',
    availableVersion: '0.16.81',
    enablement: 'enabled',
    staleness: { state: 'current', source: 'git', observedAt: '2026-11-07T12:00:00.000Z' },
    loadSource: 'marketplace',
    alwaysOnTokens: 8994,
    uninstallGuard: true,
    marketplaceRegistered: true,
    ...overrides,
  };
}

describe('PluginManagerDialog', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    __resetPluginsClientCacheForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    __resetPluginsClientCacheForTests();
    document.body.innerHTML = '';
  });

  function text(): string {
    return document.body.textContent ?? '';
  }

  function buttonByText(label: string): HTMLButtonElement {
    const btn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === label);
    if (!btn) throw new Error(`button "${label}" not found`);
    return btn as HTMLButtonElement;
  }

  function tabByText(label: string): HTMLButtonElement {
    const tab = Array.from(document.body.querySelectorAll('button[role="tab"]')).find((b) =>
      b.textContent?.includes(label),
    );
    if (!tab) throw new Error(`tab "${label}" not found`);
    return tab as HTMLButtonElement;
  }

  function switchByLabel(label: string): HTMLButtonElement {
    const sw = document.body.querySelector(`button[role="switch"][aria-label="${label}"]`);
    if (!sw) throw new Error(`switch "${label}" not found`);
    return sw as HTMLButtonElement;
  }

  async function renderWith(
    body: PluginsReadModel,
    fetchMock = vi.fn(async () => jsonResponse(body)),
    props: Partial<React.ComponentProps<typeof PluginManagerDialog>> = {},
  ) {
    vi.stubGlobal('fetch', fetchMock);
    await act(async () => {
      root.render(React.createElement(PluginManagerDialog, { isOpen: true, onClose: vi.fn(), ...props }));
    });
    await act(async () => {});
    return fetchMock;
  }

  test('shows shimmer skeleton rows while loading instead of bare loading text', async () => {
    let resolveFetch!: (res: Response) => void;
    const pendingPromise = new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    });
    const fetchMock = vi.fn(() => pendingPromise);
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(React.createElement(PluginManagerDialog, { isOpen: true, onClose: vi.fn() }));
    });

    expect(document.body.querySelector('[data-testid="plugins-loading-skeleton"]')).not.toBeNull();
    expect(document.body.querySelectorAll('.pm-skeleton__card').length).toBe(4);
    expect(text()).not.toContain('Loading plugins…');

    await act(async () => {
      resolveFetch(jsonResponse({ plugins: [plugin()], toolkit: null }));
    });
    await act(async () => {});

    expect(document.body.querySelector('[data-testid="plugins-loading-skeleton"]')).toBeNull();
    expect(text()).toContain('kookr-toolkit');
    // Portalled directly under document.body, outside container.
    expect(container.querySelector('.dialog-overlay.pm-overlay')).toBeNull();
    expect(document.body.querySelector('.dialog-overlay.pm-overlay')).not.toBeNull();
  });

  test('renders SWR cached plugins immediately on repeat open and refreshes with ?fresh=1', async () => {
    const calls: string[] = [];
    let fetchCount = 0;
    const fetchedAt = '2026-12-30T14:22:00.000Z';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/api/plugins/auto-update')) {
        return jsonResponse({ plugins: [], recentDecisions: [], applyEnabled: false });
      }
      if (url.includes('/api/plugins/config-drift')) {
        return jsonResponse({ currentEpoch: 1, staleSessions: [], staleCount: 0, externalCoverageNote: 'n/a' });
      }
      if (url.includes('/api/plugins/fleet')) {
        return jsonResponse({
          plugins: {},
          fileStatus: 'missing',
          activation: { state: 'unset', firstSpawnResolves: true, resumeReplays: true, reason: 'Default on.' },
          namedNotInstalled: [],
          lastCheck: null,
          checkRunning: false,
          externalChanges: [],
          spawnGateDegradedTaskIds: [],
          coverageNote: 'Applies to Claude agents only.',
        });
      }
      if (url.includes('/api/plugins/loadouts')) {
        return jsonResponse({ version: 1, levels: { project: {}, playbook: {}, 'task-type': {} } });
      }
      fetchCount += 1;
      return jsonResponse(
        {
          plugins: [plugin({ installedVersion: fetchCount === 1 ? '0.16.81' : '0.16.82' })],
          toolkit: null,
        },
        200,
        { 'X-Kookr-Fetched-At': fetchedAt },
      );
    });

    await renderWith({ plugins: [], toolkit: null }, fetchMock);
    expect(text()).toContain('v0.16.81');
    expect(document.body.querySelector(`[title="Server snapshot fetched at ${fetchedAt}"]`)).not.toBeNull();

    // Reopen: cached row appears immediately before background revalidation settles.
    let resolveRevalidate!: (res: Response) => void;
    const secondFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/api/plugins/auto-update')) {
        return jsonResponse({ plugins: [], recentDecisions: [], applyEnabled: false });
      }
      if (url.includes('/api/plugins/config-drift')) {
        return jsonResponse({ currentEpoch: 1, staleSessions: [], staleCount: 0, externalCoverageNote: 'n/a' });
      }
      if (url.includes('/api/plugins/fleet')) {
        return jsonResponse({
          plugins: {},
          fileStatus: 'missing',
          activation: { state: 'unset', firstSpawnResolves: true, resumeReplays: true, reason: 'Default on.' },
          namedNotInstalled: [],
          lastCheck: null,
          checkRunning: false,
          externalChanges: [],
          spawnGateDegradedTaskIds: [],
          coverageNote: 'Applies to Claude agents only.',
        });
      }
      if (url.includes('/api/plugins/loadouts')) {
        return jsonResponse({ version: 1, levels: { project: {}, playbook: {}, 'task-type': {} } });
      }
      if (url.includes('?fresh=1')) {
        return jsonResponse(
          { plugins: [plugin({ installedVersion: '0.16.83' })], toolkit: null },
          200,
          { 'X-Kookr-Fetched-At': '2026-12-30T14:25:00.000Z' },
        );
      }
      return new Promise<Response>((resolve) => {
        resolveRevalidate = resolve;
      });
    });

    act(() => root.unmount());
    root = createRoot(container);
    vi.stubGlobal('fetch', secondFetch);
    await act(async () => {
      root.render(React.createElement(PluginManagerDialog, { isOpen: true, onClose: vi.fn() }));
    });

    // Cached v0.16.81 renders instantly without skeleton!
    expect(document.body.querySelector('[data-testid="plugins-loading-skeleton"]')).toBeNull();
    expect(text()).toContain('v0.16.81');

    await act(async () => {
      resolveRevalidate(
        jsonResponse(
          { plugins: [plugin({ installedVersion: '0.16.82' })], toolkit: null },
          200,
          { 'X-Kookr-Fetched-At': '2026-12-30T14:23:00.000Z' },
        ),
      );
    });
    await act(async () => {});
    expect(text()).toContain('v0.16.82');

    // Header Refresh button hits ?fresh=1 on both plugins and auto-update.
    await act(async () => buttonByText('Refresh').click());
    await act(async () => {});
    expect(calls).toContain('/api/plugins?fresh=1');
    expect(calls).toContain('/api/plugins/auto-update?fresh=1');
    expect(text()).toContain('v0.16.83');
  });

  test('lists every plugin with enablement, probe-unchecked staleness, token budget, and no vunknown', async () => {
    await renderWith({
      plugins: [
        plugin(),
        plugin({
          id: 'stripe@anthropic-plugin-directory',
          installedVersion: '0.11.40',
          availableVersion: null,
          enablement: 'default',
          staleness: { state: 'unknown', reason: 'Catalog not refreshed', source: 'catalog', observedAt: '2026-11-07T12:00:00.000Z' },
          alwaysOnTokens: null,
          uninstallGuard: false,
        }),
        plugin({
          id: 'core-tools@builtin',
          installedVersion: 'unknown',
          availableVersion: 'unknown',
          enablement: 'default',
          staleness: { state: 'unknown', source: 'catalog', observedAt: '2026-11-07T12:00:00.000Z' },
          alwaysOnTokens: 0,
          uninstallGuard: false,
          marketplaceRegistered: false,
        }),
      ],
      toolkit: null,
    });

    // Built-ins start collapsed; expand to inspect bundled row copy.
    await act(async () => (document.body.querySelector('.pm-group__toggle') as HTMLButtonElement).click());

    const body = text();
    expect(body).toContain('Installed Claude Code plugins (and their bundled skills) on this machine.');
    expect(body).toContain('kookr-toolkit');
    expect(body).toContain('stripe');
    expect(body).toContain('core-tools');
    expect(body).toContain('Enabled');
    expect(body).toContain('Default (native)');
    expect(body).toContain('Native default');
    expect(body).toContain('Up to date');
    expect(body).toContain('probe unchecked');
    expect(body).toContain('bundled (no version)');
    expect(body).toContain('unmeasured');
    expect(body).toContain('8,994');
    expect(body).not.toContain('vunknown');
    expect(body).not.toContain('Default · Unknown');
    expect(body).not.toContain('~0 always-on tok');
    expect(document.body.querySelector('[data-testid="plugin-token-budget"]')?.textContent).toBe(
      'Always-on tokens: ~8,994 tok',
    );
  });

  test('shows unmeasured token budget pill when no plugins report measured tokens', async () => {
    await renderWith({
      plugins: [
        plugin({
          id: 'core-tools@builtin',
          installedVersion: 'unknown',
          alwaysOnTokens: 0,
          uninstallGuard: false,
        }),
      ],
      toolkit: null,
    });
    expect(document.body.querySelector('[data-testid="plugin-token-budget"]')?.textContent).toBe(
      'Always-on tokens: unmeasured',
    );
  });

  test('groups toolkit/marketplace above collapsible built-ins (collapsed by default) and supports search + filter pills', async () => {
    await renderWith({
      plugins: [
        plugin({ id: 'kookr-toolkit@kookr', uninstallGuard: true }),
        plugin({
          id: 'stripe@anthropic-plugin-directory',
          installedVersion: '1.0.0',
          availableVersion: '2.0.0',
          staleness: { state: 'behind', source: 'catalog', observedAt: 'x' },
          enablement: 'disabled',
          uninstallGuard: false,
        }),
        plugin({
          id: 'bundled-helper@builtin',
          installedVersion: 'unknown',
          alwaysOnTokens: 0,
          uninstallGuard: false,
        }),
      ],
      toolkit: null,
    });

    const groupToggle = document.body.querySelector('.pm-group__toggle') as HTMLButtonElement;
    expect(groupToggle.getAttribute('aria-expanded')).toBe('false');
    expect(text()).toContain('Kookr Toolkit & Marketplace');
    expect(text()).toContain('Built-in Claude Code Plugins');
    expect(text()).not.toContain('bundled-helper');

    // Expand built-in group.
    await act(async () => groupToggle.click());
    expect(groupToggle.getAttribute('aria-expanded')).toBe('true');
    expect(text()).toContain('bundled-helper');

    // Collapse built-in group again.
    await act(async () => groupToggle.click());
    expect(groupToggle.getAttribute('aria-expanded')).toBe('false');
    expect(text()).not.toContain('bundled-helper');

    // Search forces matching built-in row visible.
    const searchInput = document.body.querySelector('input[aria-label="Search plugins"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(searchInput, 'bundled');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(text()).toContain('bundled-helper');
    expect(text()).not.toContain('kookr-toolkit');

    // Clear search, then filter by Updates and Disabled.
    await act(async () => (document.body.querySelector('button[aria-label="Clear search"]') as HTMLButtonElement).click());
    await act(async () =>
      Array.from(document.body.querySelectorAll('.pm-filter-pill'))
        .find((b) => b.textContent?.includes('Updates'))!
        .dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(text()).toContain('stripe');
    expect(text()).not.toContain('kookr-toolkit');

    await act(async () =>
      Array.from(document.body.querySelectorAll('.pm-filter-pill'))
        .find((b) => b.textContent?.includes('Disabled'))!
        .dispatchEvent(new MouseEvent('click', { bubbles: true })),
    );
    expect(text()).toContain('stripe');
    expect(text()).not.toContain('kookr-toolkit');
  });

  test('disables Update for a current plugin and enables it only when behind', async () => {
    await renderWith({
      plugins: [
        plugin({ id: 'a@m', staleness: { state: 'current', source: 'git', observedAt: 'x' } }),
        plugin({ id: 'b@m', installedVersion: '1.0.0', availableVersion: '2.0.0', staleness: { state: 'behind', source: 'git', observedAt: 'x' } }),
      ],
      toolkit: null,
    });
    const updateButtons = Array.from(document.body.querySelectorAll('button')).filter((b) => b.textContent === 'Update');
    expect(updateButtons).toHaveLength(2);
    expect(updateButtons[0].disabled).toBe(true);
    expect(updateButtons[1].disabled).toBe(false);
  });

  test('updating a behind plugin posts to the update route and refreshes the row', async () => {
    const behind = plugin({ id: 'b@m', installedVersion: '1.0.0', availableVersion: '2.0.0', staleness: { state: 'behind', source: 'git', observedAt: 'x' } });
    const updated = plugin({ id: 'b@m', installedVersion: '2.0.0', availableVersion: '2.0.0', staleness: { state: 'current', source: 'git', observedAt: 'y' } });
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (init?.method === 'POST') return jsonResponse({ status: 'updated', plugin: updated });
      return jsonResponse({ plugins: [behind], toolkit: null });
    });
    await renderWith({ plugins: [behind], toolkit: null }, fetchMock);
    expect(buttonByText('Update').disabled).toBe(false);

    await act(async () => buttonByText('Update').click());
    await act(async () => {});

    expect(calls).toContain('POST /api/plugins/b%40m/update');
    expect(text()).toContain('v2.0.0');
    expect(buttonByText('Update').disabled).toBe(true);
  });

  test('shows a retry affordance when the load fails', async () => {
    await renderWith({ plugins: [], toolkit: null }, vi.fn(async () => jsonResponse({ error: 'nope' }, 500)));
    expect(text()).toContain('Could not load plugins');
    expect(buttonByText('Retry')).toBeTruthy();
  });

  // --- P3: own-session assist + drift surface ---

  function routingFetch(handlers: {
    plugins: PluginsReadModel;
    drift?: unknown;
    autoUpdate?: unknown;
    fleet?: unknown;
    fleetStatus?: number;
    loadouts?: unknown;
    loadoutsStatus?: number;
    onPost?: (url: string, init?: RequestInit) => Response;
    calls?: string[];
  }) {
    return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      handlers.calls?.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.includes('/api/plugins/auto-update') && (init?.method ?? 'GET') === 'GET') {
        return jsonResponse(handlers.autoUpdate ?? { plugins: [], recentDecisions: [], applyEnabled: false });
      }
      if (url.includes('/api/plugins/config-drift')) {
        return jsonResponse(
          handlers.drift ?? { currentEpoch: 0, staleSessions: [], staleCount: 0, externalCoverageNote: 'n/a' },
        );
      }
      if (url.includes('/api/plugins/fleet')) {
        return jsonResponse(
          handlers.fleet ?? {
            plugins: {},
            fileStatus: 'missing',
            activation: { state: 'unset', firstSpawnResolves: true, resumeReplays: true, reason: 'Default on.' },
            namedNotInstalled: [],
            lastCheck: null,
            checkRunning: false,
            externalChanges: [],
            spawnGateDegradedTaskIds: [],
            coverageNote: 'Applies to Claude agents only.',
          },
          handlers.fleetStatus ?? 200,
        );
      }
      if (url.includes('/api/plugins/loadouts')) {
        return jsonResponse(
          handlers.loadouts ?? { version: 1, levels: { project: {}, playbook: {}, 'task-type': {} } },
          handlers.loadoutsStatus ?? 200,
        );
      }
      if (init?.method === 'POST' || init?.method === 'PUT') {
        return handlers.onPost?.(url, init) ?? jsonResponse({ status: 'applied', epoch: 1 });
      }
      return jsonResponse(handlers.plugins);
    });
  }

  test('renders a single accessible switch instead of dual Enable/Disable buttons and discloses blast radius before applying', async () => {
    const calls: string[] = [];
    const fetchMock = routingFetch({
      plugins: { plugins: [plugin({ id: 'x@m', enablement: 'enabled', uninstallGuard: false })], toolkit: null },
      onPost: () => jsonResponse({ status: 'applied', pluginId: 'x@m', scope: 'user', enablement: 'disabled', previousValue: true, backupPath: null, epoch: 2 }),
      calls,
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);

    // No simultaneous Enable + Disable buttons.
    const rowButtons = Array.from(document.body.querySelectorAll('.pm-row button')).map((b) => b.textContent?.trim());
    expect(rowButtons).not.toContain('Enable');
    expect(rowButtons).not.toContain('Disable');

    const sw = switchByLabel('Disable x');
    expect(sw.getAttribute('aria-checked')).toBe('true');

    await act(async () => sw.click());
    expect(text()).toContain('affects all of your Claude Code sessions');
    expect(text()).toContain('/reload-plugins');
    expect(calls.some((c) => c.startsWith('POST /api/plugins/own-session/enablement'))).toBe(false);

    await act(async () => buttonByText('Apply').click());
    await act(async () => {});
    expect(calls.some((c) => c.startsWith('POST /api/plugins/own-session/enablement'))).toBe(true);
    expect(text()).toContain('Disabled');
    expect(switchByLabel('Enable x').getAttribute('aria-checked')).toBe('false');
  });

  test('uninstall-guarded plugin tailors extra confirmation note for disable, reset, and enable', async () => {
    const fetchMock = routingFetch({
      plugins: { plugins: [plugin({ id: 'kookr-toolkit@kookr', enablement: 'enabled', uninstallGuard: true })], toolkit: null },
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);

    await act(async () => switchByLabel('Disable kookr-toolkit').click());
    expect(text()).toContain('Kookr depends on kookr-toolkit. Disabling it removes capabilities Kookr relies on');
    await act(async () => buttonByText('Cancel').click());

    await act(async () => buttonByText('Reset').click());
    expect(text()).toContain('Kookr depends on kookr-toolkit. Resetting it to the native default may change capabilities Kookr relies on');
    expect(text()).not.toContain('Disabling it removes capabilities');
    await act(async () => buttonByText('Cancel').click());

    // Disabled uninstall-guarded plugin omits the disabling warning when enabling.
    act(() => root.unmount());
    root = createRoot(container);
    __resetPluginsClientCacheForTests();
    const disabledFetch = routingFetch({
      plugins: { plugins: [plugin({ id: 'kookr-toolkit@kookr', enablement: 'disabled', uninstallGuard: true })], toolkit: null },
    });
    await renderWith({ plugins: [], toolkit: null }, disabledFetch);
    await act(async () => switchByLabel('Enable kookr-toolkit').click());
    expect(text()).toContain('Enable kookr-toolkit for your own sessions');
    expect(text()).not.toContain('Disabling it removes capabilities');
    expect(text()).not.toContain('Resetting it to the native default');
  });

  test('default-enablement plugin exposes a direct Disable button that stages value: false without enabling first', async () => {
    const calls: Array<{ url: string; body?: string }> = [];
    const fetchMock = routingFetch({
      plugins: { plugins: [plugin({ id: 'x@m', enablement: 'default', uninstallGuard: false })], toolkit: null },
      onPost: (url, init) => {
        calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
        return jsonResponse({
          status: 'applied',
          pluginId: 'x@m',
          scope: 'user',
          enablement: 'disabled',
          previousValue: null,
          backupPath: null,
          epoch: 2,
        });
      },
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);

    expect(switchByLabel('Enable x explicitly').getAttribute('aria-checked')).toBe('false');
    await act(async () => buttonByText('Disable').click());
    expect(text()).toContain('Disable x for your own sessions');
    expect(calls).toHaveLength(0);

    await act(async () => buttonByText('Apply').click());
    await act(async () => {});
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/plugins/own-session/enablement');
    expect(JSON.parse(calls[0].body ?? '{}')).toEqual({ pluginId: 'x@m', value: false, scope: 'user' });
    expect(text()).toContain('Disabled');
  });

  test('keeps marketplace plugins with unknown or null versions in Marketplace with "version unknown"', async () => {
    await renderWith({
      plugins: [
        plugin({
          id: 'foo@some-marketplace',
          installedVersion: 'unknown',
          availableVersion: null,
          alwaysOnTokens: 0,
          uninstallGuard: false,
        }),
        plugin({
          id: 'bar@some-marketplace',
          installedVersion: null,
          availableVersion: null,
          alwaysOnTokens: null,
          uninstallGuard: false,
        }),
        plugin({
          id: 'core-tools@builtin',
          installedVersion: 'unknown',
          availableVersion: 'unknown',
          alwaysOnTokens: 0,
          uninstallGuard: false,
        }),
      ],
      toolkit: null,
    });

    const primarySection = document.body.querySelector('[aria-labelledby="pm-group-primary-title"]')!;
    const builtinSection = document.body.querySelector('[aria-label="Built-in Claude Code Plugins"]')!;

    // Built-ins start collapsed; expand to inspect bundled row text.
    await act(async () => (builtinSection.querySelector('.pm-group__toggle') as HTMLButtonElement).click());

    expect(primarySection.textContent).toContain('foo');
    expect(primarySection.textContent).toContain('bar');
    expect(primarySection.textContent).toContain('version unknown');
    expect(primarySection.textContent).not.toContain('bundled (no version)');
    expect(primarySection.textContent).not.toContain('core-tools');

    expect(builtinSection.textContent).toContain('core-tools');
    expect(builtinSection.textContent).toContain('bundled (no version)');
    expect(builtinSection.textContent).not.toContain('foo');
    expect(builtinSection.textContent).not.toContain('bar');
  });

  test('discards stale in-flight load, drift, and auto-update responses after a mutation invalidates cache', async () => {
    const auViewLocal = (policy: string) => ({
      pluginId: 'x@m',
      policy,
      lastDecision: null,
      banner: null,
      rollbackAvailable: false,
      nativeAutoUpdate: false,
    });

    // Seed SWR cache with v1 so reopening starts with visible rows and background revalidation.
    const seedFetch = routingFetch({
      plugins: { plugins: [plugin({ id: 'x@m', installedVersion: '1.0.0', availableVersion: '2.0.0', staleness: { state: 'behind', source: 'git', observedAt: 'x' }, uninstallGuard: false })], toolkit: null },
      drift: { currentEpoch: 1, staleSessions: [], staleCount: 0, externalCoverageNote: 'n/a' },
      autoUpdate: { plugins: [auViewLocal('off')], recentDecisions: [], applyEnabled: true },
    });
    await renderWith({ plugins: [], toolkit: null }, seedFetch);
    expect(text()).toContain('v1.0.0');

    // Reopen with deferred responses for initial background load, drift, and auto-update.
    let resolveStalePlugins!: (res: Response) => void;
    let resolveStaleDrift!: (res: Response) => void;
    let resolveStaleAutoUpdate!: (res: Response) => void;
    let driftCallCount = 0;

    const reopenFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.includes('/update')) {
        return jsonResponse({
          status: 'updated',
          plugin: plugin({ id: 'x@m', installedVersion: '2.0.0', availableVersion: '2.0.0', staleness: { state: 'current', source: 'git', observedAt: 'y' }, uninstallGuard: false }),
        });
      }
      if (init?.method === 'PUT' && url.includes('/auto-update')) {
        return jsonResponse({ status: 'ok', plugin: auViewLocal('apply-when-idle') });
      }
      if (url.includes('/api/plugins/config-drift')) {
        driftCallCount += 1;
        if (driftCallCount === 1) {
          return new Promise<Response>((resolve) => {
            resolveStaleDrift = resolve;
          });
        }
        return jsonResponse({
          currentEpoch: 2,
          staleSessions: [{ taskId: 't-new', startedEpoch: 1, startedAt: '2026-11-07T10:00:00.000Z', title: 'Fresh drift session' }],
          staleCount: 1,
          externalCoverageNote: 'n/a',
        });
      }
      if (url.includes('/api/plugins/auto-update')) {
        return new Promise<Response>((resolve) => {
          resolveStaleAutoUpdate = resolve;
        });
      }
      if (url.includes('/api/plugins/fleet') || url.includes('/api/plugins/loadouts')) {
        return new Promise<Response>(() => {});
      }
      return new Promise<Response>((resolve) => {
        resolveStalePlugins = resolve;
      });
    });

    act(() => root.unmount());
    root = createRoot(container);
    vi.stubGlobal('fetch', reopenFetch);
    await act(async () => {
      root.render(React.createElement(PluginManagerDialog, { isOpen: true, onClose: vi.fn() }));
    });

    // Complete update + auto-update policy mutations while initial loads are still in flight.
    await act(async () => buttonByText('Update').click());
    await act(async () => {});
    const select = document.body.querySelector('select[aria-label="Auto-update policy for x"]') as HTMLSelectElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(select, 'apply-when-idle');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {});

    expect(text()).toContain('v2.0.0');
    expect(text()).toContain('Fresh drift session');
    expect((document.body.querySelector('select[aria-label="Auto-update policy for x"]') as HTMLSelectElement).value).toBe('apply-when-idle');

    // Now resolve all three stale pre-mutation requests.
    await act(async () => {
      resolveStalePlugins(jsonResponse({ plugins: [plugin({ id: 'x@m', installedVersion: '1.0.0', availableVersion: '2.0.0', uninstallGuard: false })], toolkit: null }));
      resolveStaleDrift(jsonResponse({ currentEpoch: 1, staleSessions: [], staleCount: 0, externalCoverageNote: 'stale' }));
      resolveStaleAutoUpdate(jsonResponse({ plugins: [auViewLocal('notify')], recentDecisions: [], applyEnabled: true }));
    });
    await act(async () => {});

    expect(text()).toContain('v2.0.0');
    expect(text()).not.toContain('v1.0.0');
    expect(text()).toContain('Fresh drift session');
    expect((document.body.querySelector('select[aria-label="Auto-update policy for x"]') as HTMLSelectElement).value).toBe('apply-when-idle');
    // Refresh must not stay wedged after stale load settles.
    expect(buttonByText('Refresh').disabled).toBe(false);

    // Plugins module cache remains empty (no stale v1), while the fresh drift
    // re-fetched by runAutoUpdate() is preserved (not wiped or replaced by stale drift).
    let resolveNextLoad!: (res: Response) => void;
    const nextOpenFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/plugins/config-drift')) {
        return new Promise<Response>(() => {});
      }
      if (url.includes('/api/plugins/auto-update')) {
        return new Promise<Response>(() => {});
      }
      if (url.includes('/api/plugins/fleet') || url.includes('/api/plugins/loadouts')) {
        return new Promise<Response>(() => {});
      }
      return new Promise<Response>((resolve) => {
        resolveNextLoad = resolve;
      });
    });
    act(() => root.unmount());
    root = createRoot(container);
    vi.stubGlobal('fetch', nextOpenFetch);
    await act(async () => {
      root.render(React.createElement(PluginManagerDialog, { isOpen: true, onClose: vi.fn() }));
    });

    expect(document.body.querySelector('[data-testid="plugins-loading-skeleton"]')).not.toBeNull();
    expect(text()).not.toContain('v1.0.0');
    expect(text()).toContain('Fresh drift session');
    await act(async () => {
      resolveNextLoad(jsonResponse({ plugins: [plugin({ id: 'x@m', installedVersion: '2.0.0', uninstallGuard: false })], toolkit: null }));
    });
    await act(async () => {});
    expect(text()).toContain('v2.0.0');
  });

  test('Refresh invalidates in-flight drift and auto-update requests so stale responses cannot overwrite fresh data', async () => {
    const auViewLocal = (policy: string) => ({
      pluginId: 'x@m',
      policy,
      lastDecision: null,
      banner: null,
      rollbackAvailable: false,
      nativeAutoUpdate: false,
    });

    let resolveStaleDrift!: (res: Response) => void;
    let resolveStaleAutoUpdate!: (res: Response) => void;
    let driftCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/plugins/config-drift')) {
        driftCalls += 1;
        if (driftCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveStaleDrift = resolve;
          });
        }
        return jsonResponse({
          currentEpoch: 5,
          staleSessions: [{ taskId: 't-refreshed', startedEpoch: 2, startedAt: '2026-11-07T10:00:00.000Z', title: 'Refreshed drift' }],
          staleCount: 1,
          externalCoverageNote: 'n/a',
        });
      }
      if (url.includes('/api/plugins/auto-update?fresh=1')) {
        return jsonResponse({ plugins: [auViewLocal('apply-when-idle')], recentDecisions: [], applyEnabled: true });
      }
      if (url.includes('/api/plugins/auto-update')) {
        return new Promise<Response>((resolve) => {
          resolveStaleAutoUpdate = resolve;
        });
      }
      return jsonResponse({ plugins: [plugin({ id: 'x@m', installedVersion: '1.0.0', uninstallGuard: false })], toolkit: null });
    });

    await renderWith({ plugins: [], toolkit: null }, fetchMock);
    expect(buttonByText('Refresh').disabled).toBe(false);

    await act(async () => buttonByText('Refresh').click());
    await act(async () => {});

    expect(text()).toContain('Refreshed drift');
    expect((document.body.querySelector('select[aria-label="Auto-update policy for x"]') as HTMLSelectElement).value).toBe('apply-when-idle');

    // Late-arriving responses from before Refresh must be discarded.
    await act(async () => {
      resolveStaleDrift(jsonResponse({ currentEpoch: 1, staleSessions: [], staleCount: 0, externalCoverageNote: 'stale' }));
      resolveStaleAutoUpdate(jsonResponse({ plugins: [auViewLocal('notify')], recentDecisions: [], applyEnabled: true }));
    });
    await act(async () => {});

    expect(text()).toContain('Refreshed drift');
    expect((document.body.querySelector('select[aria-label="Auto-update policy for x"]') as HTMLSelectElement).value).toBe('apply-when-idle');
  });

  test('degrades unregistered marketplace plugins to "Open in /plugin" and built-ins to "Bundled"', async () => {
    const fetchMock = routingFetch({
      plugins: {
        plugins: [
          plugin({
            id: 'stripe@anthropic-plugin-directory',
            installedVersion: '1.0.0',
            availableVersion: '2.0.0',
            staleness: { state: 'behind', source: 'catalog', observedAt: 'x' },
            marketplaceRegistered: false,
            uninstallGuard: false,
          }),
          plugin({
            id: 'core-tools@builtin',
            installedVersion: 'unknown',
            availableVersion: 'unknown',
            staleness: { state: 'unknown', source: 'catalog', observedAt: 'x' },
            marketplaceRegistered: false,
            uninstallGuard: false,
          }),
        ],
        toolkit: null,
      },
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);

    const primarySection = document.body.querySelector('[aria-labelledby="pm-group-primary-title"]')!;
    expect(primarySection.textContent).toContain('Open in /plugin');
    expect(Array.from(primarySection.querySelectorAll('button')).some((b) => b.textContent === 'Update')).toBe(false);

    const builtinSection = document.body.querySelector('[aria-label="Built-in Claude Code Plugins"]')!;
    await act(async () => (builtinSection.querySelector('.pm-group__toggle') as HTMLButtonElement).click());
    expect(builtinSection.textContent).toContain('Bundled');
    expect(builtinSection.textContent).not.toContain('Open in');
    expect(builtinSection.textContent).not.toContain('probe unchecked');
    expect(builtinSection.querySelector('[title="Bundled with Claude Code"]')).not.toBeNull();
  });

  test('surfaces reload drift in body and sticky footer with restart action and re-homed Open Artifacts link', async () => {
    const onRestart = vi.fn();
    const onOpenArtifacts = vi.fn();
    const fetchMock = routingFetch({
      plugins: { plugins: [plugin({ id: 'x@m', uninstallGuard: false })], toolkit: null },
      drift: {
        currentEpoch: 3,
        staleSessions: [{ taskId: 't-1', startedEpoch: 1, startedAt: '2026-11-07T10:00:00.000Z', title: 'My session' }],
        staleCount: 1,
        externalCoverageNote: 'External TUIs are invisible to Kookr.',
      },
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock, {
      onRestartSession: onRestart,
      onOpenOpenArtifacts: onOpenArtifacts,
    });

    expect(text()).toContain('1 session started before your last change');
    expect(text()).toContain('External TUIs are invisible to Kookr.');
    const footer = document.body.querySelector('.pm-footer')!;
    expect(footer.textContent).toContain('1 session needs restart (/reload-plugins)');
    expect(footer.querySelector('[data-testid="open-artifacts-wizard-trigger"]')?.textContent).toContain(
      'Open Artifacts wizard →',
    );
    expect(document.body.querySelector('.pm-header [data-testid="open-artifacts-wizard-trigger"]')).toBeNull();

    await act(async () => buttonByText('Restart').click());
    expect(onRestart).toHaveBeenCalledWith('t-1');
    await act(async () => (footer.querySelector('[data-testid="open-artifacts-wizard-trigger"]') as HTMLButtonElement).click());
    expect(onOpenArtifacts).toHaveBeenCalledTimes(1);
  });

  test('installing a plugin for own sessions posts after the disclosure', async () => {
    const calls: string[] = [];
    const fetchMock = routingFetch({ plugins: { plugins: [], toolkit: null }, calls });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);

    await act(async () => buttonByText('+ Add a plugin').click());
    const idInput = document.body.querySelector('input[aria-label="Plugin id"]') as HTMLInputElement;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      nativeSetter.call(idInput, 'foo@bar');
      idInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => buttonByText('Install').click());
    expect(text()).toContain('affects all of your Claude Code sessions');
    await act(async () => buttonByText('Apply').click());
    await act(async () => {});
    expect(calls.some((c) => c.startsWith('POST /api/plugins/own-session/install'))).toBe(true);
  });

  // --- P4: fleet-aware auto-update ---

  function auView(overrides: Record<string, unknown> = {}) {
    return { pluginId: 'x@m', policy: 'off', lastDecision: null, banner: null, rollbackAvailable: false, nativeAutoUpdate: false, ...overrides };
  }

  test('policy select displays friendly labels (with env off note) while keeping wire values unchanged', async () => {
    const calls: string[] = [];
    const fetchMock = routingFetch({
      plugins: { plugins: [plugin({ id: 'x@m', uninstallGuard: false })], toolkit: null },
      autoUpdate: { plugins: [auView({ policy: 'notify' })], recentDecisions: [], applyEnabled: false },
      onPost: () => jsonResponse({ status: 'ok', plugin: auView({ policy: 'apply-when-idle' }) }),
      calls,
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);
    const select = document.body.querySelector('select[aria-label="Auto-update policy for x"]') as HTMLSelectElement;
    expect(select.value).toBe('notify');
    expect(Array.from(select.options).map((o) => [o.value, o.textContent])).toEqual([
      ['off', 'Off'],
      ['notify', 'Notify only'],
      ['apply-when-idle', 'Auto-apply when idle (env off)'],
    ]);
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(select, 'apply-when-idle');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {});
    expect(calls.some((c) => c === 'PUT /api/plugins/x%40m/auto-update')).toBe(true);
    expect((document.body.querySelector('select[aria-label="Auto-update policy for x"]') as HTMLSelectElement).value).toBe('apply-when-idle');
  });

  test('a verify-failed banner renders and Dismiss calls the dismiss route', async () => {
    const calls: string[] = [];
    const fetchMock = routingFetch({
      plugins: { plugins: [plugin({ id: 'x@m', uninstallGuard: false })], toolkit: null },
      autoUpdate: {
        plugins: [
          auView({
            banner: { pluginId: 'x@m', kind: 'verify-failed', message: 'Verification failed after update', raisedAt: '2026-11-07T12:00:00.000Z' },
            lastDecision: { pluginId: 'x@m', evaluatedAt: '2026-11-07T12:00:00.000Z', policy: 'apply-when-idle', state: 'skipped', reason: 'busy', busyTaskIds: ['a', 'b'] },
          }),
        ],
        recentDecisions: [],
        applyEnabled: true,
      },
      onPost: () => jsonResponse({ status: 'ok', plugin: auView() }),
      calls,
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);
    expect(text()).toContain('Verification failed after update');
    expect(text()).toContain('busy: 2 tasks');
    await act(async () => buttonByText('Dismiss').click());
    await act(async () => {});
    expect(calls.some((c) => c.startsWith('POST') && c.includes('dismiss'))).toBe(true);
    expect(text()).not.toContain('Verification failed after update');
  });

  test('Rollback stages the confirm panel and applies on confirm', async () => {
    const calls: string[] = [];
    const fetchMock = routingFetch({
      plugins: { plugins: [plugin({ id: 'x@m', uninstallGuard: false })], toolkit: null },
      autoUpdate: { plugins: [auView({ rollbackAvailable: true })], recentDecisions: [], applyEnabled: true },
      onPost: () => jsonResponse({ status: 'ok', plugin: auView({ rollbackAvailable: false }) }),
      calls,
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);
    await act(async () => buttonByText('Rollback').click());
    expect(text()).toContain('needs a restart');
    expect(calls.some((c) => c.startsWith('POST') && c.includes('rollback'))).toBe(false);
    await act(async () => buttonByText('Apply').click());
    await act(async () => {});
    expect(calls.some((c) => c.startsWith('POST') && c.includes('rollback'))).toBe(true);
    expect(Array.from(document.body.querySelectorAll('button')).some((b) => b.textContent === 'Rollback')).toBe(false);
  });

  test('Activity tab shows up to 25 recent decisions and a notify-only note when apply is disabled', async () => {
    const recentDecisions = Array.from({ length: 27 }, (_, idx) => ({
      pluginId: `p-${idx}@m`,
      evaluatedAt: `2026-11-07T12:${String(idx).padStart(2, '0')}:00.000Z`,
      policy: 'notify' as const,
      state: 'skipped' as const,
      reason: 'busy' as const,
    }));
    const fetchMock = routingFetch({
      plugins: { plugins: [plugin({ id: 'x@m', uninstallGuard: false })], toolkit: null },
      autoUpdate: { plugins: [], recentDecisions, applyEnabled: false },
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);

    // Not rendered on Installed tab.
    expect(document.body.querySelector('[data-testid="pm-activity-panel"]')).toBeNull();

    await act(async () => tabByText('Activity').click());
    expect(text()).toContain('Recent auto-update activity');
    expect(text()).toContain('KOOKR_PLUGIN_AUTO_UPDATE');
    expect(text()).toContain('p-0@m · skipped · busy');
    expect(document.body.querySelectorAll('.pm-activity__list li')).toHaveLength(25);
  });

  test('shows loadout override pills on Installed rows and renders Fleet & Loadouts tab', async () => {
    const fetchMock = routingFetch({
      plugins: {
        plugins: [
          plugin({ id: 'rust-analyzer-lsp@claude-plugins-official', uninstallGuard: false }),
        ],
        toolkit: null,
      },
      fleet: {
        plugins: { 'kookr-toolkit@kookr': true, 'unused@mkt': false },
        fileStatus: 'ok',
        activation: { state: 'on', raw: 'true', firstSpawnResolves: true, resumeReplays: true, reason: 'Enabled by env.' },
        namedNotInstalled: ['ghost-plugin@mkt'],
        lastCheck: {
          checkedAt: '2026-12-30T10:00:00.000Z',
          durationMs: 420,
          trigger: 'manual',
          ok: true,
          plugins: [{ id: 'kookr-toolkit@kookr', state: 'loaded', version: '0.16.81' }],
          skipped: [],
          unexpected: [],
          otherErrors: [],
        },
        checkRunning: false,
        externalChanges: [
          {
            pluginId: 'kookr-toolkit@kookr',
            fromVersion: '0.16.80',
            toVersion: '0.16.81',
            detectedAt: '2026-12-30T09:00:00.000Z',
            affectedTaskIds: ['task-99'],
          },
        ],
        spawnGateDegradedTaskIds: ['task-42'],
        coverageNote: 'Applies to Claude agents only, from their next spawn.',
      },
      loadouts: {
        version: 1,
        levels: {
          project: {
            'earnings-watch': { plugins: { 'rust-analyzer-lsp@claude-plugins-official': true } },
            'grok-build': { plugins: { 'rust-analyzer-lsp@claude-plugins-official': true } },
            'lag-watch': { plugins: { 'rust-analyzer-lsp@claude-plugins-official': true } },
          },
          playbook: {
            'audit': { plugins: { 'some-pb-plugin@mkt': false } },
          },
          'task-type': {
            'research': { plugins: { 'some-tt-plugin@mkt': true } },
          },
        },
      },
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);

    const pill = document.body.querySelector('[data-testid="plugin-loadout-pill-rust-analyzer-lsp@claude-plugins-official"]')!;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toBe('Loadout: 3 projects');
    expect(pill.getAttribute('title')).toBe(
      'project/earnings-watch: enabled; project/grok-build: enabled; project/lag-watch: enabled',
    );

    // Switch via keyboard (ArrowRight) to Fleet & Loadouts.
    const installedTab = tabByText('Installed');
    installedTab.focus();
    await act(async () => {
      installedTab.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    const fleetPanel = document.body.querySelector('[data-testid="pm-fleet-loadouts-panel"]')!;
    expect(fleetPanel).not.toBeNull();
    expect(fleetPanel.textContent).toContain('Activation: on');
    expect(fleetPanel.textContent).toContain('Enabled by env.');
    expect(fleetPanel.textContent).toContain('ghost-plugin@mkt');
    expect(fleetPanel.textContent).toContain('task-42');
    expect(fleetPanel.textContent).toContain('0.16.80 → 0.16.81');
    expect(fleetPanel.textContent).toContain('1 affected task');
    expect(fleetPanel.textContent).toContain('Applies to Claude agents only, from their next spawn.');
    expect(fleetPanel.textContent).toContain('earnings-watch');
    expect(fleetPanel.textContent).toContain('audit');
    expect(fleetPanel.textContent).toContain('research');
    expect(fleetPanel.textContent).toContain('some-pb-plugin: disabled');
    expect(fleetPanel.textContent).toContain('some-tt-plugin: enabled');
  });

  test('Escape cancels a pending confirmation without closing the dialog, ignores Escape while confirming, and closes once clear', async () => {
    const onClose = vi.fn();
    let resolveMutation!: (res: Response) => void;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.includes('/own-session/enablement')) {
        return new Promise<Response>((resolve) => {
          resolveMutation = resolve;
        });
      }
      if (url.includes('/api/plugins/auto-update')) return jsonResponse({ plugins: [], recentDecisions: [], applyEnabled: false });
      if (url.includes('/api/plugins/config-drift')) return jsonResponse({ currentEpoch: 0, staleSessions: [], staleCount: 0, externalCoverageNote: 'n/a' });
      if (url.includes('/api/plugins/fleet')) {
        return jsonResponse({
          plugins: {},
          fileStatus: 'missing',
          activation: { state: 'unset', firstSpawnResolves: true, resumeReplays: true, reason: 'Default on.' },
          namedNotInstalled: [],
          lastCheck: null,
          checkRunning: false,
          externalChanges: [],
          spawnGateDegradedTaskIds: [],
          coverageNote: 'Applies to Claude agents only.',
        });
      }
      if (url.includes('/api/plugins/loadouts')) {
        return jsonResponse({ version: 1, levels: { project: {}, playbook: {}, 'task-type': {} } });
      }
      return jsonResponse({ plugins: [plugin({ id: 'x@m', enablement: 'enabled', uninstallGuard: false })], toolkit: null });
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock, { onClose });

    await act(async () => switchByLabel('Disable x').click());
    expect(document.body.querySelector('.pm-confirm-panel')).not.toBeNull();

    // First Escape clears pending confirmation without calling onClose.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('.pm-confirm-panel')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // While confirming an in-flight apply, Escape is ignored.
    await act(async () => switchByLabel('Disable x').click());
    await act(async () => buttonByText('Apply').click());
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('.pm-confirm-panel')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveMutation(jsonResponse({ status: 'applied', pluginId: 'x@m', scope: 'user', enablement: 'disabled', previousValue: true, backupPath: null, epoch: 2 }));
    });
    await act(async () => {});

    // Once pending is clear, Escape closes the dialog.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('surfaces HTTP 503 server error message from GET /api/plugins and handles unavailable fleet/loadout routes', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/plugins/fleet')) {
        return jsonResponse({ error: 'Fleet set is not available on this server' }, 503);
      }
      if (url.includes('/api/plugins/loadouts')) {
        return jsonResponse({ error: 'Loadouts disabled' }, 503);
      }
      if (url.includes('/api/plugins/auto-update')) {
        return jsonResponse({ plugins: [], recentDecisions: [], applyEnabled: false });
      }
      if (url.includes('/api/plugins/config-drift')) {
        return jsonResponse({ currentEpoch: 0, staleSessions: [], staleCount: 0, externalCoverageNote: 'n/a' });
      }
      return jsonResponse({ error: 'Claude CLI unavailable in sandbox' }, 503);
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);

    expect(text()).toContain('Could not load plugins: Claude CLI unavailable in sandbox');
    await act(async () => tabByText('Fleet & Loadouts').click());
    expect(text()).toContain('Fleet set is not available on this server');
    expect(text()).toContain('Loadouts disabled');
  });

  test('surfaces network rejections from own-session enablement and install mutations', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.includes('/own-session/enablement')) {
        throw new Error('enablement network down');
      }
      if (init?.method === 'POST' && url.includes('/own-session/install')) {
        throw new Error('install network down');
      }
      if (url.includes('drift')) return jsonResponse({ currentEpoch: 1, staleSessions: [], staleCount: 0, externalCoverageNote: 'n/a' });
      if (url.includes('auto-update')) return jsonResponse({ plugins: [], recentDecisions: [], applyEnabled: false });
      return jsonResponse({ plugins: [plugin({ id: 'x@m', uninstallGuard: false, enablement: 'enabled' })], toolkit: null });
    });
    await renderWith({ plugins: [], toolkit: null }, fetchMock);

    await act(async () => switchByLabel('Disable x').click());
    await act(async () => buttonByText('Apply').click());
    await act(async () => {});
    expect(text()).toContain('enablement network down');

    await act(async () => buttonByText('+ Add a plugin').click());
    const idInput = document.body.querySelector('.plugin-install-form input') as HTMLInputElement;
    expect(idInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(idInput, 'foo@bar');
      idInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => buttonByText('Install').click());
    await act(async () => buttonByText('Apply').click());
    await act(async () => {});
    expect(text()).toContain('install network down');
  });

  test('shares one in-flight GET /api/plugins request across concurrent getPlugins() and dialog mount', async () => {
    let resolvePlugins!: (res: Response) => void;
    let pluginsCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/plugins/auto-update')) {
        return jsonResponse({ plugins: [], recentDecisions: [], applyEnabled: false });
      }
      if (url.includes('/api/plugins/config-drift')) {
        return jsonResponse({ currentEpoch: 1, staleSessions: [], staleCount: 0, externalCoverageNote: 'n/a' });
      }
      if (url.includes('/api/plugins/fleet')) {
        return jsonResponse({
          plugins: {},
          fileStatus: 'missing',
          activation: { state: 'unset', firstSpawnResolves: true, resumeReplays: true, reason: 'Default on.' },
          namedNotInstalled: [],
          lastCheck: null,
          checkRunning: false,
          externalChanges: [],
          spawnGateDegradedTaskIds: [],
          coverageNote: 'Applies to Claude agents only.',
        });
      }
      if (url.includes('/api/plugins/loadouts')) {
        return jsonResponse({ version: 1, levels: { project: {}, playbook: {}, 'task-type': {} } });
      }
      pluginsCalls += 1;
      return new Promise<Response>((resolve) => {
        resolvePlugins = resolve;
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const apiPromise = getPlugins();
    await act(async () => {
      root.render(React.createElement(PluginManagerDialog, { isOpen: true, onClose: vi.fn() }));
    });

    expect(pluginsCalls).toBe(1);

    await act(async () => {
      resolvePlugins(
        jsonResponse(
          { plugins: [plugin({ id: 'shared@mkt', installedVersion: '1.2.3', uninstallGuard: false })], toolkit: null },
          200,
          { 'X-Kookr-Fetched-At': '2026-12-30T15:00:00.000Z' },
        ),
      );
      await apiPromise;
    });
    await act(async () => {});

    const apiResult = await apiPromise;
    expect(apiResult.ok).toBe(true);
    expect(apiResult.body.plugins[0]?.id).toBe('shared@mkt');
    expect(text()).toContain('shared');
    expect(text()).toContain('v1.2.3');
  });

  test('runAutoUpdate success re-fetches config drift after invalidating cache so an in-flight drift read is not lost', async () => {
    let resolveStaleDrift!: (res: Response) => void;
    let driftCalls = 0;

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PUT' && url.includes('/auto-update')) {
        return jsonResponse({ status: 'ok', plugin: auView({ policy: 'apply-when-idle' }) });
      }
      if (url.includes('/api/plugins/config-drift')) {
        driftCalls += 1;
        if (driftCalls === 1) {
          return new Promise<Response>((resolve) => {
            resolveStaleDrift = resolve;
          });
        }
        return jsonResponse({
          currentEpoch: 3,
          staleSessions: [{ taskId: 't-au', startedEpoch: 2, startedAt: '2026-11-07T10:00:00.000Z', title: 'After auto-update drift' }],
          staleCount: 1,
          externalCoverageNote: 'n/a',
        });
      }
      if (url.includes('/api/plugins/auto-update')) {
        return jsonResponse({ plugins: [auView({ policy: 'off' })], recentDecisions: [], applyEnabled: true });
      }
      return jsonResponse({ plugins: [plugin({ id: 'x@m', uninstallGuard: false })], toolkit: null });
    });

    await renderWith({ plugins: [], toolkit: null }, fetchMock);
    expect(driftCalls).toBe(1);

    const select = document.body.querySelector('select[aria-label="Auto-update policy for x"]') as HTMLSelectElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(select, 'apply-when-idle');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => {});

    expect(driftCalls).toBe(2);
    expect(text()).toContain('After auto-update drift');

    // Late pre-mutation drift read must be ignored.
    await act(async () => {
      resolveStaleDrift(jsonResponse({
        currentEpoch: 1,
        staleSessions: [{ taskId: 't-old', startedEpoch: 0, startedAt: '2026-11-07T09:00:00.000Z', title: 'Stale drift session' }],
        staleCount: 1,
        externalCoverageNote: 'stale',
      }));
    });
    await act(async () => {});

    expect(text()).toContain('After auto-update drift');
    expect(text()).not.toContain('Stale drift session');
  });
});
