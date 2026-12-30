// @vitest-environment happy-dom
/**
 * Labelled navigation (#3561 slice 5a, variant B "triage inbox").
 *
 * At 1280 px and wider the 52 px icon rail becomes a 212 px navigation:
 * queues with counts first, then projects by name with counts. Under 1280 px
 * the same DOM collapses back to today's icons via CSS, so these tests pin the
 * DOM contract (labels, counts, which rows are marked idle, which callbacks a
 * queue fires). The width switch itself is checked in Playwright.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ProjectSidebar, shownMoveNeighbours, type ProjectSidebarQueues } from './ProjectSidebar.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import { __resetProjectNotificationMuteForTests } from '../hooks/useProjectNotificationMute.js';
import type { ProjectSummary } from '../../shared/protocol.js';
import type { ScheduleResponse } from '../../shared/contracts/schedule.js';

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  const nextData = Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  );
  useKookrStore.setState(nextData);
}

function summary(project: string, displayName: string, extra: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    project,
    displayName,
    color: 1,
    activeAgents: 0,
    findingCount: 0,
    todayPrCount: 0,
    weekPrCount: 0,
    openContributionAttempts: 0,
    recentTasks: [],
    tracked: true,
    ...extra,
  };
}

function seedProjects() {
  useKookrStore.getState().handleProjectSummaries([
    summary('github.com/org/live', 'org/live', { activeAgents: 2 }),
    summary('github.com/org/waiting', 'org/waiting', { findingCount: 3 }),
    summary('github.com/org/idle-a', 'org/idle-a'),
    summary('github.com/org/idle-b', 'org/idle-b', { localPath: '/home/me/src/idle-b' }),
  ]);
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

function queues(overrides: Partial<ProjectSidebarQueues> = {}): ProjectSidebarQueues {
  return {
    needsYou: 3,
    working: 5,
    finished: 7,
    onNeedsYou: vi.fn(),
    onWorking: vi.fn(),
    onFinished: vi.fn(),
    onScheduled: vi.fn(),
    ...overrides,
  };
}

describe('ProjectSidebar labelled navigation (#3561 slice 5a)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let localStore: Map<string, string>;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStore = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => localStore.get(key) ?? null,
      setItem: (key: string, value: string) => localStore.set(key, value),
      removeItem: (key: string) => localStore.delete(key),
      clear: () => localStore.clear(),
    });
    __resetProjectNotificationMuteForTests();
    syncGlobalStore();
    seedProjects();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    __resetProjectNotificationMuteForTests();
    vi.unstubAllGlobals();
  });

  async function render(q: ProjectSidebarQueues | null = queues()) {
    await act(async () => {
      root.render(<ProjectSidebar onManage={() => {}} queues={q ?? undefined} />);
    });
    await flush();
  }

  const byTestId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  test('each project row carries its owner-stripped name as a label, keeps full owner/repo in aria-label, and uses ScrollPanel', async () => {
    await render();
    const sidebar = byTestId('project-sidebar');
    expect(sidebar?.classList.contains('scroll-pane-shell')).toBe(true);
    expect(sidebar?.querySelector('.project-sidebar-body')?.classList.contains('scroll-pane-body')).toBe(true);

    const live = byTestId('project-icon-github.com/org/live');
    expect(live?.querySelector('.project-nav-name')?.textContent).toBe('live');
    expect(live?.getAttribute('aria-label')).toContain('org/live');
    expect(live?.querySelector('.project-icon-letter')?.getAttribute('aria-hidden')).toBe('true');
    const allBtn = byTestId('project-icon-all');
    expect(allBtn?.querySelector('.project-nav-name')?.textContent).toBe('All projects');
    expect(allBtn?.getAttribute('aria-label')).toContain('All projects');
    expect(allBtn?.querySelector('.project-icon-letter')?.getAttribute('aria-hidden')).toBe('true');
  });

  test('disambiguates duplicate stripped project names by local vs remote owner without collapsing rows', async () => {
    useKookrStore.getState().handleProjectSummaries([
      summary('local/olympus-challenges', 'olympus-challenges', { activeAgents: 1 }),
      summary('github.com/jeanibarz/olympus-challenges', 'jeanibarz/olympus-challenges', { activeAgents: 1 }),
    ]);
    await render();

    const localRow = byTestId('project-icon-local/olympus-challenges');
    const remoteRow = byTestId('project-icon-github.com/jeanibarz/olympus-challenges');
    expect(localRow?.querySelector('.project-nav-name')?.textContent).toBe('olympus-challenges (local)');
    expect(remoteRow?.querySelector('.project-nav-name')?.textContent).toBe('olympus-challenges (jeanibarz)');
  });

  test('same-owner repositories receive unique collision-free monograms across 68 repos', async () => {
    const repos = Array.from({ length: 68 }, (_, idx) => {
      const slug = idx < 4 ? `mail-worker-${idx + 1}` : `kookr-service-${String(idx + 1).padStart(2, '0')}`;
      return summary(`github.com/jeanibarz/${slug}`, `jeanibarz/${slug}`, { activeAgents: idx < 5 ? 1 : 0 });
    });
    useKookrStore.getState().handleProjectSummaries(repos);
    await render();

    const letters = Array.from(container.querySelectorAll('.project-icon:not(.all) .project-icon-letter'))
      .map((el) => el.textContent);
    expect(letters).toHaveLength(68);
    expect(new Set(letters).size).toBe(68);

    const labels = Array.from(container.querySelectorAll('.project-icon:not(.all) .project-nav-name'))
      .map((el) => el.textContent);
    expect(labels.every((label) => !label?.startsWith('jeanibarz/'))).toBe(true);
  });

  test('reconciles hidden live projects against total canonical count and opens organizer on click', async () => {
    const onManage = vi.fn();
    useKookrStore.getState().hideSidebarProject('github.com/org/idle-a');
    useKookrStore.getState().hideSidebarProject('github.com/org/idle-b');
    await act(async () => {
      root.render(<ProjectSidebar onManage={onManage} queues={queues()} />);
    });
    await flush();

    const hiddenNote = byTestId('project-sidebar-hidden-count');
    expect(hiddenNote).not.toBeNull();
    expect(hiddenNote?.textContent).toBe('2 shown · 2 hidden (4 total)');
    expect(byTestId('project-nav-idle-toggle')).toBeNull();

    await act(async () => { hiddenNote?.click(); });
    expect(onManage).toHaveBeenCalledTimes(1);
  });

  test('queues show their counts from the list buckets and fire their own action', async () => {
    const q = queues();
    await render(q);
    const needs = byTestId('nav-queue-needs-you');
    const working = byTestId('nav-queue-working');
    const finished = byTestId('nav-queue-finished');
    expect(needs?.textContent).toContain('Needs you');
    expect(needs?.querySelector('.project-nav-count')?.textContent).toBe('3');
    expect(working?.querySelector('.project-nav-count')?.textContent).toBe('5');
    expect(finished?.querySelector('.project-nav-count')?.textContent).toBe('7');

    await act(async () => { needs?.click(); });
    await act(async () => { working?.click(); });
    await act(async () => { finished?.click(); });
    expect(q.onNeedsYou).toHaveBeenCalledTimes(1);
    expect(q.onWorking).toHaveBeenCalledTimes(1);
    expect(q.onFinished).toHaveBeenCalledTimes(1);
  });

  test('the Needs you count is marked as waiting on you only when something waits', async () => {
    await render(queues({ needsYou: 2 }));
    expect(byTestId('nav-queue-needs-you')?.querySelector('.project-nav-count')?.classList.contains('need')).toBe(true);
    await render(queues({ needsYou: 0 }));
    expect(byTestId('nav-queue-needs-you')?.querySelector('.project-nav-count')?.classList.contains('need')).toBe(false);
  });

  test('Scheduled counts enabled schedules only and opens the schedules surface', async () => {
    const schedule = (id: string, enabled: boolean) => ({ id, enabled } as unknown as ScheduleResponse);
    useKookrStore.setState({ schedules: [schedule('a', true), schedule('b', false), schedule('c', true)] });
    const q = queues();
    await render(q);
    const scheduled = byTestId('nav-queue-scheduled');
    expect(scheduled?.querySelector('.project-nav-count')?.textContent).toBe('2');
    await act(async () => { scheduled?.click(); });
    expect(q.onScheduled).toHaveBeenCalledTimes(1);
  });

  test('no queue claims a selected state, because a queue jumps instead of filtering', async () => {
    await render();
    for (const id of ['nav-queue-needs-you', 'nav-queue-working', 'nav-queue-finished', 'nav-queue-scheduled']) {
      const el = byTestId(id);
      expect(el?.classList.contains('selected')).toBe(false);
      expect(el?.getAttribute('aria-current')).toBeNull();
    }
  });

  test('without queue props the rail renders no queue buttons', async () => {
    await render(null);
    expect(container.querySelector('[data-testid^="nav-queue-"]')).toBeNull();
    expect(byTestId('project-icon-github.com/org/live')).not.toBeNull();
  });

  test('projects with no live task and no finding are marked idle and tucked behind a toggle', async () => {
    await render();
    const idleA = byTestId('project-icon-github.com/org/idle-a');
    const idleB = byTestId('project-icon-github.com/org/idle-b');
    const live = byTestId('project-icon-github.com/org/live');
    const waiting = byTestId('project-icon-github.com/org/waiting');
    // Idle rows stay in the DOM: under 1280 px the icon rail shows every project.
    expect(idleA?.closest('.project-nav-idle')).not.toBeNull();
    expect(idleB?.closest('.project-nav-idle')).not.toBeNull();
    expect(live?.closest('.project-nav-idle')).toBeNull();
    expect(waiting?.closest('.project-nav-idle')).toBeNull();

    const toggle = byTestId('project-nav-idle-toggle');
    expect(toggle?.textContent).toBe('All 4 projects');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    await act(async () => { toggle?.click(); });
    expect(byTestId('project-icon-github.com/org/idle-a')?.closest('.project-nav-idle')).toBeNull();
    expect(byTestId('project-nav-idle-toggle')?.textContent).toBe('Hide idle projects');
    expect(byTestId('project-nav-idle-toggle')?.getAttribute('aria-expanded')).toBe('true');
  });

  test('a pinned or selected idle project stays listed', async () => {
    useKookrStore.getState().pinProjectToTop('github.com/org/idle-a');
    useKookrStore.getState().selectProject('github.com/org/idle-b');
    await render();
    expect(byTestId('project-icon-github.com/org/idle-a')?.closest('.project-nav-idle')).toBeNull();
    expect(byTestId('project-icon-github.com/org/idle-b')?.closest('.project-nav-idle')).toBeNull();
  });

  test('a filter query lists idle matches without the toggle', async () => {
    await render();
    const input = byTestId('project-sidebar-filter') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'idle-b');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const idleB = byTestId('project-icon-github.com/org/idle-b');
    expect(idleB).not.toBeNull();
    expect(idleB?.closest('.project-nav-idle')).toBeNull();
    expect(byTestId('project-icon-github.com/org/live')).toBeNull();
  });

  test('the labelled layout can be switched off, leaving the icon rail', async () => {
    await render();
    expect(byTestId('project-sidebar')?.classList.contains('labelled')).toBe(true);
    await act(async () => {
      root.render(<ProjectSidebar onManage={() => {}} queues={queues()} labelled={false} />);
    });
    expect(byTestId('project-sidebar')?.classList.contains('labelled')).toBe(false);
  });

  test('a project whose only tasks are queued or snoozed is not idle (#3617)', async () => {
    useKookrStore.setState({
      agents: [
        { agentId: 'q1', taskId: 'q1', projectId: 'github.com/org/idle-a', taskStatus: 'pending', events: [], anomaly: null },
        {
          agentId: 's1', taskId: 's1', projectId: 'github.com/org/idle-b', taskStatus: 'inProgress',
          snoozedUntil: Date.now() + 60_000, events: [], anomaly: null,
        },
      ] as never,
    });
    await render();
    expect(byTestId('project-icon-github.com/org/idle-a')?.closest('.project-nav-idle')).toBeNull();
    expect(byTestId('project-icon-github.com/org/idle-b')?.closest('.project-nav-idle')).toBeNull();
    expect(byTestId('project-nav-idle-toggle')).toBeNull();
  });

  test('a project whose tasks have all finished stays idle', async () => {
    useKookrStore.setState({
      agents: [
        { agentId: 'c1', taskId: 'c1', projectId: 'github.com/org/idle-a', taskStatus: 'completed', events: [], anomaly: null },
        { agentId: 't1', taskId: 't1', projectId: 'github.com/org/idle-a', taskStatus: 'terminated', events: [], anomaly: null },
      ] as never,
    });
    await render();
    expect(byTestId('project-icon-github.com/org/idle-a')?.closest('.project-nav-idle')).not.toBeNull();
  });

  test('the toggle is absent when every project is live', async () => {
    useKookrStore.getState().handleProjectSummaries([
      summary('github.com/org/live', 'org/live', { activeAgents: 1 }),
    ]);
    await render();
    expect(byTestId('project-nav-idle-toggle')).toBeNull();
  });

  describe('Move up / Move down skip idle projects the layout hides (#3617)', () => {
    function setWide(wide: boolean) {
      vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
        matches: wide && query === '(min-width: 1280px)',
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }) as MediaQueryList);
    }

    // Unpinned order: live, idle-a, waiting. idle-a is tucked when wide.
    beforeEach(() => {
      useKookrStore.getState().handleProjectSummaries([
        summary('github.com/org/live', 'org/live', { activeAgents: 2 }),
        summary('github.com/org/idle-a', 'org/idle-a'),
        summary('github.com/org/waiting', 'org/waiting', { findingCount: 3 }),
      ]);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    test('shownMoveNeighbours returns the nearest shown project on each side', () => {
      const shown = (p: string) => !p.startsWith('hidden');
      expect(shownMoveNeighbours(['a', 'hidden1', 'b', 'hidden2'], 'b', shown)).toEqual({ up: 'a', down: null });
      expect(shownMoveNeighbours(['a', 'b'], 'a', shown)).toEqual({ up: null, down: 'b' });
      expect(shownMoveNeighbours(['a'], 'missing', shown)).toEqual({ up: null, down: null });
    });

    const order = () => useKookrStore.getState().visibleProjectSummaries.map((s) => s.project);

    async function openMenu(project: string) {
      const icon = byTestId(`project-icon-${project}`);
      await act(async () => {
        icon!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
      });
    }
    const menuItem = (label: string) => Array.from(document.body.querySelectorAll<HTMLButtonElement>('.project-sidebar-menu-item'))
      .find((button) => button.textContent === label);

    test('wide labelled layout: Move up jumps over the hidden idle neighbour', async () => {
      setWide(true);
      await render();
      await openMenu('github.com/org/waiting');
      expect(menuItem('Move up')?.disabled).toBe(false);
      await act(async () => { menuItem('Move up')!.click(); });
      expect(order()).toEqual(['github.com/org/waiting', 'github.com/org/live', 'github.com/org/idle-a']);
    });

    test('wide labelled layout: Move down jumps over the hidden idle neighbour; Move up is off at the top', async () => {
      setWide(true);
      await render();
      await openMenu('github.com/org/live');
      expect(menuItem('Move up')?.disabled).toBe(true);
      await act(async () => { menuItem('Move down')!.click(); });
      expect(order()).toEqual(['github.com/org/idle-a', 'github.com/org/waiting', 'github.com/org/live']);
    });

    test('wide labelled layout: Move down is disabled when only hidden idle rows follow', async () => {
      useKookrStore.getState().handleProjectSummaries([
        summary('github.com/org/live', 'org/live', { activeAgents: 2 }),
        summary('github.com/org/waiting', 'org/waiting', { findingCount: 3 }),
        summary('github.com/org/idle-a', 'org/idle-a'),
      ]);
      setWide(true);
      await render();
      expect(order()).toEqual(['github.com/org/live', 'github.com/org/waiting', 'github.com/org/idle-a']);
      await openMenu('github.com/org/waiting');
      expect(menuItem('Move down')?.disabled).toBe(true);
      expect(menuItem('Move up')?.disabled).toBe(false);
    });

    test('under 1280 px the icon rail shows idle rows, so Move up swaps with them', async () => {
      setWide(false);
      await render();
      await openMenu('github.com/org/waiting');
      await act(async () => { menuItem('Move up')!.click(); });
      expect(order()).toEqual(['github.com/org/live', 'github.com/org/waiting', 'github.com/org/idle-a']);
    });

    test('with the labelled layout off, Move up swaps with the idle neighbour', async () => {
      setWide(true);
      await act(async () => {
        root.render(<ProjectSidebar onManage={() => {}} queues={queues()} labelled={false} />);
      });
      await flush();
      await openMenu('github.com/org/waiting');
      await act(async () => { menuItem('Move up')!.click(); });
      expect(order()).toEqual(['github.com/org/live', 'github.com/org/waiting', 'github.com/org/idle-a']);
    });

    test('wide labelled layout places the organizer button inline in the Projects header row; narrow rail keeps it at the bottom', async () => {
      setWide(true);
      await render();
      const wideOrganizer = byTestId('project-sidebar-organizer');
      expect(wideOrganizer?.closest('.project-nav-heading-row')).not.toBeNull();
      expect(container.querySelectorAll('[data-testid="project-sidebar-organizer"]')).toHaveLength(1);

      await act(async () => { root.unmount(); });
      root = createRoot(container);
      setWide(false);
      await render();
      const narrowOrganizer = byTestId('project-sidebar-organizer');
      expect(narrowOrganizer?.closest('.project-nav-heading-row')).toBeNull();
      expect(narrowOrganizer?.previousElementSibling?.classList.contains('project-sidebar-spacer')).toBe(true);
    });

    test('the landmark names the queues only where the layout shows them (#3617)', async () => {
      const label = () => byTestId('project-sidebar')?.getAttribute('aria-label');
      setWide(true);
      await render();
      expect(label()).toBe('Queues and projects');

      await act(async () => {
        root.render(<ProjectSidebar onManage={() => {}} queues={queues()} labelled={false} />);
      });
      expect(label()).toBe('Projects');

      await act(async () => { root.unmount(); });
      root = createRoot(container);
      setWide(false);
      await render();
      expect(label()).toBe('Projects');
    });

    test('with idle projects expanded, Move up swaps with the idle neighbour', async () => {
      setWide(true);
      await render();
      await act(async () => { byTestId('project-nav-idle-toggle')!.click(); });
      await openMenu('github.com/org/waiting');
      await act(async () => { menuItem('Move up')!.click(); });
      expect(order()).toEqual(['github.com/org/live', 'github.com/org/waiting', 'github.com/org/idle-a']);
    });
  });
});
