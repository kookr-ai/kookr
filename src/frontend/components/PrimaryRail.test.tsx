// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PrimaryRail, PRIMARY_RAIL_ROUTES, type AppRoute } from './PrimaryRail.js';

let container: HTMLDivElement;
let root: Root;

describe('PrimaryRail', () => {
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  test('renders 5 persistent routes plus bottom Settings with SVG icons and chord aria-labels', () => {
    const onSelectRoute = vi.fn();
    const onOpenSettings = vi.fn();

    act(() => {
      root.render(
        React.createElement(PrimaryRail, {
          activeRoute: 'tasks',
          onSelectRoute,
          onOpenSettings,
          inboxCount: 3,
          tasksCount: 5,
        }),
      );
    });

    const nav = container.querySelector('[data-testid="primary-rail"]')!;
    expect(nav.tagName).toBe('NAV');
    expect(nav.getAttribute('aria-label')).toBe('Primary navigation');

    expect(PRIMARY_RAIL_ROUTES.map((r) => r.route)).toEqual(['inbox', 'tasks', 'schedules', 'insights', 'system']);

    const tasksBtn = container.querySelector<HTMLButtonElement>('[data-testid="rail-route-tasks"]')!;
    expect(tasksBtn.getAttribute('aria-current')).toBe('page');
    expect(tasksBtn.getAttribute('aria-label')).toBe('Tasks, 5 (g t)');
    expect(container.querySelector('[data-testid="rail-badge-inbox"]')?.textContent).toBe('3');
    expect(container.querySelector('[data-testid="rail-badge-tasks"]')?.textContent).toBe('5');

    // Every icon is crisp inline SVG — zero OS emojis.
    expect(nav.querySelectorAll('svg').length).toBe(6);

    const insightsBtn = container.querySelector<HTMLButtonElement>('[data-testid="rail-route-insights"]')!;
    expect(insightsBtn.getAttribute('aria-current')).toBeNull();
    expect(insightsBtn.getAttribute('aria-label')).toBe('Insights (g i)');
    act(() => insightsBtn.click());
    expect(onSelectRoute).toHaveBeenCalledWith('insights');

    const settingsBtn = container.querySelector<HTMLButtonElement>('[data-testid="rail-settings-btn"]')!;
    act(() => settingsBtn.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  test('treats finished route as active under Tasks and caps large badge counts at 99+', () => {
    act(() => {
      root.render(
        React.createElement(PrimaryRail, {
          activeRoute: 'finished' as AppRoute,
          onSelectRoute: vi.fn(),
          onOpenSettings: vi.fn(),
          inboxCount: 142,
        }),
      );
    });

    expect(container.querySelector('[data-testid="rail-route-tasks"]')?.getAttribute('aria-current')).toBe('page');
    expect(container.querySelector('[data-testid="rail-badge-inbox"]')?.textContent).toBe('99+');
  });

  test('supports compact mobile bottom-bar mode', () => {
    act(() => {
      root.render(
        React.createElement(PrimaryRail, {
          activeRoute: 'inbox',
          onSelectRoute: vi.fn(),
          onOpenSettings: vi.fn(),
          compact: true,
        }),
      );
    });

    const nav = container.querySelector('[data-testid="primary-rail"]')!;
    expect(nav.className).toContain('primary-rail--compact');
    expect(nav.getAttribute('data-compact')).toBe('true');
  });

  test('reconciles Inbox badge and accessible label with UnifiedInboxView totalCount breakdown', () => {
    act(() => {
      root.render(
        React.createElement(PrimaryRail, {
          activeRoute: 'inbox',
          onSelectRoute: vi.fn(),
          onOpenSettings: vi.fn(),
          inboxCount: 1,
          inboxBreakdown: { blockingCount: 2, opinionsWantedCount: 3, totalCount: 5 },
        }),
      );
    });

    const inboxBtn = container.querySelector<HTMLButtonElement>('[data-testid="rail-route-inbox"]')!;
    expect(container.querySelector('[data-testid="rail-badge-inbox"]')?.textContent).toBe('5');
    expect(inboxBtn.getAttribute('aria-label')).toBe('Inbox, 5 (2 blocking, 3 opinions wanted) (g h)');
  });

  test('includes infoCount in the Inbox accessible label when positive', () => {
    act(() => {
      root.render(
        React.createElement(PrimaryRail, {
          activeRoute: 'inbox',
          onSelectRoute: vi.fn(),
          onOpenSettings: vi.fn(),
          inboxBreakdown: { blockingCount: 0, opinionsWantedCount: 1, infoCount: 1, totalCount: 2 },
        }),
      );
    });

    const inboxBtn = container.querySelector<HTMLButtonElement>('[data-testid="rail-route-inbox"]')!;
    expect(container.querySelector('[data-testid="rail-badge-inbox"]')?.textContent).toBe('2');
    expect(inboxBtn.getAttribute('aria-label')).toBe('Inbox, 2 (0 blocking, 1 opinion wanted, 1 info) (g h)');
  });
});
