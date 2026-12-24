import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git, gitSoft, type Harness, makeHarness, keyBase, finishScenario } from './integration-train.test-support.js';

let h: Harness;
afterEach(() => finishScenario(h));

describe('integration train cycle', () => {
  beforeEach(() => { h = undefined as unknown as Harness; });

  it('halts train-error once, not every interval, when the refs cannot be resolved', async () => {
    h = makeHarness();
    h.commit('staging', { 'a.txt': '1' }, 'one (#1)');
    const realGit = h.deps.git;
    h.deps.git = async (args) => (args[0] === 'rev-parse'
      ? { ok: false, stdout: '', stderr: 'fatal: bad object' }
      : realGit(args));
    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'train-error' });
    expect(r.detail).toContain('fatal: bad object');
    expect((await h.cycle()).outcome).toBe('halted');
    expect(h.notes.map((n) => n.kind)).toEqual(['halted']);
    expect(h.verifyCalls).toEqual([]);
    // once git works again the halt (recorded with no refs) clears by itself
    h.deps.git = realGit;
    expect((await h.cycle()).outcome).toBe('promoted');
  });

  it('halts train-error when listing the candidate commits fails', async () => {
    h = makeHarness();
    h.commit('staging', { 'a.txt': '1' }, 'one (#1)');
    const realGit = h.deps.git;
    h.deps.git = async (args) => (args[0] === 'rev-list'
      ? { ok: false, stdout: '', stderr: 'fatal: corrupt pack' }
      : realGit(args));
    expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'train-error' });
    expect((await h.cycle()).outcome).toBe('halted');
    expect(h.notes.map((n) => n.kind)).toEqual(['halted']);
    expect(h.mainPushes).toEqual([]);
  });

  it('halts train-error, not reconcile-conflict, when the reconcile checkout or merge fails for another reason', async () => {
    h = makeHarness();
    h.commit('staging', { 's.txt': 's' }, 'staging work (#31)');
    h.commit('main', { 'm.txt': 'm' }, 'hotfix on main');
    const realGit = h.deps.git;
    h.deps.git = async (args) => (args[0] === 'checkout'
      ? { ok: false, stdout: '', stderr: 'fatal: unable to write index' }
      : realGit(args));
    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'train-error' });
    expect(r.detail).toContain('unable to write index');

    h = makeHarness();
    const stagingHead = h.commit('staging', { 's.txt': 's' }, 'staging work (#31)');
    h.commit('main', { 'm.txt': 'm' }, 'hotfix on main');
    const realGit2 = h.deps.git;
    h.deps.git = async (args) => (args[0] === 'merge' && args[1] === '--no-edit'
      ? { ok: false, stdout: '', stderr: 'Committer identity unknown' }
      : realGit2(args));
    const r2 = await h.cycle();
    expect(r2).toMatchObject({ outcome: 'halted', reason: 'train-error' });
    expect(r2.detail).toContain('Committer identity unknown');
    expect(h.originRef('staging')).toBe(stagingHead);
  });

  it('never verifies or pushes a revert that changes nothing', async () => {
    h = makeHarness();
    // X adds bad.txt, F removes it again, H is harmless but red twice (scripted).
    // Reverting X at H changes nothing. Any commit the train creates would
    // verify green here, so only the empty-revert guard keeps it from pushing.
    h.commit('staging', { 'bad.txt': 'x' }, 'x (#201)');
    h.commit('staging', { 'bad.txt': '' }, 'fix forward (#202)');
    const head = h.commit('staging', { 'h.txt': '1' }, 'h (#203)');
    h.scripted.set(head, [false, false]);
    const known = new Set(git(h.seed, 'rev-list', 'origin/staging').split('\n'));
    const realVerify = h.deps.verify;
    h.deps.verify = async (sha) => {
      if (!known.has(sha)) {
        h.verifyCalls.push(sha);
        h.greens.push(sha);
        return { ok: true, tail: '' };
      }
      return realVerify(sha);
    };

    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'revert-not-sufficient' });
    expect(r.detail).toContain('changes nothing');
    expect(h.verifyCalls.filter((sha) => !known.has(sha))).toEqual([]);
    expect(h.originRef('staging')).toBe(head);
    expect(h.mainPushes).toEqual([]);
    expect(h.ghLog).toEqual([]);
    expect(h.spawns).toEqual([]);
  });

  it('reverts nothing when the bisected culprit passes on a confirming re-run', async () => {
    h = makeHarness();
    h.commit('staging', { '1.txt': '1' }, 'one (#61)');
    const c2 = h.commit('staging', { '2.txt': '2' }, 'two (#62)');
    const head = h.commit('staging', { '3.txt': '3' }, 'three (#63)');
    h.scripted.set(head, [false, false]); // red twice: looks like a real failure
    h.scripted.set(c2, [false, true]); // red in the bisect, green on the confirming run

    const r = await h.cycle();
    expect(r.outcome).toBe('retry');
    expect(h.originRef('staging')).toBe(head);
    expect(h.spawns).toHaveLength(0);
    expect(h.ghLog).toEqual([]);
    expect(h.notes.map((n) => n.kind)).not.toContain('reverted');
  });

  it('re-verifies main on a red head even when the train verified that SHA before', async () => {
    h = makeHarness();
    const first = h.commit('staging', { 'a.txt': '1' }, 'one (#71)');
    expect((await h.cycle()).outcome).toBe('promoted');
    expect(h.state.verifiedGreen).toContain(first);

    // the environment breaks: every commit now fails, including the promoted main
    const head = h.commit('staging', { 'b.txt': '2' }, 'two (#72)');
    h.scripted.set(head, [false, false]);
    h.scripted.set(first, [false]);
    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'base-red' });
    expect(h.originRef('staging')).toBe(head);
    expect(h.originRef('main')).toBe(first);
    expect(h.spawns).toHaveLength(0);
  });

  it('halts instead of blaming a commit that predates a merge of main', async () => {
    h = makeHarness();
    // An innocent change and a bad one land on staging, then a hotfix goes
    // straight to main. Commits older than the reconcile merge do not contain
    // main, so "main is green" proves nothing about them.
    const innocent = h.commit('staging', { 'i.txt': '1' }, 'innocent (#91)');
    h.commit('staging', { 'bad.txt': 'x' }, 'bad (#92)');
    h.commit('main', { 'hotfix.txt': 'h' }, 'hotfix on main');
    expect((await h.cycle()).outcome).toBe('reconciled');
    const merged = h.originRef('staging');

    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'culprit-is-merge' });
    expect(h.originRef('staging')).toBe(merged);
    expect(h.spawns).toHaveLength(0);
    expect(h.ghLog).toEqual([]);
    expect(h.verifyCalls).not.toContain(innocent); // never tested, so never blamed
    expect(h.notes.map((n) => n.kind)).toEqual(['main-bypassed', 'halted']);
  });

  it('halts revert-not-sufficient, pushing nothing, when a second failing change is in the batch', async () => {
    h = makeHarness();
    h.commit('staging', { 'bad.txt': 'x' }, 'first bad (#81)');
    const head = h.commit('staging', { 'bad2.txt': 'x' }, 'second bad (#82)');

    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'revert-not-sufficient' });
    expect(h.originRef('staging')).toBe(head);
    expect(h.mainPushes).toEqual([]);
    expect(h.spawns).toHaveLength(0);
    expect(h.ghLog).toEqual([]);
  });

  it('halts multiple-failures when an earlier unpromoted revert now fails verify', async () => {
    h = makeHarness();
    h.commit('staging', { 'bad.txt': 'x' }, 'first bad (#81)');
    h.rejectMainPush = true; // the revert is pushed to staging but not promoted
    expect((await h.cycle()).outcome).toBe('reverted');
    const revert = h.originRef('staging');
    const base = h.originRef('main');
    expect(base).not.toBe(revert);

    h.commit('staging', { 'bad2.txt': 'x' }, 'later bad (#82)');
    h.scripted.set(revert, [false]);
    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'multiple-failures' });
    expect(h.originRef('main')).toBe(base);
  });

  it('bisects only after an unpromoted revert, so the reverted commit is not blamed again', async () => {
    h = makeHarness();
    const first = h.commit('staging', { 'bad.txt': 'x' }, 'first bad (#81)');
    h.rejectMainPush = true; // the first revert is pushed to staging but not promoted
    expect((await h.cycle()).outcome).toBe('reverted');
    const revertOfFirst = h.originRef('staging');
    expect(h.originRef('main')).not.toBe(revertOfFirst);
    // a new failing change merges before the revert was promoted
    const second = h.commit('staging', { 'bad2.txt': 'x' }, 'later bad (#83)');

    expect((await h.cycle()).outcome).toBe('reverted');
    const head = h.originRef('staging');
    expect(h.mainPushes).toEqual([revertOfFirst, head]); // the green revert was promoted on the way, then the new one
    expect(h.originRef('main')).toBe(head);
    expect(git(h.origin, 'log', '-1', '--format=%B', head)).toContain(`This reverts commit ${second}`);
    expect(git(h.origin, 'log', '--format=%B', `${revertOfFirst}..${head}`)).not.toContain(first);
    expect((await h.cycle()).outcome).toBe('idle');
  });

  it('halts without reverting when verify cannot run (install or checkout failure)', async () => {
    h = makeHarness();
    const first = h.commit('staging', { 'a.txt': '1' }, 'one (#101)');
    expect((await h.cycle()).outcome).toBe('promoted');
    const head = h.commit('staging', { 'pnpm-lock.yaml': 'new deps' }, 'bump (#102)');
    h.infra.add(head);

    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'verify-infra' });
    expect(h.originRef('staging')).toBe(head);
    expect(h.originRef('main')).toBe(first);
    expect(h.spawns).toHaveLength(0);
  });

  it('reports retry, not promoted, when the promotion push is rejected', async () => {
    h = makeHarness();
    const base = h.originRef('main');
    h.commit('staging', { 'a.txt': '1' }, 'one (#111)');
    h.rejectMainPush = true;
    expect((await h.cycle()).outcome).toBe('retry');
    expect(h.originRef('main')).toBe(base);
    expect(h.ghLog).toEqual([]); // no issue is closed for a promotion that did not happen
    expect((await h.cycle()).outcome).toBe('promoted');
  });

  it('counts the fix budget per issue: three re-lands under new PR numbers, then fix-budget-exhausted', async () => {
    h = makeHarness();
    // The original PR and its three re-lands all close the same issue.
    for (const pr of [13, 14, 15, 16]) h.issues.set(pr, [{ number: 130, state: 'open' }]);
    h.commit('staging', { 'bad.txt': 'x' }, 'broken (#13)');
    expect((await h.cycle()).outcome).toBe('reverted');
    expect((await h.cycle()).outcome).toBe('idle');
    for (const pr of [14, 15]) {
      h.commit('staging', { 'bad.txt': `again-${pr}` }, `re-land, still broken (#${pr})`);
      expect((await h.cycle()).outcome).toBe('reverted');
      expect((await h.cycle()).outcome).toBe('idle');
      expect(h.notes.map((n) => n.kind)).not.toContain('fix-budget-exhausted');
    }
    expect(h.spawns.map((s) => keyBase(s.idempotencyKey))).toEqual([
      'train-fix-issue-130-1', 'train-fix-issue-130-2', 'train-fix-issue-130-3',
    ]);
    expect(h.state.fixTasks['issue-130']).toBe(3);
    // Only a later attempt is told about the earlier fix tasks.
    expect(h.spawns[0].prompt).not.toContain('earlier automatic fix task');
    expect(h.spawns[1].prompt).toContain('automatic re-land 2 of 3 for this issue');
    expect(h.spawns[2].prompt).toContain(
      '2 earlier automatic fix task(s) were already started for this issue; check whether their pull requests were reverted',
    );

    // The third re-land fails as well: the change is still reverted, but no fourth task starts.
    h.commit('staging', { 'bad.txt': 'again-16' }, 're-land, still broken (#16)');
    expect((await h.cycle()).outcome).toBe('reverted');
    expect(h.spawns).toHaveLength(3);
    const exhausted = h.notes.find((n) => n.kind === 'fix-budget-exhausted');
    expect(exhausted?.detail).toContain('3 automatic fix task(s), the limit, were already started for this issue');
    expect(h.state.fixTasks['issue-130']).toBe(3);
  });

  it('continues an issue budget kept from an earlier run: the next task is attempt 2', async () => {
    h = makeHarness();
    // An earlier fix task for issue 130 was started in an earlier run; this run
    // saw no revert of it, so the prompt must not claim one.
    h.state.fixTasks['issue-130'] = 1;
    h.issues.set(17, [{ number: 130, state: 'open' }]);
    h.commit('staging', { 'bad.txt': 'x' }, 'another change for the same issue (#17)');
    expect((await h.cycle()).outcome).toBe('reverted');
    expect(h.spawns.map((s) => keyBase(s.idempotencyKey))).toEqual(['train-fix-issue-130-2']);
    expect(h.state.fixTasks['issue-130']).toBe(2);
    expect(h.spawns[0].prompt).toContain('automatic re-land 2 of 3 for this issue');
    expect(h.spawns[0].prompt).toContain(
      '1 earlier automatic fix task(s) were already started for this issue; check whether their pull requests were reverted',
    );
    expect(h.spawns[0].prompt).not.toContain('were reverted too');
  });

  it('keeps an issue budget at 1 when the spawn of attempt 2 fails', async () => {
    h = makeHarness();
    h.state.fixTasks['issue-130'] = 1;
    h.issues.set(18, [{ number: 130, state: 'open' }]);
    h.deps.spawner = { async spawn() { throw new Error('kookr spawn failed'); } };
    h.commit('staging', { 'bad.txt': 'x' }, 'broken re-land (#18)');
    expect((await h.cycle()).outcome).toBe('reverted');
    expect(h.state.fixTasks['issue-130']).toBe(1);
    const failed = h.notes.find((n) => n.kind === 'fix-spawn-failed');
    expect(failed?.detail).toContain('train-fix-issue-130-2');
  });

  it('halts on a red head when the integration branch is not a first-parent line from main', async () => {
    h = makeHarness();
    // A hotfix lands on main; a branch cut from it is merged into staging with a
    // real merge commit (by hand or the GitHub UI), not a squash. main is then
    // reachable from the head only through the second parent.
    h.commit('main', { 'hotfix.txt': 'h' }, 'hotfix on main');
    git(h.seed, 'fetch', '-q', 'origin');
    git(h.seed, 'checkout', '-q', '-B', 'feature', 'origin/main');
    writeFileSync(join(h.seed, 'bad.txt'), 'x');
    git(h.seed, 'add', '-A');
    git(h.seed, 'commit', '-q', '-m', 'feature work');
    git(h.seed, 'checkout', '-q', '-B', 'staging', 'origin/staging');
    git(h.seed, 'merge', '-q', '--no-ff', '--no-edit', 'feature');
    git(h.seed, 'push', '-q', 'origin', 'staging');
    const head = h.originRef('staging');

    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'history-shape' });
    expect(h.originRef('staging')).toBe(head);
    expect(h.spawns).toHaveLength(0);
  });

  it('does not mistake a person\'s revert of an unrelated change for its own', async () => {
    h = makeHarness();
    const bad = h.commit('staging', { 'bad.txt': 'x' }, 'bad (#7)');
    const good = h.commit('staging', { 'g.txt': '1' }, 'good (#8)');
    git(h.seed, 'revert', '--no-edit', good); // a human changes their mind about #8
    git(h.seed, 'push', '-q', 'origin', 'staging');
    h.commit('staging', { 'n.txt': '1' }, 'next (#9)');

    expect((await h.cycle()).outcome).toBe('reverted');
    const head = h.originRef('staging');
    const message = git(h.origin, 'log', '-1', '--format=%B', head);
    expect(message).toContain(`This reverts commit ${bad}`);
    expect(message).toContain('Kookr-Integration-Train: revert');
    expect(h.originRef('main')).toBe(head);
    expect((await h.cycle()).outcome).toBe('idle');
  });

  it('with no linked issue, counts by the PR reference and stops after the third fix task', async () => {
    h = makeHarness();
    for (const content of ['a', 'b', 'c']) {
      h.commit('staging', { 'bad.txt': content }, 'broken (#13)');
      expect((await h.cycle()).outcome).toBe('reverted');
      expect((await h.cycle()).outcome).toBe('idle');
    }
    expect(h.spawns.map((s) => keyBase(s.idempotencyKey))).toEqual([
      'train-fix-ref-13-1', 'train-fix-ref-13-2', 'train-fix-ref-13-3',
    ]);
    expect(h.notes.map((n) => n.kind)).not.toContain('fix-budget-exhausted');
    h.commit('staging', { 'bad.txt': 'd' }, 'broken (#13)');
    expect((await h.cycle()).outcome).toBe('reverted');
    expect(h.spawns).toHaveLength(3);
    expect(h.notes.map((n) => n.kind)).toContain('fix-budget-exhausted');
  });

  it('halts on a revert conflict and leaves the integration branch unchanged', async () => {
    h = makeHarness();
    h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#21)');
    const head = h.commit('staging', { 'bad.txt': 'y' }, 'builds on culprit (#22)');
    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'revert-conflict' });
    expect(h.originRef('staging')).toBe(head);
    expect(h.spawns).toEqual([]);
    expect(h.notes.map((n) => n.kind)).toEqual(['halted']);
  });

  it('reconciles a commit that went straight to main by merging it into the integration branch', async () => {
    h = makeHarness();
    h.commit('staging', { 's.txt': 's' }, 'staging work (#31)');
    const mainCommit = h.commit('main', { 'm.txt': 'm' }, 'hotfix on main');
    const r = await h.cycle();
    expect(r.outcome).toBe('reconciled');
    const staging = h.originRef('staging');
    expect(gitSoft(h.origin, ['merge-base', '--is-ancestor', mainCommit, staging]).ok).toBe(true);
    expect(h.mainPushes).toEqual([]);
    // next cycle verifies and promotes the merged head
    expect((await h.cycle()).outcome).toBe('promoted');
    expect(h.originRef('main')).toBe(staging);
  });

  it('halts when reconciling main into the integration branch conflicts', async () => {
    h = makeHarness();
    h.commit('main', { 'README.md': 'main side\n' }, 'main edit');
    const head = h.commit('staging', { 'README.md': 'staging side\n' }, 'staging edit (#41)');
    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'reconcile-conflict' });
    expect(h.originRef('staging')).toBe(head);
    expect(h.notes.map((n) => n.kind)).toEqual(['halted']);
  });

  it('closes the open closing-issues of promoted PR commits and leaves closed ones alone', async () => {
    h = makeHarness();
    h.issues.set(51, [{ number: 510, state: 'open' }, { number: 511, state: 'closed' }]);
    h.issues.set(52, [{ number: 520, state: 'open' }]);
    h.commit('staging', { 'a.txt': '1' }, 'first (#51)');
    const head = h.commit('staging', { 'b.txt': '2' }, 'second (#52)');
    expect((await h.cycle()).outcome).toBe('promoted');
    const short = head.slice(0, 10);
    expect(h.ghLog).toContain(`close 510: <!-- kookr:automation -->\nVerified on main in ${short}.`);
    expect(h.ghLog).toContain(`close 520: <!-- kookr:automation -->\nVerified on main in ${short}.`);
    expect(h.ghLog.some((l) => l.startsWith('close 511'))).toBe(false);
    expect(h.state.verifiedGreen).toContain(head);
  });
});
