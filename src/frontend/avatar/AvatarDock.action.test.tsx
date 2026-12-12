// @vitest-environment happy-dom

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
const speech = vi.hoisted(() => ({
  announceAsk: vi.fn(async () => 'started'),
  stopAskAnnouncement: vi.fn(),
  stopAllAskAnnouncements: vi.fn(),
  announceLaunchReport: vi.fn(async () => 'started'),
}));
vi.mock('../audio/ask-announcement.js', () => speech);

import { AvatarDock } from './AvatarDock.js';
import { timeLeftWords } from './LucyActionCard.js';
import { __resetLucyTypedForTests } from './LucyTypedInput.js';
import { __resetLastClipForTests } from '../audio/last-clip.js';
import { __resetSoundPreferenceForTests } from '../audio/sound-preference.js';
import { __resetSpeechBusForTests } from '../audio/speech-bus.js';
import { AVATAR_PANEL_KEY, __resetAvatarPanelPrefsForTests } from '../store/avatar-panel-prefs.js';
import { __resetLucyActionForTests, getLucyActionSnapshot, handleLucyAction, type LucyActionMessage } from '../store/lucy-action.js';
import { __resetLucyConversationForTests, appendConversationEntry } from '../store/lucy-conversation.js';
import { __resetLucyLaunchForTests, handleLucyLaunch } from '../store/lucy-launch.js';
import { useKookrStore } from '../store/useStore.js';
import type { LucyActionProposalView } from '../../shared/contracts/lucy-action.js';

const CONV = 'typed-abc';
const base = { id: 'a1', taskId: 't1', taskName: 'Billing migration', asked: 'tell the billing task to rebase on main', readBack: 'I will type that.', expiresAt: Date.now() + 100_000 };
const reply = (over: Partial<LucyActionProposalView> = {}): LucyActionProposalView => ({
  ...base, kind: 'reply', title: 'Reply to Billing migration', text: 'Rebase on main. Then run the whole test suite again and tell me what failed.', ...over,
} as LucyActionProposalView);
const answer = (): LucyActionProposalView => ({
  ...base, kind: 'answer', title: 'Answer Billing migration', askId: 'q1', question: 'Which database should the migration use?',
  answer: { kind: 'option', index: 1, label: 'SQLite' }, asked: 'answer sqlite',
});
const close = (): LucyActionProposalView => ({ ...base, kind: 'close', title: 'Close Billing migration', asked: 'close the billing task' });

describe('AvatarDock: Lucy action card', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const flush = async () => { await act(async () => { await Promise.resolve(); }); };
  const send = (msg: LucyActionMessage) => act(async () => { handleLucyAction(msg); });
  const showCard = (proposal: LucyActionProposalView = reply()) => send({ conversationId: CONV, proposal });
  /** What became of her cards, as written in the conversation. */
  const results = () => [...container.querySelectorAll('[data-testid="avatar-launch-result"] .avatar-entry-event-text')].map((el) => el.textContent);
  // The dock makes other requests of its own (its settings); only the ones about her proposals are looked at.
  const posts = () => vi.mocked(fetch).mock.calls
    .map(([url, init]) => ({ url: String(url), body: JSON.parse(String(init?.body ?? 'null')) }))
    .filter((call) => call.url.startsWith('/api/lucy/action/'));

  function mount() {
    localStorage.setItem(AVATAR_PANEL_KEY, JSON.stringify({ enabled: true, minimized: false, position: null }));
    __resetAvatarPanelPrefsForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root!.render(<AvatarDock attentionCount={0} />); });
  }

  beforeEach(() => {
    __resetLucyConversationForTests();
    __resetLucyTypedForTests();
    localStorage.clear();
    __resetLastClipForTests(); __resetSoundPreferenceForTests(); __resetSpeechBusForTests();
    __resetLucyLaunchForTests(); __resetLucyActionForTests();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ outcome: 'unknown', proposalId: 'zzz' }), { status: 200 })));
  });
  afterEach(() => {
    act(() => { root?.unmount(); });
    root = null;
    container?.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test('nothing is shown until she proposes something', () => {
    mount();
    expect(q('avatar-action')).toBeNull();
  });

  test('a reply card shows its title, the whole text that will be typed, the operator\'s words, Send and Cancel', async () => {
    mount();
    await showCard();
    expect(q('avatar-action-title')!.textContent).toBe('Reply to Billing migration');
    expect(q('avatar-action-kind')!.textContent).toBe('Reply');
    // Exactly what will be sent: the full text, not a summary of it.
    expect(q('avatar-action-text')!.textContent).toBe(reply().kind === 'reply' ? (reply() as { text: string }).text : '');
    expect(q('avatar-action-asked')!.textContent).toContain('tell the billing task to rebase on main');
    expect(q('avatar-action-confirm')!.textContent).toBe('Send');
    expect(q('avatar-action-cancel')!.textContent).toBe('Cancel');
    expect(q('avatar-action-card')!.getAttribute('aria-label')).toBe('Reply Lucy proposes to send');
  });

  test('a card that replaces another ignores a press for a moment, then works (#4149)', async () => {
    mount();
    await showCard();
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
    await showCard({ ...close(), id: 'a2', expiresAt: t0 + 100_000 });
    expect(q('avatar-action-title')!.textContent).toBe('Close Billing migration');
    await act(async () => { q('avatar-action-confirm')!.click(); });
    expect(posts()).toEqual([]);
    vi.setSystemTime(t0 + 1000);
    await act(async () => { q('avatar-action-confirm')!.click(); });
    expect(posts()).toHaveLength(1);
    expect(posts()[0]!.url).toContain('confirm');
  });

  test('the real order, cancelled outcome then the new proposal, also guards the new card (#4149)', async () => {
    mount();
    await showCard();
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(t0);
    await send({ conversationId: CONV, outcome: { outcome: 'cancelled', proposalId: 'a1' } });
    await showCard({ ...close(), id: 'a2', expiresAt: t0 + 100_000 });
    await act(async () => { q('avatar-action-cancel')!.click(); });
    expect(posts()).toEqual([]);
    vi.setSystemTime(t0 + 1000);
    await act(async () => { q('avatar-action-cancel')!.click(); });
    expect(posts()).toHaveLength(1);
  });

  test('a card names the task by project and short id when the server sends it (#4149)', async () => {
    mount();
    await showCard(reply({ taskRef: 'Billing · t1' }));
    expect(q('avatar-action-task')!.textContent).toContain('Billing · t1');
  });

  test('an answer card shows the question and the chosen choice', async () => {
    mount();
    await showCard(answer());
    expect(q('avatar-action-title')!.textContent).toBe('Answer Billing migration');
    expect(q('avatar-action-question')!.textContent).toContain('Which database should the migration use?');
    expect(q('avatar-action-text')!.textContent).toContain('SQLite');
    expect(q('avatar-action-text')!.textContent).toContain('Your choice');
    expect(q('avatar-action-confirm')!.textContent).toBe('Send');
  });

  test('a free-text answer is shown in full as the operator\'s answer', async () => {
    mount();
    await showCard({ ...answer(), answer: { kind: 'text', text: 'Use the staging database.' } } as LucyActionProposalView);
    expect(q('avatar-action-text')!.textContent).toContain('Your answer');
    expect(q('avatar-action-text')!.textContent).toContain('Use the staging database.');
  });

  test('a close card says what closing does and its button says Close', async () => {
    mount();
    await showCard(close());
    expect(q('avatar-action-title')!.textContent).toBe('Close Billing migration');
    expect(q('avatar-action-kind')!.textContent).toBe('Close');
    expect(q('avatar-action-text')!.textContent).toMatch(/says it is finished/);
    expect(q('avatar-action-confirm')!.textContent).toBe('Close');
  });

  test('the card says how long it waits, and that nothing happens unless the operator confirms', async () => {
    mount();
    await showCard();
    expect(q('avatar-action-expiry')!.getAttribute('role')).toBe('timer');
    expect(q('avatar-action-expiry')!.textContent).toMatch(/^Waits for you for 1 min \d+ s\. Nothing happens unless you confirm\.$/);
    expect(timeLeftWords(100_000, 0)).toBe('1 min 40 s');
    expect(timeLeftWords(40_000, 0)).toBe('40 s');
    expect(timeLeftWords(0, 5)).toBe('0 s');
  });

  test('long text scrolls inside its own keyboard-reachable region; the buttons are outside it', async () => {
    mount();
    await showCard(reply({ text: 'A very long reply. '.repeat(200) } as Partial<LucyActionProposalView>));
    const body = q('avatar-action-card')!.querySelector<HTMLElement>('.avatar-launch-body')!;
    expect(body.getAttribute('role')).toBe('region');
    expect(body.tabIndex).toBe(0);
    expect(body.contains(q('avatar-action-text'))).toBe(true);
    expect(body.contains(q('avatar-action-confirm'))).toBe(false);
    expect(body.contains(q('avatar-action-cancel'))).toBe(false);
  });

  test('the card sits at the end of the conversation, above the composer', async () => {
    mount();
    await showCard();
    expect(q('avatar-thread-wrap')!.contains(q('avatar-action'))).toBe(true);
    // The composer comes after the conversation, so the card is directly above it.
    expect(q('avatar-thread-wrap')!.compareDocumentPosition(q('avatar-typed-input')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('Send posts the conversation and the proposal id, and nothing else', async () => {
    mount();
    await showCard();
    await act(async () => { q('avatar-action-confirm')!.click(); });
    await flush();
    expect(posts()).toEqual([{ url: '/api/lucy/action/confirm', body: { conversationId: CONV, proposalId: 'a1' } }]);
  });

  test('Cancel posts a decline', async () => {
    mount();
    await showCard();
    await act(async () => { q('avatar-action-cancel')!.click(); });
    await flush();
    expect(posts()).toEqual([{ url: '/api/lucy/action/decline', body: { conversationId: CONV, proposalId: 'a1' } }]);
  });

  test('Enter does not confirm an action card: only a click or the operator\'s "go" does', async () => {
    mount();
    await showCard();
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await flush();
    expect(posts()).toEqual([]);
    expect(q('avatar-action-card')).not.toBeNull();
  });

  test('a second press while the first is on its way sends nothing more', async () => {
    let release: (value: Response) => void = () => {};
    vi.stubGlobal('fetch', vi.fn((url: string) => (String(url).startsWith('/api/lucy/')
      ? new Promise<Response>((resolve) => { release = resolve; })
      : Promise.resolve(new Response('{}', { status: 200 })))));
    mount();
    await showCard();
    await act(async () => { q('avatar-action-confirm')!.click(); });
    expect(q('avatar-action-confirm')!.getAttribute('aria-disabled')).toBe('true');
    await act(async () => { q('avatar-action-confirm')!.click(); q('avatar-action-cancel')!.click(); });
    expect(posts()).toHaveLength(1);
    await act(async () => { release(new Response(JSON.stringify({ outcome: 'done', proposalId: 'a1', kind: 'reply', taskId: 't1' }), { status: 200 })); });
    await flush();
    expect(results()).toEqual(['Reply to Billing migration: Sent']);
  });

  test.each([
    [{ outcome: 'done', proposalId: 'a1', kind: 'reply', taskId: 't1' }, 'Sent'],
    [{ outcome: 'done', proposalId: 'a1', kind: 'close', taskId: 't1' }, 'Closed'],
    [{ outcome: 'done', proposalId: 'a1', kind: 'answer', taskId: 't1', note: 'The task had ended, so it was not typed into it.' }, 'Recorded. The task had ended, so it was not typed into it.'],
    [{ outcome: 'refused', proposalId: 'a1', reason: 'That question was already answered, so I did not send anything.' }, 'That question was already answered, so I did not send anything.'],
    [{ outcome: 'declined', proposalId: 'a1' }, 'Cancelled'],
    [{ outcome: 'cancelled', proposalId: 'a1' }, 'Cancelled'],
    [{ outcome: 'expired', proposalId: 'a1' }, 'That request timed out'],
  ] as const)('the server\'s outcome %j turns the card into one line of the conversation ending in %j', async (outcome, line) => {
    mount();
    await showCard();
    const title = q('avatar-action-title')!.textContent;
    await send({ conversationId: CONV, outcome });
    expect(q('avatar-action-card')).toBeNull();
    expect(results()).toEqual([`${title}: ${line}`]);
  });

  test('what became of the card is also told through the always-present status region', async () => {
    mount();
    await showCard();
    expect(q('avatar-typed-announce')!.textContent).toBe('');
    await send({ conversationId: CONV, outcome: { outcome: 'refused', proposalId: 'a1', reason: 'That question was already answered, so I did not send anything.' } });
    expect(q('avatar-typed-announce')!.textContent).toBe('Reply to Billing migration: That question was already answered, so I did not send anything.');
  });

  test('an outcome line already in the saved thread is not announced when the panel opens', () => {
    appendConversationEntry({ kind: 'launch-outcome', text: 'Old: Sent', started: true });
    mount();
    expect(q('avatar-typed-announce')!.textContent).toBe('');
  });

  test('the real outcome replacing a local timed out line is announced', async () => {
    vi.useFakeTimers();
    mount();
    await showCard(reply({ expiresAt: Date.now() + 5_000 } as Partial<LucyActionProposalView>));
    await act(async () => { vi.advanceTimersByTime(5_100); });
    expect(q('avatar-typed-announce')!.textContent).toBe('Reply to Billing migration: That request timed out');
    await send({ conversationId: CONV, outcome: { outcome: 'done', proposalId: 'a1', kind: 'reply', taskId: 't1' } });
    expect(results()).toEqual(['Reply to Billing migration: Sent']);
    expect(q('avatar-typed-announce')!.textContent).toBe('Reply to Billing migration: Sent');
  });

  test('the Send button that holds focus hands it to the thread when the card goes', async () => {
    mount();
    await showCard();
    const button = q('avatar-action-confirm')!;
    act(() => { button.focus(); });
    expect(document.activeElement).toBe(button);
    await send({ conversationId: CONV, outcome: { outcome: 'done', proposalId: 'a1', kind: 'reply', taskId: 't1' } });
    expect(button.isConnected).toBe(false);
    expect(document.activeElement).toBe(q('avatar-thread'));
  });

  test('focus the operator moved elsewhere is not taken back when the card goes', async () => {
    mount();
    await showCard();
    act(() => { q('avatar-action-confirm')!.focus(); });
    act(() => { q('avatar-typed-input')!.focus(); });
    await send({ conversationId: CONV, outcome: { outcome: 'done', proposalId: 'a1', kind: 'reply', taskId: 't1' } });
    expect(document.activeElement).toBe(q('avatar-typed-input'));
  });

  test('an outcome for another proposal leaves the card alone', async () => {
    mount();
    await showCard();
    await send({ conversationId: CONV, outcome: { outcome: 'done', proposalId: 'other', kind: 'reply', taskId: 't1' } });
    expect(q('avatar-action-card')).not.toBeNull();
    expect(results()).toEqual([]);
  });

  test('the result line opens the task and stays in the conversation', async () => {
    const selectAgent = vi.fn();
    useKookrStore.setState({ agents: [{ agentId: 'kookr-s1', taskId: 't1' }] as never, selectAgent } as never);
    mount();
    await showCard();
    await send({ conversationId: CONV, outcome: { outcome: 'done', proposalId: 'a1', kind: 'reply', taskId: 't1' } });
    await act(async () => { q('avatar-launch-open')!.click(); });
    expect(selectAgent).toHaveBeenCalledWith('kookr-s1', 't1');
    expect(q('avatar-action')).toBeNull();
    expect(results()).toHaveLength(1);
    expect(container.querySelector('[aria-label="Dismiss result"]')).toBeNull();
  });

  test('a failed press says so and keeps the card, so the operator can try again', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    mount();
    await showCard();
    await act(async () => { q('avatar-action-confirm')!.click(); });
    await flush();
    expect(q('avatar-action-error')!.textContent).toBe('Lucy could not do that. Try again.');
    expect(q('avatar-action-card')).not.toBeNull();
    expect(getLucyActionSnapshot().sending).toBe(false);
  });

  test('the card goes by itself when its time is up', async () => {
    vi.useFakeTimers();
    mount();
    await showCard(reply({ expiresAt: Date.now() + 5_000 } as Partial<LucyActionProposalView>));
    expect(q('avatar-action-card')).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(5_100); });
    expect(q('avatar-action-card')).toBeNull();
    expect(results().join(' ')).toContain('That request timed out');
    expect(posts()).toEqual([]);
  });

  test('a new card replaces the one shown; the last result stays in the conversation', async () => {
    mount();
    await showCard();
    await send({ conversationId: CONV, outcome: { outcome: 'declined', proposalId: 'a1' } });
    expect(results()).toHaveLength(1);
    await showCard({ ...close(), id: 'a2' });
    expect(results()).toHaveLength(1);
    expect(q('avatar-action-title')!.textContent).toBe('Close Billing migration');
  });
});
