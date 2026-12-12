import { describe, expect, it } from 'vitest';
import {
  COMPACT_KEEP_MS,
  alarmText,
  buildStatus,
  compactLines,
  ineligibleReason,
  isTrusted,
  parseOpenPrs,
  parseStateLines,
  pendingLaunch,
  planTick,
  recoveredLineNeeded,
  reminderDue,
  serializeLine,
  stateFileName,
  tickErrorAlarmDue,
  tripState,
  type OpenPr,
  type PrWatchLine,
  type TickOptions,
} from './pr-watch.js';

const NOW = new Date('2026-12-01T12:00:00Z');
const minutesAgo = (m: number): string => new Date(NOW.getTime() - m * 60_000).toISOString();
const hoursAgo = (h: number): string => minutesAgo(h * 60);
const OPTS: TickOptions = { now: NOW, operatorLogin: 'operator', dailyCap: 20, prCap: 4 };

function pr(number: number, over: Partial<OpenPr> = {}): OpenPr {
  return {
    number,
    sha: `${'a'.repeat(39)}${number % 10}`,
    isDraft: false,
    author: 'contributor',
    isCrossRepository: true,
    committedAt: minutesAgo(60),
    checks: 'SUCCESS',
    ...over,
  };
}

const launch = (p: number, sha: string, ts: string): PrWatchLine => ({ t: 'launch', pr: p, sha, ts });

describe('eligibility', () => {
  it('a ready PR with a head older than 15 min is due', () => {
    expect(ineligibleReason(pr(1, { committedAt: minutesAgo(16) }), OPTS)).toBeNull();
  });

  it('a head younger than 15 min waits', () => {
    expect(ineligibleReason(pr(1, { committedAt: minutesAgo(14) }), OPTS)).toBe('head younger than 15 min');
  });

  it("the operator's own PR waits 120 min, so a still-working agent is left alone", () => {
    expect(ineligibleReason(pr(1, { author: 'operator', committedAt: minutesAgo(60) }), OPTS))
      .toBe('own head younger than 120 min');
    expect(ineligibleReason(pr(1, { author: 'operator', committedAt: minutesAgo(121) }), OPTS)).toBeNull();
  });

  it('a draft is never due', () => {
    expect(ineligibleReason(pr(1, { isDraft: true, committedAt: hoursAgo(48) }), OPTS)).toBe('draft');
  });

  it('pending checks delay a PR until they have been pending for 2 h', () => {
    expect(ineligibleReason(pr(1, { checks: 'PENDING', committedAt: minutesAgo(60) }), OPTS)).toBe('checks pending');
    expect(ineligibleReason(pr(1, { checks: 'EXPECTED', committedAt: minutesAgo(60) }), OPTS)).toBe('checks pending');
    expect(ineligibleReason(pr(1, { checks: 'PENDING', committedAt: minutesAgo(121) }), OPTS)).toBeNull();
  });

  it('failed or absent checks do not delay (the review decides)', () => {
    expect(ineligibleReason(pr(1, { checks: 'FAILURE' }), OPTS)).toBeNull();
    expect(ineligibleReason(pr(1, { checks: null }), OPTS)).toBeNull();
  });

  it('an unknown commit date counts as brand new', () => {
    expect(ineligibleReason(pr(1, { committedAt: null }), OPTS)).toBe('head younger than 15 min');
    // A known push time never rescues an unknown commit date.
    expect(ineligibleReason(pr(1, { committedAt: null, arrivedAt: hoursAgo(48) }), OPTS)).toBe('head younger than 15 min');
  });

  // Issue #4337: an old commit pushed (or opened as a PR) recently is timed from its arrival.
  it('pending checks on an old commit pushed recently are timed from the push', () => {
    const old = { checks: 'PENDING' as const, committedAt: hoursAgo(48) };
    expect(ineligibleReason(pr(1, { ...old, arrivedAt: minutesAgo(30) }), OPTS)).toBe('checks pending');
    expect(ineligibleReason(pr(1, { ...old, arrivedAt: minutesAgo(121) }), OPTS)).toBeNull();
  });

  it('an old commit pushed recently still waits the head-age delays', () => {
    expect(ineligibleReason(pr(1, { committedAt: hoursAgo(48), arrivedAt: minutesAgo(10) }), OPTS))
      .toBe('head younger than 15 min');
    expect(ineligibleReason(pr(1, { author: 'operator', committedAt: hoursAgo(48), arrivedAt: minutesAgo(60) }), OPTS))
      .toBe('own head younger than 120 min');
  });

  it('an arrival time older than the commit date does not age the head', () => {
    expect(ineligibleReason(pr(1, { checks: 'PENDING', committedAt: minutesAgo(30), arrivedAt: hoursAgo(48) }), OPTS))
      .toBe('checks pending');
  });
});

describe('planTick', () => {
  it('launches the lowest-numbered due PR', () => {
    const d = planTick([], [pr(7), pr(3), pr(5, { isDraft: true })], OPTS);
    expect(d).toMatchObject({ kind: 'launch', pr: 3, sha: pr(3).sha });
  });

  it('nothing due prints a one-line summary', () => {
    expect(planTick([], [pr(1, { isDraft: true }), pr(2, { committedAt: minutesAgo(1) })], OPTS))
      .toEqual({ kind: 'quiet', summary: '2 open PRs, 0 due' });
  });

  it('allows at most 2 attempts per (PR, SHA), ever', () => {
    const p = pr(1);
    const one = [launch(1, p.sha, hoursAgo(50))];
    expect(planTick(one, [p], OPTS).kind).toBe('launch');
    const two = [...one, launch(1, p.sha, hoursAgo(49))];
    expect(planTick(two, [p], OPTS).kind).toBe('quiet');
    // A new push is a new key.
    expect(planTick(two, [{ ...p, sha: 'b'.repeat(40) }], OPTS)).toMatchObject({ kind: 'launch', sha: 'b'.repeat(40) });
  });

  it('a done line ends the (PR, SHA) at once', () => {
    const p = pr(1);
    const lines: PrWatchLine[] = [launch(1, p.sha, hoursAgo(1)), { t: 'done', pr: 1, sha: p.sha, outcome: 'commented', ts: hoursAgo(1) }];
    expect(planTick(lines, [p], OPTS).kind).toBe('quiet');
  });

  it('skips a PR silently once it has prCap launches in 24 h, without tripping', () => {
    const lines = [1, 2, 3, 4].map((i) => launch(1, `${i}`.repeat(40), hoursAgo(i)));
    const d = planTick(lines, [pr(1, { sha: 'f'.repeat(40) })], OPTS);
    expect(d).toEqual({ kind: 'quiet', summary: '1 open PR, 0 due' });
    // Launches older than 24 h no longer count.
    const old = [1, 2, 3, 4].map((i) => launch(1, `${i}`.repeat(40), hoursAgo(24 + i)));
    expect(planTick(old, [pr(1, { sha: 'f'.repeat(40) })], OPTS).kind).toBe('launch');
  });

  it('a busy PR at prCap does not block another PR', () => {
    const lines = [1, 2, 3, 4].map((i) => launch(1, `${i}`.repeat(40), hoursAgo(i)));
    expect(planTick(lines, [pr(1, { sha: 'f'.repeat(40) }), pr(2)], OPTS)).toMatchObject({ kind: 'launch', pr: 2 });
  });

  it('trips at dailyCap repository launches in 24 h when something is due', () => {
    const lines = Array.from({ length: 20 }, (_, i) => launch(100 + i, 'c'.repeat(40), minutesAgo(30 + i)));
    const d = planTick(lines, [pr(1)], OPTS);
    expect(d.kind).toBe('trip');
    expect(d.kind === 'trip' && d.reason).toContain('20 launches in the last 24 h (cap 20)');
  });

  it('does not trip at the cap when nothing is due (step 5 before step 6)', () => {
    const lines = Array.from({ length: 20 }, (_, i) => launch(100 + i, 'c'.repeat(40), minutesAgo(30 + i)));
    expect(planTick(lines, [pr(1, { isDraft: true })], OPTS).kind).toBe('quiet');
  });

  it('a reset starts the repository count over', () => {
    const lines: PrWatchLine[] = [
      ...Array.from({ length: 20 }, (_, i) => launch(100 + i, 'c'.repeat(40), minutesAgo(30 + i))),
      { t: 'reset', ts: minutesAgo(5) },
    ];
    expect(planTick(lines, [pr(1)], OPTS).kind).toBe('launch');
  });
});

describe('the breaker latch', () => {
  it('a trip latches until a later reset', () => {
    const trip: PrWatchLine = { t: 'trip', reason: 'cap', ts: hoursAgo(3) };
    expect(tripState([trip]).tripped).toBe(true);
    expect(tripState([trip, { t: 'launch', pr: 1, sha: 'x', ts: hoursAgo(2) }]).tripped).toBe(true);
    expect(tripState([trip, { t: 'reset', ts: hoursAgo(1) }]).tripped).toBe(false);
    expect(tripState([{ t: 'reset', ts: hoursAgo(4) }, trip]).tripped).toBe(true);
  });

  it('reminds when the last trip or reminder alarm is 24 h old', () => {
    const trip: PrWatchLine = { t: 'trip', reason: 'cap', ts: hoursAgo(30) };
    expect(reminderDue([trip, { t: 'alarm', kind: 'trip', ts: hoursAgo(23) }], NOW)).toBe(false);
    expect(reminderDue([trip, { t: 'alarm', kind: 'trip', ts: hoursAgo(25) }], NOW)).toBe(true);
    expect(reminderDue([trip, { t: 'alarm', kind: 'trip', ts: hoursAgo(29) }, { t: 'alarm', kind: 'reminder', ts: hoursAgo(2) }], NOW)).toBe(false);
  });

  it('reminds at once when the trip was written but its alarm was not', () => {
    expect(reminderDue([{ t: 'trip', reason: 'cap', ts: minutesAgo(1) }], NOW)).toBe(true);
    // An alarm from before the trip does not count.
    expect(reminderDue([{ t: 'alarm', kind: 'trip', ts: hoursAgo(2) }, { t: 'trip', reason: 'cap', ts: hoursAgo(1) }], NOW)).toBe(true);
  });

  it('no reminder when not tripped', () => {
    expect(reminderDue([{ t: 'trip', reason: 'cap', ts: hoursAgo(30) }, { t: 'reset', ts: hoursAgo(29) }], NOW)).toBe(false);
  });
});

describe('tick errors', () => {
  const err = (m: number): PrWatchLine => ({ t: 'tick-error', msg: 'gh down', ts: minutesAgo(m) });

  it('6 consecutive errors raise one alarm, not one per later error', () => {
    const five = [60, 50, 40, 30, 20].map(err);
    expect(tickErrorAlarmDue(five)).toBe(false);
    const six = [...five, err(10)];
    expect(tickErrorAlarmDue(six)).toBe(true);
    const alarmed: PrWatchLine[] = [...six, { t: 'alarm', kind: 'tick-errors', ts: minutesAgo(10) }, err(5), err(4), err(3), err(2), err(1), err(0)];
    expect(tickErrorAlarmDue(alarmed)).toBe(false);
  });

  it('a recovery resets the streak', () => {
    const lines: PrWatchLine[] = [...[60, 50, 40, 30, 20].map(err), { t: 'tick-recovered', ts: minutesAgo(15) }, err(10)];
    expect(tickErrorAlarmDue(lines)).toBe(false);
  });

  it('writes tick-recovered only after an error', () => {
    expect(recoveredLineNeeded([])).toBe(false);
    expect(recoveredLineNeeded([err(5)])).toBe(true);
    expect(recoveredLineNeeded([err(5), { t: 'tick-recovered', ts: minutesAgo(1) }])).toBe(false);
    expect(recoveredLineNeeded([err(5), { t: 'tick-recovered', ts: minutesAgo(3) }, launch(1, 'a', minutesAgo(1))])).toBe(false);
  });
});

describe('pendingLaunch (next)', () => {
  it('returns the launch with no done line', () => {
    const lines = [launch(1, 'a', hoursAgo(2)), { t: 'done', pr: 1, sha: 'a', outcome: 'merged', ts: hoursAgo(1) } as PrWatchLine, launch(2, 'b', minutesAgo(5))];
    expect(pendingLaunch(lines)).toMatchObject({ pr: 2, sha: 'b' });
    expect(pendingLaunch(lines.slice(0, 2))).toBeNull();
  });

  it('a dead task\'s undone launch does not shadow the launch the current task owns', () => {
    // #1 at X died twice (no done); the tick then launched #2 at Y.
    const lines = [launch(1, 'x', hoursAgo(3)), launch(1, 'x', hoursAgo(2)), launch(2, 'y', minutesAgo(1))];
    expect(pendingLaunch(lines)).toMatchObject({ pr: 2, sha: 'y' });
  });
});

describe('trust', () => {
  it('the operator and listed bots are trusted, forks never', () => {
    const bots = ['dependabot[bot]'];
    expect(isTrusted({ author: 'operator', isCrossRepository: false }, 'operator', bots)).toBe(true);
    expect(isTrusted({ author: 'dependabot[bot]', isCrossRepository: false }, 'operator', bots)).toBe(true);
    expect(isTrusted({ author: 'operator', isCrossRepository: true }, 'operator', bots)).toBe(false);
    expect(isTrusted({ author: 'stranger', isCrossRepository: false }, 'operator', bots)).toBe(false);
    expect(isTrusted({ author: null, isCrossRepository: false }, 'operator', bots)).toBe(false);
    // Exact match only.
    expect(isTrusted({ author: 'dependabot', isCrossRepository: false }, 'operator', bots)).toBe(false);
  });
});

describe('parseOpenPrs', () => {
  it('normalises a GraphQL bot login to name[bot] and tolerates nulls', () => {
    const json = JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 4, headRefOid: 'abc', isDraft: false, isCrossRepository: false,
                author: { login: 'dependabot', __typename: 'Bot' },
                commits: { nodes: [{ commit: { committedDate: '2026-12-01T10:00:00Z', statusCheckRollup: { state: 'PENDING' } } }] },
              },
              { number: 5, headRefOid: 'def', isDraft: true, isCrossRepository: true, author: null, commits: { nodes: [{ commit: { committedDate: null, statusCheckRollup: null } }] } },
            ],
          },
        },
      },
    });
    expect(parseOpenPrs(json)).toEqual([
      { number: 4, sha: 'abc', isDraft: false, author: 'dependabot[bot]', isCrossRepository: false, committedAt: '2026-12-01T10:00:00Z', arrivedAt: null, checks: 'PENDING' },
      { number: 5, sha: 'def', isDraft: true, author: null, isCrossRepository: true, committedAt: null, arrivedAt: null, checks: null },
    ]);
  });

  it('takes the latest valid PR or check-suite creation time as the arrival time', () => {
    const json = JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 6, headRefOid: 'abc', isDraft: false, isCrossRepository: false, createdAt: '2026-12-01T08:00:00Z',
                author: { login: 'contributor', __typename: 'User' },
                commits: { nodes: [{ commit: {
                  committedDate: '2026-11-01T10:00:00Z',
                  statusCheckRollup: { state: 'PENDING' },
                  // Out of order, with junk values that must be ignored.
                  checkSuites: { nodes: [
                    { createdAt: '2026-12-01T11:30:00Z' }, { createdAt: '2026-12-01T09:00:00Z' },
                    { createdAt: 'not a date' }, { createdAt: null }, null,
                  ] },
                } }] },
              },
              {
                number: 7, headRefOid: 'def', isDraft: false, isCrossRepository: false, createdAt: '2026-12-01T11:45:00Z',
                author: { login: 'contributor', __typename: 'User' },
                commits: { nodes: [{ commit: { committedDate: '2026-11-01T10:00:00Z', statusCheckRollup: null, checkSuites: { nodes: [] } } }] },
              },
            ],
          },
        },
      },
    });
    const [a, b] = parseOpenPrs(json);
    expect(a.arrivedAt).toBe('2026-12-01T11:30:00Z');
    expect(b.arrivedAt).toBe('2026-12-01T11:45:00Z');
    // End to end: the 30-day-old commit still waits, because its suites were created 30 min ago.
    expect(ineligibleReason(a, OPTS)).toBe('checks pending');
  });

  it('throws on a GraphQL error or a missing repository', () => {
    expect(() => parseOpenPrs(JSON.stringify({ errors: [{ message: 'nope' }] }))).toThrow('nope');
    expect(() => parseOpenPrs(JSON.stringify({ data: { repository: null } }))).toThrow();
  });
});

describe('the state file', () => {
  it('round-trips lines and skips a torn or foreign line', () => {
    const lines: PrWatchLine[] = [launch(1, 'a', hoursAgo(1)), { t: 'trip', reason: 'cap', ts: hoursAgo(1) }];
    const text = lines.map(serializeLine).join('') + '{"t":"launch","pr":2,"sh' + '\n{"t":"bogus","ts":"2026-01-01T00:00:00Z"}\n';
    expect(parseStateLines(text)).toEqual(lines);
  });

  it('names the file owner__repo.jsonl and rejects path tricks', () => {
    expect(stateFileName('kookr-ai/kookr')).toBe('kookr-ai__kookr.jsonl');
    expect(() => stateFileName('../etc')).toThrow();
    expect(() => stateFileName('a/..')).toThrow();
    expect(() => stateFileName('')).toThrow();
  });
});

describe('compaction', () => {
  const old = (d: number): string => new Date(NOW.getTime() - COMPACT_KEEP_MS - d * 60_000).toISOString();

  it('keeps recent lines and lines about open PRs; drops old lines about closed PRs', () => {
    const lines: PrWatchLine[] = [
      launch(1, 'a', old(10)),
      { t: 'done', pr: 1, sha: 'a', outcome: 'merged', ts: old(9) },
      launch(2, 'b', old(8)),
      launch(3, 'c', hoursAgo(1)),
    ];
    expect(compactLines(lines, new Set([2]), NOW)).toEqual([lines[2], lines[3]]);
  });

  it('never drops an old un-reset trip, the last alarm, or the error streak', () => {
    const lines: PrWatchLine[] = [
      { t: 'trip', reason: 'old trip', ts: old(100) },
      { t: 'alarm', kind: 'trip', ts: old(99) },
      { t: 'alarm', kind: 'reminder', ts: old(50) },
      { t: 'tick-error', msg: 'e1', ts: old(40) },
      { t: 'tick-recovered', ts: old(30) },
      { t: 'tick-error', msg: 'e2', ts: old(20) },
      launch(9, 'z', old(10)),
    ];
    const kept = compactLines(lines, new Set(), NOW);
    expect(kept).toEqual([lines[0], lines[2], lines[4], lines[5]]);
    expect(tripState(kept).tripped).toBe(true);
    expect(reminderDue(kept, NOW)).toBe(true);
  });
});

describe('alarm text', () => {
  it('names the repo, the counts, the last 5 launches and the reset command, under 1500 chars', () => {
    const lines: PrWatchLine[] = Array.from({ length: 30 }, (_, i) => launch(i + 1, `${'d'.repeat(39)}${i % 10}`, minutesAgo(300 - i)));
    lines.push({ t: 'done', pr: 30, sha: `${'d'.repeat(39)}9`, outcome: 'merged', ts: minutesAgo(1) });
    const text = alarmText({ repo: 'o/r', kind: 'trip', reason: 'dailyCap reached', lines, now: NOW, dailyCap: 20, prCap: 4 });
    expect(text.length).toBeLessThanOrEqual(1500);
    expect(text).toContain('o/r');
    expect(text).toContain('30 launches in the last 24 h (dailyCap 20');
    expect(text).toContain('kookr pr-watch reset --repo o/r');
    expect(text).toContain('#30 dddddddddddd');
    expect(text).toContain('done (merged)');
    expect(text).toContain('not finished');
    expect(text).not.toContain('#25 ');
    const huge = alarmText({ repo: 'o/r', kind: 'trip', reason: 'x'.repeat(5000), lines, now: NOW, dailyCap: 20, prCap: 4 });
    expect(huge.length).toBeLessThanOrEqual(1500);
  });
});

describe('status', () => {
  it('reports the trip, recent launches, unfinished launches and errors', () => {
    const lines: PrWatchLine[] = [
      launch(1, 'a', hoursAgo(30)),
      launch(2, 'b', hoursAgo(1)),
      { t: 'done', pr: 2, sha: 'b', outcome: 'merged', ts: minutesAgo(30) },
      { t: 'trip', reason: 'cap', ts: minutesAgo(20) },
      { t: 'tick-error', msg: 'boom', ts: minutesAgo(10) },
    ];
    const s = buildStatus('o/r', lines, NOW);
    expect(s.tripped).toBe(true);
    expect(s.launchesLast24h.map((l) => l.pr)).toEqual([2]);
    expect(s.unfinished.map((l) => l.pr)).toEqual([1]);
    expect(s.recentErrors).toEqual([{ msg: 'boom', ts: minutesAgo(10) }]);
  });
});
