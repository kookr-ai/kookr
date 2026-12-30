// @vitest-environment happy-dom
/**
 * Resetting achievements: the confirm dialog must report a refused or
 * unanswered reset instead of closing as if it had worked, send the request
 * once, and stop listening for the reply once it is no longer wanted.
 */
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import { AchievementsPanel } from './AchievementsPanel.js';

let container: HTMLDivElement;
let root: Root;
const UNLOCKED: Record<string, string> = { first_task: '2026-01-01T00:00:00.000Z' };

function button(label: RegExp): HTMLButtonElement {
  const found = Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
    .find((b) => label.test(b.textContent ?? ''));
  expect(found, `button ${label}`).toBeTruthy();
  return found!;
}

function click(label: RegExp) {
  act(() => { button(label).click(); });
}

function ack(detail: { success: boolean; error?: string }) {
  act(() => {
    window.dispatchEvent(new CustomEvent('achievement-reset-ack', { detail: { type: 'achievement:reset:ack', ...detail } }));
  });
}

async function openConfirm(send = vi.fn()) {
  root = createRoot(container);
  await act(async () => { root.render(<AchievementsPanel onClose={() => {}} send={send} />); });
  click(/Reset Progress/);
  return send;
}

const confirmOpen = () => document.querySelector('.confirm-dialog') !== null;
const alertText = () => document.querySelector('.confirm-dialog [role="alert"]')?.textContent ?? '';

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const fresh = createKookrStore().getState();
  useKookrStore.setState(Object.fromEntries(Object.entries(fresh).filter(([, value]) => typeof value !== 'function')));
  useKookrStore.setState({ achievements: UNLOCKED });
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AchievementsPanel reset', () => {
  test('a successful reply clears the achievements and closes the dialog', async () => {
    const send = await openConfirm();
    click(/^Reset$/);
    expect(send).toHaveBeenCalledWith({ type: 'achievement:reset' });
    ack({ success: true });
    expect(useKookrStore.getState().achievements).toEqual({});
    expect(confirmOpen()).toBe(false);
  });

  test('a refused reset keeps the dialog open and shows the reason', async () => {
    await openConfirm();
    click(/^Reset$/);
    ack({ success: false, error: 'disk is read-only' });
    expect(confirmOpen()).toBe(true);
    expect(alertText()).toContain('disk is read-only');
    expect(useKookrStore.getState().achievements).toEqual(UNLOCKED);
    // The button is usable again for a retry.
    expect(button(/^Reset$/).disabled).toBe(false);
  });

  test('no reply within five seconds is reported, and a late reply is then ignored', async () => {
    await openConfirm();
    click(/^Reset$/);
    act(() => { vi.advanceTimersByTime(5000); });
    expect(confirmOpen()).toBe(true);
    expect(alertText()).toMatch(/no reply/i);
    ack({ success: true });
    expect(useKookrStore.getState().achievements).toEqual(UNLOCKED);
    expect(confirmOpen()).toBe(true);
  });

  test('cancelling mid-reset stops waiting, so a late reply changes nothing', async () => {
    await openConfirm();
    click(/^Reset$/);
    click(/^Cancel$/);
    expect(confirmOpen()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    ack({ success: true });
    expect(useKookrStore.getState().achievements).toEqual(UNLOCKED);
  });

  test('a reply, accepted or refused, leaves no listener and no timer behind', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const ackListeners = () =>
      add.mock.calls.filter(([type]) => type === 'achievement-reset-ack').length
      - remove.mock.calls.filter(([type]) => type === 'achievement-reset-ack').length;
    await openConfirm();
    click(/^Reset$/);
    expect(ackListeners()).toBe(1);
    ack({ success: false, error: 'nope' });
    expect(ackListeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    click(/^Reset$/);
    expect(ackListeners()).toBe(1);
    ack({ success: true });
    expect(ackListeners()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  test('the request is sent once while a reset is in flight', async () => {
    const send = await openConfirm();
    click(/^Reset$/);
    expect(button(/Resetting/).disabled).toBe(true);
    act(() => { button(/Resetting/).click(); });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test('closing the panel mid-reset removes the reply listener and the timer', async () => {
    const remove = vi.spyOn(window, 'removeEventListener');
    await openConfirm();
    click(/^Reset$/);
    act(() => { root.unmount(); });
    expect(remove.mock.calls.some(([type]) => type === 'achievement-reset-ack')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    root = createRoot(container);
  });

  test('renders monochrome SVG icons without OS emojis and exposes focusable achievements region', async () => {
    useKookrStore.setState({
      achievements: { 'first-agent': '2026-01-01T00:00:00.000Z' },
      achievementStreak: { currentStreak: 3, lastActiveDate: '2026-01-01' },
    });
    root = createRoot(container);
    await act(async () => {
      root.render(<AchievementsPanel onClose={() => {}} send={() => {}} />);
    });

    const panel = container.querySelector<HTMLElement>('.achievements-panel')!;
    expect(panel).toBeTruthy();
    expect(/\p{Extended_Pictographic}/u.test(panel.textContent ?? '')).toBe(false);
    expect(panel.textContent).toContain('3 days');
    expect(panel.querySelectorAll('.achievement-icon svg').length).toBeGreaterThan(0);
    expect(panel.querySelectorAll('.achievement-status svg').length).toBeGreaterThan(0);
    expect(panel.querySelector('.achievement-streak svg')).not.toBeNull();
    expect(panel.querySelectorAll('.achievements-grid').length).toBeGreaterThan(0);

    const body = panel.querySelector<HTMLElement>('.achievements-body')!;
    expect(body.getAttribute('role')).toBe('region');
    expect(body.getAttribute('aria-label')).toBe('Achievements list');
    expect(body.tabIndex).toBe(0);

    const closeBtn = panel.querySelector<HTMLButtonElement>('.achievements-close');
    expect(closeBtn).not.toBeNull();
    expect(closeBtn?.type).toBe('button');
    expect(closeBtn?.getAttribute('aria-label')).toBe('Close');
    expect(panel.querySelector('.shortcuts-close')).toBeNull();
  });
});
