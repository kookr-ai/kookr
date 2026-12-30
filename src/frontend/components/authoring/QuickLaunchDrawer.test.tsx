// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { QuickLaunchDrawer } from './QuickLaunchDrawer.js';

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
    expect(container.querySelector('[data-testid="quick-launch-estimate"]')?.textContent).toBe('n<5 · no baseline');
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
      'n<5 · no baseline',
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
});
