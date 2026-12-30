// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FooterStatusBar } from './FooterStatusBar.js';
import { useKookrStore } from '../store/useStore.js';
import type { ObservedActivitySnapshot } from '../../shared/contracts/observed-activity.js';

let root: Root | null = null;
let container: HTMLDivElement;

function makeSnapshot(overrides: Partial<ObservedActivitySnapshot> = {}): ObservedActivitySnapshot {
  return {
    sessions: [],
    counters: {
      accepted: 0,
      deduped: 0,
      rejected: {},
      lastAcceptedAt: null,
      lastRejectAt: null,
      startedAt: 0,
    },
    now: 100_000,
    ...overrides,
  };
}

function mount(props: React.ComponentProps<typeof FooterStatusBar>): void {
  act(() => {
    root = createRoot(container);
    root.render(<FooterStatusBar {...props} />);
  });
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  useKookrStore.setState({ observedActivity: null });
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = null;
  container.remove();
});

describe('FooterStatusBar', () => {
  test('renders docked statusbar landmark without Hermes pill when no snapshot arrived', () => {
    mount({ runningCount: 5, completedLast24h: 24, launchedLast24h: 20, cost24hUsd: 20.15 });

    const bar = container.querySelector('[data-testid="footer-status-bar"]');
    expect(bar).not.toBeNull();
    expect(bar?.getAttribute('role')).toBe('contentinfo');
    expect(bar?.getAttribute('aria-label')).toBe('Status bar');
    expect(container.querySelector('[data-testid="hermes-observed-lane"]')).toBeNull();
    expect(container.querySelector('[data-testid="footer-running-count"]')?.textContent).toContain('5 running');
    expect(container.querySelector('[data-testid="footer-24h-counts"]')?.textContent).toBe('24/20 24h');
    expect(container.querySelector('[data-testid="footer-24h-spend"]')?.textContent).toBe('$20.15');
    expect(container.querySelector('[data-testid="footer-quota-summary"]')).toBeNull();
  });

  test('houses docked Hermes Fleet lane inside left zone when snapshot is present', () => {
    useKookrStore.setState({ observedActivity: makeSnapshot() });
    mount({ runningCount: 3 });

    const lane = container.querySelector('[data-testid="hermes-observed-lane"]');
    expect(lane).not.toBeNull();
    expect(lane?.classList.contains('hermes-lane-root--docked')).toBe(true);
    expect(lane?.textContent).toContain('Hermes Fleet');
    expect(lane?.textContent).toContain('awaiting pulse');
    expect(lane?.textContent).toContain('bridge ok');
  });

  test('renders optional quota readout and keyboard chord hints', () => {
    mount({
      runningCount: 2,
      quotaSummary: '7d Claude quota: 2% · 6d left',
    });

    expect(container.querySelector('[data-testid="footer-quota-summary"]')?.textContent).toBe(
      '7d Claude quota: 2% · 6d left',
    );
    const kbds = Array.from(container.querySelectorAll('kbd')).map((el) => el.textContent);
    expect(kbds).toEqual(['Alt+J/K', 'Alt+L', 'Esc']);
  });

  test('hides 24h counts at zero and hides sub-cent or missing spend', () => {
    mount({ runningCount: 0, completedLast24h: 0, launchedLast24h: 0, cost24hUsd: 0.004 });

    expect(container.querySelector('[data-testid="footer-running-count"]')?.textContent).toContain('0 running');
    expect(container.querySelector('[data-testid="footer-24h-counts"]')).toBeNull();
    expect(container.querySelector('[data-testid="footer-24h-spend"]')).toBeNull();
  });

  test('wires optional click handlers as accessible buttons', () => {
    const onExpandHealthy = vi.fn();
    const onExpandCompleted = vi.fn();
    const onOpenCostComparison = vi.fn();
    mount({
      runningCount: 4,
      completedLast24h: 12,
      launchedLast24h: 10,
      cost24hUsd: 8.5,
      onExpandHealthy,
      onExpandCompleted,
      onOpenCostComparison,
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="footer-running-count"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="footer-24h-counts"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="footer-24h-spend"]')!.click();
    });

    expect(onExpandHealthy).toHaveBeenCalledOnce();
    expect(onExpandCompleted).toHaveBeenCalledOnce();
    expect(onOpenCostComparison).toHaveBeenCalledOnce();
  });

  test('includes visible 24h count text in aria-label for WCAG 2.5.3 compliance', () => {
    mount({
      runningCount: 2,
      completedLast24h: 12,
      launchedLast24h: 10,
      onExpandCompleted: vi.fn(),
    });
    const btn = container.querySelector('[data-testid="footer-24h-counts"]');
    expect(btn?.getAttribute('aria-label')).toContain('12/10 24h');
  });
});
