// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const getLiveFrictionCalibration = vi.fn();
vi.mock('../api/index.js', () => ({
  getLiveFrictionCalibration: (...args: unknown[]) => getLiveFrictionCalibration(...args),
}));

const { LiveFrictionCalibrationPanel } = await import('./LiveFrictionCalibrationPanel.js');

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('LiveFrictionCalibrationPanel polling visibility', () => {
  let root: Root | null = null;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    setHidden(false);
    getLiveFrictionCalibration.mockReset();
    getLiveFrictionCalibration.mockResolvedValue({
      schemaVersion: 'live-friction-calibration.v1',
      mode: 'diagnostics_only',
      generatedAt: '2026-05-24T10:00:00Z',
      routingMutationAllowed: false,
      interactionCount: 0,
      activeFindingCount: 0,
      signalCount: 0,
      signals: [],
      recommendations: [],
    });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container?.remove();
    setHidden(false);
    vi.useRealTimers();
  });

  test('skips 30s polling while hidden and catches up once when visible again', async () => {
    await act(async () => {
      root = createRoot(container);
      root.render(React.createElement(LiveFrictionCalibrationPanel));
    });
    expect(getLiveFrictionCalibration).toHaveBeenCalledTimes(1);

    setHidden(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });
    expect(getLiveFrictionCalibration).toHaveBeenCalledTimes(1);

    await act(async () => {
      setHidden(false);
    });
    expect(getLiveFrictionCalibration).toHaveBeenCalledTimes(2);
  });
});
