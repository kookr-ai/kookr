// @vitest-environment happy-dom

// Keyboard triage in the desk (issue #4370): the cursor, the decision keys, and when they must stay silent.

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
import type { OperatorAskView } from '../../shared/contracts/asks.js';
import type { LucyPermissionCardView } from '../../shared/contracts/lucy-permission.js';
import { __resetLastClipForTests } from '../audio/last-clip.js';
import { __resetSoundPreferenceForTests } from '../audio/sound-preference.js';
import { __resetSpeechBusForTests } from '../audio/speech-bus.js';
import { AVATAR_PANEL_KEY, AVATAR_ROOM_KEY, __resetAvatarPanelPrefsForTests, getAvatarRoom } from '../store/avatar-panel-prefs.js';
import { __resetLucyConversationForTests, appendConversationEntry } from '../store/lucy-conversation.js';
import { __resetLucyPermissionForTests, handleLucyPermissionCards } from '../store/lucy-permission.js';
import { ASK_PRESS_GUARD_MS } from './WaitingTray.js';
import { createGChordController } from '../design-system/keyboard-chords.js';
import { DESK_HINT_TEXT } from './useDeskKeyboardTriage.js';
import { __resetOperatorAsksForTests, handleOperatorAsks } from '../store/operator-asks.js';
import { __resetLucyTypedForTests } from './LucyTypedInput.js';
import { __resetLucyBriefingForTests } from './useLucyBriefing.js';

const MIN = 60_000;
const NOW = new Date(2026, 10, 16, 12, 0, 0).getTime();

function ask(id: string, over: Partial<OperatorAskView> = {}): OperatorAskView {
  return {
    id, taskId: `task-${id}`, taskName: `Task ${id}`, question: `Question ${id}?`, options: ['Yes', 'No'], allowText: true,
    state: 'pending', createdAt: NOW - MIN, expiresAt: NOW + 30 * MIN, ...over,
  };
}

function permission(over: Partial<LucyPermissionCardView> = {}): LucyPermissionCardView {
  const since = NOW - MIN;
  return {
    promptId: 'req-aaaa', taskId: 'task-perm', agentId: 'kookr-perm', taskName: 'Billing migration', toolName: 'Bash',
    command: 'npm publish', since,
    permissionRequest: { requestId: 'req-aaaa', toolName: 'Bash', toolInputHash: 'h', detectedAt: new Date(since).toISOString(), ttlMs: 5 * MIN },
    approveKey: '1', denyKey: '3',
    ...over,
  };
}

function agent(id: string, over: Record<string, unknown> = {}): AgentState {
  return {
    agentId: `agent-${id}`, taskId: `task-${id}`, taskName: `Run ${id}`, cwd: `/work/${id}-project`, description: '', events: [], anomaly: null,
    startedAt: new Date(NOW - 12 * MIN).toISOString(), ...over,
  } as unknown as AgentState;
}

const finishedFinding = (over: Record<string, unknown> = {}): AgentState => agent('rel', {
  taskName: 'Package release',
  turnState: 'completed_turn',
  anomaly: { agentId: 'agent-rel', type: 'needs_input', severity: 'warning', explanation: 'The agent says the release is done.\nMore detail.', detectedAt: new Date(NOW) },
  ...over,
});


describe('AvatarDock: keyboard triage in the desk', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  const q = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`);
  const onOpenTask = vi.fn((_taskId: string) => true);
  const render = (props: Partial<AvatarDockProps> = {}): void => {
    localStorage.setItem(AVATAR_PANEL_KEY, JSON.stringify({ enabled: true, minimized: false }));
    sessionStorage.setItem(AVATAR_ROOM_KEY, '1');
    __resetAvatarPanelPrefsForTests();
    root = createRoot(container);
    act(() => { root!.render(<AvatarDock attentionCount={0} onOpenTask={onOpenTask} {...props} />); });
  };
  const pushAsks = (asks: OperatorAskView[]) => act(() => { handleOperatorAsks(asks, undefined, NOW); });
  const pushPermissions = (cards: LucyPermissionCardView[]) => act(() => { handleLucyPermissionCards({ type: 'lucyPermissionCards', cards }); });
  const settle = () => act(async () => { await Promise.resolve(); });
  /** Let the card guard pass. */
  const afterGuard = () => act(() => { vi.setSystemTime(Date.now() + ASK_PRESS_GUARD_MS + 50); });
  const key = (k: string, init: KeyboardEventInit = {}, target: EventTarget = document.body): KeyboardEvent => {
    const event = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
    act(() => { target.dispatchEvent(event); });
    return event;
  };
  const cursorItems = () => [...container.querySelectorAll('.avatar-desk-cursor')];

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    localStorage.clear();
    sessionStorage.clear();
    onOpenTask.mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    __resetLucyConversationForTests();
    __resetLucyTypedForTests();
    __resetLastClipForTests();
    __resetSoundPreferenceForTests();
    __resetSpeechBusForTests();
    __resetOperatorAsksForTests();
    __resetLucyPermissionForTests();
    __resetLucyBriefingForTests();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1920 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 1080 });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    vi.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    __resetAvatarPanelPrefsForTests();
    __resetOperatorAsksForTests();
    __resetLucyPermissionForTests();
    __resetLucyConversationForTests();
    document.body.innerHTML = '';
  });

  test('states the keys in one line under the columns', () => {
    render();
    expect(q('avatar-desk-hints')!.textContent).toBe(DESK_HINT_TEXT);
  });

  test('J and K (and the arrows) move a visible cursor through Decisions, then Fleet', async () => {
    pushAsks([ask('q1')]);
    render({ running: [agent('a'), agent('b')] });
    await settle();
    expect(cursorItems()).toHaveLength(0);
    key('j');
    expect(cursorItems().map((e) => e.getAttribute('data-ask-id'))).toEqual(['q1']);
    key('ArrowDown');
    expect(cursorItems()[0].textContent).toContain('Run a');
    key('j');
    key('j');
    expect(cursorItems()[0].textContent).toContain('Run b');
    expect(cursorItems()).toHaveLength(1);
    expect(cursorItems()[0].getAttribute('aria-current')).toBe('true');
    key('k');
    expect(cursorItems()[0].textContent).toContain('Run a');
  });

  test('Alt+1 and Alt+2 jump to the first Decision and the first Fleet row; Alt+3 and / focus the composer', async () => {
    pushAsks([ask('q1')]);
    render({ running: [agent('a')] });
    await settle();
    key('2', { altKey: true, code: 'Digit2' });
    expect(cursorItems()[0].textContent).toContain('Run a');
    key('1', { altKey: true, code: 'Digit1' });
    expect(cursorItems()[0].getAttribute('data-ask-id')).toBe('q1');
    const composer = container.querySelector<HTMLTextAreaElement>('.avatar-typed textarea')!;
    composer.blur();
    const slash = key('/');
    expect(slash.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(composer);
    composer.blur();
    key('3', { altKey: true, code: 'Digit3' });
    expect(document.activeElement).toBe(composer);
  });

  test('a digit answers the question under the cursor, but only after the guard and never without a cursor', async () => {
    const onAnswerAsk = vi.fn(() => true);
    pushAsks([ask('q1')]);
    render({ onAnswerAsk });
    await settle();
    afterGuard();
    key('2');
    expect(onAnswerAsk).not.toHaveBeenCalled();
    key('j');
    key('2');
    expect(onAnswerAsk).toHaveBeenCalledWith('q1', { optionIndex: 1 });
  });

  test('a decision key right after a card arrived or was replaced is ignored', async () => {
    const onAnswerAsk = vi.fn(() => true);
    pushAsks([ask('q1')]);
    render({ onAnswerAsk });
    await settle();
    afterGuard();
    key('j');
    pushAsks([ask('q1'), ask('q0', { expiresAt: NOW + 5 * MIN })]);
    await settle();
    key('1');
    expect(onAnswerAsk).not.toHaveBeenCalled();
    afterGuard();
    key('1');
    expect(onAnswerAsk).toHaveBeenCalledOnce();
  });

  test('the hook alone holds a decision key right after a card arrived: Y never reaches Approve inside the guard', async () => {
    const sent = vi.fn(() => true);
    render({ onPermissionChoice: sent });
    await settle();
    pushPermissions([permission()]);
    await settle();
    const approve = q('avatar-permission-approve')!;
    const clicked = vi.fn();
    approve.addEventListener('click', clicked);
    key('j');
    // The click event itself is watched, so the tray's own press guard (which acts after the click) cannot hide a miss.
    key('y');
    key('Y');
    expect(clicked).not.toHaveBeenCalled();
    afterGuard();
    key('y');
    expect(clicked).toHaveBeenCalledOnce();
  });

  test('Enter is held by the guard too: a row that took the cursor\'s place is not opened', async () => {
    render({ running: [agent('a', { taskName: 'Same' })] });
    await settle();
    afterGuard();
    key('j');
    act(() => { root!.render(<AvatarDock attentionCount={0} onOpenTask={onOpenTask} running={[agent('b', { taskName: 'Same' }), agent('a', { taskName: 'Same' })]} />); });
    await settle();
    key('Enter');
    expect(onOpenTask).not.toHaveBeenCalled();
    afterGuard();
    key('Enter');
    expect(onOpenTask).toHaveBeenCalledOnce();
  });

  test('Y approves and N denies the permission prompt under the cursor, after the guard', async () => {
    const sent = vi.fn(() => true);
    pushPermissions([permission()]);
    render({ onPermissionChoice: sent });
    await settle();
    afterGuard();
    key('y');
    expect(sent).not.toHaveBeenCalled();
    key('j');
    key('Y');
    expect(sent).toHaveBeenCalledOnce();
    expect(sent.mock.calls[0][0]).toMatchObject({ type: 'permissionChoice', keystroke: '1' });
  });

  test('N sends the deny key', async () => {
    const sent = vi.fn(() => true);
    pushPermissions([permission()]);
    render({ onPermissionChoice: sent });
    await settle();
    afterGuard();
    key('j');
    key('n');
    expect(sent.mock.calls[0][0]).toMatchObject({ type: 'permissionChoice', keystroke: '3' });
  });

  test('R focuses the question\'s text field; Enter opens the task of a Fleet row', async () => {
    pushAsks([ask('q1')]);
    render({ running: [agent('a')] });
    await settle();
    afterGuard();
    key('j');
    const field = container.querySelector<HTMLInputElement>('[data-testid="avatar-ask-input"]')!;
    const r = key('r');
    expect(r.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(field);
    field.blur();
    key('j');
    key('Enter');
    expect(onOpenTask).toHaveBeenCalledWith('task-a');
  });

  test('typing in the composer or an answer field, a dialog, or a held modifier never triggers a key', async () => {
    const onAnswerAsk = vi.fn(() => true);
    pushAsks([ask('q1')]);
    render({ onAnswerAsk, running: [agent('a')] });
    await settle();
    afterGuard();
    key('j');
    const composer = container.querySelector<HTMLTextAreaElement>('.avatar-typed textarea')!;
    const field = container.querySelector<HTMLInputElement>('[data-testid="avatar-ask-input"]')!;
    for (const target of [composer, field]) {
      expect(key('1', {}, target).defaultPrevented).toBe(false);
      expect(key('j', {}, target).defaultPrevented).toBe(false);
      expect(key('/', {}, target).defaultPrevented).toBe(false);
    }
    key('1', { ctrlKey: true });
    key('1', { metaKey: true });
    const dialog = document.createElement('div');
    dialog.className = 'dialog-overlay';
    document.body.appendChild(dialog);
    key('1');
    key('j');
    dialog.remove();
    expect(onAnswerAsk).not.toHaveBeenCalled();
    expect(cursorItems()).toHaveLength(1);
    expect(cursorItems()[0].getAttribute('data-ask-id')).toBe('q1');
  });

  test('the cursor is dropped when its item goes away, and decision keys stop', async () => {
    const onAnswerAsk = vi.fn(() => true);
    pushAsks([ask('q1')]);
    render({ onAnswerAsk });
    await settle();
    afterGuard();
    key('j');
    pushAsks([ask('q1', { state: 'answered', answeredVia: 'dashboard', answer: { kind: 'option', label: 'Yes' }, resolvedAt: NOW })]);
    await settle();
    afterGuard();
    expect(cursorItems()).toHaveLength(0);
    key('1');
    expect(onAnswerAsk).not.toHaveBeenCalled();
  });

  test('yields while a g-chord leader is armed so g r bubbles to window instead of focusing ask input', async () => {
    pushAsks([ask('q1')]);
    render();
    await settle();
    afterGuard();
    key('j');
    const gCtrl = createGChordController();
    gCtrl.handleKeyDown({ key: 'g' }, Date.now());
    const rDuringG = key('r');
    expect(rDuringG.defaultPrevented).toBe(false);
    gCtrl.reset();
    const rAfterReset = key('r');
    expect(rAfterReset.defaultPrevented).toBe(true);
  });

  test('suppresses desk triage keys inside role=combobox targets', async () => {
    const onAnswerAsk = vi.fn(() => true);
    pushAsks([ask('q1')]);
    render({ onAnswerAsk });
    await settle();
    afterGuard();
    key('j');
    const combo = document.createElement('div');
    combo.setAttribute('role', 'combobox');
    document.body.appendChild(combo);
    expect(key('1', {}, combo).defaultPrevented).toBe(false);
    expect(key('j', {}, combo).defaultPrevented).toBe(false);
    expect(onAnswerAsk).not.toHaveBeenCalled();
    combo.remove();
  });
});
