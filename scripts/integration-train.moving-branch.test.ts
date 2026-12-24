import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { git, gitSoft, type Harness, makeHarness, keyBase, finishScenario } from './integration-train.test-support.js';
import { type TrainState, normalizeTrainState } from './lib/integration-train-core.js';

let h: Harness;
afterEach(() => finishScenario(h));

describe('a revert the train verified survives a moving integration branch (#4014)', () => {
  beforeEach(() => { h = undefined as unknown as Harness; });

  /** SHAs on origin's staging now: the bisect candidates. Any other SHA verified later is a train-made revert. */
  function knownShas(): Set<string> {
    git(h.seed, 'fetch', '-q', 'origin');
    return new Set(git(h.seed, 'rev-list', 'origin/staging').split('\n'));
  }

  /** Runs `during` the first time the train verifies a commit it made itself (its revert). */
  function onRevertVerify(known: Set<string>, during: () => void): void {
    const realVerify = h.deps.verify;
    let fired = false;
    h.deps.verify = async (sha) => {
      if (!known.has(sha) && !fired) { fired = true; during(); }
      return realVerify(sha);
    };
  }

  it('re-applies the verified revert on the moved head, pushes it in the same cycle, and the next cycle promotes', async () => {
    h = makeHarness();
    h.issues.set(42, [{ number: 420, state: 'closed' }]);
    h.commit('staging', { 'a.txt': '1' }, 'good (#41)');
    const culprit = h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#42)');
    const known = knownShas();
    let late = '';
    onRevertVerify(known, () => { late = h.commit('staging', { 'late.txt': '1' }, 'merged during the check (#43)'); });

    const r = await h.cycle();
    expect(r.outcome).toBe('reverted');
    const staging = h.originRef('staging');
    // the revert sits on top of the commit that merged during its verify
    expect(git(h.origin, 'rev-parse', `${staging}^`)).toBe(late);
    expect(git(h.origin, 'log', '-1', '--format=%B', staging)).toContain(`This reverts commit ${culprit}`);
    expect(git(h.origin, 'show', `${staging}:late.txt`)).toBe('1');
    expect(gitSoft(h.origin, ['cat-file', '-e', `${staging}:bad.txt`]).ok).toBe(false);
    // the full suite ran once for a revert: the first one; the re-applied one was not verified
    const revertRuns = h.verifyCalls.filter((sha) => !known.has(sha));
    expect(revertRuns).toHaveLength(1);
    expect(revertRuns[0]).not.toBe(staging);
    // so it was not promoted
    expect(h.mainPushes).not.toContain(staging);
    expect(h.state.pendingRevert).toBeNull();
    expect(h.state.pushRejections).toBe(0);
    // the culprit's issue is handled once, naming the revert that was pushed
    expect(h.ghLog).toContain('reopen 420');
    expect(h.ghLog.find((l) => l.startsWith('comment 420:'))).toContain(staging);
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0].prompt).toContain(`Revert commit: ${staging}`);
    expect(h.notes.find((n) => n.kind === 'reverted')?.detail).toContain('not verified on this head yet');
    expect(h.notes.map((n) => n.kind)).not.toContain('revert-push-rejected');

    // the next ordinary cycle verifies the new head and promotes it
    const verifiesBefore = h.verifyCalls.length;
    expect((await h.cycle()).outcome).toBe('promoted');
    expect(h.verifyCalls.slice(verifiesBefore)).toEqual([staging]);
    expect(h.originRef('main')).toBe(staging);
  });

  it('halts revert-conflict when the commit that merged during the check touches the reverted lines', async () => {
    h = makeHarness();
    h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#51)');
    const known = knownShas();
    let late = '';
    onRevertVerify(known, () => { late = h.commit('staging', { 'bad.txt': 'y' }, 'edits the same lines (#52)'); });

    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'revert-conflict' });
    expect(r.detail).toContain('re-applying');
    expect(h.originRef('staging')).toBe(late);
    expect(h.spawns).toEqual([]);
    expect(h.state.pendingRevert).toBeNull();
    // the halt names the new head, so it stands until a ref moves again
    const verifies = h.verifyCalls.length;
    expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'revert-conflict' });
    expect(h.verifyCalls.length).toBe(verifies);
  });

  it('resumes an interrupted cycle at the revert, with no new bisect runs', async () => {
    h = makeHarness();
    h.commit('staging', { '1.txt': '1' }, 'one (#61)');
    const culprit = h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#62)');
    h.commit('staging', { '3.txt': '3' }, 'three (#63)');
    h.commit('staging', { '4.txt': '4' }, 'four (#64)');
    const known = knownShas();
    // Keep a copy of what the train saved to disk mid-cycle. The process is
    // killed while the revert is being verified, so the save that ends a cycle
    // never happens: only the save made when the culprit was confirmed survives.
    let onDisk = '';
    h.deps.state = {
      load: () => h.state,
      save: (s) => { if (!onDisk && s.pendingRevert) onDisk = JSON.stringify(s); h.state = s; },
    };
    const realVerify = h.deps.verify;
    h.deps.verify = async (sha) => {
      if (!known.has(sha)) throw new Error('killed');
      return realVerify(sha);
    };
    await h.cycle();
    const saved = normalizeTrainState(JSON.parse(onDisk));
    expect(saved.pendingRevert).toMatchObject({ culprit, verified: false });
    expect(saved.pendingRevert?.failTail).toContain('AssertionError');

    // the train restarts from what was on disk
    h.state = saved;
    h.deps.verify = realVerify;
    h.notes.length = 0;
    const verifiesBefore = h.verifyCalls.length;
    const r = await h.cycle();
    expect(r.outcome).toBe('reverted');
    // one run only, the revert's: no head re-runs, no main check, no bisect steps
    const runs = h.verifyCalls.slice(verifiesBefore);
    expect(runs).toHaveLength(1);
    expect(known.has(runs[0])).toBe(false);
    const staging = h.originRef('staging');
    expect(runs[0]).toBe(staging);
    // verified in this cycle, so promoted at once
    expect(h.originRef('main')).toBe(staging);
    expect(h.state.pendingRevert).toBeNull();
    expect(h.spawns).toHaveLength(1);
    expect(h.spawns[0].prompt).toContain('AssertionError');
  });

  it('keeps the verified revert across cycles while its push is refused, alerts once, keeps it through a push-rejected halt, then pushes it without another verify', async () => {
    h = makeHarness();
    const culprit = h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#71)');
    h.rejectPushesTo.add('staging');
    expect(await h.cycle()).toMatchObject({ outcome: 'retry', detail: 'revert push rejected' });
    expect(h.state.pendingRevert).toMatchObject({ culprit, verified: true, rejections: 1 });
    expect(h.notes).toEqual([]);

    const verifies = h.verifyCalls.length;
    expect((await h.cycle()).outcome).toBe('retry');
    expect(h.verifyCalls.length).toBe(verifies); // no bisect, no second verify of the revert
    expect(h.notes.map((n) => n.kind)).toEqual(['revert-push-rejected']);
    expect(h.notes[0].detail).toContain('rejected 2 times in a row');
    expect(h.notes[0].detail).toContain(culprit.slice(0, 10));

    // a third refusal: no second alert; the train halts push-rejected and still remembers the culprit
    expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'push-rejected' });
    expect(h.notes.map((n) => n.kind)).toEqual(['revert-push-rejected', 'halted']);
    expect(h.state.pendingRevert).toMatchObject({ culprit, verified: true, rejections: 3, alerted: true });

    // the operator fixes the branch protection; a merge moves the head and clears the halt
    h.rejectPushesTo.clear();
    const moved = h.commit('staging', { 'other.txt': '1' }, 'unrelated (#72)');
    const r = await h.cycle();
    expect(r.outcome).toBe('reverted');
    // the moved head is verified once (#4031), red, so the remembered revert is pushed without another verify
    expect(h.verifyCalls.slice(verifies)).toEqual([moved]);
    expect(h.notes.filter((n) => n.kind === 'revert-push-rejected')).toHaveLength(1);
    const staging = h.originRef('staging');
    expect(git(h.origin, 'log', '-1', '--format=%B', staging)).toContain(`This reverts commit ${culprit}`);
    expect(h.mainPushes).not.toContain(staging);
    expect(h.state.pendingRevert).toBeNull();
    expect((await h.cycle()).outcome).toBe('promoted');
    expect(h.originRef('main')).toBe(staging);
  });

  it('re-applies at most three times in one cycle, then leaves the remembered culprit to the next cycle', async () => {
    h = makeHarness();
    const culprit = h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#75)');
    // every push to staging loses the race: a merge lands just before it
    const realGit = h.deps.git;
    let stagingPushes = 0;
    h.deps.git = async (args) => {
      if (args[0] === 'push' && /:refs\/heads\/staging$/.test(args[args.length - 1])) {
        stagingPushes++;
        h.commit('staging', { [`race-${stagingPushes}.txt`]: '1' }, `race ${stagingPushes} (#7${stagingPushes + 5})`);
      }
      return realGit(args);
    };
    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'retry', detail: 'revert push rejected' });
    expect(stagingPushes).toBe(1 + 3);
    expect(h.state.pendingRevert).toMatchObject({ culprit, verified: true, rejections: 4 });
    expect(h.state.pushRejections).toBe(1);
    expect(h.notes.map((n) => n.kind)).toEqual(['revert-push-rejected']);
    expect(h.spawns).toEqual([]);
  });

  it('forgets the culprit when a person reverts it while the train verifies its own revert', async () => {
    h = makeHarness();
    const culprit = h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#76)');
    const known = knownShas();
    onRevertVerify(known, () => {
      git(h.seed, 'fetch', '-q', 'origin');
      git(h.seed, 'checkout', '-q', '-B', 'staging', 'origin/staging');
      git(h.seed, 'revert', '--no-edit', culprit);
      git(h.seed, 'push', '-q', 'origin', 'staging');
    });
    const r = await h.cycle();
    expect(r.outcome).toBe('retry');
    expect(r.detail).toContain('already reverts it');
    expect(h.state.pendingRevert).toBeNull();
    expect(git(h.origin, 'log', '-1', '--format=%an', 'refs/heads/staging')).toBe('Train Test');
    expect(git(h.origin, 'log', '-1', '--format=%B', 'refs/heads/staging')).not.toContain('Kookr-Integration-Train');
    expect(h.spawns).toEqual([]);
    expect(h.notes.map((n) => n.kind)).not.toContain('reverted');
  });

  it('forgets the culprit when a fix that lands during the check makes its revert empty', async () => {
    h = makeHarness();
    h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#77)');
    const known = knownShas();
    let fix = '';
    onRevertVerify(known, () => { fix = h.commit('staging', { 'bad.txt': '' }, 'remove the bad file (#78)'); });
    const r = await h.cycle();
    expect(r.outcome).toBe('retry');
    expect(r.detail).toContain('changes nothing');
    expect(h.state.pendingRevert).toBeNull();
    expect(h.originRef('staging')).toBe(fix);
    expect(h.spawns).toEqual([]);
  });

  it('forgets a remembered culprit that left the integration branch, and bisects the branch as it is now', async () => {
    h = makeHarness();
    const base = h.originRef('main');
    const culprit = h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#79)');
    h.rejectPushesTo.add('staging');
    expect((await h.cycle()).outcome).toBe('retry');
    expect(h.state.pendingRevert).toMatchObject({ culprit });
    h.rejectPushesTo.clear();
    // someone rewrites staging without the culprit, then the same change lands again as a new commit
    git(h.seed, 'fetch', '-q', 'origin');
    git(h.seed, 'checkout', '-q', '-B', 'staging', base);
    git(h.seed, 'push', '-q', '-f', 'origin', 'staging');
    const reland = h.commit('staging', { 'bad.txt': 'x' }, 're-land (#80)');
    const verifies = h.verifyCalls.length;
    expect((await h.cycle()).outcome).toBe('reverted');
    // the head was verified and bisected again, and the commit on the branch is the one reverted
    expect(h.verifyCalls.slice(verifies)).toContain(reland);
    const msg = git(h.origin, 'log', '-1', '--format=%B', 'refs/heads/staging');
    expect(msg).toContain(`This reverts commit ${reland}`);
    expect(msg).not.toContain(culprit);
  });

  it('does not revert a remembered culprit that already reached main', async () => {
    h = makeHarness();
    const culprit = h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#85)');
    h.rejectPushesTo.add('staging');
    expect((await h.cycle()).outcome).toBe('retry');
    h.rejectPushesTo.clear();
    // a person pushes the culprit straight to main, then a merge lands on staging
    git(h.seed, 'push', '-q', 'origin', `${culprit}:refs/heads/main`);
    const head = h.commit('staging', { 'n.txt': '1' }, 'next (#86)');
    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'main-unverified-red' });
    expect(h.originRef('staging')).toBe(head);
    expect(h.spawns).toEqual([]);
  });

  it('drops a remembered culprit that a person already reverted, and runs an ordinary cycle', async () => {
    h = makeHarness();
    const culprit = h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#81)');
    h.rejectPushesTo.add('staging');
    expect((await h.cycle()).outcome).toBe('retry');
    h.rejectPushesTo.clear();
    git(h.seed, 'fetch', '-q', 'origin');
    git(h.seed, 'checkout', '-q', '-B', 'staging', 'origin/staging');
    git(h.seed, 'revert', '--no-edit', culprit);
    git(h.seed, 'push', '-q', 'origin', 'staging');
    const head = h.originRef('staging');

    const verifies = h.verifyCalls.length;
    expect((await h.cycle()).outcome).toBe('promoted');
    expect(h.verifyCalls.slice(verifies)).toEqual([head]);
    expect(h.state.pendingRevert).toBeNull();
    expect(h.spawns).toEqual([]);
  });

  it('verifies a head that moved since the culprit was confirmed, and promotes it instead of reverting when a hand fix made it green (#4031)', async () => {
    h = makeHarness();
    h.issues.set(87, [{ number: 870, state: 'closed' }]);
    const culprit = h.commit('staging', { 'bad.txt': 'x', 'feature.txt': 'f' }, 'culprit (#87)');
    h.rejectPushesTo.add('staging');
    expect((await h.cycle()).outcome).toBe('retry');
    expect(h.state.pendingRevert).toMatchObject({ culprit, verified: true, redHead: culprit });
    h.rejectPushesTo.clear();
    // a person fixes the failure by hand; the revert would still undo feature.txt
    const fix = h.commit('staging', { 'bad.txt': '' }, 'fix the failure by hand (#88)');

    const verifies = h.verifyCalls.length;
    const r = await h.cycle();
    expect(r.outcome).toBe('promoted');
    expect(h.verifyCalls.slice(verifies)).toEqual([fix]);
    expect(h.originRef('staging')).toBe(fix); // no revert pushed
    expect(h.originRef('main')).toBe(fix);
    expect(git(h.origin, 'show', `${fix}:feature.txt`)).toBe('f');
    expect(h.state.pendingRevert).toBeNull();
    expect(h.ghLog.some((l) => l === 'reopen 870' || l.startsWith('comment 870:'))).toBe(false);
    expect(h.spawns).toEqual([]);
    expect(h.notes.map((n) => n.kind)).not.toContain('reverted');
  });

  it('verifies a moved red head once, then not again while the revert push stays rejected (#4031)', async () => {
    h = makeHarness();
    const culprit = h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#97)');
    h.rejectPushesTo.add('staging');
    expect((await h.cycle()).outcome).toBe('retry');
    const moved = h.commit('staging', { 'other.txt': '1' }, 'unrelated (#98)');
    const verifies = h.verifyCalls.length;
    expect(await h.cycle()).toMatchObject({ outcome: 'retry', detail: 'revert push rejected' });
    expect(h.verifyCalls.slice(verifies)).toEqual([moved]);
    expect(h.state.pendingRevert).toMatchObject({ culprit, redHead: moved });
    // the head is where it was last seen red: no further run (this third refusal in a row halts)
    expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'push-rejected' });
    expect(h.verifyCalls.slice(verifies)).toEqual([moved]);
    expect(h.state.pendingRevert).toMatchObject({ culprit, redHead: moved });
  });

  it('keeps nothing remembered when the promotion of a moved green head is rejected, and promotes it next cycle (#4031)', async () => {
    h = makeHarness();
    h.commit('staging', { 'bad.txt': 'x', 'feature.txt': 'f' }, 'culprit (#99)');
    h.rejectPushesTo.add('staging');
    expect((await h.cycle()).outcome).toBe('retry');
    h.rejectPushesTo.clear();
    const fix = h.commit('staging', { 'bad.txt': '' }, 'fix by hand (#100)');
    const main = h.originRef('main');
    h.rejectMainPush = true;
    expect(await h.cycle()).toMatchObject({ outcome: 'retry', detail: 'promotion push rejected' });
    expect(h.originRef('main')).toBe(main);
    expect(h.originRef('staging')).toBe(fix);
    expect(h.state.pendingRevert).toBeNull();
    // counted, after the rejected revert push of the first cycle
    expect(h.state.pushRejections).toBe(2);
    expect((await h.cycle()).outcome).toBe('promoted');
    expect(h.originRef('main')).toBe(fix);
    expect(h.spawns).toEqual([]);
  });

  it('verifies the head before a remembered revert from a state file that does not say which head was red (#4031)', async () => {
    h = makeHarness();
    const culprit = h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#89)');
    h.rejectPushesTo.add('staging');
    expect((await h.cycle()).outcome).toBe('retry');
    h.rejectPushesTo.clear();
    // written by the code before #4031: no redHead
    const { redHead: _dropped, ...legacy } = h.state.pendingRevert as NonNullable<TrainState['pendingRevert']>;
    h.state = normalizeTrainState(JSON.parse(JSON.stringify({ ...h.state, pendingRevert: legacy })));
    expect(h.state.pendingRevert).toMatchObject({ culprit, redHead: null });

    const verifies = h.verifyCalls.length;
    expect((await h.cycle()).outcome).toBe('reverted');
    expect(h.verifyCalls.slice(verifies)).toEqual([culprit]); // the head once, red; the verified revert is not run again
    expect(git(h.origin, 'log', '-1', '--format=%B', 'refs/heads/staging')).toContain(`This reverts commit ${culprit}`);
  });

  /**
   * #91 breaks the branch. While its revert is verified, #92 (fine) and #93
   * (broken too) merge, and with `fineAfter` #96 (fine) on top, so the revert
   * is re-applied on top of them and pushed unverified. Returns the SHAs.
   */
  async function reappliedOverASecondCulprit(fineAfter = false): Promise<{ first: string; fine: string; second: string; revert: string }> {
    h.issues.set(93, [{ number: 930, state: 'closed' }]);
    const first = h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#91)');
    const known = knownShas();
    let fine = '';
    let second = '';
    let top = '';
    onRevertVerify(known, () => {
      fine = h.commit('staging', { 'fine.txt': '1' }, 'fine (#92)');
      second = h.commit('staging', { 'bad2.txt': 'y' }, 'also broken (#93)');
      top = fineAfter ? h.commit('staging', { 'fine2.txt': '1' }, 'fine too (#96)') : second;
    });
    expect((await h.cycle()).outcome).toBe('reverted');
    const revert = h.originRef('staging');
    expect(git(h.origin, 'rev-parse', `${revert}^`)).toBe(top);
    return { first, fine, second, revert };
  }

  it('finds a broken change below a red re-applied revert by bisecting with the first culprit reverted, and reverts it (#4031)', async () => {
    h = makeHarness();
    const { first, fine, second, revert } = await reappliedOverASecondCulprit();
    const spawnsBefore = h.spawns.length;
    const verifies = h.verifyCalls.length;

    const r = await h.cycle();
    expect(r.outcome).toBe('reverted');
    // head twice, main, the probe of #92, the new revert. #93's probe has the
    // head's tree (red twice already), so it is neither run nor re-run.
    expect(h.verifyCalls.length - verifies).toBe(5);
    const head = h.originRef('staging');
    expect(git(h.origin, 'rev-parse', `${head}^`)).toBe(revert);
    expect(git(h.origin, 'log', '-1', '--format=%B', head)).toContain(`This reverts commit ${second}`);
    expect(gitSoft(h.origin, ['cat-file', '-e', `${head}:bad.txt`]).ok).toBe(false);
    expect(gitSoft(h.origin, ['cat-file', '-e', `${head}:bad2.txt`]).ok).toBe(false);
    expect(git(h.origin, 'show', `${head}:fine.txt`)).toBe('1');
    // the second revert was verified on the real head, so it is promoted at once
    expect(h.originRef('main')).toBe(head);
    // the second culprit's issue and fix task; the first is not blamed again
    expect(h.ghLog).toContain('reopen 930');
    expect(h.spawns.slice(spawnsBefore).map((s) => keyBase(s.idempotencyKey))).toEqual(['train-fix-issue-930-1']);
    expect(git(h.origin, 'log', '--format=%B', `${revert}..${head}`)).not.toContain(first);
    expect(h.state.pendingRevert).toBeNull();
    expect(fine).not.toBe('');
    expect((await h.cycle()).outcome).toBe('idle');
  }, 30_000);

  it('remembers a second culprit with the head it saw red, and pushes its verified revert next cycle without another run (#4031)', async () => {
    h = makeHarness();
    const { second, revert } = await reappliedOverASecondCulprit();
    h.rejectPushesTo.add('staging');
    expect(await h.cycle()).toMatchObject({ outcome: 'retry', detail: 'revert push rejected' });
    expect(h.state.pendingRevert).toMatchObject({ culprit: second, verified: true, redHead: revert });
    expect(h.originRef('staging')).toBe(revert);

    h.rejectPushesTo.clear();
    const verifies = h.verifyCalls.length;
    expect((await h.cycle()).outcome).toBe('reverted');
    expect(h.verifyCalls.length).toBe(verifies);
    const head = h.originRef('staging');
    expect(git(h.origin, 'log', '-1', '--format=%B', head)).toContain(`This reverts commit ${second}`);
    expect(h.state.pendingRevert).toBeNull();
  }, 30_000);

  it('reverts nothing when the second culprit passes its confirming re-run (#4031)', async () => {
    h = makeHarness();
    const { revert } = await reappliedOverASecondCulprit(true);
    const known = knownShas();
    // probes are commits the train builds itself; the second red run of one is green
    const realVerify = h.deps.verify;
    const redRuns = new Map<string, number>();
    h.deps.verify = async (sha) => {
      const result = await realVerify(sha);
      if (known.has(sha) || result.ok) return result;
      const n = (redRuns.get(sha) ?? 0) + 1;
      redRuns.set(sha, n);
      return n === 2 ? { ok: true, tail: '' } : result;
    };
    const spawnsBefore = h.spawns.length;
    const main = h.originRef('main');

    expect(await h.cycle()).toMatchObject({ outcome: 'retry', detail: 'second culprit passed on re-run' });
    expect(h.originRef('staging')).toBe(revert);
    expect(h.originRef('main')).toBe(main);
    expect(h.spawns.length).toBe(spawnsBefore);
    expect(h.state.pendingRevert).toBeNull();
  }, 30_000);

  it('halts multiple-failures when reverting the first culprit on a commit below its red revert conflicts (#4031)', async () => {
    h = makeHarness();
    h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#101)');
    const known = knownShas();
    onRevertVerify(known, () => {
      // #102 edits the culprit's lines and breaks something else; #103 restores them
      h.commit('staging', { 'bad.txt': 'y', 'bad2.txt': 'z' }, 'edits and breaks (#102)');
      h.commit('staging', { 'bad.txt': 'x' }, 'restores (#103)');
    });
    expect((await h.cycle()).outcome).toBe('reverted');
    const revert = h.originRef('staging');
    const main = h.originRef('main');
    const spawnsBefore = h.spawns.length;
    expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'multiple-failures' });
    expect(h.originRef('staging')).toBe(revert);
    expect(h.originRef('main')).toBe(main);
    expect(h.spawns.length).toBe(spawnsBefore);
  }, 30_000);

  it('halts multiple-failures when another train revert lies between a red revert and the change it reverts (#4031)', async () => {
    h = makeHarness();
    const trailer = 'Kookr-Integration-Train: revert';
    const first = h.commit('staging', { 'bad.txt': 'x' }, 'first (#111)');
    const second = h.commit('staging', { 'fine.txt': '1' }, 'second (#112)');
    h.commit('staging', { 'bad.txt': '' }, `Revert "first (#111)"\n\nThis reverts commit ${first}.\n\n${trailer}`);
    const head = h.commit('staging', { 'fine.txt': '' }, `Revert "second (#112)"\n\nThis reverts commit ${second}.\n\n${trailer}`);
    h.scripted.set(head, [false, false]);
    const r = await h.cycle();
    expect(r).toMatchObject({ outcome: 'halted', reason: 'multiple-failures' });
    expect(r.detail).toContain('another train revert');
    expect(h.originRef('staging')).toBe(head);
    expect(h.spawns).toEqual([]);
  });

  it('pushes nothing for a second culprit whose revert does not make the head pass: halts revert-not-sufficient (#4031)', async () => {
    h = makeHarness();
    h.commit('staging', { 'bad.txt': 'x' }, 'culprit (#94)');
    const known = knownShas();
    onRevertVerify(known, () => { h.commit('staging', { 'fine.txt': '1' }, 'fine (#95)'); });
    expect((await h.cycle()).outcome).toBe('reverted');
    const revert = h.originRef('staging');
    // red for a reason the revert of #95 does not remove either
    h.scripted.set(revert, [false, false]);
    const realVerify = h.deps.verify;
    h.deps.verify = async (sha) => {
      if (gitSoft(h.train, ['rev-parse', `${sha}^`]).stdout === revert) return { ok: false, tail: 'still red' };
      return realVerify(sha);
    };
    const main = h.originRef('main');
    const spawnsBefore = h.spawns.length;
    expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'revert-not-sufficient' });
    expect(h.originRef('main')).toBe(main);
    expect(h.originRef('staging')).toBe(revert);
    expect(h.spawns.length).toBe(spawnsBefore);
    expect(h.state.pendingRevert).toBeNull();
  }, 30_000);

  it('ignores a malformed remembered culprit in the state file', () => {
    expect(normalizeTrainState({ pendingRevert: { culprit: 'not-a-sha' } } as never).pendingRevert).toBeNull();
    expect(normalizeTrainState({}).pendingRevert).toBeNull();
    const sha = 'a'.repeat(40);
    expect(normalizeTrainState({ pendingRevert: { culprit: sha, verified: 'yes', rejections: -1 } } as never).pendingRevert)
      .toEqual({ culprit: sha, verified: false, failTail: '', rejections: 0, alerted: false, redHead: null });
    expect(normalizeTrainState({ pendingRevert: { culprit: sha, redHead: 'b'.repeat(40) } } as never).pendingRevert?.redHead)
      .toBe('b'.repeat(40));
    expect(normalizeTrainState({ pendingRevert: { culprit: sha, redHead: 'HEAD' } } as never).pendingRevert?.redHead).toBeNull();
  });
});
