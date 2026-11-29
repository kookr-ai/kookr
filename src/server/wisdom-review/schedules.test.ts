// The two schedules documented in docs/reference/wisdom-store.md#schedules
// (issue #4316, M4), checked in-process against the real schedule validator
// and the playbooks shipped in this checkout. Nothing is posted to a daemon.
import { describe, expect, it } from 'vitest';

import { describeCron } from '../../core/cron.js';
import { WISDOM_DIGEST_CRON, WISDOM_REVIEW_CRON } from '../../core/wisdom-review/digest.js';
import { ScheduleValidator, validateCron } from '../schedule-validator.js';

const DOCUMENTED = [
  { name: 'Wisdom Digest (weekly)', cron: '30 19 * * 0', path: 'wisdom-digest-weekly.md' },
  { name: 'Wisdom Review (monthly)', cron: '45 19 * * 0#1', path: 'wisdom-review-monthly.md' },
];

describe('the wisdom schedules', () => {
  it('match the crons the digest uses for "next review"', () => {
    expect(DOCUMENTED.map((d) => d.cron)).toEqual([WISDOM_DIGEST_CRON, WISDOM_REVIEW_CRON]);
  });

  it('pass the schedule validator, with the small model tier and no agent pin', async () => {
    const validator = new ScheduleValidator();
    for (const d of DOCUMENTED) {
      expect(validateCron(d.cron)).toBeUndefined();
      await expect(validator.validateCreate({
        name: d.name,
        enabled: true,
        cron: d.cron,
        cwd: process.cwd(),
        agentType: null,
        modelTier: 'small',
        playbook: { path: d.path, scope: 'project', parameters: {} },
      } as never)).resolves.toBeUndefined();
    }
  });

  it('describe the first-Sunday cron in words', () => {
    expect(describeCron(WISDOM_REVIEW_CRON)).toBe('First Sun of the month at 19:45');
    expect(describeCron(WISDOM_DIGEST_CRON)).toBe('Every Sun at 19:30');
  });
});
