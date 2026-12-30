// @vitest-environment happy-dom

import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CommandPalette } from './CommandPalette.js';
import {
  parseCommandQuery,
  type CommandAction,
  type CommandFindingItem,
  type CommandProjectItem,
  type CommandTaskItem,
} from './command-palette-model.js';

let container: HTMLDivElement;
let root: Root;

const runDiagnostics = vi.fn();
const runSchedules = vi.fn();
const runScoreboard = vi.fn();

const runTour = vi.fn();
const actions: CommandAction[] = [
  { id: 'diagnostics', label: 'Diagnostics', section: 'view', keywords: ['health'], run: runDiagnostics },
  { id: 'outcome-scoreboard', label: 'Outcome Scoreboard', section: 'view', keywords: ['scoreboard', 'outcome'], run: runScoreboard },
  { id: 'schedules', label: 'Schedules', section: 'tools', keywords: ['cron'], run: runSchedules },
  { id: 'settings', label: 'Settings', section: 'session', run: vi.fn() },
  { id: 'tour', label: 'Take the tour', section: 'session', keywords: ['onboarding', 'walkthrough'], run: runTour },
];
const tasks: CommandTaskItem[] = [
  { taskId: 't1', agentId: 'a1', label: 'Fix telegram STT', status: 'inProgress' },
];
const findings: CommandFindingItem[] = [
  {
    agentId: 'finding-agent',
    taskId: 'finding-task',
    label: 'Investigate launch failure',
    severity: 'critical',
    type: 'API Error',
    projectLabel: 'kookr',
    explanation: 'Launch dependency failed',
  },
];
const projects: CommandProjectItem[] = [
  {
    projectId: 'github.com/kookr-ai/kookr',
    label: 'kookr',
    activeAgents: 4,
    findingCount: 2,
    keywords: ['/work/kookr'],
  },
];

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function render(opts: {
  onSelectTask?: ReturnType<typeof vi.fn>;
  onSelectFinding?: ReturnType<typeof vi.fn>;
  onSelectProject?: ReturnType<typeof vi.fn>;
  onLaunchProject?: ReturnType<typeof vi.fn> | undefined;
  onClose?: ReturnType<typeof vi.fn>;
  onAskLucy?: ReturnType<typeof vi.fn>;
} = {}): {
  onSelectTask: ReturnType<typeof vi.fn>;
  onSelectFinding: ReturnType<typeof vi.fn>;
  onSelectProject: ReturnType<typeof vi.fn>;
  onLaunchProject: ReturnType<typeof vi.fn> | undefined;
  onClose: ReturnType<typeof vi.fn>;
} {
  const onSelectTask = opts.onSelectTask ?? vi.fn();
  const onSelectFinding = opts.onSelectFinding ?? vi.fn();
  const onSelectProject = opts.onSelectProject ?? vi.fn();
  // Passing `onLaunchProject: undefined` explicitly omits the prop (hides the
  // launch action); leaving the key out entirely wires a default mock.
  const onLaunchProject = 'onLaunchProject' in opts ? opts.onLaunchProject : vi.fn();
  const onClose = opts.onClose ?? vi.fn();
  act(() => {
    root.render(React.createElement(CommandPalette, {
      actions,
      tasks,
      findings,
      projects,
      onSelectTask,
      onSelectFinding,
      onSelectProject,
      onLaunchProject,
      ...(opts.onAskLucy ? { onAskLucy: opts.onAskLucy } : {}),
      onClose,
    }));
  });
  return { onSelectTask, onSelectFinding, onSelectProject, onLaunchProject, onClose };
}

describe('CommandPalette', () => {
  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    runDiagnostics.mockClear();
    runSchedules.mockClear();
    runScoreboard.mockClear();
    runTour.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  test('browse mode shows all actions grouped by section, no tasks', () => {
    render();
    const rows = container.querySelectorAll('[data-testid="command-palette-action"]');
    expect(rows.length).toBe(5);
    expect(container.querySelectorAll('[data-testid="command-palette-task"]').length).toBe(0);
    expect(container.querySelectorAll('[data-testid="command-palette-finding"]').length).toBe(0);
    expect(container.querySelectorAll('[data-testid="command-palette-project"]').length).toBe(0);
    expect(container.textContent).toContain('View');
    expect(container.textContent).toContain('Tools');
    expect(container.textContent).toContain('Session');
  });

  describe('asking Lucy (issue #4363)', () => {
    const type = (value: string) => {
      const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
      act(() => setInputValue(input, value));
      return input;
    };
    const askRow = () => container.querySelector<HTMLElement>('[data-testid="command-palette-ask-lucy"]');

    test('a question nothing else matches is the one row, selected, and Enter sends it to Lucy', () => {
      const onAskLucy = vi.fn();
      const { onClose } = render({ onAskLucy });
      const input = type('why is the build red?');
      expect(askRow()!.textContent).toContain('Ask Lucy: “why is the build red?”');
      expect(container.querySelector('.cmd-row.sel')).toBe(askRow());
      expect(container.querySelector('.cmd-empty')).toBeNull();
      act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
      expect(onAskLucy).toHaveBeenCalledWith('why is the build red?');
      expect(onClose).toHaveBeenCalled();
    });

    test('a normal match keeps the first place; the Lucy row comes last and is not run by Enter', () => {
      const onAskLucy = vi.fn();
      render({ onAskLucy });
      const input = type('diag');
      const rows = [...container.querySelectorAll('.cmd-row')];
      expect(rows[0].getAttribute('data-testid')).toBe('command-palette-action');
      expect(rows[0].classList.contains('sel')).toBe(true);
      expect(rows.at(-1)).toBe(askRow());
      act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
      expect(runDiagnostics).toHaveBeenCalledOnce();
      expect(onAskLucy).not.toHaveBeenCalled();
    });

    test('nothing is offered for a short query, an empty one, or without a handler (a read-only viewer)', () => {
      render({ onAskLucy: vi.fn() });
      expect(askRow()).toBeNull();
      type('ab');
      expect(askRow()).toBeNull();
      act(() => root.unmount());
      root = createRoot(container);
      render();
      type('why is the build red?');
      expect(askRow()).toBeNull();
      expect(container.querySelector('.cmd-empty')).not.toBeNull();
    });

    test('typing sends nothing: only a press does', () => {
      const onAskLucy = vi.fn();
      render({ onAskLucy });
      type('what is going on');
      type('what is going on with');
      expect(onAskLucy).not.toHaveBeenCalled();
    });
  });

  test('typing filters actions and surfaces matching tasks', () => {
    render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'telegram'));
    expect(container.querySelectorAll('[data-testid="command-palette-action"]').length).toBe(0);
    const taskRows = container.querySelectorAll('[data-testid="command-palette-task"]');
    expect(taskRows.length).toBe(1);
    expect(taskRows[0].textContent).toContain('Fix telegram STT');
  });

  test('typing surfaces matching findings with severity metadata', () => {
    render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'launch dependency'));
    const findingRows = container.querySelectorAll('[data-testid="command-palette-finding"]');
    expect(findingRows.length).toBe(1);
    expect(findingRows[0].textContent).toContain('Investigate launch failure');
    expect(findingRows[0].textContent).toContain('critical · API Error');
  });

  test('typing surfaces matching projects with project load metadata', () => {
    render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, '/work/kookr'));
    const projectRows = container.querySelectorAll('[data-testid="command-palette-project"]');
    expect(projectRows.length).toBe(1);
    expect(projectRows[0].textContent).toContain('github.com/kookr-ai/kookr');
    expect(projectRows[0].textContent).toContain('4 working · 2 findings');
  });

  test('clicking an action runs it and closes', () => {
    const { onClose } = render();
    const schedules = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="command-palette-action"]'))
      .find((b) => b.dataset.actionId === 'schedules')!;
    act(() => schedules.click());
    expect(runSchedules).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('typing scoreboard or outcome lists Outcome Scoreboard', () => {
    render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'scoreboard'));
    let rows = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="command-palette-action"]'));
    expect(rows.map((row) => row.dataset.actionId)).toEqual(['outcome-scoreboard']);
    expect(rows[0].textContent).toContain('Outcome Scoreboard');

    act(() => setInputValue(input, 'outcome'));
    rows = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="command-palette-action"]'));
    expect(rows.map((row) => row.dataset.actionId)).toEqual(['outcome-scoreboard']);
    act(() => rows[0].click());
    expect(runScoreboard).toHaveBeenCalledTimes(1);
  });

  test('typing tour lists Take the tour', () => {
    render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'tour'));
    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="command-palette-action"]'));
    expect(rows.map((row) => row.dataset.actionId)).toEqual(['tour']);
    expect(rows[0].textContent).toContain('Take the tour');
    act(() => rows[0].click());
    expect(runTour).toHaveBeenCalledTimes(1);
  });

  test('Enter runs the first matching action by keyboard', () => {
    render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'health'));
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(runDiagnostics).toHaveBeenCalledTimes(1);
  });

  test('announces the visually selected row with combobox active descendant semantics', () => {
    render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    const list = container.querySelector<HTMLElement>('[data-testid="command-palette-list"]')!;

    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(list.id).not.toBe('');
    expect(input.getAttribute('aria-controls')).toBe(list.id);
    expect(list.getAttribute('role')).toBe('listbox');

    const initialActiveId = input.getAttribute('aria-activedescendant');
    const initialActiveRow = initialActiveId ? document.getElementById(initialActiveId) : null;
    expect(initialActiveRow).not.toBeNull();
    expect(initialActiveRow).toBe(container.querySelector('.cmd-row.sel'));
    expect(initialActiveRow?.getAttribute('role')).toBe('option');
    expect(initialActiveRow?.getAttribute('tabindex')).toBe('-1');
    expect(initialActiveRow?.getAttribute('aria-selected')).toBe('true');
    expect(initialActiveRow?.getAttribute('aria-label')).toBe('Action: Diagnostics');

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });

    const nextActiveId = input.getAttribute('aria-activedescendant');
    const nextActiveRow = nextActiveId ? document.getElementById(nextActiveId) : null;
    expect(nextActiveId).not.toBe(initialActiveId);
    expect(nextActiveRow).toBe(container.querySelector('.cmd-row.sel'));
    expect(nextActiveRow?.getAttribute('aria-selected')).toBe('true');
    expect(nextActiveRow?.getAttribute('aria-label')).toBe('Action: Outcome Scoreboard');
    expect(initialActiveRow?.getAttribute('aria-selected')).toBe('false');

    act(() => setInputValue(input, 'telegram'));

    const filteredActiveId = input.getAttribute('aria-activedescendant');
    const filteredActiveRow = filteredActiveId ? document.getElementById(filteredActiveId) : null;
    expect(filteredActiveRow).toBe(container.querySelector('.cmd-row.sel'));
    expect(filteredActiveRow?.getAttribute('data-testid')).toBe('command-palette-task');
    expect(filteredActiveRow?.getAttribute('aria-label')).toBe('Task: Fix telegram STT');
  });

  test('keeps empty results valid for the listbox contract', () => {
    render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;

    act(() => setInputValue(input, 'no matching command'));

    const list = container.querySelector<HTMLElement>('[data-testid="command-palette-list"]')!;
    const emptyOption = list.querySelector<HTMLElement>('[role="option"]')!;
    expect(input.getAttribute('aria-activedescendant')).toBeNull();
    expect(emptyOption).not.toBeNull();
    expect(emptyOption.className).toBe('cmd-empty');
    expect(emptyOption.getAttribute('aria-disabled')).toBe('true');
    expect(emptyOption.getAttribute('aria-selected')).toBe('false');
  });

  test('selecting a task calls onSelectTask with its agentId and taskId', () => {
    const { onSelectTask } = render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'telegram'));
    const taskRow = container.querySelector<HTMLButtonElement>('[data-testid="command-palette-task"]')!;
    act(() => taskRow.click());
    expect(onSelectTask).toHaveBeenCalledWith('a1', 't1');
  });

  test('selecting a finding calls onSelectFinding with its agentId and taskId', () => {
    const { onSelectFinding } = render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'api error'));
    const findingRow = container.querySelector<HTMLButtonElement>('[data-testid="command-palette-finding"]')!;
    act(() => findingRow.click());
    expect(onSelectFinding).toHaveBeenCalledWith('finding-agent', 'finding-task');
  });

  test('selecting a project calls onSelectProject with its project id', () => {
    const { onSelectProject } = render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'kookr-ai'));
    const projectRow = container.querySelector<HTMLButtonElement>('[data-testid="command-palette-project"]')!;
    act(() => projectRow.click());
    expect(onSelectProject).toHaveBeenCalledWith('github.com/kookr-ai/kookr');
  });

  test('a matched project offers a distinct launch action alongside plain selection', () => {
    render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'kookr-ai'));
    const selectRow = container.querySelector<HTMLButtonElement>('[data-testid="command-palette-project"]')!;
    const launchRow = container.querySelector<HTMLButtonElement>('[data-testid="command-palette-project-launch"]')!;
    expect(selectRow).not.toBeNull();
    expect(launchRow).not.toBeNull();
    expect(launchRow.textContent).toContain('Launch task in kookr');
    expect(launchRow.getAttribute('aria-label')).toBe('Launch task in kookr — opens the manual launch dialog');
    // WCAG 2.5.3: visible primary text is a leading substring of the accessible name.
    expect(launchRow.getAttribute('aria-label')).toContain('Launch task in kookr');
    // The launch row is a separate selectable row immediately after the select row.
    const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('.cmd-row'));
    expect(rows.indexOf(launchRow)).toBe(rows.indexOf(selectRow) + 1);
  });

  test('clicking the project launch row calls onLaunchProject and closes', () => {
    const { onLaunchProject, onSelectProject, onClose } = render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'kookr-ai'));
    const launchRow = container.querySelector<HTMLButtonElement>('[data-testid="command-palette-project-launch"]')!;
    act(() => launchRow.click());
    expect(onLaunchProject).toHaveBeenCalledWith('github.com/kookr-ai/kookr');
    expect(onSelectProject).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('the project launch row is reachable and activatable by keyboard', () => {
    const { onLaunchProject } = render();
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'kookr-ai'));
    // First selectable project row is the plain select; ArrowDown moves to the launch row.
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    const activeId = input.getAttribute('aria-activedescendant');
    const activeRow = activeId ? document.getElementById(activeId) : null;
    expect(activeRow?.getAttribute('data-testid')).toBe('command-palette-project-launch');
    act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(onLaunchProject).toHaveBeenCalledWith('github.com/kookr-ai/kookr');
  });

  test('omitting onLaunchProject hides the launch action but keeps plain selection', () => {
    const { onSelectProject } = render({ onLaunchProject: undefined });
    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, 'kookr-ai'));
    expect(container.querySelector('[data-testid="command-palette-project-launch"]')).toBeNull();
    const projectRow = container.querySelector<HTMLButtonElement>('[data-testid="command-palette-project"]')!;
    act(() => projectRow.click());
    expect(onSelectProject).toHaveBeenCalledWith('github.com/kookr-ai/kookr');
  });

  test('renders 2-pane Raycast Command Bus with SVG search icon, scope pills, stripped deduped repos, Quick-Peek, and route chords', () => {
    const onSelectPr = vi.fn();
    const onSelectPlaybook = vi.fn();
    const onLaunchProject = vi.fn();
    const onClose = vi.fn();

    act(() => {
      root.render(React.createElement(CommandPalette, {
        actions,
        tasks: [
          { taskId: 't-tacti', agentId: 'a-tacti', label: 'Fleet AI review', status: 'inProgress', projectLabel: 'tactiswarm-jepa', elapsedLabel: '32m' },
        ],
        findings,
        projects: [
          { projectId: 'github.com/jeanibarz/tactiswarm-jepa', label: 'jeanibarz/tactiswarm-jepa', activeAgents: 1, findingCount: 0, openPrCount: 2, spend7dUsd: 142.8 },
          { projectId: '/home/jean/git/olympus-challenges', label: 'olympus-challenges', activeAgents: 0, findingCount: 0 },
          { projectId: 'github.com/jeanibarz/olympus-challenges', label: 'jeanibarz/olympus-challenges', activeAgents: 0, findingCount: 0 },
        ],
        prs: [
          { id: 'pr-1510', number: 1510, title: 'Wave 0 PPO correctness', repoLabel: 'tactiswarm-jepa', state: 'billing-ci' },
        ],
        playbooks: [
          { id: 'pb-rfc', label: 'RFC iterative review', description: 'Run critic rounds', tags: ['rfc'] },
        ],
        onSelectTask: vi.fn(),
        onSelectFinding: vi.fn(),
        onSelectProject: vi.fn(),
        onLaunchProject,
        onSelectPr,
        onSelectPlaybook,
        onClose,
      }));
    });

    // Zero OS magnifying-glass emoji; inline SVG used instead.
    expect(container.textContent).not.toContain('🔍');
    expect(container.querySelector('.cmd-input-mag svg')).not.toBeNull();
    expect(container.querySelector('.cmd-left-pane')?.classList.contains('scroll-pane-shell')).toBe(true);
    expect(container.querySelector('.cmd-body')?.classList.contains('scroll-pane-body')).toBe(true);
    expect(container.querySelector('.cmd-chords-footer')?.classList.contains('scroll-pane-foot')).toBe(true);
    expect(container.querySelector('[data-testid="cmd-route-chords"]')?.textContent).toContain('g h');
    expect(container.querySelector('[data-testid="cmd-route-chords"]')?.textContent).toContain('g i');

    // Click @ Repos scope pill -> shows deduped repos with collision-free monograms.
    const reposPill = container.querySelector<HTMLButtonElement>('[data-testid="cmd-scope-repos"]')!;
    act(() => reposPill.click());
    const repoRows = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="command-palette-project"]')];
    expect(repoRows).toHaveLength(2);
    expect(repoRows[0].textContent).toContain('tactiswarm-jepa');
    expect(repoRows[0].textContent).toContain('jeanibarz');
    expect(repoRows[1].textContent).toContain('olympus-challenges');
    expect(repoRows[1].textContent).toContain('deduped (2 → 1)');

    const monograms = [...container.querySelectorAll('[data-testid="cmd-repo-monogram"]')].map((el) => el.textContent);
    expect(new Set(monograms).size).toBe(2);

    // Quick-Peek pane shows live repo metrics & linked tasks/PRs.
    const peek = container.querySelector('[data-testid="command-palette-peek"]')!;
    expect(peek.textContent).toContain('$142.80');
    expect(peek.textContent).toContain('PR #1510 Wave 0 PPO correctness');
    expect(peek.textContent).toContain('Launch here');

    // Switch to : PRs scope and verify PR selection.
    act(() => container.querySelector<HTMLButtonElement>('[data-testid="cmd-scope-prs"]')!.click());
    const prRow = container.querySelector<HTMLButtonElement>('[data-testid="command-palette-pr"]')!;
    expect(prRow.textContent).toContain('PR #1510 Wave 0 PPO correctness');
    act(() => prRow.click());
    expect(onSelectPr).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  test('supports / playbooks and > verbs scope prefixes plus Alt+L launch on highlighted repo', () => {
    const onSelectPlaybook = vi.fn();
    const onLaunchProject = vi.fn();
    const onClose = vi.fn();

    act(() => {
      root.render(React.createElement(CommandPalette, {
        actions,
        tasks,
        findings,
        projects,
        playbooks: [{ id: 'pb-1', label: 'Daily audit', description: 'Check fleet health' }],
        onSelectTask: vi.fn(),
        onSelectFinding: vi.fn(),
        onSelectProject: vi.fn(),
        onLaunchProject,
        onSelectPlaybook,
        onClose,
      }));
    });

    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, '/daily'));
    const pbRow = container.querySelector<HTMLButtonElement>('[data-testid="command-palette-playbook"]')!;
    expect(pbRow.textContent).toContain('Daily audit');

    act(() => setInputValue(input, '>diag'));
    expect(container.querySelectorAll('[data-testid="command-palette-action"]')).toHaveLength(1);

    act(() => setInputValue(input, '@kookr'));
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', altKey: true, bubbles: true, cancelable: true }));
    });
    expect(onLaunchProject).toHaveBeenCalledWith('github.com/kookr-ai/kookr');
  });

  test('keeps trailing-slash playbook queries in / playbooks scope while true multi-segment paths stay global', () => {
    expect(parseCommandQuery('/foo/')).toEqual({
      scope: 'playbooks',
      prefix: '/',
      term: 'foo',
      raw: '/foo/',
    });
    expect(parseCommandQuery('/work/kookr')).toEqual({
      scope: 'all',
      prefix: null,
      term: '/work/kookr',
      raw: '/work/kookr',
    });
    expect(parseCommandQuery('/home/user/repo/')).toEqual({
      scope: 'all',
      prefix: null,
      term: '/home/user/repo/',
      raw: '/home/user/repo/',
    });
    expect(parseCommandQuery('//')).toEqual({
      scope: 'all',
      prefix: null,
      term: '//',
      raw: '//',
    });

    act(() => {
      root.render(React.createElement(CommandPalette, {
        actions,
        tasks,
        findings,
        projects,
        playbooks: [{ id: 'pb-1', label: 'Daily audit', description: 'Check fleet health' }],
        onSelectTask: vi.fn(),
        onSelectFinding: vi.fn(),
        onSelectProject: vi.fn(),
        onSelectPlaybook: vi.fn(),
        onClose: vi.fn(),
      }));
    });

    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    act(() => setInputValue(input, '/daily/'));
    expect(container.querySelector('[data-testid="command-palette-playbook"]')?.textContent).toContain('Daily audit');
  });

  test('exposes all 8 g-nav chords, removes leaked breakpoint copy, marks dashboard inert, and reconciles Space quick-peek', () => {
    const dashboard = document.createElement('div');
    dashboard.setAttribute('data-testid', 'app-dashboard');
    document.body.appendChild(dashboard);
    const onLaunchProject = vi.fn();

    act(() => {
      root.render(React.createElement(CommandPalette, {
        actions: [
          {
            id: 'diagnostics',
            label: 'Diagnostics',
            section: 'view',
            description: 'Inspect runtime health and breakers',
            keywords: ['health', 'ops'],
            shortcut: 'Alt+D',
            run: vi.fn(),
          },
        ],
        tasks: [
          {
            taskId: 't-1',
            agentId: 'a-1',
            label: 'Audit chords',
            status: 'inProgress',
            projectLabel: 'kookr',
            elapsedLabel: '14m',
            branch: 'feat/chords',
            cwd: '/work/kookr',
            costUsd: 1.25,
            tokenSummary: '42k tok',
            anomalySummary: 'Idle 10m',
          },
        ],
        findings,
        projects,
        prs: [
          {
            id: 'pr-9',
            number: 9,
            title: 'Consolidate editable guards',
            repoLabel: 'kookr',
            state: 'reviewing',
            branch: 'feat/chords',
            checksSummary: '8/8 pass',
            reviewDecision: 'APPROVED',
            mergeable: 'MERGEABLE',
            url: 'https://github.com/kookr-ai/kookr/pull/9',
          },
        ],
        playbooks: [
          {
            id: 'pb-1',
            label: 'Daily audit',
            description: 'Check fleet health',
            scope: 'plugin',
            model: 'sonnet',
            parameterCount: 2,
            checklistCount: 4,
            cwd: '/work/kookr',
            tags: ['ops'],
          },
        ],
        onSelectTask: vi.fn(),
        onSelectFinding: vi.fn(),
        onSelectProject: vi.fn(),
        onLaunchProject,
        onSelectPr: vi.fn(),
        onSelectPlaybook: vi.fn(),
        onClose: vi.fn(),
      }));
    });

    // Background dashboard is held inert while palette is open (I-05).
    expect(dashboard.inert).toBe(true);

    // All 8 g chords rendered; leaked breakpoint copy removed; Alt+Space replaced by Space.
    const chordText = container.querySelector('[data-testid="cmd-route-chords"]')?.textContent ?? '';
    for (const chord of ['g h', 'g t', 'g r', 'g v', 'g s', 'g i', 'g d', 'g n']) {
      expect(chordText).toContain(chord);
    }
    expect(container.textContent).not.toContain('4 breakpoints');
    expect(container.textContent).not.toContain('Alt+Space');
    expect(container.querySelector('.cmd-foot-hints')?.textContent).toContain('Space quick-peek');

    // Enriched Quick-Peek across all 5 scopes: action/verb, task, PR, playbook, repo.
    const peek = container.querySelector('[data-testid="command-palette-peek"]')!;
    expect(peek.textContent).toContain('Inspect runtime health and breakers');
    expect(peek.textContent).toContain('Alt+D');

    const input = container.querySelector<HTMLInputElement>('[data-testid="command-palette-input"]')!;
    // Unmodified Space toggles quick-peek only when the search input is empty.
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true }));
    });
    expect(peek.classList.contains('cmd-peek-pane--open')).toBe(true);
    // Alt+Space no longer toggles quick-peek (avoids Linux/Windows window menu collision).
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', code: 'Space', altKey: true, bubbles: true, cancelable: true }));
    });
    expect(peek.classList.contains('cmd-peek-pane--open')).toBe(true);

    act(() => setInputValue(input, '#'));
    expect(peek.textContent).toContain('14m');
    expect(peek.textContent).toContain('$1.25');
    expect(peek.textContent).toContain('42k tok');
    expect(peek.textContent).toContain('feat/chords');
    expect(peek.textContent).toContain('Idle 10m');

    act(() => setInputValue(input, ':'));
    expect(peek.textContent).toContain('8/8 pass');
    expect(peek.textContent).toContain('APPROVED');
    expect(peek.textContent).toContain('mergeable');
    expect(peek.textContent).toContain('View on GitHub');

    act(() => setInputValue(input, '/'));
    expect(peek.textContent).toContain('plugin');
    expect(peek.textContent).toContain('sonnet');
    expect(peek.textContent).toContain('4');

    // Space while input is non-empty is NOT hijacked.
    const spaceWhileTyping = new KeyboardEvent('keydown', { key: ' ', code: 'Space', bubbles: true, cancelable: true });
    act(() => {
      input.dispatchEvent(spaceWhileTyping);
    });
    expect(spaceWhileTyping.defaultPrevented).toBe(false);

    // macOS Cmd+Ctrl+L launches highlighted repo.
    act(() => setInputValue(input, '@kookr'));
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(onLaunchProject).toHaveBeenCalledWith('github.com/kookr-ai/kookr');

    // Cleanup releases background inert.
    act(() => root.unmount());
    expect(dashboard.inert).toBe(false);
    dashboard.remove();
    root = createRoot(container);
  });
});
