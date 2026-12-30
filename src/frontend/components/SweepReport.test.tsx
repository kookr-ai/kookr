// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SweepReport as SweepReportData, SweepReportRow } from '../../shared/protocol.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import { SweepReport } from './SweepReport.js';

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  const nextData = Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  );
  useKookrStore.setState(nextData);
}

function flush() {
  return act(async () => {
    await Promise.resolve();
  });
}

function sendEscape(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(event);
  return event;
}

function sendTab(shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Tab',
    shiftKey,
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(event);
  return event;
}

function makeRow(overrides: Partial<SweepReportRow> & Pick<SweepReportRow, 'bucket'>): SweepReportRow {
  return {
    projectId: 'github.com/acme/default-project',
    worktreePath: '/repos/acme/default-wt',
    branch: 'feat/default',
    classification: 'merged',
    reasonCode: 'merged_clean',
    footprintBytes: null,
    lastTouchedMs: null,
    reason: 'Default reason.',
    ...overrides,
  };
}

function makeReport(overrides: Partial<SweepReportData> = {}): SweepReportData {
  const rows: SweepReportRow[] = overrides.rows ?? [
    makeRow({
      bucket: 'removed',
      projectId: 'github.com/acme/proj-removed',
      worktreePath: '/repos/acme/wt-removed',
      branch: 'feat/removed',
      footprintBytes: 2048,
      lastTouchedMs: Date.now() - 1000 * 60 * 60 * 24 * 3,
      reason: 'Merged and removed.',
      disposition: 'completed',
    }),
    makeRow({
      bucket: 'removal_failed',
      projectId: 'github.com/acme/proj-removal-failed',
      worktreePath: '/repos/acme/wt-removal-failed',
      branch: 'feat/removal-failed',
      footprintBytes: 4096,
      lastTouchedMs: Date.now() - 1000 * 60 * 60 * 24 * 5,
      reason: 'Merged but git worktree remove failed.',
      disposition: 'prune_failed',
    }),
    makeRow({
      bucket: 'probably_safe',
      projectId: 'github.com/acme/proj-safe',
      worktreePath: '/repos/acme/wt-safe',
      branch: 'feat/safe',
      classification: 'unique_commits',
      reasonCode: 'stale_unique',
      footprintBytes: null,
      lastTouchedMs: null,
      reason: 'Stale unique commits, no sensitive files.',
    }),
    makeRow({
      bucket: 'needs_call',
      projectId: 'github.com/acme/proj-needs-call',
      worktreePath: '/repos/acme/wt-needs-call',
      branch: 'feat/needs-call',
      classification: 'dirty',
      reasonCode: 'dirty_uncommitted',
      footprintBytes: 5_000_000,
      lastTouchedMs: Date.now() - 1000 * 60 * 30,
      reason: 'Has uncommitted changes.',
    }),
    makeRow({
      bucket: 'blocked',
      projectId: 'github.com/acme/proj-blocked',
      worktreePath: '/repos/acme/wt-blocked',
      branch: 'feat/blocked',
      classification: 'busy',
      reasonCode: 'busy_lease',
      footprintBytes: 1000,
      lastTouchedMs: Date.now(),
      reason: 'Currently leased by another agent.',
    }),
  ];

  return {
    runId: 'run-1',
    generatedAt: new Date().toISOString(),
    thresholdDays: 14,
    rows,
    buckets: {
      removed: { count: 1, footprintBytesUpperBound: 2048, unknownFootprintCount: 0 },
      removal_failed: { count: 1, footprintBytesUpperBound: 4096, unknownFootprintCount: 0 },
      probably_safe: { count: 1, footprintBytesUpperBound: 0, unknownFootprintCount: 1 },
      needs_call: { count: 1, footprintBytesUpperBound: 5_000_000, unknownFootprintCount: 0 },
      blocked: { count: 1, footprintBytesUpperBound: 1000, unknownFootprintCount: 0 },
    },
    notAnalyzed: [],
    ...overrides,
  };
}

describe('SweepReport', () => {
  let container: HTMLDivElement;
  let root: Root;
  let send: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    syncGlobalStore();
    send = vi.fn(() => true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    syncGlobalStore();
    container.remove();
  });

  function render() {
    act(() => {
      root.render(<SweepReport send={send} />);
    });
  }

  test('renders bucket section headers with correct counts, collapses Blocked, and tags removal_failed rows', () => {
    useKookrStore.setState({ sweepReport: makeReport(), sweepReportOpen: true });

    render();

    expect(container.textContent).toContain('Removed (2)');
    expect(container.textContent).toContain('Probably safe to remove (1)');
    expect(container.textContent).toContain('Needs your call (1)');
    expect(container.textContent).toContain('1 blocked (busy / protected / checked out elsewhere / unknown)');

    // Blocked rows are collapsed to a count only — no row detail in the DOM.
    expect(container.textContent).not.toContain('/repos/acme/wt-blocked');
    expect(container.textContent).not.toContain('feat/blocked');

    // removal_failed row is visually distinguished from a plain removed row.
    expect(container.textContent).toContain('removal failed — still on disk');
  });

  test('shows "size unknown" for a null footprint and a formatted size for a known footprint', () => {
    useKookrStore.setState({ sweepReport: makeReport(), sweepReportOpen: true });

    render();

    expect(container.textContent).toContain('size unknown');
    // 5,000,000 bytes ≈ 4.8 MB.
    expect(container.textContent).toMatch(/MB/);
  });

  test('renders a loud not-analyzed banner with the project and count', () => {
    useKookrStore.setState({
      sweepReport: makeReport({
        notAnalyzed: [{ projectId: 'github.com/acme/timed-out-project', code: 'timeout', notAnalyzedCount: 3 }],
      }),
      sweepReportOpen: true,
    });

    render();

    const banner = container.querySelector('[data-testid="sweep-report-not-analyzed"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('not analyzed');
    expect(banner?.textContent).toContain('3 worktree(s)');
    expect(banner?.textContent).toContain('timeout');
  });

  test('clicking "Run diagnostic" on a needs-your-call row requests a fresh cleanup detail', () => {
    useKookrStore.setState({ sweepReport: makeReport(), sweepReportOpen: true });

    render();

    const button = Array.from(container.querySelectorAll('[data-testid="sweep-report-run-diagnostic"]'))
      .find((el) => el.textContent === 'Run diagnostic');
    expect(button).toBeDefined();

    act(() => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(send).toHaveBeenCalledWith({
      type: 'workspace:getCleanupDetail',
      projectId: 'github.com/acme/proj-needs-call',
      worktreePath: '/repos/acme/wt-needs-call',
    });
    // The request left, so the row waits for its detail.
    const pending = container.querySelector<HTMLButtonElement>('[data-testid="sweep-report-run-diagnostic"]');
    expect(pending?.textContent).toBe('Running…');
    expect(pending?.disabled).toBe(true);
  });

  test('"Run diagnostic" that could not be sent (socket closed) leaves the row clickable, not on "Running…"', () => {
    send = vi.fn(() => false);
    useKookrStore.setState({ sweepReport: makeReport(), sweepReportOpen: true });

    render();

    const find = () => container.querySelector<HTMLButtonElement>('[data-testid="sweep-report-run-diagnostic"]');
    act(() => {
      find()?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(send).toHaveBeenCalledTimes(1);
    expect(find()?.textContent).toBe('Run diagnostic');
    expect(find()?.disabled).toBe(false);
  });

  test('offers to reopen the last sweep report from the reconnect snapshot when closed and no live report', () => {
    useKookrStore.setState({ sweepReport: null, sweepReportOpen: false, lastSweepRunId: 'run-42' });

    render();

    const button = container.querySelector('[data-testid="sweep-report-view-last"]');
    expect(button).not.toBeNull();
    expect(button?.textContent).toContain('View last sweep report');

    act(() => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(send).toHaveBeenCalledWith({ type: 'workspace:requestSweepReport', runId: 'run-42' });
  });

  test('renders nothing when closed with no report and no last run id', () => {
    useKookrStore.setState({ sweepReport: null, sweepReportOpen: false, lastSweepRunId: null });

    render();

    expect(container.textContent).toBe('');
  });

  test('re-opens an in-memory report (no server round-trip) after it was closed', () => {
    useKookrStore.setState({ sweepReport: makeReport(), sweepReportOpen: false, lastSweepRunId: 'run-1' });

    render();

    // The live report is still in memory → instant re-open affordance, not the
    // ledger-reconstruction request.
    expect(container.querySelector('[data-testid="sweep-report-view-last"]')).toBeNull();
    const button = container.querySelector('[data-testid="sweep-report-view"]');
    expect(button).not.toBeNull();

    act(() => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(send).not.toHaveBeenCalled();
    expect(useKookrStore.getState().sweepReportOpen).toBe(true);
    expect(container.querySelector('[data-testid="sweep-report-panel"]')).not.toBeNull();
  });

  test('bulk-remove: pre-selects clean probably-safe rows but not sensitive ones, and sends only selected rows keeping branches', () => {
    const rows: SweepReportRow[] = [
      makeRow({
        bucket: 'probably_safe',
        projectId: 'github.com/acme/proj-safe',
        worktreePath: '/repos/acme/wt-clean',
        branch: 'feat/clean',
        classification: 'unique_commits',
        reason: 'Stale, clean.',
        fingerprint: 'fp-clean',
      }),
      makeRow({
        bucket: 'probably_safe',
        projectId: 'github.com/acme/proj-safe',
        worktreePath: '/repos/acme/wt-sensitive',
        branch: 'feat/sensitive',
        classification: 'unique_commits',
        reason: 'Stale, holds .env.',
        fingerprint: 'fp-sensitive',
        hasSensitiveIgnored: true,
        ignoredSample: ['.env'],
      }),
    ];
    useKookrStore.setState({
      sweepReport: makeReport({
        rows,
        buckets: {
          removed: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
          removal_failed: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
          probably_safe: { count: 2, footprintBytesUpperBound: 0, unknownFootprintCount: 2 },
          needs_call: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
          blocked: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
        },
      }),
      sweepReportOpen: true,
    });

    render();

    const checkboxes = container.querySelectorAll<HTMLInputElement>('[data-testid="sweep-report-row-select"]');
    expect(checkboxes).toHaveLength(2);
    // Clean row pre-selected; sensitive row NOT pre-selected.
    expect(checkboxes[0]!.checked).toBe(true);
    expect(checkboxes[1]!.checked).toBe(false);

    // Only 1 pre-selected → button reflects the count.
    const bulkButton = container.querySelector('[data-testid="sweep-report-bulk-remove"]');
    expect(bulkButton?.textContent).toContain('Remove 1 path(s)');

    // Open confirm (portalled via ModalPortal under document.body), then confirm.
    act(() => bulkButton?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const confirmDialog = document.body.querySelector('[data-testid="sweep-report-bulk-confirm"]');
    expect(confirmDialog).not.toBeNull();
    expect(confirmDialog?.closest('[data-kookr-modal-portal="dialog"]')?.parentElement).toBe(document.body);

    const go = document.body.querySelector('[data-testid="sweep-report-bulk-confirm-go"]');
    act(() => go?.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    expect(send).toHaveBeenCalledWith({
      type: 'workspace:bulkRemoveProbablySafe',
      rows: [{
        projectId: 'github.com/acme/proj-safe',
        worktreePath: '/repos/acme/wt-clean',
        branch: 'feat/clean',
        fingerprint: 'fp-clean',
      }],
    });
    expect(useKookrStore.getState().bulkRemoveRunning).toBe(true);
  });

  test('bulk-remove: a request that could not be sent does not leave the run marked as running (#4359)', () => {
    send.mockReturnValue(false);
    useKookrStore.setState({
      sweepReport: makeReport({
        rows: [makeRow({
          bucket: 'probably_safe',
          projectId: 'github.com/acme/proj-safe',
          worktreePath: '/repos/acme/wt-clean',
          branch: 'feat/clean',
          classification: 'unique_commits',
          reason: 'Stale, clean.',
          fingerprint: 'fp-clean',
        })],
        buckets: {
          removed: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
          removal_failed: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
          probably_safe: { count: 1, footprintBytesUpperBound: 0, unknownFootprintCount: 1 },
          needs_call: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
          blocked: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
        },
      }),
      sweepReportOpen: true,
    });

    render();

    const bulkButton = container.querySelector<HTMLButtonElement>('[data-testid="sweep-report-bulk-remove"]');
    act(() => bulkButton?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    const go = document.body.querySelector('[data-testid="sweep-report-bulk-confirm-go"]');
    act(() => go?.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    expect(send).toHaveBeenCalledTimes(1);
    expect(useKookrStore.getState().bulkRemoveRunning).toBe(false);
    // The button is usable again for a retry.
    expect(container.querySelector<HTMLButtonElement>('[data-testid="sweep-report-bulk-remove"]')?.disabled).toBe(false);
  });

  test('bulk-remove confirm names the gitignored risk strongly when a sensitive row is selected', () => {
    const rows: SweepReportRow[] = [
      makeRow({
        bucket: 'probably_safe',
        worktreePath: '/repos/acme/wt-sensitive',
        branch: 'feat/sensitive',
        classification: 'unique_commits',
        reason: 'Stale, holds .env.',
        fingerprint: 'fp-sensitive',
        hasSensitiveIgnored: true,
        ignoredSample: ['.env'],
      }),
    ];
    useKookrStore.setState({
      sweepReport: makeReport({
        rows,
        buckets: {
          removed: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
          removal_failed: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
          probably_safe: { count: 1, footprintBytesUpperBound: 0, unknownFootprintCount: 1 },
          needs_call: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
          blocked: { count: 0, footprintBytesUpperBound: 0, unknownFootprintCount: 0 },
        },
      }),
      sweepReportOpen: true,
    });

    render();

    // Manually select the sensitive row (not pre-selected).
    const checkbox = container.querySelector<HTMLInputElement>('[data-testid="sweep-report-row-select"]');
    act(() => checkbox?.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    const bulkButton = container.querySelector('[data-testid="sweep-report-bulk-remove"]');
    act(() => bulkButton?.dispatchEvent(new MouseEvent('click', { bubbles: true })));

    const warning = document.body.querySelector('[data-testid="sweep-report-bulk-sensitive-warning"]');
    expect(warning).not.toBeNull();
    expect(warning?.textContent).toContain('gitignored');
    const dialog = document.body.querySelector('[data-testid="sweep-report-bulk-confirm"]');
    expect(dialog?.textContent).toContain('keep its branch and commits');
  });

  test('closing the panel via the close button hides it', () => {
    useKookrStore.setState({ sweepReport: makeReport(), sweepReportOpen: true });

    render();

    expect(container.querySelector('[data-testid="sweep-report-panel"]')).not.toBeNull();

    const closeButton = container.querySelector('[data-testid="sweep-report-close"]');
    expect(closeButton).not.toBeNull();

    act(() => {
      closeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(useKookrStore.getState().sweepReportOpen).toBe(false);
    expect(container.querySelector('[data-testid="sweep-report-panel"]')).toBeNull();
  });

  test('bulk-remove confirm: Escape closes without deleting paths', async () => {
    useKookrStore.setState({ sweepReport: makeReport(), sweepReportOpen: true });

    render();

    const bulkButton = container.querySelector<HTMLButtonElement>('[data-testid="sweep-report-bulk-remove"]');
    expect(bulkButton).not.toBeNull();
    bulkButton!.focus();
    await act(async () => {
      bulkButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(document.body.querySelector('[data-testid="sweep-report-bulk-confirm"]')).not.toBeNull();
    expect(document.activeElement).toBe(
      document.body.querySelector('[data-testid="sweep-report-bulk-cancel"]'),
    );

    await act(async () => {
      sendEscape();
    });
    await flush();

    expect(document.body.querySelector('[data-testid="sweep-report-bulk-confirm"]')).toBeNull();
    expect(send).not.toHaveBeenCalled();
    expect(useKookrStore.getState().bulkRemoveRunning).toBe(false);
  });

  test('bulk-remove confirm: focuses Cancel and traps Tab between Cancel and Remove', async () => {
    useKookrStore.setState({ sweepReport: makeReport(), sweepReportOpen: true });

    render();

    const bulkButton = container.querySelector<HTMLButtonElement>('[data-testid="sweep-report-bulk-remove"]');
    expect(bulkButton).not.toBeNull();
    bulkButton!.focus();
    await act(async () => {
      bulkButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    const cancel = document.body.querySelector<HTMLButtonElement>('[data-testid="sweep-report-bulk-cancel"]');
    const confirm = document.body.querySelector<HTMLButtonElement>('[data-testid="sweep-report-bulk-confirm-go"]');
    expect(cancel).not.toBeNull();
    expect(confirm).not.toBeNull();
    expect(document.activeElement).toBe(cancel);

    confirm!.focus();
    const forwardWrap = sendTab();
    expect(document.activeElement).toBe(cancel);
    expect(forwardWrap.defaultPrevented).toBe(true);

    cancel!.focus();
    const backwardWrap = sendTab(true);
    expect(document.activeElement).toBe(confirm);
    expect(backwardWrap.defaultPrevented).toBe(true);
  });

  test('bulk-remove confirm: Cancel click restores focus to the bulk-remove trigger', async () => {
    useKookrStore.setState({ sweepReport: makeReport(), sweepReportOpen: true });

    render();

    const bulkButton = container.querySelector<HTMLButtonElement>('[data-testid="sweep-report-bulk-remove"]');
    expect(bulkButton).not.toBeNull();
    bulkButton!.focus();
    await act(async () => {
      bulkButton!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    await act(async () => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="sweep-report-bulk-cancel"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await flush();

    expect(document.body.querySelector('[data-testid="sweep-report-bulk-confirm"]')).toBeNull();
    expect(document.activeElement).toBe(bulkButton);
    expect(send).not.toHaveBeenCalled();
  });
});
