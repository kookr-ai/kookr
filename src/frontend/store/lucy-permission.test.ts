/**
 * Issue #4359: a pressed permission card must not keep its buttons disabled
 * forever when no reply ever drops the card.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PERMISSION_PRESS_TIMEOUT_MS,
  __resetLucyPermissionForTests,
  clearPermissionPresses,
  getLucyPermissionSnapshot,
  handleLucyPermissionCards,
  markPermissionPressed,
} from './lucy-permission.js';
import type { LucyPermissionCardView } from '../../shared/contracts/lucy-permission.js';

const pressed = () => [...getLucyPermissionSnapshot().pressed];

function card(promptId: string): LucyPermissionCardView {
  return { promptId, agentId: `agent-${promptId}` } as unknown as LucyPermissionCardView;
}

beforeEach(() => {
  vi.useFakeTimers();
  __resetLucyPermissionForTests();
});

afterEach(() => {
  __resetLucyPermissionForTests();
  vi.useRealTimers();
});

describe('pressed permission buttons', () => {
  it('re-enable after the press timeout when the server never drops the card', () => {
    markPermissionPressed('p1', true);
    vi.advanceTimersByTime(PERMISSION_PRESS_TIMEOUT_MS - 1);
    expect(pressed()).toEqual(['p1']);
    vi.advanceTimersByTime(1);
    expect(pressed()).toEqual([]);
  });

  it('a press timer from an earlier press does not cut a later press short', () => {
    markPermissionPressed('p1', true);
    markPermissionPressed('p1', false); // the first send failed
    vi.advanceTimersByTime(PERMISSION_PRESS_TIMEOUT_MS / 2);
    markPermissionPressed('p1', true); // pressed again

    vi.advanceTimersByTime(PERMISSION_PRESS_TIMEOUT_MS / 2);
    expect(pressed()).toEqual(['p1']);
    vi.advanceTimersByTime(PERMISSION_PRESS_TIMEOUT_MS / 2);
    expect(pressed()).toEqual([]);
  });

  it('a card dropped by the server is un-pressed, and pressing it again when it returns gets a full timeout', () => {
    handleLucyPermissionCards({ type: 'lucyPermissionCards', cards: [card('p1')] } as never);
    markPermissionPressed('p1', true);
    handleLucyPermissionCards({ type: 'lucyPermissionCards', cards: [] } as never);
    expect(pressed()).toEqual([]);

    vi.advanceTimersByTime(PERMISSION_PRESS_TIMEOUT_MS / 2);
    handleLucyPermissionCards({ type: 'lucyPermissionCards', cards: [card('p1')] } as never);
    markPermissionPressed('p1', true);
    vi.advanceTimersByTime(PERMISSION_PRESS_TIMEOUT_MS / 2);
    expect(pressed()).toEqual(['p1']);
  });

  it('clearPermissionPresses re-enables every card and cancels the timers', () => {
    markPermissionPressed('p1', true);
    markPermissionPressed('p2', true);
    clearPermissionPresses();
    expect(pressed()).toEqual([]);

    markPermissionPressed('p3', true);
    vi.advanceTimersByTime(PERMISSION_PRESS_TIMEOUT_MS - 1);
    expect(pressed()).toEqual(['p3']);
  });
});
