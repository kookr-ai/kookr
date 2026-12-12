import { describe, expect, test, vi } from 'vitest';
import type { SignalDeliveryConfig } from '../observability/signal-delivery/config.js';
import { sendsToDiscord } from '../observability/signal-delivery/decision-signals.js';
import { LUCY_SAYS_OFFLINE_MAX_PER_HOUR, createLucySaysOffline } from './lucy-says-offline.js';

function config(level: 'decisions' | 'all', withTelegram = true): SignalDeliveryConfig {
  return {
    ...(withTelegram ? { telegram: { token: 't', chatId: '1' } } : {}),
    telegramSignals: level,
    dryRun: false,
    pollIntervalMs: 1, minSendIntervalMs: 1, bootDelayMs: 1, backoffBaseMs: 1, backoffMaxMs: 1,
  } as SignalDeliveryConfig;
}

function setup(cfg: SignalDeliveryConfig | null, nowRef = { t: 0 }) {
  const write = vi.fn(async () => ({}) as never);
  const offline = createLucySaysOffline({ config: cfg, dir: '/outbox', now: () => nowRef.t, write, warn: () => {} });
  return { offline, write, nowRef };
}

describe('createLucySaysOffline', () => {
  test('at the default level a line that needs the operator is spooled as a Telegram-only decision', () => {
    const { offline, write } = setup(config('decisions'));
    expect(offline({ id: 'a', text: 'Build failed.', needsOperator: true })).toBe(true);
    expect(write).toHaveBeenCalledWith('/outbox', { key: 'lucy-says:a', kind: 'alert', source: 'lucy-says-decision', title: 'Lucy: Build failed.' });
    expect(sendsToDiscord({ source: 'lucy-says-decision' })).toBe(false);
    expect(sendsToDiscord({ source: 'lucy-says' })).toBe(false);
  });

  test('at the default level news is not taken; at level all it is', () => {
    const decisions = setup(config('decisions'));
    expect(decisions.offline({ id: 'a', text: 'Build has gone quiet.', needsOperator: false })).toBe(false);
    expect(decisions.write).not.toHaveBeenCalled();
    const all = setup(config('all'));
    expect(all.offline({ id: 'a', text: 'Build has gone quiet.', needsOperator: false })).toBe(true);
    expect(all.write.mock.calls[0]?.[1]).toMatchObject({ source: 'lucy-says' });
  });

  test('nothing is taken with no alert channel, or no Telegram one', () => {
    expect(setup(null).offline({ id: 'a', text: 'x', needsOperator: true })).toBe(false);
    expect(setup(config('all', false)).offline({ id: 'a', text: 'x', needsOperator: true })).toBe(false);
  });

  test('at most six lines an hour; the hour slides', () => {
    const { offline, write, nowRef } = setup(config('decisions'));
    for (let i = 0; i < LUCY_SAYS_OFFLINE_MAX_PER_HOUR; i += 1) {
      nowRef.t = i * 60_000;
      expect(offline({ id: `l${i}`, text: 'x', needsOperator: true })).toBe(true);
    }
    nowRef.t = 10 * 60_000;
    expect(offline({ id: 'over', text: 'x', needsOperator: true })).toBe(false);
    expect(write).toHaveBeenCalledTimes(LUCY_SAYS_OFFLINE_MAX_PER_HOUR);
    nowRef.t = 60 * 60_000;
    expect(offline({ id: 'later', text: 'x', needsOperator: true })).toBe(true);
  });

  test('a declined line does not use the rate budget', () => {
    const { offline, nowRef } = setup(config('decisions'));
    for (let i = 0; i < 20; i += 1) offline({ id: `n${i}`, text: 'x', needsOperator: false });
    nowRef.t = 1;
    expect(offline({ id: 'real', text: 'x', needsOperator: true })).toBe(true);
  });

  test('a failed spool write is logged, not thrown', async () => {
    const warn = vi.fn();
    const offline = createLucySaysOffline({ config: config('decisions'), dir: '/o', write: async () => { throw new Error('disk'); }, warn });
    expect(offline({ id: 'a', text: 'x', needsOperator: true })).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(warn).toHaveBeenCalled();
  });
});
