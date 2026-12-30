// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { useKookrStore } from '../../store/useStore.js';
import { DetectorQuarantinePanel } from './DetectorQuarantinePanel.js';

describe('DetectorQuarantinePanel', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
    useKookrStore.setState({ circuitBreakers: [] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
    useKookrStore.setState({ circuitBreakers: [] });
  });

  test('renders quarantined detector card, allows Restore & TTL change, and rearming open breaker', () => {
    const send = vi.fn();
    const onInspectTrace = vi.fn();
    const onOpenAuditLog = vi.fn();

    useKookrStore.setState({
      circuitBreakers: [{
        name: 'terminal-pty',
        state: 'open',
        failureCount: 4,
        successCount: 0,
        rejectedCalls: 2,
        tripCount: 1,
        lastFailureTime: Date.now() - 10_000,
        lastStateChange: Date.now() - 10_000,
        resetTimeoutMs: 60_000,
      }],
    });

    act(() => {
      root.render(
        <DetectorQuarantinePanel
          stats={{
            checks: { api_error: 200, needs_input: 500 },
            fires: { api_error: 150, needs_input: 2 },
            falsePositives: {},
          }}
          send={send}
          onInspectTrace={onInspectTrace}
          onOpenAuditLog={onOpenAuditLog}
        />,
      );
    });

    expect(container.querySelector('[data-testid="quarantine-card-api_error"]')).not.toBeNull();
    expect(container.textContent).toContain('75.0% fire rate');
    expect(container.textContent).toContain('150 / 200 checks fired');

    // Change TTL to 14d
    const ttlSelect = container.querySelector<HTMLSelectElement>('select.quarantine-ttl-select')!;
    act(() => {
      ttlSelect.value = '14';
      ttlSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(useGuardedEventsStore.getState().events[0]?.summary).toContain('14d');

    // Inspect trace callback
    const traceBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Inspect trace')!;
    act(() => {
      traceBtn.click();
    });
    expect(onInspectTrace).toHaveBeenCalledWith('api_error');

    // Rearm open circuit breaker
    const rearmBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Rearm')!;
    act(() => {
      rearmBtn.click();
    });
    expect(send).toHaveBeenCalledWith({ type: 'rearmCircuitBreaker', name: 'terminal-pty' });

    // Restore quarantined detector
    const restoreBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Restore')!;
    act(() => {
      restoreBtn.click();
    });
    expect(container.querySelector('[data-testid="quarantine-card-api_error"]')).toBeNull();
    expect(container.textContent).toContain('Restored API Error. Recorded in Audit Log.');
    const notice = container.querySelector('[data-testid="quarantine-restore-notice"]');
    expect(notice?.getAttribute('aria-live')).toBe('polite');
    expect(notice?.textContent).toContain('Live-forward restore active from');
    expect(notice?.textContent).toContain('no Inbox backfill');

    const openAuditBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Open Audit Log')!;
    act(() => {
      openAuditBtn.click();
    });
    expect(onOpenAuditLog).toHaveBeenCalledWith('policy');
  });

  test('renders auth/outage detectors as unshadowed instead of quarantined', () => {
    act(() => {
      root.render(
        <DetectorQuarantinePanel
          stats={{
            checks: { oauth_org_not_allowed: 100, api_error_401: 40 },
            fires: { oauth_org_not_allowed: 80, api_error_401: 25 },
            falsePositives: {},
          }}
        />,
      );
    });

    expect(container.querySelector('[data-testid="quarantine-card-oauth_org_not_allowed"]')).toBeNull();
    expect(container.querySelector('[data-testid="quarantine-card-api_error_401"]')).toBeNull();
    expect(container.textContent).toContain('Auth/Outage · unshadowed');
  });

  test('formats circuit breaker labels under a Circuit Breakers heading while preserving raw rearm names', () => {
    const send = vi.fn();
    const base = {
      failureCount: 2,
      successCount: 0,
      rejectedCalls: 1,
      tripCount: 1,
      lastFailureTime: Date.now() - 5_000,
      lastStateChange: Date.now() - 5_000,
      resetTimeoutMs: 60_000,
    };

    useKookrStore.setState({
      circuitBreakers: [
        { ...base, name: 'llm', state: 'open' },
        { ...base, name: 'github', state: 'closed' },
        { ...base, name: 'hook-watcher', state: 'closed' },
        { ...base, name: 'stt', state: 'closed' },
        { ...base, name: 'tts', state: 'closed' },
        { ...base, name: 'terminal-pty', state: 'closed' },
        { ...base, name: 'permission-alert', state: 'closed' },
      ],
    });

    act(() => {
      root.render(<DetectorQuarantinePanel stats={null} send={send} />);
    });

    expect(container.querySelector('.quarantine-section-heading')?.textContent).toBe('Circuit Breakers');
    const names = Array.from(container.querySelectorAll('.quarantine-breaker-row .quarantine-row__name')).map(
      (el) => el.textContent,
    );
    expect(names).toEqual([
      'Helper LLM',
      'GitHub',
      'Hook Watcher',
      'Speech-to-Text',
      'Text-to-Speech',
      'Terminal PTY',
      'Permission Alert',
    ]);

    const rearmBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Rearm')!;
    act(() => {
      rearmBtn.click();
    });
    expect(send).toHaveBeenCalledWith({ type: 'rearmCircuitBreaker', name: 'llm' });
  });
});
