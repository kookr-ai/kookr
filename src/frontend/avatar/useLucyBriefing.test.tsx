// @vitest-environment happy-dom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { LUCY_BRIEFING_PATH } from '../../shared/contracts/lucy-briefing.js';
import { __resetLucyConversationForTests, appendConversationEntry, getConversationEntries, removeConversationEntries } from '../store/lucy-conversation.js';
import type { PresenceSources } from './operator-presence.js';
import { __resetLucyTypedForTests, getLucyTypedState } from './LucyTypedInput.js';
import { BRIEFING_FRESH_MS, __resetLucyBriefingForTests, briefingEntryId, briefingUrl, offerBriefing, useLucyBriefing } from './useLucyBriefing.js';

const MIN = 60_000;
const START = 1_700_000_000_000;

interface Briefing { text: string; chips: string[]; signature: string }
const WAITING: Briefing = { text: 'Billing migration is stopped on a question. Two more are working.', chips: ['Walk me through the question', 'What is everyone working on?'], signature: 'sig-waiting' };
const CLEAR: Briefing = { text: 'All clear: nothing needs you. Three tasks are working.', chips: ['What is everyone working on?'], signature: 'sig-clear' };

/** A server whose briefing the test sets, and a count of how often it was asked. */
function fakeServer(initial: Briefing | number) {
  const state = { current: initial as Briefing | number };
  const fetcher = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
    expect(String(input).split('?')[0]).toBe(LUCY_BRIEFING_PATH);
    const answer = state.current;
    if (typeof answer === 'number') return new Response(JSON.stringify({ error: 'lucy_operator_disabled' }), { status: answer });
    return new Response(JSON.stringify({ ...answer, at: 1 }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  return { state, fetcher: fetcher as unknown as typeof fetch, calls: () => fetcher.mock.calls.length, fetcherCalls: () => fetcher.mock.calls };
}

const briefings = () => getConversationEntries().filter((entry) => entry.kind === 'typed-lucy' && entry.briefing !== undefined);

describe('offerBriefing', () => {
  let now = START;
  const clock = () => now;

  beforeEach(() => {
    now = START;
    __resetLucyConversationForTests();
    __resetLucyBriefingForTests();
  });

  test('a briefing is fresh for 30 minutes', () => {
    expect(BRIEFING_FRESH_MS).toBe(30 * MIN);
  });

  test('writes the briefing as a finished message from Lucy, with its follow-ups and its signature', async () => {
    const server = fakeServer(WAITING);
    expect(await offerBriefing('opened', { fetcher: server.fetcher, now: clock })).toBe('written');
    expect(getConversationEntries()).toEqual([
      expect.objectContaining({ kind: 'typed-lucy', status: 'done', text: WAITING.text, chips: WAITING.chips, briefing: 'sig-waiting', at: START }),
    ]);
  });

  test('a message without follow-ups stores no empty list', async () => {
    const server = fakeServer({ ...CLEAR, chips: [] });
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock });
    expect(getConversationEntries()[0]).not.toHaveProperty('chips');
  });

  test('panel shown: the same signature within 30 minutes is not repeated', async () => {
    const server = fakeServer(WAITING);
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock });
    now += BRIEFING_FRESH_MS - 1;
    expect(await offerBriefing('opened', { fetcher: server.fetcher, now: clock })).toBe('repeat');
    expect(briefings()).toHaveLength(1);
  });

  test('panel shown: the same signature is written again once the last one is 30 minutes old', async () => {
    const server = fakeServer(WAITING);
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock });
    now += BRIEFING_FRESH_MS;
    expect(await offerBriefing('opened', { fetcher: server.fetcher, now: clock })).toBe('written');
    expect(briefings()).toHaveLength(2);
  });

  test('panel shown: a changed signature is written even a minute after the last briefing', async () => {
    const server = fakeServer(WAITING);
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock });
    now += MIN;
    server.state.current = CLEAR;
    expect(await offerBriefing('opened', { fetcher: server.fetcher, now: clock })).toBe('written');
    expect(briefings().map((entry) => entry.text)).toEqual([WAITING.text, CLEAR.text]);
  });

  test('panel shown: it is the newest briefing in the thread that counts, not an older one with the same signature', async () => {
    appendConversationEntry({ kind: 'typed-lucy', status: 'done', text: CLEAR.text, briefing: 'sig-clear', at: START - 20 * MIN });
    appendConversationEntry({ kind: 'typed-lucy', status: 'done', text: WAITING.text, briefing: 'sig-waiting', at: START - 10 * MIN });
    appendConversationEntry({ kind: 'typed-you', text: 'thanks', at: START - 5 * MIN });
    const server = fakeServer(CLEAR);
    expect(await offerBriefing('opened', { fetcher: server.fetcher, now: clock })).toBe('written');
  });

  test('operator back: nothing is written when the signature is the one of the last briefing, however old', async () => {
    const server = fakeServer(WAITING);
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock });
    now += 5 * 60 * MIN;
    expect(await offerBriefing('returned', { fetcher: server.fetcher, now: clock })).toBe('repeat');
    expect(briefings()).toHaveLength(1);
  });

  test('operator back: a changed signature is written', async () => {
    const server = fakeServer(WAITING);
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock });
    now += 11 * MIN;
    server.state.current = CLEAR;
    expect(await offerBriefing('returned', { fetcher: server.fetcher, now: clock })).toBe('written');
    expect(briefings().map((entry) => entry.briefing)).toEqual(['sig-waiting', 'sig-clear']);
  });

  test('operator back: the last briefing is remembered even when the thread no longer holds it', async () => {
    const server = fakeServer(WAITING);
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock });
    __resetLucyConversationForTests();
    now += 11 * MIN;
    expect(await offerBriefing('returned', { fetcher: server.fetcher, now: clock })).toBe('repeat');
    expect(briefings()).toHaveLength(0);
  });

  test.each([
    ['the conversation is off (404)', 404],
    ['the conversation cannot run (503)', 503],
  ])('writes nothing when %s', async (_label, status) => {
    const server = fakeServer(status);
    expect(await offerBriefing('opened', { fetcher: server.fetcher, now: clock })).toBe('unavailable');
    expect(getConversationEntries()).toEqual([]);
  });

  test('a return asks for the time away, rounded down to five minutes; an opening and an unknown time ask for nothing', async () => {
    const server = fakeServer(WAITING);
    await offerBriefing('returned', { fetcher: server.fetcher, now: clock, awayMs: 8 * 60 * MIN + 3 * MIN });
    const asked = String(server.fetcherCalls()[0]![0]);
    const left = Math.floor((START - (8 * 60 * MIN + 3 * MIN)) / (5 * MIN)) * 5 * MIN;
    expect(asked).toBe(`${LUCY_BRIEFING_PATH}?since=${left}&awayMs=${8 * 60 * MIN}`);
    expect(briefingUrl(undefined, START)).toBe(LUCY_BRIEFING_PATH);
    expect(briefingUrl(0, START)).toBe(LUCY_BRIEFING_PATH);
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock, awayMs: 8 * 60 * MIN });
    expect(String(server.fetcherCalls()[1]![0])).toBe(LUCY_BRIEFING_PATH);
  });

  test('a start rounded down to five minutes, not to the nearest', () => {
    // 2 minutes 40 seconds past a bucket: rounding to the nearest would move the start forward and miss outcomes.
    const nowMs = 5 * 60_000 * 1000 + 160_000;
    expect(briefingUrl(0.5 * 3_600_000, nowMs)).toBe(`${LUCY_BRIEFING_PATH}?since=${Math.floor((nowMs - 1_800_000) / 300_000) * 300_000}&awayMs=1800000`);
    expect(Math.floor((nowMs - 1_800_000) / 300_000) * 300_000).toBeLessThan(nowMs - 1_800_000);
  });

  test('a handoff briefing then the same needs without one, after a reload or a short break, is not written twice; new outcomes are', async () => {
    const server = fakeServer({ ...WAITING, signature: 'needs1~away1' });
    await offerBriefing('returned', { fetcher: server.fetcher, now: clock, awayMs: 8 * 60 * MIN });
    expect(briefings()).toHaveLength(1);
    // A reload a minute later: same needs, no handoff.
    now += MIN;
    server.state.current = { ...WAITING, signature: 'needs1' };
    expect(await offerBriefing('opened', { fetcher: server.fetcher, now: clock })).toBe('repeat');
    // A twelve minute break: same needs, no handoff.
    now += 12 * MIN;
    expect(await offerBriefing('returned', { fetcher: server.fetcher, now: clock, awayMs: 12 * MIN })).toBe('repeat');
    // Another long break with the same needs but other outcomes.
    now += 2 * 60 * MIN;
    server.state.current = { ...WAITING, signature: 'needs1~away2' };
    expect(await offerBriefing('returned', { fetcher: server.fetcher, now: clock, awayMs: 2 * 60 * MIN })).toBe('written');
    // The same one again (two tabs, or a second look): not again.
    expect(await offerBriefing('returned', { fetcher: server.fetcher, now: clock, awayMs: 2 * 60 * MIN })).toBe('repeat');
    expect(briefings()).toHaveLength(2);
  });

  test('two tabs that notice the same return seconds apart ask for the same thing', () => {
    const away = 3 * 60 * MIN + 20_000;
    expect(briefingUrl(away, START)).toBe(briefingUrl(away + 4_000, START + 4_000));
  });

  test('a 404 or 503 marks Lucy\'s conversation unavailable, so the thread can show the setup card instead of buttons that fail (issue #4363)', async () => {
    __resetLucyTypedForTests();
    await offerBriefing('opened', { fetcher: fakeServer(404).fetcher, now: clock });
    expect(getLucyTypedState()).toMatchObject({ off: true });
    expect(getLucyTypedState().offReason).toBeUndefined();

    __resetLucyTypedForTests();
    const unusable = vi.fn(async () => new Response(JSON.stringify({ error: 'lucy_operator_unavailable', message: 'Lucy needs an OpenRouter key.' }), { status: 503 })) as unknown as typeof fetch;
    await offerBriefing('opened', { fetcher: unusable, now: clock });
    expect(getLucyTypedState()).toMatchObject({ off: true, offReason: 'Lucy needs an OpenRouter key.' });

    // A 503 that is not Kookr's own (a proxy while the server restarts) does not switch her off.
    __resetLucyTypedForTests();
    const proxy = vi.fn(async () => new Response('Bad gateway', { status: 503 })) as unknown as typeof fetch;
    await offerBriefing('opened', { fetcher: proxy, now: clock });
    expect(getLucyTypedState().off).toBe(false);

    __resetLucyTypedForTests();
    const broken = vi.fn(async () => new Response('{}', { status: 500 })) as unknown as typeof fetch;
    await offerBriefing('opened', { fetcher: broken, now: clock });
    expect(getLucyTypedState().off).toBe(false);
  });

  test('writes nothing when the server cannot be reached or answers something else', async () => {
    const offline = vi.fn(async () => { throw new TypeError('offline'); }) as unknown as typeof fetch;
    expect(await offerBriefing('opened', { fetcher: offline, now: clock })).toBe('unavailable');
    const junk = vi.fn(async () => new Response(JSON.stringify({ text: '', signature: 7 }), { status: 200 })) as unknown as typeof fetch;
    expect(await offerBriefing('opened', { fetcher: junk, now: clock })).toBe('unavailable');
    expect(getConversationEntries()).toEqual([]);
  });

  test('the entry id comes from the signature and the briefing it follows, so two tabs build the same one', async () => {
    const server = fakeServer(WAITING);
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock });
    const first = briefings()[0]!;
    expect(first.id).toBe(briefingEntryId('sig-waiting', undefined));
    expect(first.id).toBe('briefing:sig-waiting:0');

    // Another tab, a moment later, that has not seen the first tab's entry yet: it builds the same id.
    removeConversationEntries([first.id]);
    __resetLucyBriefingForTests();
    now += 40;
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock });
    expect(briefings().map((entry) => entry.id)).toEqual(['briefing:sig-waiting:0']);
  });

  test('the same briefing written by another tab into the shared thread is not added a second time', async () => {
    const server = fakeServer(WAITING);
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock });
    // The other tab decided at the same moment and writes the entry it built, with the same id.
    appendConversationEntry({ id: briefingEntryId('sig-waiting', undefined), kind: 'typed-lucy', status: 'done', text: WAITING.text, briefing: 'sig-waiting' });
    expect(briefings()).toHaveLength(1);
  });

  test('what waits changes and then changes back: the third briefing has an id of its own and is written', async () => {
    const server = fakeServer(WAITING);
    await offerBriefing('opened', { fetcher: server.fetcher, now: clock });
    now += 11 * MIN;
    server.state.current = CLEAR;
    await offerBriefing('returned', { fetcher: server.fetcher, now: clock });
    now += 11 * MIN;
    server.state.current = WAITING;
    expect(await offerBriefing('returned', { fetcher: server.fetcher, now: clock })).toBe('written');
    expect(briefings().map((entry) => entry.id)).toEqual([
      'briefing:sig-waiting:0',
      `briefing:sig-clear:${START}`,
      `briefing:sig-waiting:${START + 11 * MIN}`,
    ]);
  });

  test('two offers at the same moment give one briefing', async () => {
    const server = fakeServer(WAITING);
    const [first, second] = await Promise.all([
      offerBriefing('opened', { fetcher: server.fetcher, now: clock }),
      offerBriefing('returned', { fetcher: server.fetcher, now: clock }),
    ]);
    expect([first, second]).toEqual(['written', 'busy']);
    expect(server.calls()).toBe(1);
    expect(briefings()).toHaveLength(1);
  });
});

describe('useLucyBriefing', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;
  let now = START;
  let hidden = false;
  const visibility = new Set<() => void>();
  const activity = new Set<() => void>();
  const presence: PresenceSources = {
    now: () => now,
    isHidden: () => hidden,
    onVisibilityChange: (listener) => { visibility.add(listener); return () => visibility.delete(listener); },
    onActivity: (listener) => { activity.add(listener); return () => activity.delete(listener); },
  };
  const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  const movePointer = async () => { act(() => { for (const listener of activity) listener(); }); await settle(); };
  const showTab = async () => { hidden = false; act(() => { for (const listener of visibility) listener(); }); await settle(); };
  const hideTab = () => { hidden = true; act(() => { for (const listener of visibility) listener(); }); };

  function Harness({ shown, fetcher }: { shown: boolean; fetcher: typeof fetch }) {
    useLucyBriefing({ shown, fetcher, now: () => now, presence });
    return null;
  }
  const render = async (shown: boolean, fetcher: typeof fetch) => {
    act(() => { root!.render(<Harness shown={shown} fetcher={fetcher} />); });
    await settle();
  };

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    now = START;
    hidden = false;
    visibility.clear();
    activity.clear();
    __resetLucyConversationForTests();
    __resetLucyBriefingForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    container.remove();
  });

  test('she writes the briefing the first time the panel is shown, and not again when it is minimised and reopened', async () => {
    const server = fakeServer(WAITING);
    await render(true, server.fetcher);
    expect(briefings().map((entry) => entry.text)).toEqual([WAITING.text]);
    await render(false, server.fetcher);
    now += 45 * MIN;
    await render(true, server.fetcher);
    expect(server.calls()).toBe(1);
    expect(briefings()).toHaveLength(1);
  });

  test('while the panel is minimised she writes nothing, until it is opened', async () => {
    const server = fakeServer(WAITING);
    await render(false, server.fetcher);
    expect(server.calls()).toBe(0);
    await render(true, server.fetcher);
    expect(briefings()).toHaveLength(1);
  });

  test('a page reloaded a moment later does not repeat the same briefing; one whose content changed is written', async () => {
    const server = fakeServer(WAITING);
    await render(true, server.fetcher);
    // A reload: the page starts again, the thread is still there.
    act(() => root?.unmount());
    __resetLucyBriefingForTests();
    root = createRoot(container);
    now += 2 * MIN;
    await render(true, server.fetcher);
    expect(server.calls()).toBe(2);
    expect(briefings()).toHaveLength(1);

    act(() => root?.unmount());
    __resetLucyBriefingForTests();
    root = createRoot(container);
    now += 2 * MIN;
    server.state.current = CLEAR;
    await render(true, server.fetcher);
    expect(briefings().map((entry) => entry.text)).toEqual([WAITING.text, CLEAR.text]);
  });

  test('back after ten minutes away with changed work: she writes once, although the tab and the pointer both report the return', async () => {
    const server = fakeServer(WAITING);
    await render(true, server.fetcher);
    hideTab();
    now += 10 * MIN;
    server.state.current = CLEAR;
    await showTab();
    await movePointer();
    await movePointer();
    expect(server.calls()).toBe(2);
    expect(briefings().map((entry) => entry.text)).toEqual([WAITING.text, CLEAR.text]);
  });

  test('back after ten minutes away with nothing changed: she stays silent', async () => {
    const server = fakeServer(WAITING);
    await render(true, server.fetcher);
    now += 40 * MIN;
    await movePointer();
    expect(server.calls()).toBe(2);
    expect(briefings()).toHaveLength(1);
  });

  test('back after nine minutes: the server is not even asked', async () => {
    const server = fakeServer(WAITING);
    await render(true, server.fetcher);
    now += 9 * MIN;
    server.state.current = CLEAR;
    await movePointer();
    expect(server.calls()).toBe(1);
    expect(briefings()).toHaveLength(1);
  });

  test('a briefing that could not be fetched when the panel opened is tried again the next time it is shown', async () => {
    const server = fakeServer(503);
    await render(true, server.fetcher);
    expect(briefings()).toHaveLength(0);
    await render(false, server.fetcher);
    server.state.current = WAITING;
    await render(true, server.fetcher);
    expect(briefings()).toHaveLength(1);
  });

  test('after the panel is gone, a return writes nothing', async () => {
    const server = fakeServer(WAITING);
    await render(true, server.fetcher);
    act(() => root?.unmount());
    root = null;
    now += 30 * MIN;
    server.state.current = CLEAR;
    for (const listener of activity) listener();
    expect(activity.size + visibility.size).toBe(0);
    expect(server.calls()).toBe(1);
  });
});
