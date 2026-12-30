// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { AuditLogMiniView } from './AuditLogMiniView.js';

describe('AuditLogMiniView', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
    window.history.replaceState({}, '', '/');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useGuardedEventsStore.getState().clearEvents();
    window.history.replaceState({}, '', '/');
  });

  test('renders honest empty state when no guarded events exist', () => {
    act(() => {
      root.render(<AuditLogMiniView />);
    });

    expect(container.textContent).toContain('Policy saves');
    expect(container.textContent).toContain('verification sign-offs');
    expect(container.textContent).toContain('0 shown');
  });

  test('filters events by source and auditRef', () => {
    const policy = useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'k-policy',
      source: 'policy',
      actor: 'operator',
      state: 'committed',
      summary: 'Saved settings (maxActiveTasks)',
    }).event;
    useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'k-breaker',
      source: 'breaker',
      actor: 'breaker',
      state: 'held',
      summary: 'Circuit tripped on task-7',
    });

    act(() => {
      root.render(<AuditLogMiniView />);
    });

    expect(container.querySelectorAll('.audit-log-mini__row')).toHaveLength(2);
    expect(container.textContent).toContain('Saved settings (maxActiveTasks)');
    expect(container.textContent).toContain('Circuit tripped on task-7');

    const sourceSelect = container.querySelector<HTMLSelectElement>('[aria-label="Filter by source"]')!;
    act(() => {
      sourceSelect.value = 'breaker';
      sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.querySelectorAll('.audit-log-mini__row')).toHaveLength(1);
    expect(container.textContent).toContain('breaker');
    expect(container.textContent).toContain('held');

    act(() => {
      sourceSelect.value = 'all';
      sourceSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const refInput = container.querySelector<HTMLInputElement>('[aria-label="Filter by audit reference"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(refInput, policy.auditRef);
      refInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('.audit-log-mini__row')).toHaveLength(1);
    expect(container.textContent).toContain(policy.auditRef);
  });

  test('reads initial source and auditRef filters from the URL query string', () => {
    useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'k-lucy',
      source: 'lucy',
      actor: 'lucy',
      state: 'committed',
      summary: 'Verified receipt',
    });
    useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'k-pr',
      source: 'pr',
      actor: 'operator',
      state: 'cancelled',
      summary: 'Cancelled PR action',
    });
    window.history.replaceState({}, '', '/system?source=lucy');

    act(() => {
      root.render(<AuditLogMiniView />);
    });

    expect(container.querySelectorAll('.audit-log-mini__row')).toHaveLength(1);
    expect(container.textContent).toContain('Verified receipt');
  });
});
