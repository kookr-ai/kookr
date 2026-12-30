// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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
    vi.restoreAllMocks();
    window.history.replaceState({}, '', '/');
  });

  test('renders honest store-ready empty state when zero events exist', () => {
    act(() => {
      root.render(<CanonicalAuditLogView />);
    });

    expect(container.querySelector('[data-testid="canonical-audit-log"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="canonical-audit-empty-ready"]')).not.toBeNull();
    expect(container.textContent).toContain('Audit store ready — 0 guarded events recorded yet');
    expect(container.textContent?.toLowerCase()).not.toContain('unwired');
  });

  test('distinguishes loading, unavailable, and error empty states with retry', () => {
    const onRetry = vi.fn();

    act(() => {
      root.render(<CanonicalAuditLogView storeStatus="loading" />);
    });
    expect(container.querySelector('[data-testid="canonical-audit-empty-loading"]')).not.toBeNull();

    act(() => {
      root.render(
        <CanonicalAuditLogView
          storeStatus="unavailable"
          storeError="SQLite audit table offline"
          onRetry={onRetry}
        />,
      );
    });
    const unavailable = container.querySelector('[data-testid="canonical-audit-empty-error"]');
    expect(unavailable).not.toBeNull();
    expect(unavailable?.getAttribute('role')).toBe('alert');
    expect(unavailable?.textContent).toContain('Audit store unavailable');
    expect(unavailable?.textContent).toContain('SQLite audit table offline');
    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Retry')!;
    act(() => {
      retryBtn.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    act(() => {
      root.render(<CanonicalAuditLogView storeStatus="error" onRetry={onRetry} />);
    });
    expect(container.textContent).toContain('Unable to load audit events');
  });

  test('uses human filter pills, supports Quarantine filter, syncs URL params, and clears filtered-empty state', () => {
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
    useGuardedEventsStore.getState().recordEvent({
      idempotencyKey: 'detector:restore:api_error:2026-12-30T00:00:00.000Z',
      source: 'policy',
      actor: 'operator',
      state: 'committed',
      summary: 'Restored quarantined detector API Error',
      details: { detectorType: 'api_error' },
      nowMs: 1_700_000_003_000,
    });

    act(() => {
      root.render(<CanonicalAuditLogView syncUrl />);
    });

    const pillLabels = Array.from(
      container.querySelectorAll('[aria-label="Filter audit events by source"] button'),
    ).map((btn) => btn.textContent);
    expect(pillLabels).toEqual(['All', 'Policy', 'Breakers', 'Lucy', 'PRs', 'Quarantine']);
    expect(pillLabels.some((label) => label?.includes('?source='))).toBe(false);

    expect(container.querySelectorAll('tbody tr')).toHaveLength(3);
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

    // Filter via human Policy pill and verify URL sync still uses ?source=policy
    const policyPill = container.querySelector<HTMLButtonElement>('[data-source-filter="policy"]')!;
    act(() => {
      policyPill.click();
    });
    expect(policyPill.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(window.location.search).toContain('source=policy');

    // Filter via Quarantine pill to isolate detector override events
    const quarantinePill = container.querySelector<HTMLButtonElement>('[data-source-filter="quarantine"]')!;
    act(() => {
      quarantinePill.click();
    });
    expect(quarantinePill.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(container.querySelector('tbody tr')?.textContent).toContain('Restored quarantined detector API Error');
    expect(window.location.search).toContain('source=quarantine');

    // Filter to Lucy (0 matching while events exist) -> filtered-empty with Clear filters
    const lucyPill = container.querySelector<HTMLButtonElement>('[data-source-filter="lucy"]')!;
    act(() => {
      lucyPill.click();
    });
    expect(container.querySelector('[data-testid="canonical-audit-empty-filtered"]')).not.toBeNull();
    expect(container.textContent).toContain('No events match this filter');
    const clearBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Clear filters')!;
    act(() => {
      clearBtn.click();
    });
    expect(container.querySelectorAll('tbody tr')).toHaveLength(3);

    // Search by idempotencyKey and verify URL sync
    const search = container.querySelector<HTMLInputElement>('[aria-label="Filter by audit reference"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'policy:z:1');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('tbody tr')).toHaveLength(1);
    expect(window.location.search).toContain('audit=policy%3Az%3A1');
  });

  test('surfaces store hydration errors and unavailable states by default and recovers on Retry', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockRejectedValueOnce(new Error('audit backend down'));

    await act(async () => {
      await useGuardedEventsStore.getState().hydrateFromServer();
    });
    expect(useGuardedEventsStore.getState().hydrationStatus).toBe('error');
    expect(useGuardedEventsStore.getState().hydrationError).toBe('audit backend down');

    act(() => {
      root.render(<CanonicalAuditLogView />);
    });

    const errBanner = container.querySelector('[data-testid="canonical-audit-empty-error"]');
    expect(errBanner).not.toBeNull();
    expect(errBanner?.textContent).toContain('Unable to load audit events');
    expect(errBanner?.textContent).toContain('audit backend down');
    expect(container.querySelector('[data-testid="canonical-audit-empty-ready"]')).toBeNull();
    expect(container.textContent).not.toContain('Audit store ready — 0 guarded events recorded yet');

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ events: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const retryBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Retry')!;
    await act(async () => {
      retryBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useGuardedEventsStore.getState().hydrationStatus).toBe('ready');
    expect(useGuardedEventsStore.getState().hydrationError).toBeNull();
    expect(container.querySelector('[data-testid="canonical-audit-empty-ready"]')).not.toBeNull();
    expect(container.textContent).toContain('Audit store ready — 0 guarded events recorded yet');

    // HTTP 404 with audit_events_unavailable surfaces as unavailable, not ready.
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'audit_events_unavailable' }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    await act(async () => {
      await useGuardedEventsStore.getState().hydrateFromServer();
    });
    expect(useGuardedEventsStore.getState().hydrationStatus).toBe('unavailable');
    expect(container.textContent).toContain('Audit store unavailable');
  });
});
