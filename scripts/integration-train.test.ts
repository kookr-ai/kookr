import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLOSING_KEYWORD_CASES } from './closing-keyword-cases.js';
import { git, gitSoft, type Harness, makeHarness, keyBase, finishScenario } from './integration-train.test-support.js';
import { vitestMaxWorkers } from './lib/vitest-max-workers.mjs';
import { closingIssueNumbersFromText, isOutdatedLockfileFailure, parseIntegrationBranch, parseSpawnOutput, prNumberFromSubject } from './lib/integration-train-core.js';

let h: Harness;
afterEach(() => finishScenario(h));

describe('helpers', () => {
  it('parses PR numbers and branch names', () => {
    expect(prNumberFromSubject('fix thing (#123)')).toBe(123);
    expect(prNumberFromSubject('fix thing')).toBeNull();
    expect(parseIntegrationBranch('{"integrationBranch":"staging"}')).toBe('staging');
    expect(parseIntegrationBranch('{"integrationBranch":"--evil"}')).toBeNull();
    expect(parseIntegrationBranch('not json')).toBeNull();
  });

  it('reads closing keywords from a pull request body', () => {
    expect(closingIssueNumbersFromText('close #4\nfix #5\nresolve #6\nresolved #7\nfixes #8\nclosed #9')).toEqual([4, 5, 6, 7, 8, 9]);
  });

  it.each(CLOSING_KEYWORD_CASES)('closing keywords: $name', ({ body, closes }) => {
    expect(closingIssueNumbersFromText(body)).toEqual(closes);
  });

  it('accepts only a positive integer as the vitest worker cap, else 4', () => {
    expect(vitestMaxWorkers('12')).toBe(12);
    expect(vitestMaxWorkers(' 7 ')).toBe(7);
    for (const bad of [undefined, '', '0', '-2', '2.5', '1e3', '0x10', 'four', '+3', '99999999999999999999']) {
      expect(vitestMaxWorkers(bad), String(bad)).toBe(4);
    }
  });

  it('reads kookr spawn --json: a new task, a replay, a failure, and output that names no task (#3986)', () => {
    const envelope = (details: Record<string, unknown>, ok = true) => JSON.stringify({ ok, code: ok ? 'OK' : 'SERVER_ERROR', message: ok ? 'created' : 'server unreachable', details });
    expect(parseSpawnOutput({ ok: true, stdout: `${envelope({ taskId: 't1', idempotentReplay: false })}\n`, stderr: '' }))
      .toEqual({ replayed: false, taskId: 't1' });
    // a warning line before the envelope does not hide it
    expect(parseSpawnOutput({ ok: true, stdout: `note: something\n${envelope({ taskId: 't2', idempotentReplay: true })}\n`, stderr: '' }))
      .toEqual({ replayed: true, taskId: 't2' });
    expect(() => parseSpawnOutput({ ok: false, stdout: envelope({}, false), stderr: '' })).toThrow('kookr spawn failed: server unreachable');
    expect(() => parseSpawnOutput({ ok: false, stdout: '', stderr: 'command not found' })).toThrow('kookr spawn failed: command not found');
    // exit 0 but nothing says which task: never assumed to be a new one
    expect(() => parseSpawnOutput({ ok: true, stdout: 'task_id=t3\n✓ Task created\n', stderr: '' })).toThrow('without naming a task');
    expect(() => parseSpawnOutput({ ok: true, stdout: envelope({ idempotentReplay: false }), stderr: '' })).toThrow('without naming a task');
    expect(() => parseSpawnOutput({ ok: true, stdout: envelope({ taskId: '' }), stderr: '' })).toThrow('without naming a task');
    expect(() => parseSpawnOutput({ ok: true, stdout: envelope({ taskId: 't4' }, false), stderr: '' })).toThrow('without naming a task');
    // the last envelope wins; a missing or non-boolean flag is not a replay
    expect(parseSpawnOutput({ ok: true, stdout: `${envelope({ taskId: 'a', idempotentReplay: true })}\n${envelope({ taskId: 'b' })}`, stderr: '' }))
      .toEqual({ replayed: false, taskId: 'b' });
    expect(parseSpawnOutput({ ok: true, stdout: envelope({ taskId: 'c', idempotentReplay: 'true' }), stderr: '' }))
      .toEqual({ replayed: false, taskId: 'c' });
    // a replayed task whose launch failed, or that was stopped, is no fix task
    for (const status of ['terminated', 'cancelled']) {
      expect(() => parseSpawnOutput({ ok: true, stdout: envelope({ taskId: 'd', idempotentReplay: true, task: { status } }), stderr: '' }))
        .toThrow(`which is ${status}`);
    }
    expect(parseSpawnOutput({ ok: true, stdout: envelope({ taskId: 'e', idempotentReplay: true, task: { status: 'inProgress' } }), stderr: '' }))
      .toEqual({ replayed: true, taskId: 'e' });
  });

  it('recognises an outdated-lockfile install failure only', () => {
    expect(isOutdatedLockfileFailure('ERR_PNPM_OUTDATED_LOCKFILE  Cannot install with "frozen-lockfile"')).toBe(true);
    expect(isOutdatedLockfileFailure('ERR_PNPM_FETCH_404 registry unreachable')).toBe(false);
    expect(isOutdatedLockfileFailure('')).toBe(false);
  });
});

describe('integration train cycle', () => {
  beforeEach(() => { h = undefined as unknown as Harness; });

  it('is not-configured without a config file, or without the integration branch', async () => {
    h = makeHarness({ config: false });
    expect((await h.cycle()).outcome).toBe('not-configured');
    h = makeHarness({ integrationBranch: false });
    expect((await h.cycle()).outcome).toBe('not-configured');
    expect(h.mainPushes).toEqual([]);
  });

  it('is idle when main and the integration branch agree', async () => {
    h = makeHarness();
    expect((await h.cycle()).outcome).toBe('idle');
    expect(h.verifyCalls).toEqual([]);
  });

  it('fast-forwards main to exactly the verified green head', async () => {
    h = makeHarness();
    h.commit('staging', { 'a.txt': '1' }, 'one (#1)');
    const head = h.commit('staging', { 'b.txt': '2' }, 'two (#2)');
    expect((await h.cycle()).outcome).toBe('promoted');
    expect(h.originRef('main')).toBe(head);
    expect(h.mainPushes).toEqual([head]);
  });

  it('promotes a flaky head after one red run and records it', async () => {
    h = makeHarness();
    const head = h.commit('staging', { 'a.txt': '1' }, 'one (#1)');
    h.scripted.set(head, [false, true]);
    const r = await h.cycle();
    expect(r.outcome).toBe('promoted');
    expect(h.originRef('main')).toBe(head);
    expect(h.state.flakyHeads).toEqual([head]);
    expect(h.spawns).toEqual([]);
    expect(h.originRef('staging')).toBe(head);
  });

  it('halts when main itself is red, reverts nothing, and stays halted until a ref moves', async () => {
    h = makeHarness();
    // Verified green earlier and red now: the environment changed, not the commit.
    h.state.verifiedGreen.push(h.commit('main', { 'bad.txt': 'x' }, 'broken main'));
    git(h.seed, 'fetch', '-q', 'origin');
    git(h.seed, 'checkout', '-q', '-B', 'staging', 'origin/staging');
    git(h.seed, 'merge', '-q', '--no-edit', 'origin/main');
    git(h.seed, 'push', '-q', 'origin', 'staging');
    const head = h.commit('staging', { 'c.txt': '1' }, 'change (#5)');
    const stagingBefore = h.originRef('staging');
    const mainBefore = h.originRef('main');

    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'base-red' });
    expect(h.originRef('staging')).toBe(stagingBefore);
    expect(h.originRef('main')).toBe(mainBefore);
    expect(h.mainPushes).toEqual([]);
    expect(h.spawns).toEqual([]);
    expect(h.notes.map((n) => n.kind)).toEqual(['halted']);

    const calls = h.verifyCalls.length;
    expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'base-red' });
    expect(h.verifyCalls.length).toBe(calls);

    h.commit('staging', { 'd.txt': '1' }, 'another (#6)');
    await h.cycle();
    expect(h.verifyCalls.length).toBeGreaterThan(calls);
    expect(head).not.toBe(h.originRef('staging'));
  });

  it('promotes the commit before the culprit, reverts the culprit, reopens the issue, spawns one fix task', async () => {
    // No verify report (an older verify.sh, a killed run): the full-suite bisect of before #3995.
    h = makeHarness();
    h.issues.set(13, [{ number: 130, state: 'closed' }]);
    h.issues.set(12, [{ number: 120, state: 'open' }]);
    h.commit('staging', { '1.txt': '1' }, 'one (#11)');
    const c2 = h.commit('staging', { '2.txt': '2' }, 'two (#12)');
    const c3 = h.commit('staging', { 'bad.txt': 'x' }, 'three (#13)');
    h.commit('staging', { '4.txt': '4' }, 'four (#14)');
    h.commit('staging', { '5.txt': '5' }, 'five (#15)');

    const r = await h.cycle();
    expect(r.outcome).toBe('reverted');
    // one cycle: the last good commit, then the verified revert
    const stagingHead = h.originRef('staging');
    expect(h.originRef('main')).toBe(stagingHead);
    expect(h.mainPushes).toEqual([c2, stagingHead]);
    // promotion of c2 closed the open issue of PR #12
    expect(h.ghLog.some((l) => l.startsWith('close 120: ') && l.includes('Verified on main in '))).toBe(true);

    expect(git(h.origin, 'log', '-1', '--format=%s', stagingHead)).toContain('Revert');
    expect(git(h.origin, 'show', `${stagingHead}:4.txt`)).toBe('4');
    expect(gitSoft(h.origin, ['cat-file', '-e', `${stagingHead}:bad.txt`]).ok).toBe(false);

    expect(h.ghLog).toContain('reopen 130');
    const comment = h.ghLog.find((l) => l.startsWith('comment 130:')) ?? '';
    expect(comment).toContain(c3);
    expect(comment).toContain(stagingHead);
    expect(comment).toContain('AssertionError');
    expect(h.spawns).toHaveLength(1);
    expect(keyBase(h.spawns[0].idempotencyKey)).toBe('train-fix-issue-130-1');
    expect(h.spawns[0].prompt).toContain('Closes #130');
    expect(h.spawns[0].prompt).toContain('origin/main');
    expect(h.spawns[0].prompt).toContain(`git cherry-pick ${c3}`);
    expect(h.state.fixTasks['issue-130']).toBe(1);
    expect(h.notes.map((n) => n.kind)).toContain('reverted');

    // the reverted PR reaches main together with its revert: its reopened issue
    // must stay open, while the PRs after it are closed as usual
    expect(h.ghLog.some((l) => l.startsWith('close 130:'))).toBe(false);
    expect(h.issues.get(13)?.[0].state).toBe('open');
    expect((await h.cycle()).outcome).toBe('idle');
  });

  it('halts revert-not-sufficient when the culprit was fixed forward and the head is red for another reason', async () => {
    h = makeHarness();
    // X is red at its own commit, F fixes it forward, H is red for a different reason.
    h.commit('staging', { 'bad.txt': 'x' }, 'x (#201)');
    h.commit('staging', { 'bad.txt': '' }, 'fix forward (#202)');
    const head = h.commit('staging', { 'bad2.txt': 'y' }, 'h (#203)');
    h.issues.set(201, [{ number: 2010, state: 'closed' }]);

    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'revert-not-sufficient' });
    expect(r.detail).toContain('(x (#201))');
    expect(h.originRef('staging')).toBe(head);
    expect(h.originRef('main')).toBe(git(h.seed, 'rev-parse', 'origin/main'));
    expect(h.mainPushes).toEqual([]);
    expect(h.ghLog).toEqual([]);
    expect(h.spawns).toEqual([]);
    expect(h.notes.map((n) => n.kind)).toEqual(['halted']);
    expect(git(h.train, 'rev-parse', 'HEAD')).toBe(head); // the local revert was discarded
    expect(h.healthyCalls).toBe(0);
  });

  it('halts train-error, pushing nothing, when the revert commit cannot be created', async () => {
    h = makeHarness();
    const head = h.commit('staging', { 'bad.txt': 'x' }, 'bad (#301)');
    const realGit = h.deps.git;
    h.deps.git = async (args) => (args[0] === 'commit'
      ? { ok: false, stdout: '', stderr: 'Author identity unknown' }
      : realGit(args));

    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'train-error' });
    expect(r.detail).toContain('Author identity unknown');
    expect(h.originRef('staging')).toBe(head);
    expect(h.mainPushes).toEqual([]);
    expect(h.spawns).toEqual([]);
    expect(h.ghLog).toEqual([]);
    expect(h.notes.map((n) => n.kind)).toEqual(['halted']);
  });

  it('gives each failure its own fix-task key, so a lost state.json still starts a task for a new failure (#3986)', async () => {
    h = makeHarness();
    h.issues.set(501, [{ number: 5010, state: 'closed' }]);
    const first = h.commit('staging', { 'bad.txt': 'x' }, 'broken (#501)');
    expect((await h.cycle()).outcome).toBe('reverted');
    // state.json is lost or reset
    h.state.fixTasks = {};
    const second = h.commit('staging', { 'bad.txt': 'y' }, 'broken again (#501)');
    expect((await h.cycle()).outcome).toBe('reverted');

    const keys = h.spawns.map((s) => s.idempotencyKey);
    expect(keys).toEqual([`train-fix-issue-5010-1-${first.slice(0, 10)}`, `train-fix-issue-5010-1-${second.slice(0, 10)}`]);
    expect(new Set(keys).size).toBe(2);
    expect(h.state.fixTasks['issue-5010']).toBe(1);
  });

  it('counts a replayed key as the task of this failure, and starts nothing else (#3986)', async () => {
    h = makeHarness();
    h.issues.set(502, [{ number: 5020, state: 'closed' }]);
    // the server already holds this failure's task (kookr spawn re-sent a request that timed out)
    h.replayKeys.add('train-fix-issue-5020-1-');
    h.commit('staging', { 'bad.txt': 'x' }, 'broken (#502)');
    expect((await h.cycle()).outcome).toBe('reverted');

    expect(h.spawns).toHaveLength(1);
    expect(h.state.fixTasks['issue-5020']).toBe(1);
    const reverted = h.notes.find((n) => n.kind === 'reverted')?.detail ?? '';
    // the delivery tracker reads the first "fix task <key> spawned (...)" in the detail
    expect(/fix task (\S+) spawned \(automatic re-land (\d+) of (\d+)\)/.exec(reverted)?.slice(1))
      .toEqual([h.spawns[0].idempotencyKey, '1', '3']);
    expect(reverted).toContain('the server returned the task already started for this failure');
    expect(h.notes.map((n) => n.kind)).not.toContain('fix-spawn-failed');
  });

  it('does not consume the fix budget when the spawn fails, and notifies fix-spawn-failed', async () => {
    h = makeHarness();
    h.commit('staging', { 'bad.txt': 'x' }, 'broken (#401)');
    h.deps.spawner = { async spawn() { throw new Error('kookr spawn failed'); } };
    const r = await h.cycle();
    expect(r.outcome).toBe('reverted');
    expect(h.state.fixTasks).toEqual({});
    const failed = h.notes.find((n) => n.kind === 'fix-spawn-failed');
    expect(failed?.detail).toContain('PR #401');
    expect(failed?.detail).toContain('train-fix-ref-401-1');

    // the budget is intact: the same PR failing again gets its task
    h.deps.spawner = { async spawn(req) { h.spawns.push(req); return { replayed: false, taskId: 'task-1' }; } };
    h.commit('staging', { 'bad.txt': 'y' }, 'broken again (#401)');
    expect((await h.cycle()).outcome).toBe('reverted');
    expect(h.spawns.map((s) => keyBase(s.idempotencyKey))).toEqual(['train-fix-ref-401-1']);
    expect(h.state.fixTasks['ref-401']).toBe(1);

    // With no linked issue, a later prompt speaks of the change, not an issue.
    h.commit('staging', { 'bad.txt': 'z' }, 'broken a third time (#401)');
    expect((await h.cycle()).outcome).toBe('reverted');
    expect(h.spawns.map((s) => keyBase(s.idempotencyKey))).toEqual(['train-fix-ref-401-1', 'train-fix-ref-401-2']);
    expect(h.spawns[1].prompt).toContain(
      'automatic re-land 2 of 3 for this change: 1 earlier automatic fix task(s) were already started for this change',
    );
    expect(h.spawns[1].prompt).not.toContain('this issue');
  });

  it('reports recovery once, on the first healthy cycle after an alert, never on a plain idle cycle', async () => {
    h = makeHarness();
    expect((await h.cycle()).outcome).toBe('idle');
    h.commit('staging', { 'a.txt': '1' }, 'one (#1)');
    expect((await h.cycle()).outcome).toBe('promoted');
    h.commit('main', { 'm.txt': 'm' }, 'hotfix on main');
    expect((await h.cycle()).outcome).toBe('reconciled');
    expect(h.healthyCalls).toBe(0); // nothing was ever wrong

    h.commit('staging', { 'bad.txt': 'x' }, 'bad (#2)');
    expect((await h.cycle()).outcome).toBe('reverted');
    expect(h.healthyCalls).toBe(0);
    expect(h.state.alerting).toBe(true);
    expect((await h.cycle()).outcome).toBe('idle');
    expect(h.healthyCalls).toBe(1);
    expect((await h.cycle()).outcome).toBe('idle');
    expect(h.healthyCalls).toBe(1); // once, not on every idle cycle
  });

  it('tries the recovery report again when it failed', async () => {
    h = makeHarness();
    h.commit('staging', { 'bad.txt': 'x' }, 'bad (#2)');
    expect((await h.cycle()).outcome).toBe('reverted');
    h.deps.notifier.healthy = async () => { throw new Error('outbox not writable'); };
    expect((await h.cycle()).outcome).toBe('idle');
    expect(h.state.alerting).toBe(true);
    h.deps.notifier.healthy = async () => { h.healthyCalls++; };
    expect((await h.cycle()).outcome).toBe('idle');
    expect(h.healthyCalls).toBe(1);
    expect(h.state.alerting).toBe(false);
  });

  it('reports no recovery while halted, nor when a moved ref only leads to another halt', async () => {
    h = makeHarness();
    // Verified green earlier and red now: the environment changed, not the commit.
    h.state.verifiedGreen.push(h.commit('main', { 'bad.txt': 'x' }, 'broken main'));
    git(h.seed, 'fetch', '-q', 'origin');
    git(h.seed, 'checkout', '-q', '-B', 'staging', 'origin/staging');
    git(h.seed, 'merge', '-q', '--no-edit', 'origin/main');
    git(h.seed, 'push', '-q', 'origin', 'staging');
    h.commit('staging', { 'c.txt': '1' }, 'change (#5)');
    expect((await h.cycle()).outcome).toBe('halted');
    expect((await h.cycle()).outcome).toBe('halted'); // standing halt
    h.commit('staging', { 'd.txt': '1' }, 'another (#6)'); // the ref moves, main is still red
    expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'base-red' });
    expect(h.healthyCalls).toBe(0);
    expect(h.notes.map((n) => n.kind)).toEqual(['halted', 'halted']);
  });

  it('notifies every event of one cycle with its own detail', async () => {
    h = makeHarness();
    h.commit('staging', { 'bad.txt': 'x' }, 'broken (#401)');
    h.deps.spawner = { async spawn() { throw new Error('kookr spawn failed'); } };
    expect((await h.cycle()).outcome).toBe('reverted');
    expect(h.notes.map((n) => n.kind)).toEqual(['fix-spawn-failed', 'reverted']);
    expect(h.notes[0].detail).toContain('could not be spawned');
    expect(h.notes[1].detail).toContain('reverted ');
  });

  it('halts push-rejected after a push to main is rejected three cycles in a row', async () => {
    h = makeHarness();
    const base = h.originRef('main');
    h.commit('staging', { 'a.txt': '1' }, 'one (#111)');
    h.rejectPushesTo.add('main');
    expect((await h.cycle()).outcome).toBe('retry');
    expect((await h.cycle()).outcome).toBe('retry');
    expect(h.notes).toEqual([]);
    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'push-rejected' });
    expect(r.detail).toContain('protected branch hook declined');
    expect(h.notes.map((n) => n.kind)).toEqual(['halted']);
    expect(h.originRef('main')).toBe(base);
    // a standing halt: no more verifies, no more notifications
    const calls = h.verifyCalls.length;
    expect((await h.cycle()).outcome).toBe('halted');
    expect(h.verifyCalls.length).toBe(calls);
    expect(h.notes).toHaveLength(1);
  });

  it('does not halt when a push goes through after two rejections, and starts counting again', async () => {
    h = makeHarness();
    h.commit('staging', { 'a.txt': '1' }, 'one (#111)');
    h.rejectPushesTo.add('main');
    expect((await h.cycle()).outcome).toBe('retry');
    expect((await h.cycle()).outcome).toBe('retry');
    h.rejectPushesTo.clear();
    expect((await h.cycle()).outcome).toBe('promoted');
    expect(h.state.pushRejections).toBe(0);
    h.commit('staging', { 'b.txt': '2' }, 'two (#112)');
    h.rejectPushesTo.add('main');
    expect((await h.cycle()).outcome).toBe('retry');
    expect((await h.cycle()).outcome).toBe('retry');
    expect(h.notes).toEqual([]);
  });

  it('halts push-rejected after a push to the integration branch is rejected three cycles in a row', async () => {
    h = makeHarness();
    h.commit('staging', { 's.txt': 's' }, 'staging work (#31)');
    h.commit('main', { 'm.txt': 'm' }, 'hotfix on main');
    h.rejectPushesTo.add('staging');
    expect((await h.cycle()).outcome).toBe('retry');
    expect((await h.cycle()).outcome).toBe('retry');
    expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'push-rejected' });
    expect(h.notes.map((n) => n.kind)).toEqual(['halted']);
  });
});
