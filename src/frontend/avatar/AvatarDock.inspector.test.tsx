// @vitest-environment happy-dom

// Lucy's desk: the task slide-over (issue #4362). A Fleet row or "Inspect" on a finding opens the task inside the
// desk; Escape and Close hand focus back; "Open in dashboard" is the old way out; the terminal is never mounted.

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('./avatar-stage.js', () => ({
  AvatarStage: class {
    setState = vi.fn();
    setAnalyser = vi.fn();
    snapshot = vi.fn(() => null);
    dispose = vi.fn();
  },
}));
vi.mock('./assets/lucy-bust.glb?url', () => ({ default: '/lucy-bust.glb' }));
vi.mock('../telemetry.js', () => ({ track: vi.fn() }));
vi.mock('../components/ActivityPanel.js', () => ({ ActivityPanel: (props: { taskId?: string }) => <div data-testid="stub-activity">{props.taskId}</div> }));
vi.mock('../components/ChangesPanel.js', () => ({ ChangesPanel: (props: { taskId?: string }) => <div data-testid="stub-changes">{props.taskId}</div> }));
vi.mock('../components/GitHubPanel.js', () => ({ GitHubPanel: (props: { prs: unknown[] }) => <div data-testid="stub-pr">{props.prs.length}</div> }));
vi.mock('../components/TerminalPanel.js', () => { throw new Error('the inspector must not mount a terminal'); });
vi.mock('../lucy-live/useLucyLive.js', () => ({
  SOUND_OFF_REASON: 'Sound is off in Settings',
  useLucyLive: () => ({
    status: 'off', lucyState: 'idle', operatorText: '', operatorFinal: false, lucyText: '', lastTurnEnd: null,
    timings: { endToFirstAudioMs: null, bargeInStopMs: null }, micLevel: 0, errorMessage: null,
    enabled: false, setEnabled: vi.fn(), unavailableReason: null, serverStatus: { available: false },
  }),
}));
vi.mock('../audio/ask-announcement.js', () => ({
  announceAsk: vi.fn(async () => 'started'),
  announcePermissionNotice: vi.fn(async () => 'started'),
  announceLaunchReport: vi.fn(async () => 'started'),
  stopAskAnnouncement: vi.fn(),
  stopPermissionNotice: vi.fn(),
  stopAllAskAnnouncements: vi.fn(),
  setLiveAskSpeaker: vi.fn(() => () => {}),
}));

import { AvatarDock, type AvatarDockProps } from './AvatarDock.js';
import type { AgentState } from '../../shared/protocol.js';
import { __resetLastClipForTests } from '../audio/last-clip.js';
import { __resetSoundPreferenceForTests } from '../audio/sound-preference.js';
import { __resetSpeechBusForTests } from '../audio/speech-bus.js';
import { AVATAR_PANEL_KEY, AVATAR_ROOM_KEY, __resetAvatarPanelPrefsForTests, getAvatarRoom, setAvatarRoom } from '../store/avatar-panel-prefs.js';
import { __resetLucyConversationForTests } from '../store/lucy-conversation.js';
import { __resetOperatorAsksForTests } from '../store/operator-asks.js';
import { __resetLucyPermissionForTests } from '../store/lucy-permission.js';
import { __resetLucyTypedForTests } from './LucyTypedInput.js';
import { __resetLucyBriefingForTests } from './useLucyBriefing.js';
import { getLucyAskState, __resetLucyAskForTests } from '../store/lucy-ask-context.js';
import { useKookrStore } from '../store/useStore.js';

const MIN = 60_000;
const NOW = new Date(2026, 10, 16, 12, 0, 0).getTime();

function agent(id: string, over: Record<string, unknown> = {}): AgentState {
  return {
    agentId: `agent-${id}`, taskId: `task-${id}`, taskName: `Run ${id}`, cwd: `/work/${id}-project`, description: '', events: [], anomaly: null,
    startedAt: new Date(NOW - 12 * MIN).toISOString(), ...over,
  } as unknown as AgentState;
}

const finding = agent('rel', {
  taskName: 'Package release',
  turnState: 'completed_turn',
  anomaly: { agentId: 'agent-rel', type: 'needs_input', severity: 'warning', explanation: 'The agent says the release is done.', detectedAt: new Date(NOW) },
});

describe('AvatarDock: the task slide-over in the desk', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const onOpenTask = vi.fn((_taskId: string) => true);

  const render = async (props: Partial<AvatarDockProps> = {}): Promise<void> => {
    localStorage.setItem(AVATAR_PANEL_KEY, JSON.stringify({ enabled: true, minimized: false }));
    sessionStorage.setItem(AVATAR_ROOM_KEY, '1');
    __resetAvatarPanelPrefsForTests();
    root = createRoot(container);
    await act(async () => { root!.render(<AvatarDock attentionCount={0} onOpenTask={onOpenTask} {...props} />); });
  };
  const click = async (element: Element | null | undefined): Promise<void> => {
    expect(element).not.toBeNull();
    await act(async () => { (element as HTMLElement).focus(); element!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  };
  const settle = () => act(async () => { await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); });
  const escape = () => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    localStorage.clear();
    sessionStorage.clear();
    onOpenTask.mockClear();
    __resetLucyAskForTests();
    __resetLucyConversationForTests();
    __resetLucyTypedForTests();
    __resetLastClipForTests();
    __resetSoundPreferenceForTests();
    __resetSpeechBusForTests();
    __resetOperatorAsksForTests();
    __resetLucyPermissionForTests();
    __resetLucyBriefingForTests();
    useKookrStore.setState({ agents: [agent('a'), finding], githubState: {} } as never);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1080 });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    localStorage.clear();
    sessionStorage.clear();
    __resetAvatarPanelPrefsForTests();
    useKookrStore.setState({ agents: [], githubState: {} } as never);
    document.body.innerHTML = '';
  });

  test('a Fleet row opens the task inside the desk: the desk stays, nothing is selected in the dashboard, no terminal is mounted', async () => {
    await render({ running: [agent('a')] });
    expect(q('avatar-desk-inspector')).toBeNull();
    await click(q('avatar-desk-row'));
    await settle();
    expect(q('avatar-desk-inspector')!.getAttribute('aria-label')).toBe('Task: Run a');
    expect(getAvatarRoom()).toBe(true);
    expect(onOpenTask).not.toHaveBeenCalled();
    expect(q('stub-activity')!.textContent).toBe('task-a');
    // Decisions and the conversation are still there.
    expect(container.querySelector('[aria-label="Conversation"]')).not.toBeNull();
  });

  test('"Inspect" on a finding card opens it, beside the unchanged "Open task"', async () => {
    await render({ findings: [finding] });
    expect(q('avatar-desk-finding-open')!.textContent).toBe('Open task');
    await click(q('avatar-desk-finding-inspect'));
    await settle();
    expect(q('avatar-desk-inspector')!.getAttribute('aria-label')).toBe('Task: Package release');
    expect(getAvatarRoom()).toBe(true);
  });

  test('the tabs switch between Activity, Changes and Pull request; the pull request tab says when nothing is linked', async () => {
    await render({ running: [agent('a')] });
    await click(q('avatar-desk-row'));
    await settle();
    await click(q('avatar-desk-inspector-tab-changes'));
    await settle();
    expect(q('stub-changes')!.textContent).toBe('task-a');
    expect(q('stub-activity')).toBeNull();
    await click(q('avatar-desk-inspector-tab-pr'));
    await settle();
    expect(q('avatar-desk-inspector')!.textContent).toContain('No pull request or issue is linked');
    act(() => {
      useKookrStore.setState({ githubState: { 'task-a': { prs: [{ ref: { detectedFrom: 'branch' }, number: 7, branch: 'b', url: 'https://github.com/o/r/pull/7', title: 'x', state: 'open' }], issues: [] } } } as never);
    });
    await settle();
    expect(q('stub-pr')!.textContent).toBe('1');
    await click(q('avatar-desk-inspector-tab-activity'));
    await settle();
    expect(q('stub-activity')).not.toBeNull();
  });

  test('Escape closes it and puts focus back on the row that opened it', async () => {
    await render({ running: [agent('a')] });
    const row = q('avatar-desk-row')!;
    await click(row);
    await settle();
    expect(document.activeElement).toBe(q('avatar-desk-inspector'));
    await escape();
    expect(q('avatar-desk-inspector')).toBeNull();
    expect(document.activeElement).toBe(row);
    expect(getAvatarRoom()).toBe(true);
  });

  test('Escape pressed anywhere closes it, even with focus outside it (a dashboard handler underneath cannot take the key)', async () => {
    await render({ running: [agent('a')] });
    await click(q('avatar-desk-row'));
    await settle();
    (document.body as HTMLElement).focus();
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(q('avatar-desk-inspector')).toBeNull();
    expect(getAvatarRoom()).toBe(true);
  });

  test('Close does the same', async () => {
    await render({ running: [agent('a')] });
    const row = q('avatar-desk-row')!;
    await click(row);
    await settle();
    await click(q('avatar-desk-inspector-close'));
    expect(q('avatar-desk-inspector')).toBeNull();
    expect(document.activeElement).toBe(row);
  });

  test('when the row that opened it is gone (the task finished), closing it keeps focus in the desk, not on the page body', async () => {
    await render({ running: [agent('a')] });
    await click(q('avatar-desk-row'));
    await settle();
    await act(async () => { root!.render(<AvatarDock attentionCount={0} onOpenTask={onOpenTask} running={[]} completed={[agent('a', { finishedAt: new Date(NOW - MIN).toISOString() })]} />); });
    await escape();
    expect(q('avatar-desk-inspector')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    expect(container.contains(document.activeElement)).toBe(true);
  });

  test('leaving the desk closes it: coming back shows no stale inspector', async () => {
    await render({ running: [agent('a')] });
    await click(q('avatar-desk-row'));
    await settle();
    expect(q('avatar-desk-inspector')).not.toBeNull();
    act(() => { setAvatarRoom(false); });
    await settle();
    act(() => { setAvatarRoom(true); });
    await settle();
    expect(getAvatarRoom()).toBe(true);
    expect(q('avatar-desk-inspector')).toBeNull();
  });

  test('"Ask Lucy" in the inspector attaches the inspected task to her next request', async () => {
    await render({ running: [agent('a')] });
    await click(q('avatar-desk-row'));
    await settle();
    await click(q('avatar-desk-inspector-ask'));
    expect(getLucyAskState().context).toMatchObject({ taskId: 'task-a' });
    // Her text box is under the panel, so it closes.
    expect(q('avatar-desk-inspector')).toBeNull();
  });

  test('"Open in dashboard" selects the task and leaves the desk, as opening a task always did', async () => {
    await render({ running: [agent('a')] });
    await click(q('avatar-desk-row'));
    await settle();
    await click(q('avatar-desk-inspector-popout'));
    expect(onOpenTask).toHaveBeenCalledWith('task-a');
    expect(getAvatarRoom()).toBe(false);
    expect(q('avatar-desk-inspector')).toBeNull();
  });

  test('a task the dashboard no longer holds falls back to opening it in the dashboard', async () => {
    useKookrStore.setState({ agents: [] } as never);
    await render({ running: [agent('a')] });
    await click(q('avatar-desk-row'));
    expect(onOpenTask).toHaveBeenCalledWith('task-a');
    expect(q('avatar-desk-inspector')).toBeNull();
  });

  test('a task that disappears while it is open says so instead of showing a stale view', async () => {
    await render({ running: [agent('a')] });
    await click(q('avatar-desk-row'));
    await settle();
    act(() => { useKookrStore.setState({ agents: [] } as never); });
    await settle();
    expect(q('avatar-desk-inspector')!.textContent).toContain('no longer on the board');
  });
});
