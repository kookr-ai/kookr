// @vitest-environment happy-dom

/**
 * The task list's "Needs you" header counts questions and permission prompts with the findings, shows one
 * row for each, and pressing a row opens Lucy on it without answering anything. The same inputs give Lucy's
 * badge the same number.
 */
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../avatar/avatar-stage.js', () => ({
  AvatarStage: class {
    setState = vi.fn();
    setAnalyser = vi.fn();
    snapshot = vi.fn(() => null);
    dispose = vi.fn();
  },
}));
vi.mock('../avatar/assets/lucy-bust.glb?url', () => ({ default: '/lucy-bust.glb' }));
vi.mock('../telemetry.js', () => ({ track: vi.fn() }));
vi.mock('../lucy-live/useLucyLive.js', () => ({
  SOUND_OFF_REASON: 'Sound is off in Settings',
  useLucyLive: () => ({
    status: 'off', lucyState: 'idle', operatorText: '', operatorFinal: false, lucyText: '', lastTurnEnd: null,
    timings: { endToFirstAudioMs: null, bargeInStopMs: null }, micLevel: 0, errorMessage: null,
    enabled: false, setEnabled: vi.fn(), unavailableReason: null, serverStatus: { available: false },
  }),
}));
vi.mock('../audio/ask-announcement.js', () => ({ announceAsk: vi.fn(async () => 'started'), stopAskAnnouncement: vi.fn(), stopAllAskAnnouncements: vi.fn() }));

import { FindingsPanel } from './FindingsPanel.js';
import { OverviewEmptyState } from './OverviewEmptyState.js';
import { AvatarDock } from '../avatar/AvatarDock.js';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import { useNeedsYou } from '../store/needs-you.js';
import { __resetOperatorAsksForTests, handleOperatorAsks } from '../store/operator-asks.js';
import { __resetLucyPermissionForTests, handleLucyPermissionCards } from '../store/lucy-permission.js';
import { ARMING_MS } from '../avatar/BubbleDecisionCard.js';
import { BUBBLE_GROWN_KEY, __resetBubbleDecisionForTests } from '../avatar/bubble-decision.js';
import {
  AVATAR_PANEL_KEY,
  AVATAR_TRAY_EXPANDED_KEY,
  __resetAvatarPanelPrefsForTests,
  getAvatarPanelPrefs,
  loadTrayExpanded,
  updateAvatarPanelPrefs,
} from '../store/avatar-panel-prefs.js';
import type { OperatorAskView } from '../../shared/contracts/asks.js';
import type { AgentState } from '../../shared/protocol.js';

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  useKookrStore.setState(Object.fromEntries(Object.entries(freshState).filter(([, value]) => typeof value !== 'function')));
}

function makeFinding(id: string, taskId = `task-${id}`, type = 'needs_input'): AgentState {
  return {
    agentId: `finding-${id}`, taskId, taskName: `Finding ${id}`, description: 'x', events: [], taskStatus: 'inProgress', cwd: '/tmp/p',
    anomaly: { type, severity: 'warning', explanation: 'Waiting', detectedAt: '2026-11-11T00:00:00.000Z' },
  } as unknown as AgentState;
}
function makeWorking(): AgentState {
  return { agentId: 'w1', taskId: 'wt1', taskName: 'Working one', events: [], anomaly: null, taskStatus: 'inProgress', cwd: '/tmp/p' } as unknown as AgentState;
}
function ask(over: Partial<OperatorAskView> = {}): OperatorAskView {
  return {
    id: 'a1b2c3d4e5f6', taskId: 'task-q', taskName: 'Fix login', question: 'Ship the migration now?', options: ['Yes', 'No'], allowText: false,
    state: 'pending', createdAt: Date.now() - 1000, expiresAt: Date.now() + 29 * 60_000 + 30_000, ...over,
  };
}
function permissionMessage() {
  return {
    type: 'lucyPermissionCards' as const,
    cards: [{ promptId: 'p1', taskId: 'task-p', agentId: 'agent-p', taskName: 'Build docs', toolName: 'Bash', command: 'rm -rf secret', since: Date.now() }],
  };
}

function Panel({ findings, healthy = [] }: { findings: AgentState[]; healthy?: AgentState[] }) {
  return (
    <FindingsPanel
      findings={findings} healthy={healthy} pending={[]} snoozed={[]} completed={[]}
      selectedAgentId={null} selectedTaskId={null} send={vi.fn()}
      clearCompletedFinishedCount={0} clearCompletedTerminatedCount={0}
    />
  );
}

describe('Needs you with questions and permission prompts', () => {
  let container: HTMLDivElement;
  let root: Root;
  const header = () => container.querySelector('[data-testid="findings-needs-you-header"]');
  const rows = () => [...container.querySelectorAll<HTMLButtonElement>('[data-testid="needs-you-lucy-row"]')];

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    syncGlobalStore();
    __resetOperatorAsksForTests();
    __resetLucyPermissionForTests();
    __resetAvatarPanelPrefsForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  test('nothing at all: "nothing waiting" and no rows', () => {
    act(() => root.render(<Panel findings={[]} healthy={[makeWorking()]} />));
    expect(header()?.textContent).toBe('Needs you (0)nothing waiting');
    expect(rows()).toHaveLength(0);
  });

  test('one question and no findings: no "nothing waiting", one row, count 1', () => {
    act(() => root.render(<Panel findings={[]} healthy={[makeWorking()]} />));
    act(() => handleOperatorAsks([ask()]));
    expect(header()?.textContent).toContain('Needs you (1)');
    expect(header()?.textContent).not.toContain('nothing waiting');
    expect(header()?.classList.contains('findings-needs-you-empty')).toBe(false);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].textContent).toContain('Fix login');
    expect(rows()[0].textContent).toContain('asks you a question');
    expect(rows()[0].textContent).toContain('29 min left');
    // The question's own text is on Lucy's card, not here.
    expect(rows()[0].textContent).not.toContain('Ship the migration');
    expect(rows()[0].querySelectorAll('button')).toHaveLength(0);
  });

  test('a permission prompt is a row naming the tool', () => {
    act(() => root.render(<Panel findings={[]} healthy={[makeWorking()]} />));
    act(() => handleLucyPermissionCards(permissionMessage()));
    expect(header()?.textContent).toContain('Needs you (1)');
    expect(rows()[0].textContent).toContain('Build docs');
    expect(rows()[0].textContent).toContain('wants your permission to use Bash');
    expect(rows()[0].textContent).not.toContain('rm -rf');
  });

  test('a system question is named Kookr', () => {
    act(() => root.render(<Panel findings={[]} healthy={[makeWorking()]} />));
    act(() => handleOperatorAsks([ask({ taskId: 'system:janitor', taskName: undefined })]));
    expect(rows()[0].textContent).toContain('Kookr');
  });

  test('a task with a question and a finding is two rows and a count of 2, said in words', () => {
    act(() => root.render(<Panel findings={[makeFinding('a', 'task-q')]} />));
    act(() => handleOperatorAsks([ask()]));
    expect(header()?.textContent).toContain('Needs you (2)');
    expect(header()?.textContent).toContain('1 question, 1 finding');
    expect(rows()).toHaveLength(1);
    expect(container.querySelectorAll('.finding-card')).toHaveLength(1);
    // Rows come before the findings and use their own ids as keys.
    const area = container.querySelector('.findings-scroll-area')!;
    const order = [...area.children].map((c) => (c as HTMLElement).dataset.testid ?? (c.classList.contains('finding-card') ? 'finding' : ''));
    expect(order.slice(0, 3)).toEqual(['findings-needs-you-header', 'needs-you-lucy-row', 'finding']);
  });

  test('findings only: the header is what it always was, with no kinds hint', () => {
    act(() => root.render(<Panel findings={[makeFinding('a'), makeFinding('b')]} />));
    expect(header()?.textContent).toBe('Needs you (2)');
  });

  test('the new rows do not take the place of a finding in the list or in "next finding"', () => {
    // Different types, so the list shows two cards and not one group.
    const agents = [makeFinding('a'), makeFinding('b', 'task-b', 'repeated_error')];
    act(() => useKookrStore.getState().handleSnapshot(agents));
    act(() => root.render(<Panel findings={agents} />));
    act(() => handleOperatorAsks([ask()]));
    // The rows are not finding cards, so anything that walks the finding cards still starts at the first finding.
    expect(header()?.textContent).toContain('1 question, 2 findings');
    expect(rows()[0].classList.contains('finding-card')).toBe(false);
    act(() => useKookrStore.getState().nextBottleneck());
    const first = useKookrStore.getState().selectedAgentId;
    expect(first).toMatch(/^finding-/);
    act(() => useKookrStore.getState().nextBottleneck());
    const second = useKookrStore.getState().selectedAgentId;
    expect(second).toMatch(/^finding-/);
    expect(second).not.toBe(first);
  });

  test('pressing a row opens Lucy: panel on, out of the bubble, strip unfolded; nothing is sent', () => {
    const send = vi.fn();
    act(() => root.render(<FindingsPanel findings={[]} healthy={[makeWorking()]} pending={[]} snoozed={[]} completed={[]} selectedAgentId={null} selectedTaskId={null} send={send} clearCompletedFinishedCount={0} clearCompletedTerminatedCount={0} />));
    act(() => handleOperatorAsks([ask()]));
    updateAvatarPanelPrefs({ enabled: false, minimized: true });
    expect(loadTrayExpanded()).toBe(false);
    act(() => rows()[0].click());
    expect(getAvatarPanelPrefs()).toMatchObject({ enabled: true, minimized: false });
    expect(JSON.parse(localStorage.getItem(AVATAR_PANEL_KEY)!)).toMatchObject({ enabled: true, minimized: false });
    expect(sessionStorage.getItem(AVATAR_TRAY_EXPANDED_KEY)).toBe('1');
    expect(send).not.toHaveBeenCalled();
  });

  test('rows are real buttons, so Tab reaches them and Enter and Space press them', () => {
    act(() => root.render(<Panel findings={[]} healthy={[makeWorking()]} />));
    act(() => handleOperatorAsks([ask()]));
    expect(rows()[0].tagName).toBe('BUTTON');
    expect(rows()[0].getAttribute('type')).toBe('button');
    expect(rows()[0].tabIndex).toBe(0);
  });

  test('overview: no "All clear" while a question waits; the row comes before findings; the tile counts it', () => {
    act(() => root.render(<OverviewEmptyState waiting={[]} running={[makeWorking()]} completed={[]} onLaunch={vi.fn()} />));
    expect(container.textContent).toContain('All clear — agents working autonomously.');
    act(() => handleOperatorAsks([ask()]));
    expect(container.textContent).not.toContain('All clear');
    const overviewRows = [...container.querySelectorAll('.overview-waiting-list > li')];
    expect(overviewRows[0].textContent).toContain('Fix login');
    expect(overviewRows[0].textContent).toContain('asks you a question');
    expect(overviewRows[0].textContent).toContain('29 min left');
    expect(container.querySelector('.overview-count-attention .overview-count-value')?.textContent).toBe('1');
  });

  test('overview: questions are listed before findings', () => {
    act(() => root.render(<OverviewEmptyState waiting={[makeFinding('a')]} running={[]} completed={[]} onLaunch={vi.fn()} />));
    act(() => handleOperatorAsks([ask()]));
    const overviewRows = [...container.querySelectorAll('.overview-waiting-list > li')];
    expect(overviewRows).toHaveLength(2);
    expect(overviewRows[0].textContent).toContain('asks you a question');
    expect(overviewRows[1].textContent).toContain('Finding a');
    expect(container.querySelector('.overview-count-attention .overview-count-value')?.textContent).toBe('2');
  });

  test('pressing a row unfolds the strip of a dock that is already open and was folded by hand', () => {
    localStorage.setItem(AVATAR_PANEL_KEY, JSON.stringify({ enabled: true, minimized: false }));
    __resetAvatarPanelPrefsForTests();
    act(() => root.render(<><Panel findings={[]} healthy={[makeWorking()]} /><AvatarDock attentionCount={0} /></>));
    act(() => handleOperatorAsks([ask()]));
    const toggle = () => container.querySelector<HTMLElement>('[data-testid="avatar-tray-toggle"]')!;
    // A waiting question unfolds the strip by itself; the operator folds it by hand.
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    act(() => toggle().click());
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    act(() => rows()[0].click());
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
  });

  test('pressing the row of the second question opens that question in the dock, not the one already open', () => {
    localStorage.setItem(AVATAR_PANEL_KEY, JSON.stringify({ enabled: true, minimized: false }));
    __resetAvatarPanelPrefsForTests();
    act(() => root.render(<><Panel findings={[]} healthy={[makeWorking()]} /><AvatarDock attentionCount={0} /></>));
    act(() => handleOperatorAsks([
      ask({ id: 'aaaaaaaaaaaa', expiresAt: Date.now() + 10 * 60_000 }),
      ask({ id: 'bbbbbbbbbbbb', taskName: 'Second task', expiresAt: Date.now() + 20 * 60_000 }),
    ]));
    const openCard = () => container.querySelector<HTMLElement>('[data-testid="avatar-ask"][data-ask-state="pending"]');
    expect(openCard()!.dataset.askId).toBe('aaaaaaaaaaaa');
    act(() => rows()[1].click());
    expect(openCard()!.dataset.askId).toBe('bbbbbbbbbbbb');
  });

  test('a question that runs out leaves the list within 15 seconds, without a server push', () => {
    vi.useFakeTimers();
    try {
      act(() => root.render(<Panel findings={[]} healthy={[makeWorking()]} />));
      act(() => handleOperatorAsks([ask({ expiresAt: Date.now() + 20_000 })]));
      expect(rows()).toHaveLength(1);
      act(() => { vi.advanceTimersByTime(31_000); });
      expect(rows()).toHaveLength(0);
      expect(header()?.textContent).toBe('Needs you (0)nothing waiting');
    } finally {
      vi.useRealTimers();
    }
  });

  test('overview: the six-row cap is shared by questions and findings, and the rest is counted', () => {
    const findings = Array.from({ length: 6 }, (_, i) => makeFinding(`o${i}`));
    act(() => root.render(<OverviewEmptyState waiting={findings} running={[]} completed={[]} onLaunch={vi.fn()} />));
    act(() => handleOperatorAsks([ask({ id: 'q1aaaaaaaaaa' }), ask({ id: 'q2aaaaaaaaaa' })]));
    expect(container.querySelectorAll('.overview-waiting-list > li')).toHaveLength(6);
    expect(container.querySelector('.overview-waiting-more')?.textContent).toContain('+2 more in the findings rail');
  });

  test('minimised, the bubble names a waiting permission prompt in its label and card', () => {
    localStorage.setItem(AVATAR_PANEL_KEY, JSON.stringify({ enabled: true, minimized: true }));
    __resetAvatarPanelPrefsForTests();
    act(() => root.render(<AvatarDock attentionCount={0} needsYouCount={1} permissionCount={1} />));
    const bubble = container.querySelector('[data-testid="avatar-bubble"]')!;
    expect(bubble.getAttribute('aria-label')).toContain('1 permission prompt waiting');
    act(() => { bubble.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); bubble.dispatchEvent(new FocusEvent('focus')); });
    expect(container.querySelector('[data-testid="avatar-bubble-card-permissions"]')?.textContent).toContain('1 permission prompt waiting');
  });

  test('Lucy badge and the header give the same number for the same inputs', () => {
    localStorage.setItem(AVATAR_PANEL_KEY, JSON.stringify({ enabled: true, minimized: true }));
    __resetAvatarPanelPrefsForTests();
    const findings = [makeFinding('a'), makeFinding('b')];
    function Both() {
      const needsYou = useNeedsYou(findings);
      return (
        <>
          <Panel findings={findings} />
          <AvatarDock attentionCount={findings.length} needsYouCount={needsYou.total} permissionCount={needsYou.counts.permission} />
        </>
      );
    }
    act(() => root.render(<Both />));
    act(() => {
      handleOperatorAsks([ask(), ask({ id: 'b2', state: 'answered', resolvedAt: Date.now(), resolution: 'answered' }), ask({ id: 'c3', taskEnded: true })]);
      handleLucyPermissionCards(permissionMessage());
    });
    const headerNumber = header()!.textContent!.match(/Needs you \((\d+)\)/)![1];
    const badge = container.querySelector('.avatar-bubble-badge')!.textContent;
    expect(headerNumber).toBe('4');
    expect(badge).toBe(headerNumber);
  });

  describe('project scoping (#4723)', () => {
    const ALPHA = 'github.com/acme/alpha';
    const BETA = 'github.com/acme/beta';
    const GAMMA = 'github.com/acme/gamma';
    const alphaAgent = { ...makeWorking(), agentId: 'ag-alpha', taskId: 'task-alpha', taskName: 'Alpha work', projectId: ALPHA } as AgentState;
    const betaAgent = { ...makeWorking(), agentId: 'ag-beta', taskId: 'task-beta', taskName: 'Beta work', projectId: BETA } as AgentState;
    const alphaFinding = { ...makeFinding('alpha', 'task-alpha'), agentId: 'ag-alpha-finding', projectId: ALPHA } as AgentState;

    function seedCrossProjectPrompts() {
      const now = Date.now();
      handleOperatorAsks([
        ask({ id: 'ask-alpha', taskId: 'task-alpha', taskName: 'Alpha ask', question: 'Ship alpha?', expiresAt: now + 10 * 60_000 }),
        ask({ id: 'ask-beta', taskId: 'task-beta', taskName: 'Beta ask', question: 'Ship beta?', expiresAt: now + 20 * 60_000 }),
        ask({ id: 'ask-sys', taskId: 'system:janitor', system: 'janitor', taskName: undefined, question: 'Clean up?', expiresAt: now + 25 * 60_000 }),
        ask({ id: 'op-beta', taskId: 'task-beta', taskName: 'Beta opinion', taskEnded: true, question: 'Thoughts on beta?', expiresAt: now + 30 * 60_000 }),
      ]);
      handleLucyPermissionCards({
        type: 'lucyPermissionCards',
        cards: [
          { promptId: 'p-alpha', taskId: 'task-alpha', agentId: 'ag-alpha', taskName: 'Alpha perm', toolName: 'Bash', command: 'echo alpha', since: now },
          { promptId: 'p-beta', taskId: 'task-beta', agentId: 'ag-beta', taskName: 'Beta perm', toolName: 'Bash', command: 'echo beta', since: now },
        ],
      });
    }

    test('FindingsPanel scopes Needs you count and rows to selectedProject and restores all when cleared', () => {
      act(() => {
        useKookrStore.setState({ agents: [alphaAgent, betaAgent, alphaFinding], selectedProject: ALPHA });
        seedCrossProjectPrompts();
      });
      act(() => root.render(<Panel findings={[alphaFinding]} />));

      expect(header()?.textContent).toContain('Needs you (3)');
      expect(header()?.textContent).toContain('1 question, 1 permission prompt, 1 finding');
      const scopedText = rows().map((row) => row.textContent ?? '').join(' | ');
      expect(scopedText).toContain('Alpha ask');
      expect(scopedText).toContain('Alpha perm');
      expect(scopedText).not.toContain('Beta ask');
      expect(scopedText).not.toContain('Beta perm');
      expect(scopedText).not.toContain('Kookr');

      act(() => { useKookrStore.setState({ selectedProject: null }); });
      expect(header()?.textContent).toContain('Needs you (6)');
      const allText = rows().map((row) => row.textContent ?? '').join(' | ');
      expect(allText).toContain('Alpha ask');
      expect(allText).toContain('Beta ask');
      expect(allText).toContain('Kookr');
      expect(allText).toContain('Alpha perm');
      expect(allText).toContain('Beta perm');
    });

    test('OverviewEmptyState scopes waiting count and rows to selectedProject', () => {
      act(() => {
        useKookrStore.setState({ agents: [alphaAgent, betaAgent, alphaFinding], selectedProject: ALPHA });
        seedCrossProjectPrompts();
      });
      act(() => root.render(<OverviewEmptyState waiting={[alphaFinding]} running={[alphaAgent]} completed={[]} onLaunch={vi.fn()} />));

      expect(container.querySelector('.overview-count-attention .overview-count-value')?.textContent).toBe('3');
      const listText = [...container.querySelectorAll('.overview-waiting-list > li')].map((li) => li.textContent ?? '').join(' | ');
      expect(listText).toContain('Alpha ask');
      expect(listText).toContain('Alpha perm');
      expect(listText).toContain('Finding alpha');
      expect(listText).not.toContain('Beta ask');
      expect(listText).not.toContain('Beta perm');
      expect(listText).not.toContain('Kookr');

      act(() => { useKookrStore.setState({ selectedProject: GAMMA }); });
      act(() => root.render(<OverviewEmptyState waiting={[]} running={[makeWorking()]} completed={[]} onLaunch={vi.fn()} />));
      expect(container.querySelector('.overview-count-attention')).toBeNull();
      const needsInputTile = [...container.querySelectorAll('.overview-count')]
        .find((el) => el.querySelector('.overview-count-label')?.textContent === 'needs input');
      expect(needsInputTile?.querySelector('.overview-count-value')?.textContent).toBe('0');
      expect(container.textContent).toContain('All clear — agents working autonomously.');
    });

    test('AvatarDock minimised bubble scopes fallback badge, label, title, and hover card rows to selectedProject', () => {
      localStorage.setItem(AVATAR_PANEL_KEY, JSON.stringify({ enabled: true, minimized: true }));
      sessionStorage.setItem(BUBBLE_GROWN_KEY, JSON.stringify(['a:ask-alpha', 'a:ask-beta', 'a:ask-sys', 'p:p-alpha', 'p:p-beta']));
      __resetAvatarPanelPrefsForTests();
      act(() => {
        useKookrStore.setState({ agents: [alphaAgent, betaAgent], selectedProject: ALPHA });
        seedCrossProjectPrompts();
      });
      act(() => root.render(<AvatarDock attentionCount={0} selectedProject={ALPHA} />));

      const bubble = container.querySelector('[data-testid="avatar-bubble"]')!;
      // Fallback badge uses attentionCount (0) + scoped pendingAskCount (1), excluding Beta and system asks.
      expect(bubble.querySelector('.avatar-bubble-badge')?.textContent).toBe('1');
      expect(bubble.getAttribute('aria-label')).toBe('Open Lucy. 1 question is waiting for your answer.');
      expect(bubble.getAttribute('title')).toBe('Open Lucy. 1 question is waiting for your answer.');

      act(() => { bubble.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
      expect(container.querySelector('[data-testid="avatar-bubble-card-asks"]')?.textContent).toContain('1 question for you');
      expect(container.querySelector('[data-testid="avatar-bubble-card-opinions"]')).toBeNull();

      // An empty project hides Beta asks, system asks, and Beta opinions entirely (cardHasContent is false).
      act(() => { bubble.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })); });
      act(() => root.render(<AvatarDock attentionCount={0} selectedProject={GAMMA} />));
      expect(bubble.querySelector('.avatar-bubble-badge')).toBeNull();
      expect(bubble.getAttribute('aria-label')).toBe('Open Lucy');
      expect(bubble.getAttribute('title')).toBe('Open Lucy');
      act(() => { bubble.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
      expect(container.querySelector('[data-testid="avatar-bubble-card"]')).toBeNull();
    });

    test('AvatarDock non-room column dock scopes WaitingTray asks and permission cards without showing avatar-desk-scope', () => {
      localStorage.setItem(AVATAR_PANEL_KEY, JSON.stringify({ enabled: true, minimized: false }));
      sessionStorage.setItem(AVATAR_TRAY_EXPANDED_KEY, '1');
      __resetAvatarPanelPrefsForTests();
      act(() => {
        useKookrStore.setState({ agents: [alphaAgent, betaAgent], selectedProject: ALPHA });
        seedCrossProjectPrompts();
      });
      act(() => root.render(
        <AvatarDock
          attentionCount={0}
          selectedProject={ALPHA}
          selectedProjectLabel="Alpha"
          findings={[]}
        />,
      ));

      expect(container.querySelector('[data-testid="avatar-dock"]')?.getAttribute('data-column-mode')).not.toBe('room');
      expect(container.querySelector('[data-testid="avatar-desk-scope"]')).toBeNull();
      expect(container.querySelector('[data-testid="avatar-tray-count"]')?.textContent).toBe('2');
      const trayText = container.querySelector('[data-testid="avatar-tray"]')?.textContent ?? '';
      expect(trayText).toContain('Alpha ask');
      expect(trayText).toContain('Alpha perm');
      expect(trayText).not.toContain('Beta ask');
      expect(trayText).not.toContain('Beta perm');
      expect(trayText).not.toContain('Clean up?');
      expect(container.querySelector('[data-testid="avatar-tray-opinions"]')).toBeNull();
      expect(container.querySelector('[data-testid="avatar-opinions"]')).toBeNull();
    });

    test('AvatarDock minimised bubble does not grow a decision card for unseen cross-project or system prompts (#4730)', () => {
      vi.useFakeTimers();
      try {
        localStorage.setItem(AVATAR_PANEL_KEY, JSON.stringify({ enabled: true, minimized: true }));
        __resetAvatarPanelPrefsForTests();
        __resetBubbleDecisionForTests();
        const now = Date.now();
        const livePermissionCard = (promptId: string, taskId: string, agentId: string, taskName: string) => ({
          promptId,
          taskId,
          agentId,
          taskName,
          toolName: 'Bash',
          command: `echo ${promptId}`,
          since: now,
          approveKey: '1',
          denyKey: '3',
          permissionRequest: {
            requestId: promptId,
            toolName: 'Bash',
            toolInputHash: 'h',
            detectedAt: new Date(now).toISOString(),
            ttlMs: 5 * 60_000,
          },
        });
        const betaPerm = livePermissionCard('p-beta', 'task-beta', 'ag-beta', 'Beta perm');
        const alphaPerm = livePermissionCard('p-alpha', 'task-alpha', 'ag-alpha', 'Alpha perm');

        act(() => {
          useKookrStore.setState({ agents: [alphaAgent, betaAgent], selectedProject: GAMMA });
          handleOperatorAsks([
            ask({ id: 'ask-alpha', taskId: 'task-alpha', taskName: 'Alpha ask', question: 'Ship alpha?', expiresAt: now + 10 * 60_000 }),
            ask({ id: 'ask-beta', taskId: 'task-beta', taskName: 'Beta ask', question: 'Ship beta?', expiresAt: now + 20 * 60_000 }),
            ask({ id: 'ask-sys', taskId: 'system:janitor', system: 'janitor', taskName: undefined, question: 'Clean up?', expiresAt: now + 25 * 60_000 }),
          ]);
          handleLucyPermissionCards({ type: 'lucyPermissionCards', serverNow: now, cards: [betaPerm] });
        });
        // Do NOT pre-seed BUBBLE_GROWN_KEY: every prompt above is unseen.
        expect(sessionStorage.getItem(BUBBLE_GROWN_KEY)).toBeNull();
        act(() => root.render(<AvatarDock attentionCount={0} selectedProject={GAMMA} />));

        expect(container.querySelector('[data-testid="lucy-bubble-card"]')).toBeNull();
        expect(sessionStorage.getItem(BUBBLE_GROWN_KEY)).toBeNull();

        // Switching to Alpha grows only Alpha's ask; cross-project and system prompts stay hidden.
        act(() => root.render(<AvatarDock attentionCount={0} selectedProject={ALPHA} />));
        expect(container.querySelector('[data-testid="lucy-bubble-card"]')?.textContent).toContain('Alpha ask asks');
        expect(container.querySelector('[data-testid="lucy-bubble-card-more"]')).toBeNull();

        // Dismissing Alpha's ask (after the arming guard) and adding a live Alpha permission prompt grows it;
        // only Alpha's still-pending ask remains queued (+1 more waiting).
        act(() => { vi.advanceTimersByTime(ARMING_MS + 10); });
        act(() => {
          container.querySelector<HTMLButtonElement>('[data-testid="lucy-bubble-card-later"]')!.click();
        });
        expect(container.querySelector('[data-testid="lucy-bubble-card"]')).toBeNull();
        act(() => {
          handleLucyPermissionCards({ type: 'lucyPermissionCards', serverNow: now, cards: [betaPerm, alphaPerm] });
        });
        expect(container.querySelector('[data-testid="lucy-bubble-card-permission"]')?.textContent).toContain('Alpha perm asks permission');
        // Only Alpha's still-pending ask remains queued; Beta ask, system ask, and Beta perm stay excluded.
        expect(container.querySelector('[data-testid="lucy-bubble-card-more"]')?.textContent).toBe('+1 more waiting');
        expect(JSON.parse(sessionStorage.getItem(BUBBLE_GROWN_KEY)!)).toEqual(['a:ask-alpha', 'p:p-alpha']);

        // Switching back to an empty project while p-alpha is still live in the store hides the card
        // immediately rather than showing a false "Answered in the task" outcome for 4 seconds.
        act(() => root.render(<AvatarDock attentionCount={0} selectedProject={GAMMA} />));
        expect(container.querySelector('[data-testid="lucy-bubble-card"]')).toBeNull();
        expect(container.querySelector('[data-testid="lucy-bubble-card-outcome"]')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
