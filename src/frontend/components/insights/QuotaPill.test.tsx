// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { QuotaStatus } from '../../../shared/contracts/quota.js';
import { QuotaPill } from './QuotaPill.js';

function makeQuota(overrides: Partial<QuotaStatus> = {}): QuotaStatus {
  const future = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
  return {
    updatedAt: Date.now(),
    fiveHour: { utilization: 42, resetsAt: future },
    sevenDay: { utilization: 68, resetsAt: future },
    ...overrides,
  };
}

describe('QuotaPill preview popover (R10-F20)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  function render(props: React.ComponentProps<typeof QuotaPill>) {
    act(() => {
      root.render(<QuotaPill {...props} />);
    });
  }

  test('renders nothing when no live quota, spend, or unpriced AGY signals exist', () => {
    render({ quotaStatus: null, cost24hUsd: null, unpricedAgyCount: 0 });
    expect(container.querySelector('[data-testid="quota-pill"]')).toBeNull();
  });

  test('opens a preview popover on click instead of navigating, showing quota bars, spend, and unpriced AGY note', () => {
    const onOpenInsights = vi.fn();
    render({
      quotaStatus: makeQuota(),
      cost24hUsd: 1.25,
      unpricedAgyCount: 2,
      onOpenInsights,
    });

    const pill = container.querySelector<HTMLButtonElement>('[data-testid="quota-pill"]')!;
    expect(pill.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-testid="quota-popover"]')).toBeNull();

    act(() => pill.click());

    expect(onOpenInsights).not.toHaveBeenCalled();
    expect(pill.getAttribute('aria-expanded')).toBe('true');
    const popover = container.querySelector('[data-testid="quota-popover"]');
    expect(popover).not.toBeNull();
    expect(popover?.querySelector('[data-testid="usage-quota-5h"]')?.textContent).toContain('42%');
    expect(popover?.querySelector('[data-testid="usage-quota-7d"]')?.textContent).toContain('68%');
    expect(popover?.querySelector('[data-testid="quota-popover-spend"]')?.textContent).toContain('$1.25');
    expect(popover?.querySelector('[data-testid="quota-popover-agy-unpriced"]')?.textContent).toBe(
      '2 active · AGY runs report $0 (unpriced)',
    );
  });

  test('closes on Escape and outside click, restoring focus to the pill on Escape', () => {
    render({
      quotaStatus: makeQuota(),
      cost24hUsd: 0,
      unpricedAgyCount: 0,
      onOpenInsights: vi.fn(),
    });

    const pill = container.querySelector<HTMLButtonElement>('[data-testid="quota-pill"]')!;
    act(() => pill.click());
    expect(container.querySelector('[data-testid="quota-popover"]')).not.toBeNull();

    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(container.querySelector('[data-testid="quota-popover"]')).toBeNull();
    expect(document.activeElement).toBe(pill);

    act(() => pill.click());
    expect(container.querySelector('[data-testid="quota-popover"]')).not.toBeNull();

    act(() => {
      document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(container.querySelector('[data-testid="quota-popover"]')).toBeNull();
  });

  test('Open Insights button closes the popover and invokes the callback (and legacy onClick alias)', () => {
    const onOpenInsights = vi.fn();
    render({
      quotaStatus: makeQuota(),
      cost24hUsd: 0.5,
      unpricedAgyCount: 0,
      onOpenInsights,
    });

    const pill = container.querySelector<HTMLButtonElement>('[data-testid="quota-pill"]')!;
    act(() => pill.click());
    const cta = container.querySelector<HTMLButtonElement>('[data-testid="quota-open-insights"]')!;
    expect(cta.textContent).toBe('Open Insights');
    act(() => cta.click());

    expect(onOpenInsights).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="quota-popover"]')).toBeNull();

    const onClick = vi.fn();
    render({
      quotaStatus: null,
      cost24hUsd: 2,
      unpricedAgyCount: 0,
      onClick,
    });
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="quota-pill"]')!.click());
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="quota-open-insights"]')!.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  test('filters out non-finite quota windows so NaN% never renders in the popover', () => {
    render({
      quotaStatus: {
        updatedAt: Date.now(),
        fiveHour: { utilization: Number.NaN, resetsAt: '2026-12-30T20:00:00Z' },
        sevenDay: { utilization: Number.POSITIVE_INFINITY, resetsAt: '2027-01-05T00:00:00Z' },
      },
      cost24hUsd: 1.25,
      unpricedAgyCount: 0,
    });

    const pill = container.querySelector<HTMLButtonElement>('[data-testid="quota-pill"]')!;
    act(() => pill.click());
    const popover = container.querySelector<HTMLElement>('[data-testid="quota-popover"]')!;
    expect(popover.textContent).not.toContain('NaN');
    expect(popover.textContent).not.toContain('Infinity');
    expect(popover.textContent).toContain('$1.25');
  });
});
