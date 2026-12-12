import { describe, expect, test } from 'vitest';

import { LUCY_SAYS_REVIEW_HOLD_MS } from '../../shared/contracts/lucy-says.js';
import { operatorBriefingInput } from './briefing-source.js';
import type { LookTask } from './look-source.js';

const NOW = Date.parse('2026-11-17T10:00:00.000Z');

function finishedTask(raisedAgoMs: number): LookTask {
  return {
    id: 't1', name: 'Docs link audit', status: 'inProgress', updatedAt: NOW, sessions: [],
    pendingSignal: { kind: 'completion_ready', raisedAt: new Date(NOW - raisedAgoMs).toISOString() },
  };
}

describe('operatorBriefingInput: "says it is finished"', () => {
  test('is not a need until it has stood as long as the line she writes about it waits (#4149)', () => {
    const fresh = operatorBriefingInput([finishedTask(LUCY_SAYS_REVIEW_HOLD_MS - 1000)], [], [], undefined, NOW);
    expect(fresh.tasks[0]!.attention).toBeUndefined();
  });

  test('is a need once the hold is over', () => {
    const old = operatorBriefingInput([finishedTask(LUCY_SAYS_REVIEW_HOLD_MS)], [], [], undefined, NOW);
    expect(old.tasks[0]!.attention).toBe('wants_review');
  });
});
