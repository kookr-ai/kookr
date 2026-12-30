// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState } from '../../shared/contracts/agent-state.js';
import type { Playbook } from '../../shared/contracts/playbook.js';
import type { ScheduleResponse } from '../../shared/contracts/schedule.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import { SchedulesDialog } from './SchedulesDialog.js';

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  const nextData = Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  );
  useKookrStore.setState(nextData);
}

const TASK_ID = 'task-abcdef1234567890';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function makePlaybook(id: string, name: string): Playbook {
  return {
    id,
    scope: 'project',
    name,
    description: `${name} description`,
    parameters: [],
    checklist: [],
    tags: [],
  };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function changeInput(input: HTMLInputElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function makeSchedule(overrides: Partial<ScheduleResponse> = {}): ScheduleResponse {
  return {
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
    latestExecution: {
      executionToken: 'tok-1',
      evaluatedAt: '2026-01-01T09:00:00.000Z',
      triggeredAt: '2026-01-01T09:00:00.000Z',
      trigger: 'cron_due',
      taskId: TASK_ID,
      outcome: 'completed',
    },
    ...overrides,
  };
}

const EXPECTED_LABEL = `Task ${TASK_ID.slice(0, 8)}`;

function makeAgent(
  taskId: string,
  agentId = 'agent-1',
  taskStatus: AgentState['taskStatus'] = 'inProgress',
): AgentState {
  return { agentId, events: [], anomaly: null, taskId, taskStatus };
}

describe('R10.5: SchedulesDialog cwd playbook lookup ordering', () => {
  let container: HTMLDivElement;
  let root: Root;
  let lookups: Map<string, ReturnType<typeof deferred<Response>>>;

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    lookups = new Map();

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/playbooks?cwd=')) {
        const cwd = new URLSearchParams(url.split('?')[1]).get('cwd') ?? '';
        const lookup = deferred<Response>();
        lookups.set(cwd, lookup);
        return lookup.promise;
      }
      if (url === '/api/schedules') {
        return Promise.resolve(jsonResponse({
          revision: 0,
          schedules: [],
          status: {
            timezone: 'UTC',
            catchUpMode: 'auto',
            catchUpEnabled: true,
            schedulerHealthy: true,
          },
        }));
      }
      if (url === '/api/schedules/rollups') {
        return Promise.resolve(jsonResponse({ rollups: [] }));
      }
      if (url === '/api/schedules/preview') {
        return Promise.resolve(jsonResponse({
          cronDescription: 'At 09:00 every day',
          nextRuns: [],
          timezone: 'UTC',
        }));
      }
      throw new Error(`unexpected fetch ${url}`);
    }));
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  function renderWithPrefill() {
    act(() => {
      root.render(React.createElement(SchedulesDialog, {
        onClose: vi.fn(),
        prefill: { cwd: '/project-a' },
      }));
    });
  }

  function cwdInput(): HTMLInputElement {
    const field = Array.from(container.querySelectorAll<HTMLLabelElement>('.schedule-form-field'))
      .find((label) => label.querySelector('span')?.textContent === 'Working Directory');
    const input = field?.querySelector<HTMLInputElement>('input');
    if (!input) throw new Error('Working Directory input not found');
    return input;
  }

  function playbookSelect(): HTMLSelectElement {
    const select = container.querySelector<HTMLSelectElement>('.schedule-form-field select');
    if (!select) throw new Error('Playbook select not found');
    return select;
  }

  async function startLookup(cwd: string): Promise<ReturnType<typeof deferred<Response>>> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    const lookup = lookups.get(cwd);
    if (!lookup) throw new Error(`Lookup for ${cwd} did not start`);
    return lookup;
  }

  async function changeCwd(cwd: string): Promise<ReturnType<typeof deferred<Response>>> {
    act(() => changeInput(cwdInput(), cwd));
    return startLookup(cwd);
  }

  async function settle(action: () => void): Promise<void> {
    await act(async () => {
      action();
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  test('keeps the newer catalog when its response arrives before the stale response', async () => {
    renderWithPrefill();
    const projectA = await startLookup('/project-a');
    const projectB = await changeCwd('/project-b');

    await settle(() => projectB.resolve(jsonResponse([makePlaybook('shared.md', 'Project B job')])));
    expect(playbookSelect().textContent).toContain('Project B job');

    await settle(() => projectA.resolve(jsonResponse([makePlaybook('shared.md', 'Project A job')])));
    expect(playbookSelect().textContent).toContain('Project B job');
    expect(container.textContent).not.toContain('Project A job');
  });

  test('ignores the stale response when it arrives before the current response', async () => {
    renderWithPrefill();
    const projectA = await startLookup('/project-a');
    const projectB = await changeCwd('/project-b');

    await settle(() => projectA.resolve(jsonResponse([makePlaybook('shared.md', 'Project A job')])));
    expect(container.textContent).not.toContain('Project A job');
    expect(container.textContent).toContain('Loading playbooks…');

    await settle(() => projectB.resolve(jsonResponse([makePlaybook('shared.md', 'Project B job')])));
    expect(playbookSelect().textContent).toContain('Project B job');
  });

  test('ignores a stale failure after the current catalog succeeds', async () => {
    renderWithPrefill();
    const projectA = await startLookup('/project-a');
    const projectB = await changeCwd('/project-b');

    await settle(() => projectB.resolve(jsonResponse([makePlaybook('project-b.md', 'Project B job')])));
    await settle(() => projectA.reject(new Error('Project A lookup failed')));

    expect(playbookSelect().textContent).toContain('Project B job');
    expect(container.textContent).not.toContain('Couldn’t pre-select');
    expect(container.textContent).not.toContain('No playbooks found');
  });

  test('keeps loading visible when a stale request settles before the current request', async () => {
    renderWithPrefill();
    const projectA = await startLookup('/project-a');
    const projectB = await changeCwd('/project-b');

    await settle(() => projectA.resolve(jsonResponse([makePlaybook('shared.md', 'Project A job')])));
    expect(container.textContent).toContain('Loading playbooks…');

    await settle(() => projectB.resolve(jsonResponse([makePlaybook('shared.md', 'Project B job')])));
    expect(container.textContent).not.toContain('Loading playbooks…');
  });

  test('keeps the catalog empty when the directory is cleared during a request', async () => {
    renderWithPrefill();
    const projectA = await startLookup('/project-a');

    act(() => changeInput(cwdInput(), ''));
    expect(playbookSelect().value).toBe('');
    expect(container.textContent).not.toContain('Loading playbooks…');

    await settle(() => projectA.resolve(jsonResponse([makePlaybook('shared.md', 'Project A job')])));
    expect(playbookSelect().value).toBe('');
    expect(container.textContent).not.toContain('Project A job');
    expect(container.textContent).not.toContain('Loading playbooks…');
  });
});

describe('SchedulesDialog search', () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;
  const schedules = [
    makeSchedule({ id: 'sched-first', name: 'Nightly triage' }),
    makeSchedule({
      id: 'sched-second',
      name: 'Weekly review',
      playbook: { path: 'maintenance/Dependency-Audit.md', parameters: { topic: 'parameter-only' } },
      cwd: '/projects/Frontend',
      latestExecution: { ...makeSchedule().latestExecution!, message: 'history-only' },
    }),
  ];

  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/schedules') {
        return jsonResponse({ revision: 1, schedules: useKookrStore.getState().schedules, status: null });
      }
      if (url === '/api/schedules/rollups') return jsonResponse({ rollups: [] });
      if (url === '/api/schedules/preview') {
        return jsonResponse({ cronDescription: 'Daily at 09:00', nextRuns: [], timezone: 'UTC' });
      }
      if (url.startsWith('/api/playbooks')) return jsonResponse([]);
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  async function render(items = schedules) {
    useKookrStore.setState({ schedules: items, scheduleRevision: 1, serverCwd: '/repo' });
    await act(async () => {
      root.render(<SchedulesDialog onClose={() => {}} />);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    fetchMock.mockClear();
  }

  function searchInput(): HTMLInputElement {
    const input = container.querySelector<HTMLInputElement>('input[type="search"]');
    expect(input?.labels?.[0]?.textContent).toContain('Search schedules');
    return input!;
  }

  function search(query: string) {
    act(() => changeInput(searchInput(), query));
  }

  function names(): string[] {
    return Array.from(container.querySelectorAll('.schedule-manager-title'), (row) => row.textContent!);
  }

  function button(label: string, scope: ParentNode = container): HTMLButtonElement {
    const found = Array.from(scope.querySelectorAll('button')).find((item) => item.textContent === label);
    expect(found).toBeDefined();
    return found!;
  }

  function row(name: string): HTMLElement {
    const found = Array.from(container.querySelectorAll('.schedule-manager-row'))
      .find((item) => item.querySelector('.schedule-manager-title')?.textContent === name);
    expect(found).toBeDefined();
    return found!;
  }

  test.each([
    ['  NIGHTLY  ', 'Nightly triage', null],
    ['  dependency-AUDIT  ', 'Weekly review', 'Playbook: maintenance/Dependency-Audit.md'],
    ['  FRONTEND  ', 'Weekly review', 'Working directory: /projects/Frontend'],
  ])('matches a trimmed case-insensitive substring: %s', async (query, expectedName, context) => {
    await render();
    const originalRow = row(expectedName);
    search(query);

    expect(names()).toEqual([expectedName]);
    expect(container.querySelector('.schedule-manager-row')).toBe(originalRow);
    if (context) {
      expect(originalRow.textContent).toContain(context);
      if (context.startsWith('Playbook:')) {
        expect(originalRow.textContent).not.toContain('Working directory:');
      } else {
        expect(originalRow.textContent).not.toContain('Playbook:');
      }
    } else {
      expect(originalRow.textContent).not.toContain('Playbook:');
      expect(originalRow.textContent).not.toContain('Working directory:');
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(useKookrStore.getState().schedules).toEqual(schedules);
  });

  test('shows both matching context values when playbook and directory match', async () => {
    await render();
    search('/');
    expect(names()).toEqual(['Nightly triage', 'Weekly review']);
    expect(row('Nightly triage').textContent).toContain('Working directory: /repo');
    expect(row('Nightly triage').textContent).not.toContain('Playbook:');
    expect(row('Weekly review').textContent).toContain('Playbook: maintenance/Dependency-Audit.md');
    expect(row('Weekly review').textContent).toContain('Working directory: /projects/Frontend');
  });

  test.each(['parameter-only', 'history-only', 'no-such-schedule'])(
    'excludes unrelated text and clears a no-match search: %s', async (query) => {
      await render();
      search(query);

      expect(names()).toEqual([]);
      expect(container.querySelector('[role="status"]')?.textContent).toContain('No schedules match your search.');
      expect(container.textContent).not.toContain('No schedules yet.');
      await act(async () => button('Clear search').click());
      expect(searchInput().value).toBe('');
      expect(document.activeElement).toBe(searchInput());
      expect(names()).toEqual(['Nightly triage', 'Weekly review']);
      expect(container.textContent).not.toContain('No schedules match your search.');
      expect(container.textContent).not.toContain('Playbook:');
      expect(container.textContent).not.toContain('Working directory:');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  test('preserves list order for blank queries and can clear a matching query', async () => {
    await render();
    search('   ');
    expect(names()).toEqual(['Nightly triage', 'Weekly review']);
    expect(container.textContent).not.toContain('Playbook:');
    expect(container.textContent).not.toContain('Working directory:');
    search('weekly');
    await act(async () => button('Clear search').click());
    expect(names()).toEqual(['Nightly triage', 'Weekly review']);
    expect(container.textContent).not.toContain('Playbook:');
    expect(container.textContent).not.toContain('Working directory:');
  });

  test('keeps the empty collection state distinct from no matches', async () => {
    await render([]);
    await act(async () => button('Hide Form').click());
    expect(container.textContent).toContain('No schedules yet.');
    expect(container.textContent).not.toContain('No schedules match your search.');
    expect(container.querySelector('input[type="search"]')).toBeNull();
  });

  test.each([true, false])('keeps action identity after filtering (enabled=%s)', async (enabled) => {
    await render([schedules[0], { ...schedules[1], enabled }]);
    search('frontend');
    await act(async () => button('Run Now').click());
    await act(async () => button(enabled ? 'Pause' : 'Resume').click());
    await act(async () => button('Delete').click());
    expect(document.querySelector('.confirm-dialog-message')?.textContent).toContain('Weekly review');
    search('nightly');
    await act(async () => button('Delete', document.querySelector('.confirm-dialog')!).click());

    expect(fetchMock.mock.calls).toEqual([
      ['/api/schedules/sched-second/run', { method: 'POST' }],
      ['/api/schedules/sched-second', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !enabled }),
      }],
      ['/api/schedules/sched-second', { method: 'DELETE' }],
    ]);
  });
});

describe('SchedulesDialog task reference', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = '';
  });

  function render(onClose: () => void) {
    act(() => {
      root.render(React.createElement(SchedulesDialog, { onClose }));
    });
  }

  function taskRef(): HTMLElement | null {
    return container.querySelector<HTMLElement>('.schedule-task-ref');
  }

  test('clicking a live task reference selects that task and closes the dialog', () => {
    const selectAgent = vi.fn();
    act(() => {
      useKookrStore.setState({
        schedules: [makeSchedule()],
        agents: [makeAgent(TASK_ID)],
        selectAgent,
      });
    });
    const onClose = vi.fn();
    render(onClose);

    const ref = taskRef();
    expect(ref).not.toBeNull();
    expect(ref?.tagName).toBe('BUTTON');
    expect(ref?.textContent).toBe(EXPECTED_LABEL);

    act(() => {
      ref?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(selectAgent).toHaveBeenCalledTimes(1);
    expect(selectAgent).toHaveBeenCalledWith('agent-1', TASK_ID);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('a task absent from the snapshot renders a non-actionable reference and does not throw', () => {
    const selectAgent = vi.fn();
    act(() => {
      useKookrStore.setState({
        schedules: [makeSchedule()],
        agents: [], // produced task is terminal / not in the current snapshot
        selectAgent,
      });
    });
    const onClose = vi.fn();
    render(onClose);

    const ref = taskRef();
    expect(ref).not.toBeNull();
    expect(ref?.tagName).toBe('SPAN');
    expect(ref?.textContent).toBe(EXPECTED_LABEL);

    act(() => {
      ref?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(selectAgent).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  test('a matching but terminal task keeps the reference non-actionable', () => {
    const selectAgent = vi.fn();
    act(() => {
      useKookrStore.setState({
        schedules: [makeSchedule()],
        // The produced task matches by id but has already completed. Terminal
        // agents are retained in the snapshot as synthetic entries, so presence
        // alone must not make the reference clickable (issue #2721 AC).
        agents: [makeAgent(TASK_ID, 'agent-1', 'completed')],
        selectAgent,
      });
    });
    const onClose = vi.fn();
    render(onClose);

    const ref = taskRef();
    expect(ref).not.toBeNull();
    expect(ref?.tagName).toBe('SPAN');

    act(() => {
      ref?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(selectAgent).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  test('a present but non-matching task keeps the reference non-actionable', () => {
    const selectAgent = vi.fn();
    act(() => {
      useKookrStore.setState({
        schedules: [makeSchedule()],
        // An unrelated live agent — its taskId does not match the produced task,
        // so navigation must not be offered (proves the match keys on taskId,
        // not merely on "some agent exists").
        agents: [makeAgent('task-some-other-task', 'agent-other')],
        selectAgent,
      });
    });
    const onClose = vi.fn();
    render(onClose);

    const ref = taskRef();
    expect(ref).not.toBeNull();
    expect(ref?.tagName).toBe('SPAN');

    act(() => {
      ref?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(selectAgent).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('SchedulesDialog agent label', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    document.body.innerHTML = '';
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = '';
  });

  function render() {
    act(() => {
      root.render(React.createElement(SchedulesDialog, { onClose: vi.fn() }));
    });
  }

  function agentLabel(): HTMLElement | null {
    return container.querySelector<HTMLElement>('.schedule-manager-agent');
  }

  test('shows the pinned agent, effort, and model on the row', () => {
    act(() => {
      useKookrStore.setState({
        schedules: [makeSchedule({ agentType: 'codex-cli', effort: 'high', model: 'gpt-5' })],
        agents: [],
      });
    });
    render();

    const label = agentLabel();
    expect(label).not.toBeNull();
    expect(label?.textContent).toBe('codex-cli · high · gpt-5');
  });

  test('appends only the effort when the model is unset', () => {
    act(() => {
      useKookrStore.setState({
        schedules: [makeSchedule({ agentType: 'codex-cli', effort: 'high' })],
        agents: [],
      });
    });
    render();

    expect(agentLabel()?.textContent).toBe('codex-cli · high');
  });

  test('appends only the model when the effort is unset', () => {
    // Independent-conditional guard: a regression that nested the model append
    // inside the effort branch would silently drop the model here.
    act(() => {
      useKookrStore.setState({
        schedules: [makeSchedule({ agentType: 'codex-cli', model: 'gpt-5' })],
        agents: [],
      });
    });
    render();

    expect(agentLabel()?.textContent).toBe('codex-cli · gpt-5');
  });

  test('shows the bare agent when effort and model are unset', () => {
    act(() => {
      useKookrStore.setState({
        schedules: [makeSchedule({ agentType: 'round-robin' })],
        agents: [],
      });
    });
    render();

    expect(agentLabel()?.textContent).toBe('round-robin');
  });

  test('falls back to "default" when the schedule pins no agent', () => {
    act(() => {
      useKookrStore.setState({
        schedules: [makeSchedule({ agentType: undefined })],
        agents: [],
      });
    });
    render();

    expect(agentLabel()?.textContent).toBe('default');
  });
});

describe('I-10: SchedulesDialog consolidation, bounds, double-ago fix, ?action=new, and timeout confirm', () => {
  let container: HTMLDivElement;
  let root: Root;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    document.body.innerHTML = '';
    window.history.replaceState(null, '', '/schedules');
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/schedules') {
        return jsonResponse({ revision: 1, schedules: useKookrStore.getState().schedules, status: null });
      }
      if (url === '/api/schedules/rollups') return jsonResponse({ rollups: [] });
      if (url === '/api/schedules/preview') {
        return jsonResponse({ cronDescription: 'Daily at 09:00', nextRuns: [], timezone: 'UTC' });
      }
      if (url.startsWith('/api/playbooks')) return jsonResponse([]);
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
    window.history.replaceState(null, '', '/');
    document.body.innerHTML = '';
  });

  test('eliminates double-"ago" phrasing on ledger entries and groups header actions right', async () => {
    const oldEval = '2026-09-29T00:00:00.000Z';
    const oldDone = '2026-09-30T00:00:00.000Z';
    const schedule = makeSchedule({
      id: 'sched-ledger',
      executionLedger: [{
        id: 'ledger-1',
        scheduleId: 'sched-ledger',
        trigger: 'manual',
        decision: 'manual_run',
        evaluatedAt: oldEval,
        completedAt: oldDone,
        outcome: 'cancelled',
      }],
    });
    act(() => {
      useKookrStore.setState({ schedules: [schedule], serverCwd: '/repo' });
    });
    await act(async () => {
      root.render(<SchedulesDialog onClose={vi.fn()} />);
    });

    const entryText = container.querySelector('.schedule-ledger-entry')?.textContent ?? '';
    expect(entryText).toContain('Manual · cancelled');
    expect((entryText.match(/\bago\b/g) ?? []).length).toBeLessThanOrEqual(1);

    const header = container.querySelector('.r3-sched-dialog-header');
    expect(header?.children).toHaveLength(2);
    expect(header?.children[0]?.textContent).toBe('Schedules');
    expect(header?.children[1]?.classList.contains('r3-sched-dialog-header-actions')).toBe(true);
    expect(header?.children[1]?.textContent).toContain('Create Schedule');
  });

  test('caps rendered rows at 25 with Show next 25 pagination', async () => {
    const many = Array.from({ length: 60 }, (_, idx) => makeSchedule({
      id: `sched-${idx}`,
      name: `Schedule ${idx}`,
    }));
    act(() => {
      useKookrStore.setState({ schedules: many, serverCwd: '/repo' });
    });
    await act(async () => {
      root.render(<SchedulesDialog onClose={vi.fn()} />);
    });

    expect(container.querySelectorAll('.schedule-manager-row')).toHaveLength(25);
    expect(container.querySelector('[data-testid="schedules-dialog-visible-summary"]')?.textContent).toBe('Showing 25 of 60');
    const showMore = container.querySelector('[data-testid="schedules-dialog-show-more-btn"]') as HTMLButtonElement;
    expect(showMore.textContent).toBe('Show next 25');
    act(() => showMore.click());
    expect(container.querySelectorAll('.schedule-manager-row')).toHaveLength(50);
  });

  test('retires duplicate list behind toggle when onOpenSchedulesRoute is supplied without create intent', async () => {
    const onOpenSchedulesRoute = vi.fn();
    const onClose = vi.fn();
    act(() => {
      useKookrStore.setState({ schedules: [makeSchedule()], serverCwd: '/repo' });
    });
    await act(async () => {
      root.render(<SchedulesDialog onClose={onClose} onOpenSchedulesRoute={onOpenSchedulesRoute} />);
    });

    expect(container.querySelector('.schedule-manager-row')).toBeNull();
    const toggle = container.querySelector('[data-testid="schedules-dialog-toggle-list-btn"]') as HTMLButtonElement;
    act(() => toggle.click());
    expect(container.querySelectorAll('.schedule-manager-row')).toHaveLength(1);

    const openRouteBtn = container.querySelector('[data-testid="schedules-dialog-open-route-btn"]') as HTMLButtonElement;
    act(() => openRouteBtn.click());
    expect(onOpenSchedulesRoute).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  test('clears ?action=new without double-calling onClose when jumping to Schedules view', async () => {
    window.history.replaceState(null, '', '/schedules?status=paused&action=new#top');
    const onOpenSchedulesRoute = vi.fn();
    const onClose = vi.fn();
    act(() => {
      useKookrStore.setState({ schedules: [makeSchedule()], serverCwd: '/repo' });
    });
    await act(async () => {
      root.render(<SchedulesDialog onClose={onClose} onOpenSchedulesRoute={onOpenSchedulesRoute} />);
    });

    const openRouteBtn = container.querySelector('[data-testid="schedules-dialog-open-route-btn"]') as HTMLButtonElement;
    act(() => openRouteBtn.click());
    expect(onOpenSchedulesRoute).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?status=paused');
    expect(window.location.hash).toBe('#top');
  });

  test('opens create form for ?action=new and clears ?action=new via replaceState on close', async () => {
    window.history.replaceState(null, '', '/schedules?status=paused&action=new#top');
    const onClose = vi.fn();
    act(() => {
      useKookrStore.setState({ schedules: [makeSchedule()], serverCwd: '/repo' });
    });
    await act(async () => {
      root.render(<SchedulesDialog onClose={onClose} />);
    });

    expect(container.querySelector('.schedule-create-form')).not.toBeNull();
    const closeBtn = container.querySelector('.r3-sched-dialog-close') as HTMLButtonElement;
    act(() => closeBtn.click());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe('?status=paused');
    expect(window.location.hash).toBe('#top');
  });

  test('shows fail×N chip and requires confirmation before resuming a timeout-paused schedule', async () => {
    const timeoutPaused = makeSchedule({
      id: 'sched-timeout',
      name: 'Timeout Job',
      enabled: false,
      operatorHold: true,
      holdSource: 'daemon',
      stopReason: 'consecutive_failures',
      consecutiveFailures: 3,
      latestExecution: {
        executionToken: 'tok-timeout',
        evaluatedAt: '2026-12-01T00:00:00.000Z',
        trigger: 'cron',
        outcome: 'cancelled',
        terminalReason: {
          reasonCode: 'timeout',
          source: 'watchdog',
          at: '2026-12-01T00:00:00.000Z',
        },
      },
    });
    act(() => {
      useKookrStore.setState({ schedules: [timeoutPaused], serverCwd: '/repo' });
    });
    await act(async () => {
      root.render(<SchedulesDialog onClose={vi.fn()} />);
    });
    fetchMock.mockClear();

    expect(container.querySelector('[data-testid="dialog-schedule-fail-count-sched-timeout"]')?.textContent).toBe('fail×3');
    const resumeBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Resume')!;
    act(() => resumeBtn.click());
    expect(fetchMock).not.toHaveBeenCalled();

    const confirmDialog = document.querySelector('.confirm-dialog')!;
    expect(confirmDialog.textContent).toContain('fail×3');
    const confirmBtn = Array.from(confirmDialog.querySelectorAll('button')).find((b) => b.textContent === 'Confirm Resume')!;
    await act(async () => {
      confirmBtn.click();
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/schedules/sched-timeout', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
  });

  test('formats overdue active enabled schedules as overdue (Nm) instead of Nm ago', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-12-30T12:00:00.000Z');
    vi.setSystemTime(now);
    try {
      const overdue = makeSchedule({
        id: 'sched-overdue',
        name: 'Overdue Job',
        enabled: true,
        nextRunAt: new Date(now.getTime() - 5 * 60_000).toISOString(),
      });
      act(() => {
        useKookrStore.setState({ schedules: [overdue], serverCwd: '/repo' });
      });
      await act(async () => {
        root.render(<SchedulesDialog onClose={vi.fn()} />);
      });
      const metaText = container.querySelector('.schedule-manager-row')?.textContent ?? '';
      expect(metaText).toContain('Next: overdue (5m)');
      expect(metaText).not.toContain('Next: 5m ago');
    } finally {
      vi.useRealTimers();
    }
  });
});
