// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { CanonicalAuditLogView } from './CanonicalAuditLogView.js';

describe('CanonicalAuditLogView', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
    window.history.replaceState({}, '', '/insights');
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

  test('renders honest empty state when zero events match', () => {
    act(() => {
      root.render(<CanonicalAuditLogView />);
    });

    expect(container.querySelector('[data-testid="canonical-audit-log"]')).not.toBeNull();
    expect(container.textContent).toContain('No guarded events match this filter.');
  });

  test('filters with pill buttons, syncs URL query params, and sorts table columns', () => {
    useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'policy:z:1',
      source: 'policy',
      actor: 'operator',
      state: 'committed',
      summary: 'Zeta policy update',
      nowMs: 1_700_000_001_000,
    });
    useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'breaker:a:2',
      source: 'breaker',
      actor: 'auto-breaker',
      state: 'held',
      summary: 'Alpha breaker trip',
      nowMs: 1_700_000_002_000,
    });

    act(() => {
      root.render(<CanonicalAuditLogView syncUrl />);
    });

    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    const region = container.querySelector('[role="region"][aria-label="Canonical audit log table"]');
    expect(region).not.toBeNull();

    // Sort by summary ascending
    const summaryHeader = Array.from(container.querySelectorAll('th')).find((th) =>
      th.textContent?.includes('EVENT / REASON'),
    )!;
    const sortBtn = summaryHeader.querySelector('button')!;
    act(() => {
      sortBtn.click();
    });
    expect(summaryHeader.getAttribute('aria-sort')).toBe('ascending');
    expect(container.querySelector('tbody tr')?.textContent).toContain('Alpha breaker trip');

    // Toggle to descending
    act(() => {
      sortBtn.click();
    });
    expect(summaryHeader.getAttribute('aria-sort')).toBe('descending');
    expect(container.querySelector('tbody tr')?.textContent).toContain('Zeta policy update');

    // Filter via ?source=policy pill and verify URL sync
    const policyPill = Array.from(container.querySelectorAll('button')).find(
      (btn) => btn.textContent === '?source=policy',
    )!;
    act(() => {
      policyPill.click();
    });
    expect(policyPill.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(window.location.search).toContain('source=policy');

    // Search by idempotencyKey and verify URL sync
    const search = container.querySelector<HTMLInputElement>('[aria-label="Filter by audit reference"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'policy:z:1');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(window.location.search).toContain('audit=policy%3Az%3A1');
  });
});
