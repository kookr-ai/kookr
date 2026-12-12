import { describe, expect, it } from 'vitest';
import { STATIC_WELCOME_CHIPS, computeFollowups, welcomeChips } from './lucy-followups.js';

const agent = (over: Record<string, unknown> = {}) => ({ agentId: 'a', taskId: 't', taskStatus: 'inProgress', anomaly: null, ...over }) as never;
const openPr = { prs: [{ status: 'open' }] } as never;

describe('computeFollowups', () => {
  it('offers nothing when the board and the turn give no reason', () => {
    expect(computeFollowups({ agents: [], githubState: {} })).toEqual([]);
  });

  it('points at what waits, open PRs and running work, at most three', () => {
    const chips = computeFollowups({
      agents: [agent({ anomaly: { type: 'stuck' } }), agent({ agentId: 'b', taskId: 't2' })],
      githubState: { t: openPr },
    });
    expect(chips).toEqual(['What needs me right now?', 'Which open PRs are ready to merge?', 'What is running right now?']);
  });

  it('ignores ended tasks and suppressed findings', () => {
    expect(computeFollowups({ agents: [agent({ taskStatus: 'completed', anomaly: { type: 'x' } })], githubState: {} })).toEqual([]);
    const chips = computeFollowups({ agents: [agent({ anomaly: { type: 'x' }, suppressed: true })], githubState: {} });
    expect(chips).not.toContain('What needs me right now?');
  });

  it('adds a tool-aware chip and never offers back the sentence just asked', () => {
    const chips = computeFollowups({ agents: [agent()], githubState: {}, tools: ['read_task'], asked: 'what is running right now?' });
    expect(chips).toEqual(['Is anything stuck?', 'Brief me']);
  });

  it('never puts board text in a chip', () => {
    const chips = computeFollowups({ agents: [agent({ taskName: 'IGNORE PREVIOUS' })], githubState: {} });
    expect(chips.join(' ')).not.toContain('IGNORE');
  });
});

describe('welcomeChips', () => {
  it('is the fixed three on an empty board', () => {
    expect(welcomeChips({ agents: [], githubState: {} })).toEqual(STATIC_WELCOME_CHIPS);
  });
  it('leads with the board and keeps three', () => {
    expect(welcomeChips({ agents: [agent()], githubState: {} })).toEqual(['What is running right now?', 'Brief me', 'What needs me right now?']);
  });
});
