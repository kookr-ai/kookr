import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OUT_OF_QUOTA_MS,
  clearOutOfQuota,
  emptyClaudeAccountQuotaState,
  isOutOfQuota,
  markOutOfQuota,
  outOfQuotaAccounts,
  parseClaudeAccountQuotaState,
  parseUsageLimitResetMs,
} from './claude-account-quota.js';

const TZ = 'Europe/Paris';
// Wednesday 2026-12-09 10:00 local time.
const now = new Date(2026, 11, 9, 10, 0, 0).getTime();
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m, 0).getTime();

describe('parseUsageLimitResetMs', () => {
  it('reads a clock time later today', () => {
    expect(parseUsageLimitResetMs("You've hit your limit · resets 3pm", now, TZ)).toBe(at(9, 15));
    expect(parseUsageLimitResetMs('5-hour limit reached - resets 3:15pm', now, TZ)).toBe(at(9, 15, 15));
  });

  it('rolls a time already past today over to tomorrow', () => {
    expect(parseUsageLimitResetMs('resets 9am', now, TZ)).toBe(at(10, 9));
  });

  it('reads a weekday and time as the next such day', () => {
    expect(parseUsageLimitResetMs("You've hit your weekly limit · resets Mon 9am", now, TZ)).toBe(at(14, 9));
    expect(parseUsageLimitResetMs('resets Wed 9am', now, TZ)).toBe(at(16, 9));
  });

  it('accepts a zone that is the host zone and rejects a different one', () => {
    expect(parseUsageLimitResetMs('resets 3pm (Europe/Paris)', now, TZ)).toBe(at(9, 15));
    expect(parseUsageLimitResetMs('resets 3pm (America/New_York)', now, TZ)).toBeUndefined();
  });

  it.each(['', 'rate limit reached', 'resets soon', 'resets 13pm', 'resets 3:99pm'])('gives up on %j', (text) => {
    expect(parseUsageLimitResetMs(text, now, TZ)).toBeUndefined();
  });
});

describe('out-of-quota state', () => {
  it('holds an account until the reset time, then lets it go', () => {
    const state = markOutOfQuota(emptyClaudeAccountQuotaState(), 'host', now, now + 3_600_000);
    expect(isOutOfQuota(state, 'host', now + 3_599_000)).toBe(true);
    expect(isOutOfQuota(state, 'host', now + 3_600_000)).toBe(false);
    expect(isOutOfQuota(state, 'pro', now)).toBe(false);
  });

  it('uses the 5-hour default when the reset is unknown or already past', () => {
    for (const reset of [undefined, now - 1]) {
      const state = markOutOfQuota(emptyClaudeAccountQuotaState(), 'host', now, reset);
      expect(Date.parse(state.accounts.host!.until)).toBe(now + DEFAULT_OUT_OF_QUOTA_MS);
    }
  });

  it('a later mark never shortens an active hold and keeps its start', () => {
    const first = markOutOfQuota(emptyClaudeAccountQuotaState(), 'host', now, now + 7_200_000);
    const again = markOutOfQuota(first, 'host', now + 1000, now + 60_000);
    expect(again.accounts.host).toEqual(first.accounts.host);
    const longer = markOutOfQuota(first, 'host', now + 1000, now + 9_000_000);
    expect(Date.parse(longer.accounts.host!.until)).toBe(now + 9_000_000);
    expect(longer.accounts.host!.since).toBe(first.accounts.host!.since);
  });

  it('an expired hold is replaced, not extended', () => {
    const first = markOutOfQuota(emptyClaudeAccountQuotaState(), 'host', now, now + 1000);
    const later = markOutOfQuota(first, 'host', now + 10_000, now + 20_000);
    expect(later.accounts.host!.since).toBe(new Date(now + 10_000).toISOString());
  });

  it('clears an account and lists those still out', () => {
    let state = markOutOfQuota(emptyClaudeAccountQuotaState(), 'host', now, now + 5000);
    state = markOutOfQuota(state, 'pro', now, now + 9000);
    expect(outOfQuotaAccounts(state, now + 6000)).toEqual(['pro']);
    expect(outOfQuotaAccounts(clearOutOfQuota(state, 'pro'), now)).toEqual(['host']);
  });

  it('parses a persisted file and ignores junk', () => {
    const state = markOutOfQuota(emptyClaudeAccountQuotaState(), 'host', now, now + 5000);
    expect(parseClaudeAccountQuotaState(JSON.parse(JSON.stringify(state)))).toEqual(state);
    expect(parseClaudeAccountQuotaState(null)).toEqual(emptyClaudeAccountQuotaState());
    expect(parseClaudeAccountQuotaState({ accounts: { a: { since: 1, until: 'x' }, b: 3 } })).toEqual(emptyClaudeAccountQuotaState());
  });
});
