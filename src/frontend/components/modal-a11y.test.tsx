// @vitest-environment happy-dom

// Issue #4361: these modals must be announced as modal dialogs, take focus,
// trap Tab, and close on Escape like every other dialog in the dashboard.

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { CleanupCandidateAssessment, ScheduleResponse } from '../../shared/protocol.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import { getWisdomReviewSnapshot, openWisdomReviewPanel, resetWisdomReviewStore } from '../store/wisdom-review.js';
import { AchievementsPanel } from './AchievementsPanel.js';
import { CleanupCandidateTable } from './CleanupCandidateTable.js';
import { OssProductivityView } from './OssProductivityView.js';
import { ProjectSidebarManager } from './ProjectSidebarManager.js';
import { SchedulesDialog } from './SchedulesDialog.js';
import { WisdomReviewPanel } from './WisdomReviewPanel.js';

let container: HTMLDivElement;
let root: Root;

function resetGlobalStore() {
  const fresh = createKookrStore().getState();
  useKookrStore.setState(
    Object.fromEntries(Object.entries(fresh).filter(([, value]) => typeof value !== 'function')),
  );
}

async function render(element: React.ReactElement) {
  root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
}

function pressEscape() {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
}

/** The single open modal dialog, checked for an accessible name and focus. */
function expectAccessibleModal(expectedName: RegExp): HTMLElement {
  const dialogs = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
  expect(dialogs).toHaveLength(1);
  const dialog = dialogs[0];
  const labelId = dialog.getAttribute('aria-labelledby');
  expect(labelId).toBeTruthy();
  expect(document.getElementById(labelId!)?.textContent).toMatch(expectedName);
  expect(dialog.contains(document.activeElement)).toBe(true);
  return dialog;
}

function clickButton(label: RegExp) {
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
    .find((b) => label.test(b.getAttribute('aria-label') ?? b.textContent ?? ''));
  expect(button, `button ${label}`).toBeTruthy();
  act(() => button!.click());
}

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  document.body.innerHTML = '';
  container = document.createElement('div');
  document.body.appendChild(container);
  resetGlobalStore();
  vi.stubGlobal('fetch', vi.fn(async () => ({
    ok: true,
    json: async () => ({ revision: 1, schedules: [], status: { timezone: 'UTC', catchUpMode: 'auto', catchUpEnabled: true, schedulerHealthy: true } }),
  })));
});

afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('modal dialogs (#4361)', () => {
  test.each([
    ['SchedulesDialog', /Schedules/, (onClose: () => void) => <SchedulesDialog onClose={onClose} />],
    ['AchievementsPanel', /Achievements/, (onClose: () => void) => <AchievementsPanel onClose={onClose} send={() => {}} />],
    ['ProjectSidebarManager', /Customize Sidebar/, (onClose: () => void) => <ProjectSidebarManager onClose={onClose} />],
    ['OssProductivityView', /OSS Contribution Productivity/, (onClose: () => void) => {
      useKookrStore.setState({ fetchOssAttempts: vi.fn().mockResolvedValue(undefined) });
      return <OssProductivityView onClose={onClose} />;
    }],
  ])('%s is a labelled modal that takes focus and closes on Escape', async (_name, title, make) => {
    const onClose = vi.fn();
    await render(make(onClose));

    expectAccessibleModal(title);
    pressEscape();
    expect(onClose).toHaveBeenCalledOnce();
  });

  test("Tab reaches the delete confirm's buttons over SchedulesDialog (portalled confirm, nested traps)", async () => {
    const schedule = {
      id: 'sched-1',
      name: 'Nightly triage',
      enabled: true,
      cron: '0 9 * * *',
      playbook: { path: 'triage.md', parameters: {} },
      cwd: '/repo',
      executionLedger: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      nextRunAt: '2026-01-02T09:00:00.000Z',
      cronDescription: 'At 09:00 every day',
    } as ScheduleResponse;
    useKookrStore.setState({
      schedules: [schedule],
      scheduleRevision: 1,
      scheduleStatus: { timezone: 'UTC', catchUpMode: 'auto', catchUpEnabled: true, schedulerHealthy: true },
      serverCwd: '/repo',
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({ revision: 1, schedules: [schedule], status: { timezone: 'UTC', catchUpMode: 'auto', catchUpEnabled: true, schedulerHealthy: true } }),
    })));
    await render(<SchedulesDialog onClose={() => {}} />);

    const deleteRow = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.trim() === 'Delete');
    expect(deleteRow).toBeTruthy();
    act(() => deleteRow!.click());
    const confirm = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]'))
      .find((d) => /Delete Schedule/.test(d.textContent ?? ''))!;
    expect(confirm).toBeTruthy();
    const buttons = Array.from(confirm.querySelectorAll<HTMLButtonElement>('button'));
    const cancel = buttons.find((b) => b.textContent?.trim() === 'Cancel')!;
    const del = buttons.find((b) => b.textContent?.trim() === 'Delete')!;
    expect(document.activeElement).toBe(cancel);

    const tab = (shiftKey: boolean) => act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }));
    });
    // Tab from the last control wraps to the first, and back: focus stays in
    // the confirm, and its own trap (not the host's) decides where it goes.
    del.focus();
    tab(false);
    expect(document.activeElement).toBe(cancel);
    tab(true);
    expect(document.activeElement).toBe(del);
  });

  test('WisdomReviewPanel is a labelled modal that takes focus and closes on Escape', async () => {
    resetWisdomReviewStore();
    openWisdomReviewPanel();
    await render(<WisdomReviewPanel send={() => true} />);

    expectAccessibleModal(/Wisdom review/);
    pressEscape();
    expect(getWisdomReviewSnapshot().panelOpen).toBe(false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  test('WisdomReviewPanel does not take Escape while it is closed', async () => {
    resetWisdomReviewStore();
    const hostClose = vi.fn();
    function Host() {
      useEscapeToClose(hostClose);
      return <WisdomReviewPanel send={() => true} />;
    }
    await render(<Host />);

    pressEscape();
    expect(hostClose).toHaveBeenCalledOnce();
  });

  describe('CleanupCandidateTable', () => {
    const candidate: CleanupCandidateAssessment = {
      projectId: 'p',
      worktreePath: '/repo/.worktrees/feat',
      branch: 'feat/x',
      classification: 'merged',
      reasonCode: 'merged',
      source: 'test',
      observedAt: '2026-01-01T00:00:00.000Z',
      recoveryGuidance: '',
      capabilities: {
        canSafeRemove: true,
        canRemovePathKeepBranch: false,
        canReviewedDiscard: false,
        requiresDirtyRecovery: false,
        defaultActionLabel: 'Remove worktree',
        riskSummary: 'Merged into main',
      },
    };

    // The table lives inside the workspace panel, which closes on Escape too:
    // Escape must close only the confirm, not the panel behind it.
    function renderInWorkspacePanel(panelClose: () => void, onClearDetail = vi.fn()) {
      function WorkspacePanel() {
        const panelRef = React.useRef<HTMLDivElement>(null);
        useEscapeToClose(panelClose);
        useDialogFocus({ dialogRef: panelRef });
        return (
          <div ref={panelRef}>
            <CleanupCandidateTable
              candidates={[candidate]}
              recentAttempts={[]}
              activeLeases={[]}
              projectId="p"
              cleanupDetail={null}
              cleanupDetailLoading={false}
              cleanupDetailError={null}
              onRequestDetail={() => {}}
              onCleanup={() => {}}
              onBulkSafeCleanup={() => {}}
              onRunDiagnostic={() => {}}
              onClearDetail={onClearDetail}
              onRefresh={() => {}}
              loading={false}
            />
          </div>
        );
      }
      return render(<WorkspacePanel />);
    }

    test('the bulk safe-cleanup confirm is a modal; Escape closes it, not the panel', async () => {
      const panelClose = vi.fn();
      await renderInWorkspacePanel(panelClose);

      clickButton(/Remove all 1 safe cleanup candidates/);
      expectAccessibleModal(/Remove all safe worktrees/);

      pressEscape();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(panelClose).not.toHaveBeenCalled();
    });

    test('Tab and Shift+Tab wrap inside the confirm, not into the panel behind it', async () => {
      await renderInWorkspacePanel(vi.fn());
      clickButton(/Remove all 1 safe cleanup candidates/);
      const dialog = expectAccessibleModal(/Remove all safe worktrees/);
      const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'));
      const first = buttons[0];
      const last = buttons[buttons.length - 1];
      const tab = (shiftKey: boolean) => act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true }));
      });

      last.focus();
      tab(false);
      expect(document.activeElement).toBe(first);

      tab(true);
      expect(document.activeElement).toBe(last);
    });

    test('the per-candidate review is a modal; Escape closes it, not the panel', async () => {
      const panelClose = vi.fn();
      const onClearDetail = vi.fn();
      await renderInWorkspacePanel(panelClose, onClearDetail);

      act(() => document.querySelector<HTMLElement>('[data-cleanup-row]')!.click());
      clickButton(/Review cleanup options for feat\/x/);
      expectAccessibleModal(/Review cleanup for feat\/x/);

      pressEscape();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(onClearDetail).toHaveBeenCalledOnce();
      expect(panelClose).not.toHaveBeenCalled();
    });
  });
});
