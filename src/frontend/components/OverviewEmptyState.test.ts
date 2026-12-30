// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState, Playbook, ScheduleResponse } from '../../shared/protocol.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import { open as openOnboardingTour } from '../store/onboarding-store.js';
import { getTask } from '../api/tasks.js';
import {
  GETTING_STARTED_GUIDE_URL,
  OVERVIEW_CLI_INSTALL_BANNER_ID,
  OVERVIEW_PINNED_PLAYBOOK_LIMIT,
  OVERVIEW_RECENT_COMPLETED_LIMIT,
  OVERVIEW_RECENT_PLAYBOOK_LIMIT,
  OVERVIEW_RUNNING_LIMIT,
  OverviewEmptyState,
} from './OverviewEmptyState.js';
import {
  CLI_INSTALL_BANNER_ID,
  GETTING_STARTED_GUIDE_URL as CLI_INSTALL_GUIDE_URL,
} from './CliInstallGuidanceBanner.js';
import { NARRATED_DEMO_YOUTUBE_URL } from './OnboardingTour.js';
import { SAMPLE_LAUNCH_PROMPTS } from './sample-launch-prompts.js';

vi.mock('../store/onboarding-store.js', () => ({
  open: vi.fn(),
}));

vi.mock('../api/tasks.js', () => ({
  getTask: vi.fn(),
}));

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  const nextData = Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  );
  useKookrStore.setState(nextData);
}

function makeWaitingAgent(agentId: string, taskName: string, overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId,
    taskId: `task-${agentId}`,
    taskName,
    events: [],
    anomaly: {
      agentId,
      type: 'needs_input',
      severity: 'warning',
      explanation: 'waiting on you',
      detectedAt: new Date(),
    },
    cwd: '/home/user/projects/demo',
    taskStatus: 'inProgress',
    ...overrides,
  };
}

function makeRunningAgent(agentId: string, taskName: string, overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId,
    taskId: `task-${agentId}`,
    taskName,
    events: [],
    anomaly: null,
    cwd: '/tmp/projects/demo',
    taskStatus: 'inProgress',
    startedAt: '2026-06-20T10:00:00.000Z',
    ...overrides,
  };
}

function makeCompletedAgent(agentId: string, taskName: string, overrides: Partial<AgentState> = {}): AgentState {
  return {
    agentId,
    taskId: `task-${agentId}`,
    taskName,
    events: [],
    anomaly: null,
    cwd: '/tmp/kookr',
    taskStatus: 'completed',
    finishedAt: '2026-06-20T10:00:00.000Z',
    agentType: 'claude-code',
    ...overrides,
  };
}

function seedRecentPlaybooks(keys: string[]): void {
  localStorage.setItem('kookr:recentPlaybooks', JSON.stringify(keys));
}

function seedPinnedPlaybooks(keys: string[]): void {
  localStorage.setItem('kookr:pinnedPlaybooks', JSON.stringify(keys));
}

function makeSchedule(overrides: Partial<ScheduleResponse> = {}): ScheduleResponse {
  return {
    id: overrides.id ?? 'sched-1',
    name: overrides.name ?? 'Nightly sweep',
    enabled: overrides.enabled ?? true,
    cron: '0 3 * * *',
    playbook: { path: '/p.md', parameters: {} },
    cwd: '/repo',
    agentType: 'claude-code',
    executionLedger: [],
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    nextRunAt: '2026-06-20T10:12:00.000Z',
    cronDescription: 'every day at 3:00',
    ...overrides,
  };
}

function samplePlaybook(overrides: Partial<Playbook> = {}): Playbook {
  return {
    id: 'deploy.md',
    name: 'Deploy to prod',
    description: 'Ship it',
    parameters: [],
    checklist: [],
    tags: [],
    body: 'Deploy.',
    sourceCwd: '/project',
    scope: 'project',
    ...overrides,
  };
}

describe('OverviewEmptyState', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    vi.mocked(openOnboardingTour).mockClear();
    vi.mocked(getTask).mockReset();
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  function render(props: Partial<React.ComponentProps<typeof OverviewEmptyState>> = {}) {
    act(() => {
      root.render(React.createElement(OverviewEmptyState, {
        waiting: [],
        running: [],
        completed: [],
        onLaunch: vi.fn(),
        ...props,
      }));
    });
  }

  test('renders aggregate counts for running / needs input / completed', () => {
    render({
      waiting: [makeWaitingAgent('agent-1', 'Fix the build')],
      running: [
        makeRunningAgent('run-1', 'Watch logs'),
        makeRunningAgent('run-2', 'Ship the dashboard'),
        makeRunningAgent('run-3', 'Keep the worker warm'),
      ],
      completed: [
        makeCompletedAgent('done-1', 'Ship the fix'),
        makeCompletedAgent('done-2', 'Tidy the changelog'),
      ],
    });

    const counts = Array.from(container.querySelectorAll('.overview-count')).map((el) => ({
      value: el.querySelector('.overview-count-value')?.textContent,
      label: el.querySelector('.overview-count-label')?.textContent,
    }));
    expect(counts).toEqual([
      { value: '3', label: 'running' },
      { value: '1', label: 'needs input' },
      { value: '2', label: 'finished' },
    ]);
  });

  test('lists waiting tasks and clicking a row selects that agent', () => {
    const waiting = [
      makeWaitingAgent('agent-1', 'Fix the build'),
      makeWaitingAgent('agent-2', 'Review the diff'),
    ];
    useKookrStore.setState({ agents: waiting });
    render({ waiting });

    expect(container.textContent).toContain('Waiting on you');
    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('.overview-waiting-row'));
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Fix the build');
    expect(rows[1].textContent).toContain('Review the diff');

    act(() => {
      rows[1].click();
    });
    expect(useKookrStore.getState().selectedAgentId).toBe('agent-2');
  });

  test('shows signal wait age from pendingSignal when anomaly was re-stamped', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-11T18:57:00Z'));
    const waiting = [
      makeWaitingAgent('agent-1', 'Review the completed task', {
        anomaly: {
          agentId: 'agent-1',
          type: 'needs_input',
          severity: 'warning',
          explanation: 'waiting on you',
          detectedAt: new Date('2026-06-11T18:49:00Z'),
        },
        pendingSignal: {
          kind: 'completion_ready',
          raisedAt: '2026-06-07T22:47:00Z',
        },
        turnState: 'completed_turn',
      }),
    ];

    render({ waiting });

    expect(container.querySelector('.overview-waiting-row')?.textContent).toContain('waiting 3d');
  });

  test('shows the no-agents message when there is nothing at all', () => {
    render();

    expect(container.textContent).toContain('No agents running.');
    expect(container.querySelector('.overview-waiting')).toBeNull();
    expect(container.querySelector('[data-testid="overview-running"]')).toBeNull();
    expect(container.textContent).not.toContain('Running');
  });

  test('shows the all-clear message when agents run but none need input', () => {
    render({
      running: [
        makeRunningAgent('run-1', 'Watch logs'),
        makeRunningAgent('run-2', 'Ship the dashboard'),
      ],
    });

    expect(container.textContent).toContain('All clear — agents working autonomously.');
  });

  test('lists running tasks and clicking a row selects that agent', () => {
    const running = [
      makeRunningAgent('run-1', 'Watch logs'),
      makeRunningAgent('run-2', 'Ship the dashboard'),
    ];
    useKookrStore.setState({ agents: running });
    render({ running });

    const section = container.querySelector('[data-testid="overview-running"]');
    expect(section).not.toBeNull();
    expect(container.textContent).toContain('Running');
    const rows = Array.from(section?.querySelectorAll<HTMLButtonElement>('.overview-waiting-row') ?? []);
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Watch logs');
    expect(rows[0].textContent).toContain('demo');
    expect(rows[1].textContent).toContain('Ship the dashboard');
    expect(section?.textContent).not.toContain('Relaunch');

    act(() => {
      rows[1].click();
    });
    expect(useKookrStore.getState().selectedAgentId).toBe('run-2');
    expect(useKookrStore.getState().selectedTaskId).toBe('task-run-2');
  });

  test('hides the Running block when no healthy agents are live', () => {
    render({ waiting: [makeWaitingAgent('agent-1', 'Fix the build')] });

    expect(container.querySelector('[data-testid="overview-running"]')).toBeNull();
    expect(container.textContent).toContain('Waiting on you');
    expect(container.textContent).toContain('Fix the build');
    expect(container.querySelectorAll('.overview-waiting-row')).toHaveLength(1);
  });

  test('caps the Running list at six and points overflow at the healthy rail', () => {
    render({
      running: Array.from({ length: OVERVIEW_RUNNING_LIMIT + 2 }, (_, i) =>
        makeRunningAgent(`run-${i}`, `Live task ${i}`),
      ),
    });

    const section = container.querySelector('[data-testid="overview-running"]');
    expect(section?.querySelectorAll('.overview-waiting-row')).toHaveLength(OVERVIEW_RUNNING_LIMIT);
    expect(container.textContent).toContain('Live task 0');
    expect(container.textContent).toContain(`Live task ${OVERVIEW_RUNNING_LIMIT - 1}`);
    expect(container.textContent).not.toContain(`Live task ${OVERVIEW_RUNNING_LIMIT}`);
    expect(container.textContent).toContain('+2 more in Working');
    expect(section?.querySelector('.overview-waiting-more')?.tagName).toBe('P');
    expect(section?.textContent).not.toContain('Relaunch');
  });

  test('does not show an overflow line when exactly six running tasks exist', () => {
    render({
      running: Array.from({ length: OVERVIEW_RUNNING_LIMIT }, (_, i) =>
        makeRunningAgent(`run-${i}`, `Live task ${i}`),
      ),
    });

    const section = container.querySelector('[data-testid="overview-running"]');
    expect(section?.querySelectorAll('.overview-waiting-row')).toHaveLength(OVERVIEW_RUNNING_LIMIT);
    expect(container.textContent).not.toContain('more in Working');
  });

  test('running overflow is a button that calls onExpandHealthy when more than six running tasks exist (issue #3406)', () => {
    const onExpandHealthy = vi.fn();
    render({
      running: Array.from({ length: OVERVIEW_RUNNING_LIMIT + 1 }, (_, i) =>
        makeRunningAgent(`run-${i}`, `Live task ${i}`),
      ),
      onExpandHealthy,
    });

    const overflow = container.querySelector<HTMLButtonElement>('[data-testid="overview-running-overflow"]');
    expect(overflow?.tagName).toBe('BUTTON');
    expect(overflow?.textContent).toBe('+1 more in Working');
    expect(overflow?.getAttribute('aria-label')).toBe('+1 more in Working. Show working tasks');

    act(() => {
      overflow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onExpandHealthy).toHaveBeenCalledOnce();
  });

  test('does not render the running overflow control when six or fewer running tasks exist, even with an opener (issue #3406)', () => {
    const onExpandHealthy = vi.fn();
    render({
      running: Array.from({ length: OVERVIEW_RUNNING_LIMIT }, (_, i) =>
        makeRunningAgent(`run-${i}`, `Live task ${i}`),
      ),
      onExpandHealthy,
    });

    expect(container.querySelector('[data-testid="overview-running-overflow"]')).toBeNull();
    expect(container.textContent).not.toContain('more in Working');
    expect(onExpandHealthy).not.toHaveBeenCalled();
  });

  test('omits the running duration when startedAt is missing', () => {
    render({
      running: [makeRunningAgent('run-1', 'Watch logs', { startedAt: undefined })],
    });

    const row = container.querySelector('[data-testid="overview-running"] .overview-waiting-row');
    expect(row?.textContent).toContain('Watch logs');
    expect(row?.textContent).toContain('demo');
    expect(row?.textContent).not.toMatch(/running /);
  });

  test('shows how long a running task has been live', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-20T10:12:00.000Z'));
    render({
      running: [makeRunningAgent('run-1', 'Watch logs', { startedAt: '2026-06-20T10:00:00.000Z' })],
    });

    expect(container.querySelector('[data-testid="overview-running"]')?.textContent).toContain('running 12m');
  });

  describe('per-row dollars-per-hour (#3279)', () => {
    const usage = (costUsd: number): AgentState['tokenUsage'] => ({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd,
    });

    test('shows compact $/h next to duration on each running row after two minutes with positive cost', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-20T11:00:00.000Z'));
      render({
        running: [
          makeRunningAgent('run-1', 'Watch logs', {
            startedAt: '2026-06-20T10:00:00.000Z',
            tokenUsage: usage(4),
          }),
          makeRunningAgent('run-2', 'Ship the dashboard', {
            startedAt: '2026-06-20T10:00:00.000Z',
            tokenUsage: usage(2),
          }),
        ],
      });

      const rows = Array.from(
        container.querySelectorAll<HTMLButtonElement>(
          '[data-testid="overview-running"] .overview-waiting-row',
        ),
      );
      expect(rows).toHaveLength(2);
      expect(rows[0].textContent).toContain('running 1h 0m');
      expect(rows[0].textContent).toContain('$4.00/h');
      expect(rows[1].textContent).toContain('running 1h 0m');
      expect(rows[1].textContent).toContain('$2.00/h');
      const rates = Array.from(
        container.querySelectorAll('[data-testid="overview-running-cost-rate"]'),
      ).map((el) => el.textContent);
      expect(rates).toEqual(['$4.00/h', '$2.00/h']);
    });

    test('omits the rate when the session is younger than two minutes', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-20T10:01:59.000Z'));
      render({
        running: [
          makeRunningAgent('run-1', 'Watch logs', {
            startedAt: '2026-06-20T10:00:00.000Z',
            tokenUsage: usage(4),
          }),
        ],
      });

      const row = container.querySelector('[data-testid="overview-running"] .overview-waiting-row');
      expect(row?.textContent).toContain('running 1m');
      expect(row?.textContent).not.toMatch(/\/h/);
      expect(container.querySelector('[data-testid="overview-running-cost-rate"]')).toBeNull();
    });

    test('omits the rate when cost is missing or zero, even after two minutes', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-20T11:00:00.000Z'));
      render({
        running: [
          makeRunningAgent('run-1', 'Watch logs', { startedAt: '2026-06-20T10:00:00.000Z' }),
          makeRunningAgent('run-2', 'Ship the dashboard', {
            startedAt: '2026-06-20T10:00:00.000Z',
            tokenUsage: usage(0),
          }),
        ],
      });

      const rows = Array.from(
        container.querySelectorAll('[data-testid="overview-running"] .overview-waiting-row'),
      );
      expect(rows[0].textContent).toContain('running 1h 0m');
      expect(rows[0].textContent).not.toMatch(/\/h/);
      expect(rows[1].textContent).toContain('running 1h 0m');
      expect(rows[1].textContent).not.toMatch(/\/h/);
      expect(container.querySelector('[data-testid="overview-running-cost-rate"]')).toBeNull();
    });
  });

  test('leaves the waiting list and first-run links alone when both waiting and running exist', () => {
    const waiting = [makeWaitingAgent('agent-1', 'Fix the build')];
    const running = [makeRunningAgent('run-1', 'Watch logs')];
    render({ waiting, running });

    expect(container.textContent).toContain('Waiting on you');
    expect(container.textContent).toContain('Fix the build');
    expect(container.textContent).toContain('Watch logs');
    expect(container.querySelector('.overview-tour-reentry')).toBeNull();
    expect(container.textContent).not.toContain('Getting Started');
    expect(container.textContent).not.toContain('Check setup');
  });

  test('first-run empty state shows a Take the tour affordance that reopens the tour', () => {
    render();

    const tourLink = Array.from(container.querySelectorAll<HTMLButtonElement>('button.overview-tour-link'))
      .find((el) => el.textContent?.includes('Take the tour'));
    expect(tourLink).toBeDefined();
    expect(container.querySelector('.overview-tour-reentry')?.textContent).toContain('New to Kookr?');

    act(() => {
      tourLink?.click();
    });
    expect(openOnboardingTour).toHaveBeenCalledTimes(1);
  });

  test('first-run empty state shows Getting Started and Check setup next to Take the tour', () => {
    const onCheckSetup = vi.fn();
    render({ onCheckSetup });

    const gettingStarted = Array.from(
      container.querySelectorAll<HTMLAnchorElement>('a.overview-tour-link'),
    ).find((el) => el.textContent?.includes('Getting Started'));
    expect(gettingStarted).toBeDefined();
    expect(gettingStarted?.textContent).toContain('Getting Started');
    expect(GETTING_STARTED_GUIDE_URL).toBe(
      'https://github.com/kookr-ai/kookr/blob/main/docs/getting-started.md',
    );
    expect(gettingStarted?.href).toBe(GETTING_STARTED_GUIDE_URL);
    expect(gettingStarted?.target).toBe('_blank');
    expect(gettingStarted?.rel).toBe('noopener noreferrer');

    const checkSetup = Array.from(container.querySelectorAll<HTMLButtonElement>('button.overview-tour-link'))
      .find((el) => el.textContent?.includes('Check setup'));
    expect(checkSetup).toBeDefined();
    expect(container.textContent).toContain('pnpm run doctor');

    act(() => {
      checkSetup?.click();
    });
    expect(onCheckSetup).toHaveBeenCalledTimes(1);
  });

  test('first-run empty state links the narrated demo, reusing the shared URL constant', () => {
    render();

    const demoLink = container.querySelector<HTMLAnchorElement>(
      'a[data-testid="overview-demo-link"]',
    );
    expect(demoLink).not.toBeNull();
    expect(demoLink?.textContent).toContain('Watch the 2-minute demo');
    // Reuse the exported constant rather than a fresh hard-coded URL: pin the
    // constant's value AND the rendered href, so a wrong/empty constant is caught.
    expect(NARRATED_DEMO_YOUTUBE_URL).toBe('https://youtu.be/DHZrO8T_6Xg');
    expect(demoLink?.href).toBe(NARRATED_DEMO_YOUTUBE_URL);
    expect(demoLink?.target).toBe('_blank');
    expect(demoLink?.rel).toBe('noopener noreferrer');
    // The demo link lives inside the first-run "New to Kookr?" row.
    const reentryRow = container.querySelector('.overview-tour-reentry');
    expect(reentryRow?.contains(demoLink)).toBe(true);
  });

  test('does not link the narrated demo once any task exists', () => {
    render({ waiting: [makeWaitingAgent('agent-1', 'Fix the build')] });

    expect(
      container.querySelector('a[data-testid="overview-demo-link"]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('Watch the 2-minute demo');
  });

  test('does not show the first-run setup links in the returning-empty all-clear branch', () => {
    render({
      running: [
        makeRunningAgent('run-1', 'Watch logs'),
        makeRunningAgent('run-2', 'Ship the dashboard'),
      ],
    });

    expect(container.textContent).toContain('All clear — agents working autonomously.');
    expect(container.querySelector('.overview-tour-reentry')).toBeNull();
    expect(container.querySelector('.overview-tour-link')).toBeNull();
    expect(container.textContent).not.toContain('Getting Started');
    expect(container.textContent).not.toContain('Check setup');
    expect(container.textContent).not.toContain('pnpm run doctor');
  });

  test('does not show the first-run setup links when only completed agents remain', () => {
    render({ completed: [makeCompletedAgent('done-1', 'Ship the fix')] });

    expect(container.textContent).toContain('All clear — agents working autonomously.');
    expect(container.querySelector('.overview-tour-link')).toBeNull();
    expect(container.textContent).not.toContain('Getting Started');
    expect(container.textContent).not.toContain('Check setup');
  });

  describe('first-run starter prompts (#3397)', () => {
    test('empty overview shows the three existing starter prompts as sibling chips', () => {
      render();

      const group = container.querySelector('[data-testid="overview-sample-prompts"] .sample-prompt-chips');
      expect(group?.getAttribute('aria-label')).toBe('Starter prompts');
      const chips = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-sample-prompt"]'),
      );
      expect(chips).toHaveLength(SAMPLE_LAUNCH_PROMPTS.length);
      expect(chips.map((chip) => chip.textContent)).toEqual(
        SAMPLE_LAUNCH_PROMPTS.map((sample) => sample.label),
      );

      const reentry = container.querySelector('.overview-tour-reentry');
      expect(reentry).not.toBeNull();
      for (const chip of chips) {
        expect(reentry?.contains(chip)).toBe(false);
        expect(chip.getAttribute('aria-label')).toBeNull();
        expect(chip.textContent).toBe(chip.textContent?.trim() ?? '');
      }
    });

    test('clicking a chip calls onLaunchSample with that prompt, not onLaunch', () => {
      const onLaunch = vi.fn();
      const onLaunchSample = vi.fn();
      render({ onLaunch, onLaunchSample });

      const sample = SAMPLE_LAUNCH_PROMPTS[1];
      const chip = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-sample-prompt"]'),
      ).find((button) => button.textContent === sample.label);
      expect(chip).toBeDefined();

      act(() => {
        chip?.click();
      });
      expect(onLaunchSample).toHaveBeenCalledTimes(1);
      expect(onLaunchSample).toHaveBeenCalledWith(sample.prompt);
      expect(onLaunch).not.toHaveBeenCalled();
    });

    test('does not show starter chips once a waiting task exists', () => {
      render({ waiting: [makeWaitingAgent('agent-1', 'Fix the build')] });

      expect(container.querySelector('[data-testid="overview-sample-prompts"]')).toBeNull();
      expect(container.querySelector('[data-testid="overview-sample-prompt"]')).toBeNull();
    });

    test('does not show starter chips once a running task exists', () => {
      render({ running: [makeRunningAgent('run-1', 'Watch logs')] });

      expect(container.querySelector('[data-testid="overview-sample-prompts"]')).toBeNull();
      expect(container.textContent).not.toContain('Review the latest diff');
    });

    test('does not show starter chips once a completed task exists', () => {
      render({ completed: [makeCompletedAgent('done-1', 'Ship the fix')] });

      expect(container.querySelector('[data-testid="overview-sample-prompts"]')).toBeNull();
      expect(container.textContent).not.toContain('Run tests and fix failures');
    });
  });

  test('keyboard hint includes the command palette and quick launch shortcuts', () => {
    const originalPlatform = navigator.platform;
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'Linux x86_64' });
    render();

    const hint = container.querySelector('.detail-empty-hint');
    expect(hint?.textContent).toContain('palette');
    expect(hint?.textContent).toContain('quick launch');
    const keys = Array.from(hint?.querySelectorAll('kbd') ?? []).map((el) => el.textContent);
    expect(keys).toContain('Ctrl');
    expect(keys).toContain('K');
    expect(keys).not.toContain('⌘K');

    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    render();
    const macHint = container.querySelector('.detail-empty-hint');
    const macKeys = Array.from(macHint?.querySelectorAll('kbd') ?? []).map((el) => el.textContent);
    // Palette chord is the single-glyph ⌘K (not Ctrl+K); other bindings may still use Ctrl.
    expect(macKeys[0]).toBe('⌘K');
    expect(macHint?.textContent).toMatch(/⌘K.*palette/);

    Object.defineProperty(navigator, 'platform', { configurable: true, value: originalPlatform });
  });

  test('voice hint only appears when speech-to-text is configured', () => {
    render();
    expect(container.querySelector('.detail-empty-hint')?.textContent).not.toContain('voice');

    useKookrStore.setState({ sttUrl: 'http://localhost:9000/stt' });
    render();
    expect(container.querySelector('.detail-empty-hint')?.textContent).toContain('voice');
  });

  test('keeps first-run setup links when recents exist and no task has been created', () => {
    seedRecentPlaybooks(['/project::deploy.md']);
    render();

    expect(container.querySelector('[data-testid="overview-recent-playbooks"]')).not.toBeNull();
    expect(container.querySelector('.overview-tour-reentry')?.textContent).toContain('New to Kookr?');
    expect(container.textContent).toContain('Take the tour');
    expect(container.textContent).toContain('Getting Started');
    expect(container.textContent).toContain('Check setup');
  });

  test('does not show a recents heading when PlaybookUsageTracker is empty', () => {
    render();

    expect(container.querySelector('[data-testid="overview-recent-playbooks"]')).toBeNull();
    expect(container.textContent).not.toContain('Recent playbooks');
    expect(container.querySelector('[data-testid="overview-pinned-playbooks"]')).toBeNull();
    expect(container.textContent).not.toContain('Pinned playbooks');
  });

  test('shows pinned playbook chips when only pins exist', () => {
    seedPinnedPlaybooks(['/project::deploy.md', '/project::review.md']);
    useKookrStore.setState({ playbooks: [samplePlaybook()] });
    const onLaunchPlaybooks = vi.fn();
    render({ onLaunchPlaybooks });

    expect(container.querySelector('[data-testid="overview-recent-playbooks"]')).toBeNull();
    expect(container.textContent).not.toContain('Recent playbooks');
    expect(container.textContent).toContain('Pinned playbooks');
    const chips = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-pinned-playbook"]'));
    expect(chips.map((chip) => chip.textContent)).toEqual(['Deploy to prod', 'review']);

    act(() => {
      chips[0].click();
    });
    expect(onLaunchPlaybooks).toHaveBeenCalledTimes(1);
    // Preselect by stable playbook id, never the display label or usage key.
    expect(onLaunchPlaybooks).toHaveBeenCalledWith('deploy.md');
    expect(onLaunchPlaybooks).not.toHaveBeenCalledWith('Deploy to prod');
    expect(onLaunchPlaybooks).not.toHaveBeenCalledWith('/project::deploy.md');
  });

  test('shows up to three pinned playbooks and hides overflow', () => {
    seedPinnedPlaybooks([
      '/project::one.md',
      '/project::two.md',
      '/project::three.md',
      '/project::four.md',
    ]);
    render();

    const chips = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-pinned-playbook"]'));
    expect(chips).toHaveLength(OVERVIEW_PINNED_PLAYBOOK_LIMIT);
    expect(chips.map((chip) => chip.textContent)).toEqual(['one', 'two', 'three']);
    expect(container.textContent).not.toContain('four');
  });

  test('lists an overlapping playbook only under Pinned, not Recents', () => {
    seedPinnedPlaybooks(['/project::deploy.md', '/other::sweep.md']);
    seedRecentPlaybooks(['/project::deploy.md', '/project::review.md']);
    useKookrStore.setState({ playbooks: [samplePlaybook()] });
    render();

    const pinned = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-pinned-playbook"]'));
    const recents = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-recent-playbook"]'));
    expect(pinned.map((chip) => chip.textContent)).toEqual(['Deploy to prod', 'sweep']);
    expect(recents.map((chip) => chip.textContent)).toEqual(['review']);
    expect(recents.map((chip) => chip.dataset.playbookKey)).not.toContain('/project::deploy.md');
  });

  test('hides the recents heading when every recent playbook is also pinned', () => {
    seedPinnedPlaybooks(['/project::deploy.md']);
    seedRecentPlaybooks(['/project::deploy.md']);
    render();

    expect(container.querySelector('[data-testid="overview-pinned-playbooks"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="overview-recent-playbooks"]')).toBeNull();
    expect(container.textContent).toContain('Pinned playbooks');
    expect(container.textContent).not.toContain('Recent playbooks');
  });

  test('does not list a playbook twice when pin is a legacy bare id and recent is composite', () => {
    seedPinnedPlaybooks(['deploy.md']);
    seedRecentPlaybooks(['/project::deploy.md', '/project::review.md']);
    useKookrStore.setState({ playbooks: [samplePlaybook()] });
    render();

    const pinned = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-pinned-playbook"]'));
    const recents = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-recent-playbook"]'));
    expect(pinned.map((chip) => chip.textContent)).toEqual(['Deploy to prod']);
    expect(recents.map((chip) => chip.textContent)).toEqual(['review']);
    expect(recents.map((chip) => chip.dataset.playbookKey)).not.toContain('/project::deploy.md');
  });

  test('keeps an overflow pin out of recents while still showing a non-pinned recent', () => {
    seedPinnedPlaybooks([
      '/project::one.md',
      '/project::two.md',
      '/project::three.md',
      '/project::four.md',
    ]);
    seedRecentPlaybooks(['/project::four.md', '/project::review.md']);
    render();

    const pinned = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-pinned-playbook"]'));
    const recents = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-recent-playbook"]'));
    expect(pinned.map((chip) => chip.textContent)).toEqual(['one', 'two', 'three']);
    expect(recents.map((chip) => chip.textContent)).toEqual(['review']);
    expect(recents.map((chip) => chip.dataset.playbookKey)).not.toContain('/project::four.md');
    expect(container.textContent).not.toContain('four');
  });

  test('re-reads recents after a same-tab launch updates localStorage', () => {
    seedRecentPlaybooks(['/project::old.md']);
    render({ running: [makeRunningAgent('run-1', 'Watch logs')] });
    expect(container.querySelector('[data-testid="overview-recent-playbook"]')?.textContent).toBe('old');

    seedRecentPlaybooks(['/project::new.md', '/project::old.md']);
    render({
      running: [
        makeRunningAgent('run-1', 'Watch logs'),
        makeRunningAgent('run-2', 'Ship the dashboard'),
      ],
    });
    const chips = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-recent-playbook"]'));
    expect(chips.map((chip) => chip.textContent)).toEqual(['new', 'old']);
  });

  test('shows up to three recent playbooks and calls onLaunchPlaybooks', () => {
    seedRecentPlaybooks([
      '/project::deploy.md',
      '/project::review.md',
      '/other::sweep.md',
      '/other::extra.md',
    ]);
    useKookrStore.setState({ playbooks: [samplePlaybook()] });
    const onLaunchPlaybooks = vi.fn();
    render({ onLaunchPlaybooks });

    const chips = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="overview-recent-playbook"]'));
    expect(container.textContent).toContain('Recent playbooks');
    expect(chips).toHaveLength(OVERVIEW_RECENT_PLAYBOOK_LIMIT);
    expect(chips.map((chip) => chip.textContent)).toEqual([
      'Deploy to prod',
      'review',
      'sweep',
    ]);
    expect(chips[0].dataset.playbookKey).toBe('/project::deploy.md');

    act(() => {
      chips[0].click();
    });
    expect(onLaunchPlaybooks).toHaveBeenCalledTimes(1);
    expect(onLaunchPlaybooks).toHaveBeenCalledWith('deploy.md');
    expect(onLaunchPlaybooks).not.toHaveBeenCalledWith('Deploy to prod');
    expect(onLaunchPlaybooks).not.toHaveBeenCalledWith('/project::deploy.md');
  });

  test('missing catalog chip calls onLaunchPlaybooks without a preselect id', () => {
    seedPinnedPlaybooks(['/project::gone.md']);
    seedRecentPlaybooks(['/project::review.md']);
    useKookrStore.setState({ playbooks: [samplePlaybook()] });
    const onLaunchPlaybooks = vi.fn();
    render({ onLaunchPlaybooks });

    const pinned = container.querySelector<HTMLButtonElement>('[data-testid="overview-pinned-playbook"]');
    const recent = container.querySelector<HTMLButtonElement>('[data-testid="overview-recent-playbook"]');
    expect(pinned?.textContent).toBe('gone');
    expect(recent?.textContent).toBe('review');

    act(() => {
      pinned?.click();
    });
    act(() => {
      recent?.click();
    });
    expect(onLaunchPlaybooks).toHaveBeenCalledTimes(2);
    expect(onLaunchPlaybooks).toHaveBeenNthCalledWith(1, 'gone.md');
    expect(onLaunchPlaybooks).toHaveBeenNthCalledWith(2, 'review.md');
    expect(onLaunchPlaybooks).not.toHaveBeenCalledWith('gone');
    expect(onLaunchPlaybooks).not.toHaveBeenCalledWith('review');
  });

  test('passes the playbook id when the catalog has not loaded yet', () => {
    seedRecentPlaybooks(['/project::deploy.md']);
    useKookrStore.setState({ playbooks: [] });
    const onLaunchPlaybooks = vi.fn();
    render({ onLaunchPlaybooks });

    const chip = container.querySelector<HTMLButtonElement>('[data-testid="overview-recent-playbook"]');
    act(() => {
      chip?.click();
    });
    expect(onLaunchPlaybooks).toHaveBeenCalledWith('deploy.md');
  });

  test('passes the playbook id even when the catalog entry is a different source cwd', () => {
    seedPinnedPlaybooks(['/project::deploy.md']);
    useKookrStore.setState({
      playbooks: [samplePlaybook({ sourceCwd: '/other' })],
    });
    const onLaunchPlaybooks = vi.fn();
    render({ onLaunchPlaybooks });

    const chip = container.querySelector<HTMLButtonElement>('[data-testid="overview-pinned-playbook"]');
    act(() => {
      chip?.click();
    });
    expect(onLaunchPlaybooks).toHaveBeenCalledWith('deploy.md');
  });

  test('recent playbooks stay visible after tasks exist and leave first-run links alone', () => {
    seedRecentPlaybooks(['legacy-bare.md']);
    render({
      running: [
        makeRunningAgent('run-1', 'Watch logs'),
        makeRunningAgent('run-2', 'Ship the dashboard'),
      ],
    });

    expect(container.textContent).toContain('All clear — agents working autonomously.');
    expect(container.querySelector('[data-testid="overview-recent-playbooks"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="overview-recent-playbook"]')?.textContent).toBe('legacy-bare');
    expect(container.querySelector('.overview-tour-reentry')).toBeNull();
    expect(container.textContent).not.toContain('Getting Started');
  });

  test('shows the soonest enabled schedule name and a relative next-fire time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-20T10:00:00.000Z'));
    useKookrStore.setState({
      schedules: [makeSchedule({ name: 'Nightly sweep', nextRunAt: '2026-06-20T10:12:00.000Z' })],
    });
    render();

    const section = container.querySelector('[data-testid="overview-next-schedule"]');
    expect(section).not.toBeNull();
    expect(section?.querySelector('h3')?.textContent).toBe('Next scheduled');
    expect(section?.textContent).toContain('Nightly sweep');
    expect(section?.textContent).toContain('in 12m');
    expect(section?.textContent).not.toContain('Next:');
    expect(container.querySelector('[data-testid="overview-next-schedule-row"]')?.getAttribute('aria-label'))
      .toBe('Open schedules: Nightly sweep, in 12m');
  });

  test('renders Schedules inactive when an enabled schedule has no nextRunAt', () => {
    useKookrStore.setState({
      schedules: [makeSchedule({ name: 'Unscheduled job', enabled: true, nextRunAt: null })],
    });
    render();

    const section = container.querySelector('[data-testid="overview-next-schedule"]');
    expect(section?.querySelector('h3')?.textContent).toBe('Schedules inactive');
  });

  test('hides the next-schedule row when the store has no schedules', () => {
    useKookrStore.setState({ schedules: [] });
    render();

    expect(container.querySelector('[data-testid="overview-next-schedule"]')).toBeNull();
    expect(container.textContent).not.toContain('Next scheduled');
  });

  test('first-run empty state shows Create a schedule and opens the schedules dialog', () => {
    const onOpenSchedules = vi.fn();
    useKookrStore.setState({ schedules: [] });
    render({ onOpenSchedules });

    const cta = container.querySelector<HTMLButtonElement>('[data-testid="overview-create-schedule"]');
    expect(cta).not.toBeNull();
    expect(cta?.textContent).toBe('Create a schedule');
    expect(container.textContent).toContain('No agents running.');
    expect(container.querySelector('[data-testid="overview-next-schedule"]')).toBeNull();

    act(() => {
      cta?.click();
    });
    expect(onOpenSchedules).toHaveBeenCalledTimes(1);
  });

  test('hides Create a schedule once any schedule exists', () => {
    useKookrStore.setState({
      schedules: [makeSchedule({ name: 'Nightly sweep' })],
    });
    render({ onOpenSchedules: vi.fn() });

    expect(container.querySelector('[data-testid="overview-create-schedule"]')).toBeNull();
    expect(container.textContent).not.toContain('Create a schedule');
    expect(container.querySelector('[data-testid="overview-next-schedule"]')).not.toBeNull();
  });

  test('hides Create a schedule once any task exists even with an empty schedule list', () => {
    useKookrStore.setState({ schedules: [] });
    render({
      running: [makeRunningAgent('run-1', 'Watch logs')],
      onOpenSchedules: vi.fn(),
    });

    expect(container.querySelector('[data-testid="overview-create-schedule"]')).toBeNull();
    expect(container.textContent).not.toContain('Create a schedule');
  });

  test('hides Create a schedule when only completed tasks remain and the schedule list is empty', () => {
    useKookrStore.setState({ schedules: [] });
    render({
      completed: [makeCompletedAgent('done-1', 'Ship the fix')],
      onOpenSchedules: vi.fn(),
    });

    expect(container.textContent).toContain('All clear — agents working autonomously.');
    expect(container.querySelector('[data-testid="overview-create-schedule"]')).toBeNull();
    expect(container.textContent).not.toContain('Create a schedule');
  });

  test('labels a disabled schedule paused instead of a next-fire time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-20T10:00:00.000Z'));
    useKookrStore.setState({
      schedules: [makeSchedule({
        name: 'Paused nightly',
        enabled: false,
        nextRunAt: '2026-06-20T10:12:00.000Z',
      })],
    });
    render();

    const section = container.querySelector('[data-testid="overview-next-schedule"]');
    expect(section?.querySelector('h3')?.textContent).toBe('Schedules paused');
    expect(section?.textContent).not.toContain('Next scheduled');
    const row = container.querySelector('[data-testid="overview-next-schedule-row"]');
    expect(row?.textContent).toContain('Paused nightly');
    expect(row?.textContent).toContain('paused');
    expect(row?.textContent).not.toContain('in 12m');
    expect(row?.getAttribute('aria-label'))
      .toBe('Schedules paused — open schedules: Paused nightly, paused');
  });

  test('labels an exhausted schedule exhausted instead of a next-fire time', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-20T10:00:00.000Z'));
    useKookrStore.setState({
      schedules: [makeSchedule({
        name: 'Weekly review',
        stopReason: 'trigger_limit_reached',
        nextRunAt: '2026-06-20T10:12:00.000Z',
      })],
    });
    render();

    const section = container.querySelector('[data-testid="overview-next-schedule"]');
    expect(section?.querySelector('h3')?.textContent).toBe('Schedules inactive');
    expect(section?.textContent).not.toContain('Next scheduled');
    const row = container.querySelector('[data-testid="overview-next-schedule-row"]');
    expect(row?.textContent).toContain('Weekly review');
    expect(row?.textContent).toContain('exhausted');
    expect(row?.textContent).not.toContain('in 12m');
    expect(row?.getAttribute('aria-label'))
      .toBe('Schedules inactive — open schedules: Weekly review, exhausted');
  });

  test('clicking the next-schedule row calls onOpenSchedules', () => {
    const onOpenSchedules = vi.fn();
    useKookrStore.setState({
      schedules: [makeSchedule({ name: 'Nightly sweep' })],
    });
    render({ onOpenSchedules });

    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="overview-next-schedule-row"]')?.click();
    });
    expect(onOpenSchedules).toHaveBeenCalledTimes(1);
  });

  test('does not list recently completed tasks when the completed bucket is empty', () => {
    render();

    expect(container.querySelector('[data-testid="overview-recent-completed"]')).toBeNull();
    expect(container.textContent).not.toContain('Recently finished');
    expect(container.querySelector('[data-testid="overview-completed-open"]')).toBeNull();
    expect(container.querySelector('[data-testid="overview-completed-relaunch"]')).toBeNull();
  });

  test('lists up to three most recently finished tasks by name', () => {
    render({
      completed: [
        makeCompletedAgent('old', 'Oldest done', { finishedAt: '2026-06-20T09:00:00.000Z' }),
        makeCompletedAgent('newest', 'Newest done', { finishedAt: '2026-06-20T12:00:00.000Z' }),
        makeCompletedAgent('middle', 'Middle done', { finishedAt: '2026-06-20T11:00:00.000Z' }),
        makeCompletedAgent('fourth', 'Should stay in the rail', { finishedAt: '2026-06-20T08:00:00.000Z' }),
      ],
    });

    const section = container.querySelector('[data-testid="overview-recent-completed"]');
    expect(section).not.toBeNull();
    expect(container.textContent).toContain('Recently finished');
    const names = Array.from(section?.querySelectorAll('.overview-completed-name') ?? [])
      .map((el) => el.textContent);
    expect(names).toEqual(['Newest done', 'Middle done', 'Oldest done']);
    expect(names).toHaveLength(OVERVIEW_RECENT_COMPLETED_LIMIT);
    expect(container.textContent).not.toContain('Should stay in the rail');
    expect(container.textContent).toContain('+1 more in Finished');
  });

  test('a task that did not complete says so, and a completed one stays unmarked', () => {
    const launchError = 'Agent startup UI is still blocking session kookr-1';
    render({
      completed: [
        makeCompletedAgent('ok', 'Shipped', { finishedAt: '2026-06-20T12:00:00.000Z' }),
        makeCompletedAgent('failed', 'Never ran', {
          taskStatus: 'terminated',
          launchFailure: launchError,
          finishedAt: '2026-06-20T11:00:00.000Z',
        }),
        makeCompletedAgent('stopped', 'Stopped by hand', {
          taskStatus: 'cancelled',
          finishedAt: '2026-06-20T10:00:00.000Z',
        }),
      ],
    });

    const rows = Array.from(container.querySelectorAll('.overview-completed-row')).map((row) => {
      const outcome = row.querySelector('[data-testid="overview-completed-outcome"]');
      return [outcome?.textContent, outcome?.getAttribute('title')];
    });
    expect(rows).toEqual([
      [undefined, undefined],
      ['Did not start', launchError],
      ['Cancelled', null],
    ]);
  });

  describe('completed session costs', () => {
    const usage = (costUsd?: number): AgentState['tokenUsage'] => ({
      inputTokens: 10,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      ...(costUsd === undefined ? {} : { costUsd }),
    });

    test.each([
      [12.34, '$12.34'],
      [0.0042, '$0.0042'],
    ])('shows the session total %s beside the finish time', (costUsd, expected) => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-20T10:12:00.000Z'));
      render({ completed: [makeCompletedAgent('priced', 'Priced task', {
        startedAt: '2026-06-20T09:00:00.000Z',
        tokenUsage: usage(costUsd),
      })] });

      const row = container.querySelector('.overview-completed-row');
      expect(row?.querySelector('[data-testid="overview-completed-cost"]')?.textContent).toBe(expected);
      expect(row?.querySelector('.overview-completed-meta')?.textContent).toBe(`12m ago · ${expected}`);
      expect(row?.textContent).not.toContain('/h');
    });

    test.each([undefined, usage(), usage(0)])('hides unpriced and zero-cost totals (%j)', (tokenUsage) => {
      render({ completed: [makeCompletedAgent('unpriced', 'Unpriced task', { tokenUsage })] });

      const row = container.querySelector('.overview-completed-row');
      expect(row?.querySelector('[data-testid="overview-completed-cost"]')).toBeNull();
      expect(row?.textContent).not.toContain('$');
    });

    test('shows a known total even without a finish time', () => {
      render({ completed: [makeCompletedAgent('priced', 'Priced task', {
        finishedAt: undefined,
        tokenUsage: usage(3.5),
      })] });

      expect(container.querySelector('.overview-completed-meta')?.textContent).toBe('$3.50');
    });
  });

  test('does not show an overflow line when exactly three completed tasks exist', () => {
    render({
      completed: [
        makeCompletedAgent('a', 'First', { finishedAt: '2026-06-20T12:00:00.000Z' }),
        makeCompletedAgent('b', 'Second', { finishedAt: '2026-06-20T11:00:00.000Z' }),
        makeCompletedAgent('c', 'Third', { finishedAt: '2026-06-20T10:00:00.000Z' }),
      ],
    });

    expect(container.querySelectorAll('.overview-completed-name')).toHaveLength(3);
    expect(container.textContent).not.toContain('more in Finished');
  });

  test('overflow is a button that calls onExpandCompleted when more than three completed tasks exist (issue #3392)', () => {
    const onExpandCompleted = vi.fn();
    const onOpenSchedules = vi.fn();
    render({
      completed: [
        makeCompletedAgent('a', 'First', { finishedAt: '2026-06-20T12:00:00.000Z' }),
        makeCompletedAgent('b', 'Second', { finishedAt: '2026-06-20T11:00:00.000Z' }),
        makeCompletedAgent('c', 'Third', { finishedAt: '2026-06-20T10:00:00.000Z' }),
        makeCompletedAgent('d', 'Fourth', { finishedAt: '2026-06-20T09:00:00.000Z' }),
      ],
      onExpandCompleted,
      onOpenSchedules,
    });

    const overflow = container.querySelector<HTMLButtonElement>('[data-testid="overview-completed-overflow"]');
    expect(overflow?.tagName).toBe('BUTTON');
    expect(overflow?.textContent).toBe('+1 more in Finished');
    expect(overflow?.getAttribute('aria-label')).toBe(
      '+1 more in Finished. Show finished tasks',
    );

    act(() => {
      overflow!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(onExpandCompleted).toHaveBeenCalledOnce();
    expect(onOpenSchedules).not.toHaveBeenCalled();
  });

  test('does not render the overflow control when three or fewer completed tasks exist, even with an opener', () => {
    const onExpandCompleted = vi.fn();
    render({
      completed: [
        makeCompletedAgent('a', 'First', { finishedAt: '2026-06-20T12:00:00.000Z' }),
        makeCompletedAgent('b', 'Second', { finishedAt: '2026-06-20T11:00:00.000Z' }),
        makeCompletedAgent('c', 'Third', { finishedAt: '2026-06-20T10:00:00.000Z' }),
      ],
      onExpandCompleted,
    });

    expect(container.querySelector('[data-testid="overview-completed-overflow"]')).toBeNull();
    expect(container.textContent).not.toContain('more in Finished');
    expect(onExpandCompleted).not.toHaveBeenCalled();
  });

  test('isolated overview still renders a non-button overflow without App wiring', () => {
    render({
      completed: [
        makeCompletedAgent('a', 'First', { finishedAt: '2026-06-20T12:00:00.000Z' }),
        makeCompletedAgent('b', 'Second', { finishedAt: '2026-06-20T11:00:00.000Z' }),
        makeCompletedAgent('c', 'Third', { finishedAt: '2026-06-20T10:00:00.000Z' }),
        makeCompletedAgent('d', 'Fourth', { finishedAt: '2026-06-20T09:00:00.000Z' }),
      ],
    });

    const overflow = container.querySelector('.overview-completed .overview-waiting-more');
    expect(overflow).not.toBeNull();
    expect(overflow?.tagName).toBe('P');
    expect(overflow?.textContent).toBe('+1 more in Finished');
    expect(container.querySelector('[data-testid="overview-completed-overflow"]')).toBeNull();
  });

  test('Open selects the completed task from the overview', () => {
    const completed = [makeCompletedAgent('done-1', 'Ship the fix')];
    useKookrStore.setState({ agents: completed });
    render({ completed });

    const open = container.querySelector<HTMLButtonElement>('[data-testid="overview-completed-open"]');
    expect(open).not.toBeNull();
    expect(open?.getAttribute('aria-label')).toBe('Open Ship the fix');
    act(() => {
      open?.click();
    });
    expect(useKookrStore.getState().selectedAgentId).toBe('done-1');
    expect(useKookrStore.getState().selectedTaskId).toBe('task-done-1');
  });

  test('hides Relaunch when a legacy playbook row has no task id for lineage', () => {
    render({
      completed: [makeCompletedAgent('done-1', 'Ship the fix', {
        taskId: undefined,
        playbookId: 'ship.md',
        playbookParameterValues: { repo: 'kookr-ai/kookr' },
      })],
    });

    expect(container.textContent).toContain('Ship the fix');
    expect(container.querySelector('[data-testid="overview-completed-open"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="overview-completed-relaunch"]')).toBeNull();
  });

  test('Relaunch prefills Launch with the completed task prompt, cwd, criteria, and agent type', async () => {
    vi.mocked(getTask).mockResolvedValue({
      prompt: 'Ship the dashboard next actions slice',
      cwd: '/tmp/kookr',
      criteria: 'Merged PR, tests green',
      agentType: 'claude-code',
    });
    render({
      completed: [makeCompletedAgent('done-1', 'Ship the fix', { taskId: 'task-done-1' })],
    });

    const relaunch = container.querySelector<HTMLButtonElement>('[data-testid="overview-completed-relaunch"]');
    expect(relaunch).not.toBeNull();
    expect(relaunch?.getAttribute('aria-label')).toBe('Relaunch Ship the fix');
    await act(async () => {
      relaunch?.click();
    });

    expect(getTask).toHaveBeenCalledWith('task-done-1');
    expect(useKookrStore.getState().relaunchTask).toEqual({
      sourceTaskId: 'task-done-1',
      prompt: 'Ship the dashboard next actions slice',
      cwd: '/tmp/kookr',
      criteria: 'Merged PR, tests green',
      agentType: 'claude-code',
    });
  });

  describe('recently completed evidence markers (#2851)', () => {
    function evidence(agentId = 'done-1') {
      const row = Array.from(container.querySelectorAll('.overview-completed-row')).find((el) =>
        el.querySelector('[data-testid="overview-completed-open"]'),
      );
      return {
        block: container.querySelector('[data-testid="overview-completed-evidence"]'),
        testsTag: container.querySelector('[data-testid="overview-completed-evidence-tests"]'),
        prBlock: container.querySelector('[data-testid="overview-completed-evidence-prs"]'),
        prLinks: Array.from(
          container.querySelectorAll<HTMLAnchorElement>('.overview-completed-pr-link'),
        ),
        row,
      };
    }

    test('shows no evidence markers when the completed row has no digest', () => {
      render({ completed: [makeCompletedAgent('done-1', 'Ship the fix')] });

      expect(container.querySelector('[data-testid="overview-recent-completed"]')).not.toBeNull();
      expect(evidence().block).toBeNull();
      // The row itself (name + Open) is otherwise unchanged.
      expect(container.querySelector('[data-testid="overview-completed-open"]')).not.toBeNull();
    });

    test('renders no evidence markers when the digest has only bullets/filesChanged', () => {
      render({
        completed: [
          makeCompletedAgent('done-1', 'Ship the fix', {
            completionDigest: { bullets: ['did a thing'], filesChanged: ['a.ts'] },
          }),
        ],
      });

      expect(evidence().block).toBeNull();
    });

    test('a test summary produces a neutral Tests tag — never a pass/verified claim', () => {
      render({
        completed: [
          makeCompletedAgent('done-1', 'Ship the fix', {
            completionDigest: {
              bullets: [],
              filesChanged: [],
              testSummary: '42 passed, 0 failed',
            },
          }),
        ],
      });

      const { testsTag, prBlock } = evidence();
      expect(testsTag?.textContent).toBe('Tests');
      // The full summary is available on hover but the visible label stays neutral.
      expect(testsTag?.getAttribute('title')).toBe('42 passed, 0 failed');
      expect(testsTag?.textContent).not.toMatch(/verified|passed|✓/i);
      expect(prBlock).toBeNull();
    });

    test('failing test text still shows the neutral Tests tag, not a failure/success verdict', () => {
      render({
        completed: [
          makeCompletedAgent('done-1', 'Ship the fix', {
            completionDigest: {
              bullets: [],
              filesChanged: [],
              testSummary: '3 failed, 39 passed',
            },
          }),
        ],
      });

      const { testsTag } = evidence();
      // Presence of a summary — not its content — drives the neutral label.
      expect(testsTag?.textContent).toBe('Tests');
      expect(testsTag?.getAttribute('title')).toBe('3 failed, 39 passed');
    });

    test('a whitespace-only test summary falls through to the command-based Verification evidence tag', () => {
      render({
        completed: [
          makeCompletedAgent('done-1', 'Ship the fix', {
            completionDigest: {
              bullets: [],
              filesChanged: [],
              testSummary: '   ',
              verificationCommands: ['pnpm test'],
            },
          }),
        ],
      });

      // A blank summary is not evidence; the recorded command is, so the label
      // reflects the command evidence rather than showing an empty Tests tag.
      expect(evidence().testsTag?.textContent).toBe('Verification evidence');
    });

    test('a whitespace-only test summary with no other evidence renders nothing', () => {
      render({
        completed: [
          makeCompletedAgent('done-1', 'Ship the fix', {
            completionDigest: {
              bullets: [],
              filesChanged: [],
              testSummary: '   ',
            },
          }),
        ],
      });

      expect(evidence().block).toBeNull();
    });

    test('command-only evidence (no test summary) shows a Verification evidence tag', () => {
      render({
        completed: [
          makeCompletedAgent('done-1', 'Ship the fix', {
            completionDigest: {
              bullets: [],
              filesChanged: [],
              verificationCommands: ['pnpm test', 'pnpm lint'],
            },
          }),
        ],
      });

      const { testsTag, prBlock } = evidence();
      expect(testsTag?.textContent).toBe('Verification evidence');
      expect(prBlock).toBeNull();
    });

    test('a single PR renders one actionable, accessible link labelled by number', () => {
      render({
        completed: [
          makeCompletedAgent('done-1', 'Ship the fix', {
            completionDigest: {
              bullets: [],
              filesChanged: [],
              prUrls: ['https://github.com/kookr-ai/kookr/pull/2851'],
            },
          }),
        ],
      });

      const { testsTag, prLinks } = evidence();
      expect(testsTag).toBeNull();
      expect(prLinks).toHaveLength(1);
      expect(prLinks[0].textContent).toContain('PR #2851');
      expect(prLinks[0].href).toBe('https://github.com/kookr-ai/kookr/pull/2851');
      expect(prLinks[0].target).toBe('_blank');
      expect(prLinks[0].rel).toBe('noopener noreferrer');
      // Accessible label describes the action + destination, not color alone.
      expect(prLinks[0].getAttribute('aria-label')).toBe(
        'Open PR #2851 for Ship the fix (opens in new tab)',
      );
    });

    test('multiple PRs each stay discoverable rather than collapsing to the first', () => {
      render({
        completed: [
          makeCompletedAgent('done-1', 'Ship the fix', {
            completionDigest: {
              bullets: [],
              filesChanged: [],
              prUrls: [
                'https://github.com/kookr-ai/kookr/pull/2851',
                'https://github.com/kookr-ai/kookr/pull/2862',
              ],
            },
          }),
        ],
      });

      const { prLinks } = evidence();
      expect(prLinks).toHaveLength(2);
      expect(prLinks.map((a) => a.href)).toEqual([
        'https://github.com/kookr-ai/kookr/pull/2851',
        'https://github.com/kookr-ai/kookr/pull/2862',
      ]);
      expect(prLinks.map((a) => a.textContent)).toEqual([
        expect.stringContaining('PR #2851'),
        expect.stringContaining('PR #2862'),
      ]);
    });

    test('a non-GitHub-numbered PR url falls back to a generic View PR label', () => {
      render({
        completed: [
          makeCompletedAgent('done-1', 'Ship the fix', {
            completionDigest: {
              bullets: [],
              filesChanged: [],
              prUrls: ['https://example.com/review/abc'],
            },
          }),
        ],
      });

      const { prLinks } = evidence();
      expect(prLinks).toHaveLength(1);
      expect(prLinks[0].textContent).toContain('View PR');
    });

    test('blank/whitespace PR urls are dropped so no dead link renders', () => {
      render({
        completed: [
          makeCompletedAgent('done-1', 'Ship the fix', {
            completionDigest: {
              bullets: [],
              filesChanged: [],
              prUrls: ['   '],
            },
          }),
        ],
      });

      expect(evidence().block).toBeNull();
    });

    test('caps at two evidence types: a tests tag plus PR links, and nothing more', () => {
      render({
        completed: [
          makeCompletedAgent('done-1', 'Ship the fix', {
            completionDigest: {
              bullets: [],
              filesChanged: [],
              testSummary: '10 passed',
              verificationCommands: ['pnpm test'],
              prUrls: ['https://github.com/kookr-ai/kookr/pull/2851'],
            },
          }),
        ],
      });

      const { block, testsTag, prBlock } = evidence();
      expect(testsTag?.textContent).toBe('Tests');
      expect(prBlock).not.toBeNull();
      // Exactly two evidence-type containers under the block: the tests tag and
      // the PR block. A test summary + verification commands still collapse to
      // one tests type, never two.
      expect(block?.childElementCount).toBe(2);
      expect(block?.querySelectorAll('[data-testid="overview-completed-evidence-tests"]')).toHaveLength(1);
    });

    test('terminal non-completed rows show neutral evidence with no success wording', () => {
      render({
        completed: [
          makeCompletedAgent('cancelled-1', 'Abandoned task', {
            taskStatus: 'cancelled',
            completionDigest: {
              bullets: [],
              filesChanged: [],
              testSummary: '2 failed',
              prUrls: ['https://github.com/kookr-ai/kookr/pull/2851'],
            },
          }),
        ],
      });

      const { block, testsTag, prLinks } = evidence();
      expect(block).not.toBeNull();
      // A cancelled task gains no success/delivery/merge semantics from markers.
      expect(testsTag?.textContent).toBe('Tests');
      expect(block?.textContent).not.toMatch(/verified|passed|merged|delivered/i);
      expect(prLinks).toHaveLength(1);
      expect(prLinks[0].getAttribute('aria-label')).not.toMatch(/merged|delivered/i);
    });
  });

  describe('runtime mix (#2670)', () => {
    test('tallies runtimes across every live bucket, omitting zero runtimes', () => {
      render({
        waiting: [
          makeWaitingAgent('w-1', 'Fix the build', { agentType: 'claude-code' }),
          makeWaitingAgent('w-2', 'Review the diff', { agentType: 'codex-cli' }),
        ],
        running: [
          makeRunningAgent('r-1', 'Watch logs', { agentType: 'claude-code' }),
          makeRunningAgent('r-2', 'Ship it', { agentType: 'claude-code' }),
          makeRunningAgent('r-3', 'Explore', { agentType: 'grok-build' }),
        ],
        completed: [makeCompletedAgent('c-1', 'Ship the fix', { agentType: 'codex-cli' })],
      });

      const mix = container.querySelector('[data-testid="overview-runtime-mix"]');
      // Canonical order Claude → Codex → Grok; counts span waiting + running + completed.
      expect(mix?.textContent).toBe('Claude 3 · Codex 2 · Grok 1');
    });

    test('shows a single entry when every live agent is one runtime', () => {
      render({
        waiting: [makeWaitingAgent('w-1', 'Fix the build', { agentType: 'claude-code' })],
        running: [makeRunningAgent('r-1', 'Watch logs', { agentType: 'claude-code' })],
        completed: [makeCompletedAgent('c-1', 'Ship the fix', { agentType: 'claude-code' })],
      });

      const mix = container.querySelector('[data-testid="overview-runtime-mix"]');
      expect(mix?.textContent).toBe('Claude 3');
    });

    test('surfaces an unknown/legacy agentType by its raw value, after known runtimes', () => {
      render({
        running: [
          makeRunningAgent('r-1', 'Watch logs', { agentType: 'claude-code' }),
          // Legacy value not in the known set — labelled verbatim, not dropped.
          makeRunningAgent('r-2', 'Old run', { agentType: 'gemini-cli' as AgentState['agentType'] }),
        ],
      });

      const mix = container.querySelector('[data-testid="overview-runtime-mix"]');
      expect(mix?.textContent).toBe('Claude 1 · gemini-cli 1');
    });

    test('sorts multiple unknown/legacy runtimes alphabetically after known runtimes', () => {
      render({
        running: [
          makeRunningAgent('r-1', 'Watch logs', { agentType: 'zeta-cli' as AgentState['agentType'] }),
          makeRunningAgent('r-2', 'Ship it', { agentType: 'claude-code' }),
          makeRunningAgent('r-3', 'Explore', { agentType: 'alpha-cli' as AgentState['agentType'] }),
        ],
      });

      const mix = container.querySelector('[data-testid="overview-runtime-mix"]');
      // Known runtime first; unknowns follow in alphabetical order (alpha before zeta).
      expect(mix?.textContent).toBe('Claude 1 · alpha-cli 1 · zeta-cli 1');
    });

    test('skips agents with no agentType so untyped agents never appear in the mix', () => {
      render({
        // makeWaitingAgent / makeRunningAgent leave agentType undefined by default.
        waiting: [makeWaitingAgent('w-1', 'Untyped waiting')],
        running: [
          makeRunningAgent('r-1', 'Untyped running'),
          makeRunningAgent('r-2', 'Typed running', { agentType: 'claude-code' }),
        ],
      });

      const mix = container.querySelector('[data-testid="overview-runtime-mix"]');
      // Two untyped agents are skipped; only the one typed Claude agent is tallied.
      expect(mix?.textContent).toBe('Claude 1');
    });

    test('renders no runtime mix line when every live agent lacks an agentType', () => {
      render({
        waiting: [makeWaitingAgent('w-1', 'Untyped waiting')],
        running: [makeRunningAgent('r-1', 'Untyped running')],
      });

      // Tasks exist (counts show), but no runtime is nameable → no mix line.
      expect(container.querySelector('[data-testid="overview-runtime-mix"]')).toBeNull();
    });

    test('renders no runtime mix line when there are no tasks', () => {
      render();
      expect(container.querySelector('[data-testid="overview-runtime-mix"]')).toBeNull();
    });
  });

  describe('live fleet spend (#3136)', () => {
    const usage = (costUsd: number): AgentState['tokenUsage'] => ({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd,
    });

    test('sums costUsd across every live bucket and renders the formatted total', () => {
      render({
        waiting: [makeWaitingAgent('w-1', 'Fix the build', { tokenUsage: usage(1.25) })],
        running: [
          makeRunningAgent('r-1', 'Watch logs', { tokenUsage: usage(2.5) }),
          makeRunningAgent('r-2', 'Ship it', { tokenUsage: usage(0.75) }),
        ],
        completed: [makeCompletedAgent('c-1', 'Ship the fix', { tokenUsage: usage(0.5) })],
      });

      const chip = container.querySelector('[data-testid="overview-fleet-cost"]');
      expect(chip).not.toBeNull();
      // 1.25 + 2.50 + 0.75 + 0.50 = $5.00, formatted by formatCost.
      expect(chip?.textContent).toBe('$5.00 metered');
    });

    test('is zero-safe: agents with missing or zero cost do not break the total', () => {
      render({
        waiting: [makeWaitingAgent('w-1', 'No usage at all')],
        running: [
          makeRunningAgent('r-1', 'Priced', { tokenUsage: usage(1.5) }),
          makeRunningAgent('r-2', 'Subscription, zero cost', { tokenUsage: usage(0) }),
        ],
      });

      const chip = container.querySelector('[data-testid="overview-fleet-cost"]');
      expect(chip).not.toBeNull();
      expect(chip?.textContent).toBe('$1.50 metered · 2 with no cost reported');
    });

    test('hides the chip when the total spend is zero', () => {
      render({
        running: [
          makeRunningAgent('r-1', 'Subscription', { tokenUsage: usage(0) }),
          makeRunningAgent('r-2', 'No usage'),
        ],
      });

      expect(container.querySelector('[data-testid="overview-fleet-cost"]')).toBeNull();
    });

    test('hides the chip when there are no tasks at all', () => {
      render();
      expect(container.querySelector('[data-testid="overview-fleet-cost"]')).toBeNull();
    });

    test('renders the spend chip even when no agent has a nameable runtime', () => {
      // Untyped agents produce no runtime-mix entries, but the spend chip still
      // shows because cost is independent of agentType.
      render({
        running: [makeRunningAgent('r-1', 'Untyped but metered', { tokenUsage: usage(0.5) })],
      });

      const mix = container.querySelector('[data-testid="overview-runtime-mix"]');
      expect(mix).not.toBeNull();
      expect(mix?.textContent).toBe('$0.50 metered');
      expect(container.querySelector('[data-testid="overview-fleet-cost"]')?.textContent)
        .toBe('$0.50 metered');
    });

    test('renders the runtime mix and the spend chip together, separated once', () => {
      // Both signals present at once: the cost chip trails the mix entries with
      // exactly one separator, so it never duplicates or drops the ` · ` divider
      // and always comes after the runtime tally.
      render({
        running: [
          makeRunningAgent('r-1', 'Watch logs', { agentType: 'claude-code', tokenUsage: usage(2) }),
          makeRunningAgent('r-2', 'Ship it', { agentType: 'claude-code', tokenUsage: usage(0.5) }),
        ],
      });

      const mix = container.querySelector('[data-testid="overview-runtime-mix"]');
      // Runtime tally first, then a single separator, then the summed spend chip.
      expect(mix?.textContent).toBe('Claude 2 · $2.50 metered');
      expect(container.querySelector('[data-testid="overview-fleet-cost"]')?.textContent)
        .toBe('$2.50 metered');
    });

    test('clicking a visible spend chip calls the Cost Comparison opener (issue #3391)', () => {
      const onOpenCostComparison = vi.fn();
      const onOpenSchedules = vi.fn();
      render({
        running: [makeRunningAgent('r-1', 'Watch logs', { tokenUsage: usage(1.5) })],
        onOpenCostComparison,
        onOpenSchedules,
      });

      const chip = container.querySelector<HTMLButtonElement>('[data-testid="overview-fleet-cost"]');
      expect(chip?.tagName).toBe('BUTTON');
      expect(chip?.textContent).toBe('$1.50 metered');
      expect(chip?.getAttribute('aria-label')).toBe(
        '$1.50 metered. Open Cost Comparison',
      );

      act(() => {
        chip!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });

      expect(onOpenCostComparison).toHaveBeenCalledOnce();
      expect(onOpenSchedules).not.toHaveBeenCalled();
    });

    test('isolated overview still renders a non-button spend chip without App wiring', () => {
      render({
        running: [makeRunningAgent('r-1', 'Watch logs', { tokenUsage: usage(1.5) })],
      });

      const chip = container.querySelector('[data-testid="overview-fleet-cost"]');
      expect(chip).not.toBeNull();
      expect(chip?.tagName).toBe('SPAN');
      expect(chip?.textContent).toBe('$1.50 metered');
    });

    test('does not invent a clickable chip when fleet spend is hidden', () => {
      const onOpenCostComparison = vi.fn();
      render({
        running: [makeRunningAgent('r-1', 'Subscription', { tokenUsage: usage(0) })],
        onOpenCostComparison,
      });

      expect(container.querySelector('[data-testid="overview-fleet-cost"]')).toBeNull();
      expect(onOpenCostComparison).not.toHaveBeenCalled();
    });
  });

  describe('CLI-install guidance banner (#3390)', () => {
    function launchButton(): HTMLButtonElement | undefined {
      return Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent === 'Launch New Task',
      ) as HTMLButtonElement | undefined;
    }

    test('shows the banner on the empty overview and keeps Launch enabled when no CLI is advertised', () => {
      useKookrStore.setState({ availableAgentTypes: [] });
      render();

      const banner = container.querySelector('[data-testid="cli-install-guidance-banner"]');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain('No coding-agent CLI detected');
      expect(banner?.textContent).toContain('Claude Code');
      expect(banner?.textContent).toContain('Codex');
      expect(banner?.textContent).toContain('Grok Build');
      expect(banner?.querySelector('a')?.getAttribute('href')).toBe(CLI_INSTALL_GUIDE_URL);

      const launch = launchButton();
      expect(launch).toBeDefined();
      expect(launch?.disabled).toBe(false);
      expect(banner?.id).toBe(OVERVIEW_CLI_INSTALL_BANNER_ID);
      expect(banner?.id).not.toBe(CLI_INSTALL_BANNER_ID);
      expect(launch?.getAttribute('aria-describedby')?.split(' ')).toContain(
        OVERVIEW_CLI_INSTALL_BANNER_ID,
      );
    });

    test('hides the banner when at least one CLI is advertised', () => {
      useKookrStore.setState({
        availableAgentTypes: [{ type: 'claude-code', label: 'Claude Code' }],
      });
      render();

      expect(container.querySelector('[data-testid="cli-install-guidance-banner"]')).toBeNull();
      expect(launchButton()?.disabled).toBe(false);
    });

    test('hides the banner when a waiting task exists even with no advertised CLI', () => {
      useKookrStore.setState({ availableAgentTypes: [] });
      render({ waiting: [makeWaitingAgent('agent-1', 'Fix the build')] });

      expect(container.querySelector('[data-testid="cli-install-guidance-banner"]')).toBeNull();
      expect(launchButton()?.disabled).toBe(false);
    });

    test('hides the banner when a running task exists even with no advertised CLI', () => {
      useKookrStore.setState({ availableAgentTypes: [] });
      render({ running: [makeRunningAgent('run-1', 'Watch logs')] });

      expect(container.querySelector('[data-testid="cli-install-guidance-banner"]')).toBeNull();
    });

    test('hides the banner when a completed task exists even with no advertised CLI', () => {
      useKookrStore.setState({ availableAgentTypes: [] });
      render({ completed: [makeCompletedAgent('done-1', 'Ship the fix')] });

      expect(container.querySelector('[data-testid="cli-install-guidance-banner"]')).toBeNull();
    });

    test('reacts to availableAgentTypes arriving after mount (WS snapshot path)', () => {
      useKookrStore.setState({ availableAgentTypes: [] });
      render();
      expect(container.querySelector('[data-testid="cli-install-guidance-banner"]')).not.toBeNull();

      act(() => {
        useKookrStore.setState({
          availableAgentTypes: [{ type: 'claude-code', label: 'Claude Code' }],
        });
      });

      expect(container.querySelector('[data-testid="cli-install-guidance-banner"]')).toBeNull();
      expect(launchButton()?.disabled).toBe(false);
    });
  });

  describe('waiting kind tone', () => {
    test('marks Signaled Complete rows with overview-waiting-kind--done and leaves Needs Input amber', () => {
      render({
        waiting: [
          makeWaitingAgent('done-turn', 'Finished task', { turnState: 'completed_turn' }),
          makeWaitingAgent('ask-user', 'Question task', { turnState: 'waiting_for_input' }),
        ],
      });

      const kinds = [...container.querySelectorAll('.overview-waiting-kind')];
      expect(kinds).toHaveLength(2);
      expect(kinds[0].textContent).toBe('Signaled Complete');
      expect(kinds[0].classList.contains('overview-waiting-kind--done')).toBe(true);
      expect(kinds[1].textContent).toBe('Needs Input');
      expect(kinds[1].classList.contains('overview-waiting-kind--done')).toBe(false);
    });
  });

  describe('truth-contract headline arbiter (I-08)', () => {
    test('replaces All clear with Degraded when host CPU is >= 90%', () => {
      useKookrStore.setState({
        connected: true,
        resourceStatus: {
          host: { cpuUsagePercent: 99 },
        } as ReturnType<typeof useKookrStore.getState>['resourceStatus'],
      });
      render({ running: [makeRunningAgent('run-1', 'Watch logs')] });

      const status = container.querySelector('[data-testid="overview-headline-status"]');
      expect(status?.getAttribute('data-truth-tier')).toBe('degraded');
      expect(status?.textContent).toBe('Degraded · CPU 99%');
      expect(container.textContent).not.toContain('All clear');
    });

    test('replaces All clear when Relay fails or detector is noisy via headlineSignals', () => {
      render({
        running: [makeRunningAgent('run-1', 'Watch logs')],
        headlineSignals: { relayHealthy: false, noisyDetectorRate: 0.745 },
      });

      const status = container.querySelector('[data-testid="overview-headline-status"]');
      expect(status?.getAttribute('data-truth-tier')).toBe('degraded');
      expect(status?.textContent).toBe('Degraded · Relay failing · Noisy detector 74.5%');
      expect(container.textContent).not.toContain('All clear');
    });

    test('replaces All clear when a circuit breaker is open or disconnected after live sync', () => {
      useKookrStore.setState({
        connected: false,
        serverStartedAt: '2026-06-20T09:00:00.000Z',
        circuitBreakers: [
          {
            name: 'terminal',
            state: 'open',
            failureCount: 3,
            successCount: 0,
            rejectedCalls: 1,
            tripCount: 1,
            lastFailureTime: Date.now(),
            lastStateChange: Date.now(),
            resetTimeoutMs: 30_000,
          },
        ],
      });
      render({ running: [makeRunningAgent('run-1', 'Watch logs')] });

      const status = container.querySelector('[data-testid="overview-headline-status"]');
      expect(status?.getAttribute('data-truth-tier')).toBe('degraded');
      expect(status?.textContent).toBe('Degraded · Disconnected · 1 breaker open');
      expect(container.textContent).not.toContain('All clear');
    });

    test('surfaces Critical when a critical diagnostic finding exists', () => {
      useKookrStore.setState({
        connected: true,
        diagnosticReport: {
          timestamp: Date.now(),
          findings: [
            {
              checkId: 'disk-full',
              title: 'Disk full',
              description: 'No space left',
              severity: 'critical',
              observed: 100,
              threshold: 95,
              scope: 'host',
            },
          ],
        },
      });
      render({ running: [makeRunningAgent('run-1', 'Watch logs')] });

      const status = container.querySelector('[data-testid="overview-headline-status"]');
      expect(status?.getAttribute('data-truth-tier')).toBe('critical');
      expect(status?.textContent).toBe('Critical · 1 blocking issue');
    });
  });
});
