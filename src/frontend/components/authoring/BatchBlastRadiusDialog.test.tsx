// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import {
  BatchBlastRadiusDialog,
  shouldTriggerBlastRadiusGate,
} from './BatchBlastRadiusDialog.js';

describe('shouldTriggerBlastRadiusGate', () => {
  test('does not trigger below every threshold', () => {
    expect(shouldTriggerBlastRadiusGate({
      taskCount: 2,
      bypassEnabled: false,
      projectedCeilingUsd: 20,
      p90Usd: 10,
    })).toEqual({ triggered: false, reasons: [] });
  });

  test('triggers at 3+ tasks', () => {
    const result = shouldTriggerBlastRadiusGate({
      taskCount: 3,
      bypassEnabled: false,
      projectedCeilingUsd: 5,
      p90Usd: null,
    });
    expect(result.triggered).toBe(true);
    expect(result.reasons.some((reason) => reason.includes('3 tasks'))).toBe(true);
  });

  test('triggers when bypass is enabled', () => {
    const result = shouldTriggerBlastRadiusGate({
      taskCount: 1,
      bypassEnabled: true,
      projectedCeilingUsd: 0,
      p90Usd: null,
    });
    expect(result.triggered).toBe(true);
    expect(result.reasons.some((reason) => reason.includes('bypass is ON'))).toBe(true);
  });

  test('triggers only when projected ceiling strictly exceeds 2x positive p90', () => {
    expect(shouldTriggerBlastRadiusGate({
      taskCount: 1,
      bypassEnabled: false,
      projectedCeilingUsd: 45,
      p90Usd: 20,
    }).triggered).toBe(true);

    expect(shouldTriggerBlastRadiusGate({
      taskCount: 1,
      bypassEnabled: false,
      projectedCeilingUsd: 40,
      p90Usd: 20,
    }).triggered).toBe(false);

    expect(shouldTriggerBlastRadiusGate({
      taskCount: 1,
      bypassEnabled: false,
      projectedCeilingUsd: 100,
      p90Usd: 0,
    }).triggered).toBe(false);
  });
});

describe('BatchBlastRadiusDialog', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = '';
    useGuardedEventsStore.getState().clearEvents();
  });

  test('renders metrics and records an idempotent policy GuardedEvent on confirm', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    act(() => {
      root.render(
        <BatchBlastRadiusDialog
          taskCount={3}
          bypassEnabled
          projectedCeilingUsd={45}
          p90Usd={20}
          idempotencyKey="batch-gate-1"
          onConfirm={onConfirm}
          onCancel={onCancel}
        />,
      );
    });

    const dialog = document.body.querySelector('[data-testid="batch-blast-radius-dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('3');
    expect(dialog.textContent).toContain('ON');
    expect(dialog.textContent).toContain('$45.00');
    expect(dialog.textContent).toContain('$40.00');

    const confirmBtn = Array.from(document.body.querySelectorAll('button'))
      .find((btn) => btn.textContent?.includes('Confirm & Dispatch 3'))!;
    act(() => {
      confirmBtn.click();
      confirmBtn.click();
    });

    expect(onConfirm).toHaveBeenCalledTimes(2);
    expect(onCancel).not.toHaveBeenCalled();
    const events = useGuardedEventsStore.getState().events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      idempotencyKey: 'batch-gate-1',
      source: 'policy',
      state: 'committed',
      details: {
        taskCount: 3,
        bypassEnabled: true,
        projectedCeilingUsd: 45,
        p90Usd: 20,
      },
    });
  });

  test('Edit caps closes without dispatching or recording an event', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();

    act(() => {
      root.render(
        <BatchBlastRadiusDialog
          taskCount={3}
          bypassEnabled={false}
          projectedCeilingUsd={30}
          p90Usd={null}
          idempotencyKey="batch-gate-cancel"
          onConfirm={onConfirm}
          onCancel={onCancel}
        />,
      );
    });

    expect(document.body.textContent).toContain('Too few runs for a baseline yet');
    const editBtn = Array.from(document.body.querySelectorAll('button'))
      .find((btn) => btn.textContent?.trim() === 'Edit caps')!;
    act(() => {
      editBtn.click();
    });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(useGuardedEventsStore.getState().events).toHaveLength(0);
  });
});
