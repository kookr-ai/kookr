// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState, ProjectSummary } from '../../shared/protocol.js';
import { FleetOverviewDrawer } from './FleetOverviewDrawer.js';

function makeProject(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    project: 'github.com/kookr-ai/kookr',
    displayName: 'kookr-ai/kookr',
    color: 0,
    activeAgents: 1,
    findingCount: 0,
    todayPrCount: 2,
    weekPrCount: 5,
    openContributionAttempts: 1,
    recentTasks: [],
    tracked: true,
    dailyLimit: 5,
    repoHealth: {
      openIssues: 12,
      openPullRequests: 4,
      pendingReviewPrs: [],
      repoUrl: 'https://github.com/kookr-ai/kookr',
      lastFetchedAt: '2026-12-30T10:00:00.000Z',
    },
    ...overrides,
  };
}

function makeAgent(overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId: 'agent-1',
    taskId: 'task-1',
    taskName: 'Fix shell drawer',
    events: [],
    anomaly: null,
    taskStatus: 'inProgress',
    startedAt: '2026-12-30T09:00:00.000Z',
    ...overrides,
  } as AgentState;
}

describe('FleetOverviewDrawer', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  test('renders All Projects anatomy, stats, collapsed Fleet Settings, and links', () => {
    const onLaunchManual = vi.fn();
    const onRunPlaybook = vi.fn();
    const onOpenSchedules = vi.fn();
    const onOpenInbox = vi.fn();
    const onOpenSettings = vi.fn();
    const onSelectTask = vi.fn();

    act(() => {
      root.render(
        <FleetOverviewDrawer
          projectSummaries={[
            makeProject(),
            makeProject({
              project: 'github.com/jeanibarz/tactiswarm',
              displayName: 'tactiswarm',
              todayPrCount: 1,
              dailyLimit: 3,
              repoHealth: {
                openIssues: 8,
                openPullRequests: 2,
                pendingReviewPrs: [],
                repoUrl: 'https://github.com/jeanibarz/tactiswarm',
                lastFetchedAt: '2026-12-30T10:00:00.000Z',
              },
            }),
          ]}
          agents={[
            makeAgent({ taskId: 'task-live', taskName: 'Live agent' }),
            makeAgent({ agentId: 'agent-old', taskId: 'task-old', taskName: 'Old agent', taskStatus: 'completed' }),
          ]}
          schedulesCount={10}
          enabledSchedulesCount={6}
          pausedSchedulesCount={4}
          needsYouCount={3}
          findingsCount={2}
          maxActiveTasks={8}
          onLaunchManual={onLaunchManual}
          onRunPlaybook={onRunPlaybook}
          onOpenSchedules={onOpenSchedules}
          onOpenInbox={onOpenInbox}
          onOpenSettings={onOpenSettings}
          onSelectTask={onSelectTask}
          selectableTaskIds={new Set(['task-live'])}
        />,
      );
    });

    expect(container.querySelector('[data-testid="fleet-overview-drawer"]')?.classList.contains('project-drawer')).toBe(true);
    expect(container.querySelector('h3')?.textContent).toBe('All Projects');
    expect(container.querySelector('[data-testid="fleet-repo-subtitle"]')?.textContent).toBe('2 tracked repos · Fleet inspector');
    expect(container.textContent).toContain('1 / 8');
    expect(container.textContent).toContain('3/8');
    expect(container.textContent).toContain('20');
    expect(container.textContent).toContain('6/10');
    expect(container.textContent).toContain('4 paused');

    const disclosure = container.querySelector<HTMLDetailsElement>('[data-testid="fleet-settings-disclosure"]');
    expect(disclosure).not.toBeNull();
    expect(disclosure?.open).toBe(false);

    const selectable = container.querySelectorAll<HTMLButtonElement>('[data-testid="fleet-drawer-task-select"]');
    expect(selectable).toHaveLength(1);
    act(() => {
      selectable[0]!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="fleet-launch-manual-btn"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="fleet-run-playbook-btn"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="fleet-schedules-link"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="fleet-needs-you-card"]')!.click();
      container.querySelector<HTMLButtonElement>('[data-testid="fleet-open-settings-btn"]')!.click();
    });

    expect(onSelectTask).toHaveBeenCalledWith('task-live');
    expect(onLaunchManual).toHaveBeenCalledTimes(1);
    expect(onRunPlaybook).toHaveBeenCalledTimes(1);
    expect(onOpenSchedules).toHaveBeenCalledTimes(1);
    expect(onOpenInbox).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  test('expands beyond 3 recent agents when Show more is clicked', () => {
    const agents = Array.from({ length: 5 }, (_, idx) =>
      makeAgent({ agentId: `a-${idx}`, taskId: `t-${idx}`, taskName: `Task ${idx}` }),
    );
    act(() => {
      root.render(
        <FleetOverviewDrawer
          projectSummaries={[makeProject()]}
          agents={agents}
          schedulesCount={0}
          enabledSchedulesCount={0}
          needsYouCount={0}
          findingsCount={0}
        />,
      );
    });

    expect(container.querySelector('[data-testid="fleet-needs-you-section"]')).toBeNull();
    expect(container.querySelectorAll('.project-drawer-task')).toHaveLength(3);
    const moreBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.project-drawer-link'))
      .find((btn) => btn.textContent?.includes('Show 2 more'));
    expect(moreBtn).toBeDefined();
    act(() => {
      moreBtn!.click();
    });
    expect(container.querySelectorAll('.project-drawer-task')).toHaveLength(5);
  });

  test('computes Today PR cap strictly across capped repos without counting uncapped repo PRs', () => {
    act(() => {
      root.render(
        <FleetOverviewDrawer
          projectSummaries={[
            makeProject({ project: 'github.com/a/capped', todayPrCount: 2, dailyLimit: 5 }),
            makeProject({ project: 'github.com/b/uncapped', todayPrCount: 4, dailyLimit: undefined }),
          ]}
          agents={[]}
          schedulesCount={0}
          enabledSchedulesCount={0}
          needsYouCount={0}
          findingsCount={0}
        />,
      );
    });

    const meter = container.querySelector('.project-drawer-meter');
    expect(meter?.getAttribute('aria-valuenow')).toBe('2');
    expect(meter?.getAttribute('aria-valuemax')).toBe('5');
    expect(meter?.textContent).toBe('2/5');
    expect(container.querySelector('.project-drawer-stat-row.at-limit')).toBeNull();
  });
});
