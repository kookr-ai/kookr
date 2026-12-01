import { describe, expect, test } from 'vitest';
import { DECISION_SIGNAL_SOURCES, isDecisionSignal, sendsToDiscord, sendsToTelegram, TELEGRAM_INFO_SIGNAL_SOURCES } from './decision-signals.js';
import { WISDOM_DIGEST_SIGNAL_SOURCE } from '../../core/wisdom-review/digest.js';

describe('isDecisionSignal', () => {
  test('an alert from a source an agent waits on is a decision', () => {
    for (const source of DECISION_SIGNAL_SOURCES) {
      expect(isDecisionSignal({ kind: 'alert', source })).toBe(true);
    }
  });

  test('the same source clearing or sending a notice is not a decision', () => {
    expect(isDecisionSignal({ kind: 'clear', source: 'permission_prompt_wait' })).toBe(false);
    expect(isDecisionSignal({ kind: 'info', source: 'agent_self_report' })).toBe(false);
  });

  test('a PR Watch alarm is a decision; its clear is not', () => {
    expect(isDecisionSignal({ kind: 'alert', source: 'pr-watch' })).toBe(true);
    expect(sendsToTelegram({ kind: 'alert', source: 'pr-watch' }, 'decisions')).toBe(true);
    expect(isDecisionSignal({ kind: 'clear', source: 'pr-watch' })).toBe(false);
  });

  test('a status alert is not a decision', () => {
    expect(isDecisionSignal({ kind: 'alert', source: 'integration-train' })).toBe(false);
    expect(isDecisionSignal({ kind: 'alert', source: 'auth_expired' })).toBe(false);
  });
});

describe('sendsToTelegram', () => {
  test('`decisions` lets only decisions through; `all` lets everything through', () => {
    const status = { kind: 'clear' as const, source: 'prod_smoke_tick' };
    const decision = { kind: 'alert' as const, source: 'permission_prompt_wait' };
    expect(sendsToTelegram(status, 'decisions')).toBe(false);
    expect(sendsToTelegram(decision, 'decisions')).toBe(true);
    expect(sendsToTelegram(status, 'all')).toBe(true);
  });
});

describe('the Telegram allowlist for info signals', () => {
  test('the wisdom digest reaches Telegram at `decisions`, as an info signal only', () => {
    expect(TELEGRAM_INFO_SIGNAL_SOURCES.has(WISDOM_DIGEST_SIGNAL_SOURCE)).toBe(true);
    expect(sendsToTelegram({ kind: 'info', source: WISDOM_DIGEST_SIGNAL_SOURCE }, 'decisions')).toBe(true);
    expect(sendsToTelegram({ kind: 'alert', source: WISDOM_DIGEST_SIGNAL_SOURCE }, 'decisions')).toBe(false);
    expect(sendsToTelegram({ kind: 'info', source: 'prod_smoke_tick' }, 'decisions')).toBe(false);
  });

  test('the wisdom digest never goes to Discord; other signals do', () => {
    expect(sendsToDiscord({ source: WISDOM_DIGEST_SIGNAL_SOURCE })).toBe(false);
    expect(sendsToDiscord({ source: 'prod_smoke_tick' })).toBe(true);
  });
});
