// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import {
  isLegacyLaunchDialogEnabled,
  LEGACY_LAUNCH_DIALOG_STORAGE_KEY,
  QuickLaunchDrawer,
} from './QuickLaunchDrawer.js';
import type { Playbook } from '../../../shared/protocol.js';

function setControlValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('QuickLaunchDrawer', () => {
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

  test('renders nothing when closed', () => {
    act(() => {
      root.render(
        <QuickLaunchDrawer open={false} onClose={vi.fn()} onLaunch={vi.fn()} />,
      );
    });
    expect(container.querySelector('[data-testid="quick-launch-drawer"]')).toBeNull();
  });

  test('renders non-blocking slide-over with honest baseline, worktree toggle, and full-dialog handoff', () => {
    const onOpenFullDialog = vi.fn();
    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={vi.fn()}
          onLaunch={vi.fn()}
          onOpenFullDialog={onOpenFullDialog}
          repos={[{ id: 'repo-kookr', label: '~/git/kookr', liveCount: 3 }]}
          defaultModel="helium-xhigh"
          defaultHardCapUsd={15}
        />,
      );
    });

    const drawer = container.querySelector('[data-testid="quick-launch-drawer"]')!;
    expect(drawer.getAttribute('aria-modal')).toBe('false');
    expect(document.body.querySelector('.ui-dialog-overlay')).toBeNull();
    expect(container.querySelector('[data-testid="quick-launch-live-count"]')?.textContent).toBe('3 live');
    expect(container.querySelector('[data-testid="quick-launch-estimate"]')?.textContent).toBe('Too few runs for a baseline yet');
    expect(container.querySelector('[data-testid="quick-launch-guard-badge"]')?.textContent).toBe('Worktree guard on · $15 cap');
    expect(container.querySelector('[aria-label="Completion criteria"]')).not.toBeNull();

    const wtToggle = Array.from(container.querySelectorAll('button'))
      .find((btn) => btn.textContent?.includes('+ New worktree'))!;
    expect(wtToggle.getAttribute('aria-pressed')).toBe('true');
    act(() => wtToggle.click());
    expect(wtToggle.getAttribute('aria-pressed')).toBe('false');
    expect(wtToggle.textContent).toContain('(off)');

    const fullDialogBtn = Array.from(container.querySelectorAll('button'))
      .find((btn) => btn.textContent?.includes('Full dialog / Playbooks'))!;
    act(() => fullDialogBtn.click());
    expect(onOpenFullDialog).toHaveBeenCalledTimes(1);
  });

  test('shows p50/p95 estimates when backed by sampleCount >= 5 and hides them when n<5', () => {
    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={vi.fn()}
          onLaunch={vi.fn()}
          estimateP50Usd={4.2}
          estimateP95Usd={11.8}
          estimateSampleCount={12}
        />,
      );
    });
    expect(container.querySelector('[data-testid="quick-launch-estimate"]')?.textContent).toBe(
      'p50 est: $4.20 · p95: $11.80',
    );

    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={vi.fn()}
          onLaunch={vi.fn()}
          estimateP50Usd={4.2}
          estimateP95Usd={11.8}
          estimateSampleCount={3}
        />,
      );
    });
    expect(container.querySelector('[data-testid="quick-launch-estimate"]')?.textContent).toBe(
      'Too few runs for a baseline yet',
    );
  });

  test('supports Cmd+Shift+Enter (keep open & clear goal) and Cmd+Enter (submit & close) with policy GuardedEvent', () => {
    const onLaunch = vi.fn();
    const onClose = vi.fn();

    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={onClose}
          onLaunch={onLaunch}
          repos={[{ id: 'repo-kookr', label: '~/git/kookr', liveCount: 1 }]}
          defaultHardCapUsd={12}
        />,
      );
    });

    const goal = container.querySelector<HTMLTextAreaElement>('[aria-label="Task goal"]')!;
    const criteria = container.querySelector<HTMLInputElement>('[aria-label="Completion criteria"]')!;

    act(() => {
      setControlValue(criteria, 'vitest green');
      setControlValue(goal, 'First batch task');
    });
    act(() => {
      goal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    });

    expect(onLaunch).toHaveBeenCalledTimes(1);
    expect(onLaunch.mock.calls[0][0]).toMatchObject({
      goal: 'First batch task',
      completionCriteria: 'vitest green',
      hardCapUsd: 12,
      keepOpen: true,
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(goal.value).toBe('');
    expect(criteria.value).toBe('vitest green');
    expect(useGuardedEventsStore.getState().events).toHaveLength(1);
    expect(useGuardedEventsStore.getState().events[0].source).toBe('policy');

    act(() => {
      setControlValue(goal, 'Second task');
    });
    act(() => {
      goal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    });

    expect(onLaunch).toHaveBeenCalledTimes(2);
    expect(onLaunch.mock.calls[1][0]).toMatchObject({
      goal: 'Second task',
      keepOpen: false,
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useGuardedEventsStore.getState().events).toHaveLength(2);
  });

  test('gates high blast-radius launches and unwinds Escape one layer at a time', () => {
    const onLaunch = vi.fn();
    const onClose = vi.fn();

    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={onClose}
          onLaunch={onLaunch}
          batchCount={3}
          bypassEnabled
          defaultHardCapUsd={15}
          p90Usd={20}
        />,
      );
    });

    expect(container.querySelector('[data-testid="quick-launch-gate-badge"]')?.textContent).toBe('Gate armed');
    const goal = container.querySelector<HTMLTextAreaElement>('[aria-label="Task goal"]')!;
    act(() => {
      setControlValue(goal, 'Run batch fix');
    });
    const launchBtn = Array.from(container.querySelectorAll('button'))
      .find((btn) => btn.textContent?.startsWith('LaunchCmd+Enter'))!;
    act(() => launchBtn.click());

    // Gate opens before onLaunch is called.
    expect(onLaunch).not.toHaveBeenCalled();
    expect(document.body.querySelector('[data-testid="batch-blast-radius-dialog"]')).not.toBeNull();

    // First Escape unwinds only the blast-radius dialog.
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('[data-testid="batch-blast-radius-dialog"]')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Re-open gate and confirm.
    act(() => launchBtn.click());
    const confirmBtn = Array.from(document.body.querySelectorAll('button'))
      .find((btn) => btn.textContent?.includes('Confirm & Dispatch 3'))!;
    act(() => confirmBtn.click());

    expect(onLaunch).toHaveBeenCalledTimes(1);
    expect(onLaunch.mock.calls[0][0].guardedEvent?.source).toBe('policy');
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useGuardedEventsStore.getState().events).toHaveLength(1);
  });

  test('keeps drawer open and preserves draft when onLaunch returns false, and disables unsupported controls honestly', () => {
    const onLaunch = vi.fn(() => false);
    const onClose = vi.fn();

    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={onClose}
          onLaunch={onLaunch}
          hardCapSupported={false}
          newWorktreeSupported={false}
        />,
      );
    });

    const capInput = container.querySelector<HTMLInputElement>('input[aria-label="Hard cap ($/run)"]')!;
    const wtBtn = container.querySelector<HTMLButtonElement>('.quick-launch-drawer__wt-toggle')!;
    expect(capInput.disabled).toBe(true);
    expect(capInput.placeholder).toBe('Unavailable');
    expect(capInput.title).toBe('Server-enforced per-run hard caps unavailable');
    expect(wtBtn.disabled).toBe(true);
    expect(wtBtn.textContent).toContain('Unavailable');
    expect(wtBtn.textContent).not.toContain('Wave 3');
    expect(wtBtn.title).toBe('Isolated worktree creation unavailable');

    const goal = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Task goal"]')!;
    act(() => setControlValue(goal, 'Keep this draft on rejection'));
    const launchBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Launch') && !b.textContent?.includes('Keep'))!;
    act(() => launchBtn.click());

    expect(onLaunch).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(goal.value).toBe('Keep this draft on rejection');
    expect(useGuardedEventsStore.getState().events).toHaveLength(0);
  });

  test('marks blast-radius GuardedEvent failed when onLaunch returns false and skips recording on direct cap rejection', () => {
    const onLaunch = vi.fn(() => false);
    const onClose = vi.fn();

    // Case 1: direct hardCapUsd > 0 rejection records zero events.
    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={onClose}
          onLaunch={onLaunch}
          defaultHardCapUsd={5}
        />,
      );
    });
    const goal1 = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Task goal"]')!;
    act(() => setControlValue(goal1, 'Cap rejection'));
    const launchBtn1 = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Launch') && !b.textContent?.includes('Keep'))!;
    act(() => launchBtn1.click());
    expect(onClose).not.toHaveBeenCalled();
    expect(useGuardedEventsStore.getState().events).toHaveLength(0);

    // Case 2: blast-radius gate rejection transitions the confirmed event to failed.
    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={onClose}
          onLaunch={onLaunch}
          batchCount={3}
          bypassEnabled
          hardCapSupported={false}
          newWorktreeSupported={false}
        />,
      );
    });
    const goal2 = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Task goal"]')!;
    act(() => setControlValue(goal2, 'Blast gate rejection'));
    const launchBtn2 = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Launch') && !b.textContent?.includes('Keep'))!;
    act(() => launchBtn2.click());
    expect(document.body.textContent).toContain('in the active workspace checkout.');
    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('Confirm & Dispatch 3'))!;
    act(() => confirmBtn.click());

    expect(onClose).not.toHaveBeenCalled();
    const events = useGuardedEventsStore.getState().events;
    expect(events).toHaveLength(1);
    expect(events[0]?.state).toBe('failed');
    expect(events[0]?.summary).toContain('launch did not run');
  });

  test('treats 0 or negative hard cap input as no cap (null)', () => {
    const onLaunch = vi.fn();
    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={vi.fn()}
          onLaunch={onLaunch}
        />,
      );
    });

    const goal = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Task goal"]')!;
    const cap = container.querySelector<HTMLInputElement>('input[aria-label="Hard cap ($/run)"]')!;
    const launchBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('Launch') && !b.textContent?.includes('Keep'))!;

    act(() => {
      setControlValue(goal, 'No cap when zero');
      setControlValue(cap, '0');
    });
    act(() => launchBtn.click());
    expect(onLaunch).toHaveBeenCalledTimes(1);
    expect(onLaunch.mock.calls[0][0].hardCapUsd).toBeNull();
    expect(onLaunch.mock.calls[0][0].newWorktree).toBe(true);
  });

  test('uses plain user-facing copy with no leaked layout specs', () => {
    act(() => {
      root.render(<QuickLaunchDrawer open onClose={vi.fn()} onLaunch={vi.fn()} />);
    });
    const drawer = container.querySelector('[data-testid="quick-launch-drawer"]')!;
    expect(drawer.textContent).toContain('Launch a new task without leaving the dashboard.');
    expect(drawer.textContent).not.toContain('92dvh');
    expect(drawer.textContent).not.toContain('Non-blocking slide-over');
    expect(drawer.textContent).not.toContain('always above the fold');
  });

  test('mobile sheet marks dashboard inert via useDialogFocus and tracks visualViewport with cleanup', () => {
    const dashboard = document.createElement('div');
    dashboard.setAttribute('data-testid', 'app-dashboard');
    document.body.appendChild(dashboard);

    const opener = document.createElement('button');
    opener.type = 'button';
    dashboard.appendChild(opener);
    opener.focus();

    const originalInnerHeight = window.innerHeight;
    const originalVisualViewport = window.visualViewport;
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 });

    const vvListeners = new Map<string, Set<EventListener>>();
    const mockVisualViewport = {
      height: 844,
      offsetTop: 0,
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        if (!vvListeners.has(type)) vvListeners.set(type, new Set());
        vvListeners.get(type)!.add(listener);
      }),
      removeEventListener: vi.fn((type: string, listener: EventListener) => {
        vvListeners.get(type)?.delete(listener);
      }),
    };
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: mockVisualViewport });

    const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
      matches: query === '(max-width: 768px)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    }));

    try {
      act(() => {
        root.render(<QuickLaunchDrawer open onClose={vi.fn()} onLaunch={vi.fn()} />);
      });
      const drawer = container.querySelector<HTMLElement>('[data-testid="quick-launch-drawer"]')!;
      expect(drawer.getAttribute('aria-modal')).toBe('true');
      expect(dashboard.inert).toBe(true);
      expect(drawer.style.getPropertyValue('--quick-launch-vv-keyboard-inset')).toBe('');

      // Simulate virtual keyboard opening (344px tall -> 500px visual viewport).
      mockVisualViewport.height = 500;
      act(() => {
        vvListeners.get('resize')?.forEach((fn) => fn(new Event('resize')));
      });
      expect(drawer.style.getPropertyValue('--quick-launch-vv-keyboard-inset')).toBe('344px');
      expect(drawer.style.getPropertyValue('--quick-launch-vv-max-height')).toBe('460px');

      // Simulate keyboard closing.
      mockVisualViewport.height = 844;
      act(() => {
        vvListeners.get('scroll')?.forEach((fn) => fn(new Event('scroll')));
      });
      expect(drawer.style.getPropertyValue('--quick-launch-vv-keyboard-inset')).toBe('');
      expect(drawer.style.getPropertyValue('--quick-launch-vv-max-height')).toBe('');

      act(() => {
        root.render(<QuickLaunchDrawer open={false} onClose={vi.fn()} onLaunch={vi.fn()} />);
      });
      expect(dashboard.inert).toBe(false);
      expect(document.activeElement).toBe(opener);
      expect(mockVisualViewport.removeEventListener).toHaveBeenCalledWith('resize', expect.any(Function));
      expect(mockVisualViewport.removeEventListener).toHaveBeenCalledWith('scroll', expect.any(Function));
    } finally {
      matchMediaSpy.mockRestore();
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: originalInnerHeight });
      Object.defineProperty(window, 'visualViewport', { configurable: true, value: originalVisualViewport });
      dashboard.remove();
    }
  });

  test('Playbooks tab sends listPlaybooks and renders fallback list when disconnected', () => {
    const send = vi.fn(() => true);
    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={vi.fn()}
          onLaunch={vi.fn()}
          send={send}
          repos={[{ id: '/repo', label: 'repo' }]}
        />,
      );
    });

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="quick-launch-tab-playbooks"]')!.click();
    });
    expect(container.querySelector('[data-testid="quick-launch-playbooks-panel"]')).not.toBeNull();
    expect(send).toHaveBeenCalledWith({ type: 'listPlaybooks', cwd: '/repo' });

    const samplePlaybook: Playbook = {
      id: 'fix.md',
      scope: 'project',
      name: 'Fix Bug',
      description: 'Targeted bugfix flow',
      parameters: [],
      checklist: [],
      tags: [],
      body: '',
      sourceCwd: '/repo',
    };
    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={vi.fn()}
          onLaunch={vi.fn()}
          initialTab="playbooks"
          playbooks={[samplePlaybook]}
          repos={[{ id: '/repo', label: 'repo' }]}
        />,
      );
    });
    expect(container.querySelector('[data-testid="quick-launch-playbooks-panel"]')?.textContent).toContain('Fix Bug');
  });

  test('dynamic guard badge, Use main checkout alert, Advanced effort selector, and Copy kookr spawn', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    const onLaunch = vi.fn();

    try {
      act(() => {
        root.render(
          <QuickLaunchDrawer
            open
            onClose={vi.fn()}
            onLaunch={onLaunch}
            repos={[{ id: '/repo', label: 'repo' }]}
            defaultAgentType="claude-code"
          />,
        );
      });

      expect(container.querySelector('[data-testid="quick-launch-guard-badge"]')?.textContent).toBe('Worktree guard on · no $ cap');

      const mainCheckoutToggle = container.querySelector<HTMLInputElement>('[data-testid="quick-launch-main-checkout-toggle"]')!;
      expect(mainCheckoutToggle.checked).toBe(false);
      expect(container.querySelector('[data-testid="quick-launch-main-checkout-alert"]')).toBeNull();
      act(() => mainCheckoutToggle.click());
      expect(mainCheckoutToggle.checked).toBe(true);
      const alertEl = container.querySelector<HTMLElement>('[data-testid="quick-launch-main-checkout-alert"]')!;
      expect(alertEl.getAttribute('role')).toBe('alert');
      expect(alertEl.textContent).toContain('bypasses worktree isolation');
      expect(mainCheckoutToggle.getAttribute('aria-describedby')).toBe(alertEl.id);
      expect(container.querySelector('[data-testid="quick-launch-guard-badge"]')?.textContent).toBe('Main checkout · no $ cap');
      expect(container.textContent).not.toContain('↩');

      // Effort lives inside collapsed Advanced disclosure by default.
      const advanced = container.querySelector<HTMLDetailsElement>('[data-testid="quick-launch-advanced"]')!;
      expect(advanced.open).toBe(false);
      const effortSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Effort"]')!;
      act(() => {
        effortSelect.value = 'high';
        effortSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });

      const goal = container.querySelector<HTMLTextAreaElement>('[aria-label="Task goal"]')!;
      act(() => setControlValue(goal, 'Add parity tests'));

      const copyBtn = container.querySelector<HTMLButtonElement>('[data-testid="quick-launch-copy-spawn"]')!;
      await act(async () => {
        copyBtn.click();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('kookr spawn -C /repo -a claude-code "Add parity tests"'));

      const launchBtn = Array.from(container.querySelectorAll('button'))
        .find((btn) => btn.textContent?.startsWith('LaunchCmd+Enter'))!;
      act(() => launchBtn.click());
      expect(onLaunch).toHaveBeenCalledWith(expect.objectContaining({
        goal: 'Add parity tests',
        newWorktree: false,
        effort: 'high',
      }));
    } finally {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  test('Recent prompts picker stays collapsed by default and fills the goal on select', async () => {
    const fetchSpy = vi.fn().mockImplementation((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/tasks/recent-prompts')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve([
            { prompt: 'Fix auth timeout bug', cwd: '/repo', cwdMatch: true, at: Date.parse('2026-12-30T10:00:00.000Z') },
          ]),
        } as unknown as Response);
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve([]) } as unknown as Response);
    });
    vi.stubGlobal('fetch', fetchSpy);

    try {
      act(() => {
        root.render(
          <QuickLaunchDrawer
            open
            onClose={vi.fn()}
            onLaunch={vi.fn()}
            repos={[{ id: '/repo', label: 'repo' }]}
          />,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const toggle = container.querySelector<HTMLButtonElement>('.recent-prompts-toggle')!;
      expect(toggle).not.toBeNull();
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      act(() => toggle.click());
      expect(toggle.getAttribute('aria-expanded')).toBe('true');

      const item = container.querySelector<HTMLButtonElement>('.recent-prompts-item')!;
      act(() => item.click());
      expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Task goal"]')?.value).toBe('Fix auth timeout bug');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test('collision guard blocks both Launch click and Cmd+Enter until Launch anyway, and ignores Alt+Cmd+Enter / isComposing', () => {
    const onLaunch = vi.fn();
    const onOpenExisting = vi.fn();
    const onClose = vi.fn();
    const liveTask = {
      agentId: 'agent-dup',
      taskId: 'task-dup',
      taskName: 'Active auth task',
      taskStatus: 'inProgress',
      cwd: '/repo',
      agentType: 'claude-code',
      description: 'Fix auth bug',
    };

    act(() => {
      root.render(
        <QuickLaunchDrawer
          open
          onClose={onClose}
          onLaunch={onLaunch}
          onOpenExisting={onOpenExisting}
          repos={[{ id: '/repo', label: 'repo', liveCount: 1 }]}
          agents={[liveTask]}
          defaultAgentType="claude-code"
        />,
      );
    });

    const goal = container.querySelector<HTMLTextAreaElement>('[aria-label="Task goal"]')!;
    act(() => setControlValue(goal, 'Fix auth bug'));
    expect(container.querySelector('[data-testid="launch-duplicate-banner"]')).not.toBeNull();

    // Button click blocked.
    const launchBtn = Array.from(container.querySelectorAll('button'))
      .find((btn) => btn.textContent?.startsWith('LaunchCmd+Enter'))!;
    act(() => launchBtn.click());
    expect(onLaunch).not.toHaveBeenCalled();

    // Cmd+Enter blocked too.
    act(() => {
      goal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(onLaunch).not.toHaveBeenCalled();

    // Launch anyway bypasses guard explicitly.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="launch-duplicate-launch-anyway"]')!.click();
    });
    expect(onLaunch).toHaveBeenCalledTimes(1);
    expect(onLaunch.mock.calls[0][0]).toMatchObject({
      goal: 'Fix auth bug',
      disableDedup: true,
      metadataIntent: 'keep_as_duplicate',
    });

    // Re-open with different goal to verify Alt+Cmd+Enter and isComposing are ignored.
    onLaunch.mockClear();
    act(() => setControlValue(goal, 'Fresh non-duplicate task'));
    act(() => {
      goal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, altKey: true, bubbles: true, cancelable: true }));
      goal.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, isComposing: true, bubbles: true, cancelable: true }));
    });
    expect(onLaunch).not.toHaveBeenCalled();

    // Busy-directory banner shows for different prompt in same repo and Open existing delegates cleanly.
    expect(container.querySelector('[data-testid="launch-busy-directory-banner"]')).not.toBeNull();
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="launch-busy-directory-open-existing"]')!.click();
    });
    expect(onOpenExisting).toHaveBeenCalledWith(expect.objectContaining({ taskId: 'task-dup' }));
    expect(onClose).toHaveBeenCalled();
  });

  test('isLegacyLaunchDialogEnabled respects query param and localStorage fallback flag', () => {
    const originalUrl = window.location.href;
    try {
      expect(isLegacyLaunchDialogEnabled()).toBe(false);
      localStorage.setItem(LEGACY_LAUNCH_DIALOG_STORAGE_KEY, '1');
      expect(isLegacyLaunchDialogEnabled()).toBe(true);
      localStorage.removeItem(LEGACY_LAUNCH_DIALOG_STORAGE_KEY);
      expect(isLegacyLaunchDialogEnabled()).toBe(false);

      window.history.pushState({}, '', '/?legacyLaunch=1');
      expect(isLegacyLaunchDialogEnabled()).toBe(true);
    } finally {
      window.history.pushState({}, '', originalUrl);
      localStorage.removeItem(LEGACY_LAUNCH_DIALOG_STORAGE_KEY);
    }
  });
});
