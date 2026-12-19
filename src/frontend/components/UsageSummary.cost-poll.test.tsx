// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const getOutcomeLedger = vi.hoisted(() => vi.fn());
vi.mock('../api/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/index.js')>()),
  getOutcomeLedger,
}));

import { useCost24h } from './UsageSummary.js';

function Probe() {
  const cost = useCost24h();
  return <span data-testid="cost">{cost ? cost.costUsd : 'none'}</span>;
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('useCost24h polling', () => {
  let root: Root;
  let container: HTMLElement;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    getOutcomeLedger.mockReset();
    getOutcomeLedger.mockResolvedValue({ summary: { totalKnownCostUsd: 1.5 }, readiness: 'ready', quality: { costCoverage: 1 } });
    setVisibility('visible');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setVisibility('visible');
    vi.useRealTimers();
  });

  async function mount() {
    await act(async () => {
      root.render(<Probe />);
    });
  }

  async function advance(ms: number) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  test('a hidden tab stops asking, and asks once when it is shown again', async () => {
    await mount();
    expect(getOutcomeLedger).toHaveBeenCalledTimes(1);
    await advance(60_000);
    expect(getOutcomeLedger).toHaveBeenCalledTimes(2);

    setVisibility('hidden');
    await advance(180_000);
    expect(getOutcomeLedger).toHaveBeenCalledTimes(2);

    await act(async () => {
      setVisibility('visible');
    });
    expect(getOutcomeLedger).toHaveBeenCalledTimes(3);
    await advance(60_000);
    expect(getOutcomeLedger).toHaveBeenCalledTimes(4);
  });

  test('showing a tab that skipped nothing does not add a request', async () => {
    await mount();
    setVisibility('hidden');
    await act(async () => {
      setVisibility('visible');
    });
    expect(getOutcomeLedger).toHaveBeenCalledTimes(1);
  });

  test('unmount removes the visibility listener', async () => {
    await mount();
    setVisibility('hidden');
    await advance(60_000);
    act(() => root.unmount());
    setVisibility('visible');
    expect(getOutcomeLedger).toHaveBeenCalledTimes(1);
    root = createRoot(container);
  });
});
