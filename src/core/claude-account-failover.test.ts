import { describe, expect, it, test } from 'vitest';
import { classifyProviderPause } from './provider-pause.js';
import type { AgentEvent } from './agent-events.js';
import {
  agentResumedAfterStopFailure,
  decideClaudeAccountFailover,
  isUsageLimitPauseDetail,
  type ClaudeAccountFailoverInput,
} from './claude-account-failover.js';

const base: ClaudeAccountFailoverInput = {
  pauseDetail: 'stop_failure:rate_limit',
  currentAccount: 'host',
  fallbackOrder: ['pro', 'team'],
  triedAccounts: ['host'],
  registeredAccounts: ['host', 'pro', 'team'],
};

describe('isUsageLimitPauseDetail', () => {
  it.each(['stop_failure:rate_limit', 'stop_failure:rate_limit_error', 'stop_failure:rate_limit_exceeded', 'stop_failure:quota_exceeded'])(
    'accepts %s',
    (detail) => expect(isUsageLimitPauseDetail(detail)).toBe(true),
  );

  it.each([
    undefined,
    'stop_failure:billing_error',
    'stop_failure:authentication_failed',
    'stop_failure:unknown',
    'stop_failure_message:unknown',
    'stop_failure_message:rate_limit',
    'text_surface',
    'error_event',
    'tool_result',
    'anomaly:api_error',
  ])('rejects %s', (detail) => expect(isUsageLimitPauseDetail(detail)).toBe(false));

  it('agrees with classifyProviderPause on what a first-party stop_failure looks like', () => {
    const stop = (error: string, lastMessage = '') => classifyProviderPause({
      events: [{ type: 'stop_failure', sessionId: 's', error, lastMessage }],
    }).detail;
    expect(isUsageLimitPauseDetail(stop('rate_limit'))).toBe(true);
    expect(isUsageLimitPauseDetail(stop('quota_exceeded'))).toBe(true);
    expect(isUsageLimitPauseDetail(stop('billing_error'))).toBe(false);
    // A message that reads like a limit under an unrelated error code is text, not a trigger.
    expect(isUsageLimitPauseDetail(stop('unknown', "You've hit your usage limit, rate limit"))).toBe(false);
    // Pane text is never a trigger either.
    expect(isUsageLimitPauseDetail(classifyProviderPause({ texts: ['rate limit reached'] }).detail)).toBe(false);
  });
});

describe('decideClaudeAccountFailover', () => {
  it('moves a usage-limited task to the first listed account it has not tried', () => {
    expect(decideClaudeAccountFailover(base)).toEqual({ action: 'switch', to: 'pro' });
  });

  it('skips accounts the task already tried, so each target is used at most once', () => {
    expect(decideClaudeAccountFailover({ ...base, currentAccount: 'pro', triedAccounts: ['host', 'pro'] }))
      .toEqual({ action: 'switch', to: 'team' });
    expect(decideClaudeAccountFailover({ ...base, currentAccount: 'team', triedAccounts: ['host', 'pro', 'team'] }))
      .toEqual({ action: 'none', reason: 'no_untried_account' });
  });

  it('treats the current account as tried even when the tried list omits it', () => {
    expect(decideClaudeAccountFailover({ ...base, fallbackOrder: ['host', 'pro'], triedAccounts: [] }))
      .toEqual({ action: 'switch', to: 'pro' });
  });

  it('does nothing when the list is empty (the feature is off)', () => {
    expect(decideClaudeAccountFailover({ ...base, fallbackOrder: [] }))
      .toEqual({ action: 'none', reason: 'disabled' });
  });

  it('only ever picks accounts from the operator list', () => {
    const out = decideClaudeAccountFailover({ ...base, fallbackOrder: ['team'], registeredAccounts: ['host', 'pro', 'team'] });
    expect(out).toEqual({ action: 'switch', to: 'team' });
  });

  it('skips listed names that are not registered', () => {
    expect(decideClaudeAccountFailover({ ...base, fallbackOrder: ['typo', 'team'] }))
      .toEqual({ action: 'switch', to: 'team' });
    expect(decideClaudeAccountFailover({ ...base, fallbackOrder: ['typo'] }))
      .toEqual({ action: 'none', reason: 'no_untried_account' });
  });

  it('skips accounts that are out of quota', () => {
    expect(decideClaudeAccountFailover({ ...base, outOfQuotaAccounts: ['pro'] })).toEqual({ action: 'switch', to: 'team' });
    expect(decideClaudeAccountFailover({ ...base, outOfQuotaAccounts: ['pro', 'team'] }))
      .toEqual({ action: 'none', reason: 'no_untried_account' });
  });

  it('does nothing once auto-recovery was turned off after a switch error', () => {
    expect(decideClaudeAccountFailover({ ...base, autoRecoveryOff: true }))
      .toEqual({ action: 'none', reason: 'auto_recovery_off' });
  });

  it.each(['stop_failure:billing_error', 'stop_failure:authentication_failed', 'stop_failure_message:rate_limit', 'text_surface', undefined])(
    'never moves a task for %s',
    (pauseDetail) => {
      expect(decideClaudeAccountFailover({ ...base, pauseDetail }))
        .toEqual({ action: 'none', reason: 'not_usage_limit' });
    },
  );
});

describe('agentResumedAfterStopFailure', () => {
  const stopFailure: AgentEvent = { type: 'stop_failure', sessionId: 's', error: 'rate_limit', lastMessage: '' };
  const toolUse: AgentEvent = { type: 'tool_use', sessionId: 's', toolName: 'Bash', toolInput: {} } as AgentEvent;
  const prompt: AgentEvent = { type: 'user_prompt', sessionId: 's', prompt: 'go on' } as AgentEvent;
  const stop: AgentEvent = { type: 'stop', sessionId: 's' } as AgentEvent;
  const notification: AgentEvent = { type: 'notification', sessionId: 's', message: 'idle' } as AgentEvent;

  test('the newest event being the stop_failure means the agent is still stuck', () => {
    expect(agentResumedAfterStopFailure([toolUse, stopFailure])).toBe(false);
    expect(agentResumedAfterStopFailure([stopFailure, notification])).toBe(false);
  });

  test.each([['a tool call', toolUse], ['a prompt', prompt], ['a normal turn end', stop]])(
    'work after the stop_failure (%s) means it recovered',
    (_name, event) => {
      expect(agentResumedAfterStopFailure([stopFailure, event])).toBe(true);
    },
  );

  test('an earlier recovered failure does not hide a newer one', () => {
    expect(agentResumedAfterStopFailure([stopFailure, toolUse, stopFailure])).toBe(false);
  });

  test('no stop_failure at all is not a resume', () => {
    expect(agentResumedAfterStopFailure([toolUse, stop])).toBe(false);
    expect(agentResumedAfterStopFailure([])).toBe(false);
  });
});
