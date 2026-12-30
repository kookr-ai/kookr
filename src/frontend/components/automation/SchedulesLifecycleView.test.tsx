// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Playbook, ScheduleResponse } from '../../../shared/protocol.js';
import { setScheduleEnabled } from '../../schedule-api.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { useRuntimeBreakerStore } from './runtime-circuit-breakers.js';
import { GlobalPauseAllButton, SchedulesLifecycleView } from './SchedulesLifecycleView.js';

vi.mock('../../schedule-api.js', () => ({
  listScheduleRollups: vi.fn().mockResolvedValue([]),
  runScheduleNow: vi.fn().mockResolvedValue(undefined),
  setScheduleEnabled: vi.fn(),
}));

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);

function makeSchedule(overrides: Partial<ScheduleResponse> = {}): ScheduleResponse {
  return {
    id: 'sched-active',
    name: 'Active Sentinel',
    enabled: true,
    cron: '0 */2 * * *',
    cronDescription: 'every 2 hours',
    nextRunAt: new Date(NOW + 420_000).toISOString(),
    playbook: { path: 'sentinel.md', parameters: {} },
    cwd: '/repo',
    executionLedger: [],
    createdAt: new Date(NOW - 5 * 86_400_000).toISOString(),
    updatedAt: new Date(NOW - 3_600_000).toISOString(),
    lastRunAt: new Date(NOW - 3_600_000).toISOString(),
    ...overrides,
  };
}

function makePlaybook(overrides: Partial<Playbook> = {}): Playbook {
  return {
    id: 'arch-check.md',
    scope: 'project',
    name: 'Architecture Health Check',
    description: 'Check boundaries',
    parameters: [],
    checklist: [],
    tags: ['architecture', 'ops', 'extra-tag'],
    body: '',
    sourceCwd: '/repo',
    ...overrides,
  };
}

describe('SchedulesLifecycleView', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    window.localStorage.clear();
    useGuardedEventsStore.getState().clearEvents();
    useRuntimeBreakerStore.getState().clearForTests();
    vi.mocked(setScheduleEnabled).mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    window.history.replaceState(null, '', '/');
    document.body.innerHTML = '';
  });

  test('renders exact reconciliation badge, honest empty state, and live dryRun toggle audit', () => {
    act(() => {
      root.render(
        <SchedulesLifecycleView
          schedules={[]}
          nowMs={NOW}
          resourceStatus={{
            source: { kind: 'server-host' },
            sampledAt: new Date(NOW).toISOString(),
            sampleGapMs: 5000,
            timerDriftMs: 0,
            host: {
              cpuUsagePercent: 28,
              memoryUsedPercent: 40,
              memoryFreeBytes: 1000,
              memoryTotalBytes: 2000,
              dataDirectory: { path: '/data', diskFreeBytes: 500, diskTotalBytes: 1000, diskFreePercent: 50 },
            },
            server: {
              eventLoopDelayP95Ms: 2,
              processRssBytes: 100,
              processHeapUsedBytes: 50,
              processHeapTotalBytes: 80,
            },
            unavailable: [],
          }}
        />,
      );
    });

    expect(container.querySelector('[data-testid="exact-count-badge"]')?.textContent).toBe('Exact count: 0 + 0 + 0 = 0');
    expect(container.querySelector('[data-testid="empty-active"]')?.textContent).toContain('No active schedules');
    expect(container.querySelector('[data-testid="breaker-live-summary"]')?.textContent).toContain('28%');
    expect(container.querySelector('[data-testid="breaker-live-summary"]')?.textContent).toContain('$0.00');

    const toggle = container.querySelector('[data-testid="breaker-dryrun-switch"]') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    act(() => toggle.click());
    expect(useRuntimeBreakerStore.getState().dryRun).toBe(false);
    expect(useGuardedEventsStore.getState().queryEvents({ source: 'breaker' })).toHaveLength(1);
  });

  test('gates Resume (+$5 cap) behind Dry-Run Preview and links straight to Audit Log', async () => {
    const onOpenAuditLog = vi.fn();
    useRuntimeBreakerStore.getState().setDryRun(false);
    const tripped = useRuntimeBreakerStore.getState().recordIncident({
      id: 'sched-cap',
      name: 'Nightly Scout token=secret99',
      spendUsd: 15,
      hardCapUsd: 15,
      identicalErrorCount: 0,
      cpuPercent: 32,
      nowMs: NOW,
    });
    vi.mocked(setScheduleEnabled).mockResolvedValueOnce(makeSchedule({ id: 'sched-cap', enabled: true }));

    act(() => {
      root.render(
        <SchedulesLifecycleView
          schedules={[
            makeSchedule({ id: 'sched-cap', name: 'Nightly Scout', enabled: false }),
            makeSchedule({ id: 'sched-ok', name: 'Healthy' }),
            makeSchedule({ id: 'sched-old', name: 'Old One', lastRunAt: new Date(NOW - 90 * 86_400_000).toISOString() }),
          ]}
          nowMs={NOW}
          onOpenAuditLog={onOpenAuditLog}
        />,
      );
    });

    expect(container.querySelector('[data-testid="exact-count-badge"]')?.textContent).toBe('Exact count: 1 + 1 + 1 = 3');
    // Secret scrubbed before rendering
    expect(container.textContent).not.toContain('secret99');
    expect(container.textContent).toContain('token=[REDACTED]');

    const resumeBtn = container.querySelector('[data-testid="breaker-resume-btn"]') as HTMLButtonElement;
    expect(resumeBtn.disabled).toBe(true);
    expect(container.querySelector('[data-testid="resume-disabled-hint"]')?.textContent).toContain('Dry-Run Preview');

    const previewBtn = container.querySelector('[data-testid="breaker-dryrun-preview-btn"]') as HTMLButtonElement;
    act(() => previewBtn.click());
    expect(container.querySelector('[data-testid="dry-run-preview-box"]')?.textContent).toContain('Preview Clear');
    expect(resumeBtn.disabled).toBe(false);

    const auditLink = container.querySelector('[data-testid="open-audit-link"]') as HTMLButtonElement;
    act(() => auditLink.click());
    expect(onOpenAuditLog).toHaveBeenCalledWith(tripped.auditRef, 'breaker');

    await act(async () => {
      resumeBtn.click();
    });
    expect(setScheduleEnabled).toHaveBeenCalledWith('sched-cap', true);
    expect(useRuntimeBreakerStore.getState().pausedScheduleIds['sched-cap']).toBeUndefined();
  });

  test('GlobalPauseAllButton dry-runs safely by default and calls API when live', async () => {
    const active = makeSchedule({ id: 'a1' });
    const pausedResult = vi.fn();
    vi.mocked(setScheduleEnabled).mockResolvedValueOnce(makeSchedule({ id: 'a1', enabled: false }));

    act(() => {
      root.render(<GlobalPauseAllButton schedules={[active]} onPaused={pausedResult} />);
    });

    const btn = container.querySelector('[data-testid="global-pause-all-btn"]') as HTMLButtonElement;
    await act(async () => {
      btn.click();
    });
    expect(setScheduleEnabled).not.toHaveBeenCalled();
    expect(pausedResult).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true, pausedIds: ['a1'], failedIds: [] }));

    act(() => {
      root.render(<GlobalPauseAllButton schedules={[active]} dryRun={false} onPaused={pausedResult} />);
    });
    await act(async () => {
      (container.querySelector('[data-testid="global-pause-all-btn"]') as HTMLButtonElement).click();
    });
    expect(setScheduleEnabled).toHaveBeenCalledWith('a1', false);
    expect(pausedResult).toHaveBeenLastCalledWith(expect.objectContaining({ dryRun: false, pausedIds: ['a1'], failedIds: [] }));
  });

  test('GlobalPauseAllButton falls back on 404/405 but refuses fallback on 403/400', async () => {
    const active = makeSchedule({ id: 'a2' });
    const pausedResult = vi.fn();
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 })) as typeof fetch;
      vi.mocked(setScheduleEnabled).mockResolvedValueOnce(makeSchedule({ id: 'a2', enabled: false }));
      act(() => {
        root.render(<GlobalPauseAllButton schedules={[active]} dryRun={false} onPaused={pausedResult} />);
      });
      await act(async () => {
        (container.querySelector('[data-testid="global-pause-all-btn"]') as HTMLButtonElement).click();
      });
      expect(setScheduleEnabled).toHaveBeenCalledWith('a2', false);

      vi.mocked(setScheduleEnabled).mockReset();
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'dashboard_only' }), { status: 403 })) as typeof fetch;
      await act(async () => {
        (container.querySelector('[data-testid="global-pause-all-btn"]') as HTMLButtonElement).click();
      });
      expect(setScheduleEnabled).not.toHaveBeenCalled();
      expect(pausedResult).toHaveBeenLastCalledWith(expect.objectContaining({ dryRun: false, pausedIds: [], failedIds: ['a2'] }));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('Playbooks tab enforces drift chip, expired archive, max-2 tags, canonical order, and j/k/p/Shift+Enter shortcuts', () => {
    const onLaunch = vi.fn();
    const onTogglePin = vi.fn();
    const pbAlpha = makePlaybook({ id: 'alpha.md', name: 'Alpha Check' });
    const pbZebra = makePlaybook({ id: 'zebra.md', name: 'Zebra Pinned' });
    const pbExpired = makePlaybook({
      id: 'expired.md',
      name: 'agent-notebook follow-up',
      description: 'one-time 24 Nov 2026',
    });

    act(() => {
      root.render(
        <SchedulesLifecycleView
          schedules={[]}
          playbooks={[pbAlpha, pbZebra, pbExpired]}
          pinnedPlaybookIds={new Set(['/repo::zebra.md'])}
          recentPlaybookIds={[]}
          checkoutMissingPlaybooks={{
            defaultBranchRef: 'origin/main',
            checkoutBranch: 'feat-old',
            missing: ['new-pb.md'],
          }}
          nowMs={NOW}
          initialTab="playbooks"
          onLaunchPlaybookInDrawer={onLaunch}
          onTogglePin={onTogglePin}
        />,
      );
    });

    expect(container.querySelector('[data-testid="tab-playbooks"]')?.textContent).toContain('1 archived (expired)');
    expect(container.querySelector('[data-testid="branch-drift-chip"]')?.textContent).toContain('origin/main +1');
    expect(container.querySelectorAll('[data-testid="playbook-tag-zebra.md"]')).toHaveLength(2);

    const cards = Array.from(container.querySelectorAll('[data-playbook-order-index]'));
    expect(cards[0]?.getAttribute('data-testid')).toBe('playbook-card-zebra.md');
    expect(cards[1]?.getAttribute('data-testid')).toBe('playbook-card-alpha.md');

    const toggleArchive = container.querySelector('[data-testid="toggle-archive-btn"]') as HTMLButtonElement;
    act(() => toggleArchive.click());
    expect(container.querySelector('[data-testid="archived-playbooks-list"]')?.textContent).toContain('agent-notebook follow-up');

    const view = container.querySelector('[data-testid="schedules-lifecycle-view"]') as HTMLDivElement;
    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    });
    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', bubbles: true }));
    });
    expect(onTogglePin).toHaveBeenCalledWith(pbAlpha, true);

    act(() => {
      view.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    });
    expect(onLaunch).toHaveBeenCalledWith(pbAlpha);

    // Shortcuts ignored inside editable elements
    const input = document.createElement('input');
    view.appendChild(input);
    onLaunch.mockClear();
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    });
    expect(onLaunch).not.toHaveBeenCalled();
  });

  test('defaults to Paused tab when active is empty, separates counts honestly, gates +$5 cap, and blocks OAuth resume via aria-disabled', async () => {
    const oauthSchedule = makeSchedule({
      id: 'sched-oauth',
      name: 'OAuth Relay Job',
      enabled: false,
      operatorHold: true,
      holdSource: 'daemon',
      latestExecution: {
        executionToken: 'tok-oauth',
        evaluatedAt: new Date(NOW).toISOString(),
        trigger: 'cron',
        outcome: 'dispatch_failed',
        reasonCode: 'auth_expired',
        message: 'Relay rejected credentials: oauth_org_not_allowed',
      },
    });
    const timeoutSchedule = makeSchedule({
      id: 'sched-timeout',
      name: 'Timeout Sweep',
      enabled: false,
      operatorHold: true,
      holdSource: 'daemon',
      stopReason: 'consecutive_failures',
      consecutiveFailures: 3,
      latestExecution: {
        executionToken: 'tok-timeout',
        evaluatedAt: new Date(NOW).toISOString(),
        trigger: 'cron',
        outcome: 'cancelled',
        terminalReason: {
          reasonCode: 'timeout',
          source: 'watchdog',
          at: new Date(NOW).toISOString(),
        },
      },
    });
    const userPausedSchedule = makeSchedule({
      id: 'sched-user',
      name: 'Manual Pause',
      enabled: false,
      operatorHold: true,
      holdSource: 'operator',
    });

    act(() => {
      root.render(
        <SchedulesLifecycleView
          schedules={[oauthSchedule, timeoutSchedule, userPausedSchedule]}
          nowMs={NOW}
        />,
      );
    });

    // Defaults to Paused tab when paused > 0 and active === 0.
    expect(container.querySelector('[data-testid="tab-paused"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="paused-breakdown-badge"]')?.textContent).toBe(
      '1 user-paused + 1 timeout-paused + 1 auth outage',
    );
    expect(container.querySelector('[data-testid="paused-tab-summary"]')?.textContent).toBe(
      '1 timeout-paused of 3 paused',
    );
    expect(container.textContent).not.toContain('1 user-paused + 1 timeout-paused + 1 auth outage)');

    // Clear separation via non-color badge categories.
    expect(container.querySelector('[data-testid="schedule-card-sched-oauth"]')?.getAttribute('data-pause-category')).toBe('auth_outage');
    expect(container.querySelector('[data-testid="schedule-card-sched-timeout"]')?.getAttribute('data-pause-category')).toBe('timeout_paused');
    expect(container.querySelector('[data-testid="schedule-card-sched-user"]')?.getAttribute('data-pause-category')).toBe('user_paused');

    // Never show +$5 cap on non-budget-cap or OAuth pauses.
    expect(container.querySelector('[data-testid="breaker-resume-btn"]')?.textContent).toBe('Resume');
    expect(container.textContent).not.toContain('+$5 cap');

    // OAuth Resume uses aria-disabled="true" + inline reason and never calls setScheduleEnabled.
    const oauthResumeBtn = container.querySelector('[data-testid="schedule-resume-sched-oauth"]') as HTMLButtonElement;
    expect(oauthResumeBtn.getAttribute('aria-disabled')).toBe('true');
    expect(oauthResumeBtn.disabled).toBe(false);
    expect(container.querySelector('[data-testid="schedule-oauth-reason-sched-oauth"]')?.textContent).toContain(
      'oauth_org_not_allowed',
    );
    await act(async () => {
      oauthResumeBtn.click();
    });
    expect(setScheduleEnabled).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="automation-status-notice"]')?.textContent).toContain(
      'oauth_org_not_allowed',
    );
  });

  test('does not display +$5 cap on non-budget error_loop breaker trips', () => {
    useRuntimeBreakerStore.getState().setDryRun(false);
    useRuntimeBreakerStore.getState().recordIncident({
      id: 'sched-loop',
      name: 'Looping Sweep',
      spendUsd: 1,
      hardCapUsd: 20,
      identicalErrorCount: 3,
      cpuPercent: 20,
      nowMs: NOW,
    });

    act(() => {
      root.render(
        <SchedulesLifecycleView
          schedules={[makeSchedule({ id: 'sched-loop', name: 'Looping Sweep', enabled: false })]}
          nowMs={NOW}
        />,
      );
    });

    expect(container.querySelector('[data-testid="breaker-resume-btn"]')?.textContent).toBe('Resume');
    expect(container.textContent).not.toContain('+$5 cap');
  });

  test('hides paused-tab-summary when it would duplicate paused-breakdown-badge for user-paused schedules', () => {
    const userPausedA = makeSchedule({
      id: 'sched-user-a',
      name: 'Manual Pause A',
      enabled: false,
      operatorHold: true,
      holdSource: 'operator',
    });
    const userPausedB = makeSchedule({
      id: 'sched-user-b',
      name: 'Manual Pause B',
      enabled: false,
      operatorHold: true,
      holdSource: 'operator',
    });

    act(() => {
      root.render(
        <SchedulesLifecycleView
          schedules={[userPausedA, userPausedB]}
          nowMs={NOW}
        />,
      );
    });

    expect(container.querySelector('[data-testid="paused-breakdown-badge"]')?.textContent).toBe('2 user-paused');
    expect(container.querySelector('[data-testid="paused-tab-summary"]')).toBeNull();
    expect(container.textContent).not.toContain('2 user-paused (2 user-paused)');
  });

  test('bounds rendered schedule cards to 25 initially and reveals next batch on click', () => {
    const many = Array.from({ length: 60 }, (_, idx) => makeSchedule({
      id: `sched-${idx}`,
      name: `Job ${idx}`,
    }));

    act(() => {
      root.render(<SchedulesLifecycleView schedules={many} nowMs={NOW} />);
    });

    expect(container.querySelectorAll('[data-schedule-id]')).toHaveLength(25);
    expect(container.querySelector('[data-testid="schedules-visible-summary"]')?.textContent).toBe('Showing 25 of 60');
    const showMore = container.querySelector('[data-testid="schedules-show-more-btn"]') as HTMLButtonElement;
    expect(showMore.textContent).toBe('Show next 25');

    act(() => showMore.click());
    expect(container.querySelectorAll('[data-schedule-id]')).toHaveLength(50);
    expect(container.querySelector('[data-testid="schedules-visible-summary"]')?.textContent).toBe('Showing 50 of 60');
    expect(container.querySelector('[data-testid="schedules-show-more-btn"]')?.textContent).toBe('Show next 10');
  });

  test('parses ?status, strictly scopes ?project with Show all clear, highlights ?schedule beyond page 1, and triggers ?action=new', () => {
    const onCreateSchedule = vi.fn();
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    window.history.replaceState(null, '', '/schedules?status=active&project=alpha&schedule=alpha-30&action=new');

    const alphaSchedules = Array.from({ length: 35 }, (_, idx) => makeSchedule({
      id: `alpha-${idx}`,
      name: `Alpha ${idx}`,
      cwd: '/repos/alpha',
    }));
    const betaSchedule = makeSchedule({
      id: 'beta-0',
      name: 'Beta 0',
      cwd: '/repos/beta',
    });

    act(() => {
      root.render(
        <SchedulesLifecycleView
          schedules={[betaSchedule, ...alphaSchedules]}
          nowMs={NOW}
          onCreateSchedule={onCreateSchedule}
        />,
      );
    });

    expect(onCreateSchedule).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="exact-count-badge"]')?.textContent).toBe('Exact count: 35 + 0 + 0 = 35');
    expect(container.querySelector('[data-testid="schedules-project-scope-chip"]')?.textContent).toContain('Scoped to alpha');
    expect(container.querySelector('[data-schedule-id="beta-0"]')).toBeNull();
    const highlighted = container.querySelector('[data-schedule-id="alpha-30"]');
    expect(highlighted?.getAttribute('data-highlighted')).toBe('true');
    expect(scrollSpy).toHaveBeenCalled();

    const clearBtn = container.querySelector('[data-testid="schedules-project-scope-clear"]') as HTMLButtonElement;
    act(() => clearBtn.click());
    expect(window.location.search).not.toContain('project=');
    expect(container.querySelector('[data-testid="exact-count-badge"]')?.textContent).toBe('Exact count: 36 + 0 + 0 = 36');
    expect(container.querySelector('[data-schedule-id="beta-0"]')).not.toBeNull();
  });

  test('renders fail×N chip, formats overdue active next-run cleanly, and confirms before resuming timeout-paused schedules', async () => {
    const overdue = makeSchedule({
      id: 'sched-overdue',
      name: 'Overdue Job',
      nextRunAt: new Date(NOW - 5 * 60_000).toISOString(),
    });
    const timeoutPaused = makeSchedule({
      id: 'sched-timeout',
      name: 'Timeout Sweep',
      enabled: false,
      operatorHold: true,
      holdSource: 'daemon',
      stopReason: 'consecutive_failures',
      consecutiveFailures: 4,
      latestExecution: {
        executionToken: 'tok-t',
        evaluatedAt: new Date(NOW - 60_000).toISOString(),
        trigger: 'cron',
        outcome: 'cancelled',
        terminalReason: {
          reasonCode: 'timeout',
          source: 'watchdog',
          at: new Date(NOW - 60_000).toISOString(),
        },
      },
    });
    vi.mocked(setScheduleEnabled).mockResolvedValueOnce({ ...timeoutPaused, enabled: true, operatorHold: false });

    act(() => {
      root.render(<SchedulesLifecycleView schedules={[overdue, timeoutPaused]} nowMs={NOW} />);
    });

    expect(container.querySelector('[data-schedule-id="sched-overdue"]')?.textContent).toContain('ACTIVE · overdue (5m)');

    act(() => {
      (container.querySelector('[data-testid="tab-paused"]') as HTMLButtonElement).click();
    });

    expect(container.querySelector('[data-testid="schedule-fail-count-sched-timeout"]')?.textContent).toBe('fail×4');
    act(() => {
      (container.querySelector('[data-testid="schedule-resume-sched-timeout"]') as HTMLButtonElement).click();
    });
    expect(setScheduleEnabled).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="schedule-resume-confirm-sched-timeout"]')?.textContent).toContain('fail×4');

    act(() => {
      (container.querySelector('[data-testid="schedule-resume-confirm-cancel-sched-timeout"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="schedule-resume-confirm-sched-timeout"]')).toBeNull();
    expect(setScheduleEnabled).not.toHaveBeenCalled();

    act(() => {
      (container.querySelector('[data-testid="schedule-resume-sched-timeout"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (container.querySelector('[data-testid="schedule-resume-confirm-accept-sched-timeout"]') as HTMLButtonElement).click();
    });
    expect(setScheduleEnabled).toHaveBeenCalledWith('sched-timeout', true);
  });

  test('does not bump visibleCount or highlight ?schedule= after manual tab switch to a different bucket', () => {
    window.history.replaceState(null, '', '/schedules?schedule=active-30');
    act(() => {
      root.render(<SchedulesLifecycleView schedules={[]} nowMs={NOW} />);
    });

    act(() => {
      (container.querySelector('[data-testid="tab-paused"]') as HTMLButtonElement).click();
    });

    const activeSchedules = Array.from({ length: 35 }, (_, idx) => makeSchedule({
      id: `active-${idx}`,
      name: `Active ${idx}`,
      enabled: true,
    }));
    const pausedSchedules = Array.from({ length: 30 }, (_, idx) => makeSchedule({
      id: `paused-${idx}`,
      name: `Paused ${idx}`,
      enabled: false,
    }));

    act(() => {
      root.render(<SchedulesLifecycleView schedules={[...activeSchedules, ...pausedSchedules]} nowMs={NOW} />);
    });

    expect(container.querySelector('[data-testid="tab-paused"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="schedules-visible-summary"]')?.textContent).toBe('Showing 25 of 30');
    expect(container.querySelector('[data-highlighted="true"]')).toBeNull();
    expect(container.querySelector('[data-schedule-id="active-30"]')).toBeNull();
  });

  test('matches exact and subdirectory cwds in pathMatchesProject fallback without prefix false positives', () => {
    const schedules = [
      makeSchedule({ id: 'alpha-exact', name: 'Alpha exact', cwd: '/repos/alpha' }),
      makeSchedule({ id: 'alpha-sub', name: 'Alpha sub', cwd: '/home/u/alpha/sub' }),
      makeSchedule({ id: 'alpha-prefix', name: 'Alphabet', cwd: '/home/u/alphabet' }),
      makeSchedule({ id: 'alpha-prefix-sub', name: 'Alphabet sub', cwd: '/home/u/alphabet/sub' }),
      makeSchedule({ id: 'slug-exact', name: 'Slug exact', cwd: '/home/u/org/repo' }),
      makeSchedule({ id: 'slug-sub', name: 'Slug sub', cwd: '/home/u/org/repo/sub' }),
      makeSchedule({ id: 'slug-prefix', name: 'Slug prefix', cwd: '/home/u/org/repo-2/sub' }),
      makeSchedule({ id: 'slug-gap', name: 'Slug gap', cwd: '/home/u/org/other/repo' }),
      makeSchedule({ id: 'abs-other', name: 'Abs other', cwd: '/other/repos/alpha' }),
    ];

    window.history.replaceState(null, '', '/schedules?project=alpha');
    act(() => {
      root.render(<SchedulesLifecycleView schedules={schedules} nowMs={NOW} />);
    });
    expect(container.querySelector('[data-schedule-id="alpha-exact"]')).not.toBeNull();
    expect(container.querySelector('[data-schedule-id="alpha-sub"]')).not.toBeNull();
    expect(container.querySelector('[data-schedule-id="alpha-prefix"]')).toBeNull();
    expect(container.querySelector('[data-schedule-id="alpha-prefix-sub"]')).toBeNull();
    expect(container.querySelector('[data-schedule-id="abs-other"]')).not.toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    window.history.replaceState(null, '', '/schedules?project=org%2Frepo');
    act(() => {
      root.render(<SchedulesLifecycleView schedules={schedules} nowMs={NOW} />);
    });
    expect(container.querySelector('[data-schedule-id="slug-exact"]')).not.toBeNull();
    expect(container.querySelector('[data-schedule-id="slug-sub"]')).not.toBeNull();
    expect(container.querySelector('[data-schedule-id="slug-prefix"]')).toBeNull();
    expect(container.querySelector('[data-schedule-id="slug-gap"]')).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    window.history.replaceState(null, '', '/schedules?project=%2Frepos%2Falpha');
    act(() => {
      root.render(<SchedulesLifecycleView schedules={schedules} nowMs={NOW} />);
    });
    expect(container.querySelector('[data-schedule-id="alpha-exact"]')).not.toBeNull();
    expect(container.querySelector('[data-schedule-id="abs-other"]')).toBeNull();
  });
});
