import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseOpinionReply } from '../src/core/opinion-requests.js';
import { git, type Harness, makeHarness, pluginJson, finishScenario } from './integration-train.test-support.js';
import {
  type VerifyReport,
  MAX_AUTOMATIC_RELANDS,
  narrowScope,
  parseVerifyReport,
  nextPluginVersion,
  PLUGIN_JSON_PATH,
  pluginVersionOf,
  TRAIN_VERSION_BUMP_TRAILER,
  withPluginVersion,
  trainPrCommentMarker,
  verifiedOnMainComment,
} from './lib/integration-train-core.js';

let h: Harness;
afterEach(() => finishScenario(h));

describe('integration train cycle', () => {
  beforeEach(() => { h = undefined as unknown as Harness; });

  describe('pull-request comments: what happened, why, what comes next (#3913)', () => {
    it('comments once on each promoted pull request with the commit, the verified head and the time, and never again', async () => {
      h = makeHarness();
      h.issues.set(61, [{ number: 610, state: 'open' }]);
      const first = h.commit('staging', { 'a.txt': '1' }, 'first (#61)');
      const head = h.commit('staging', { 'b.txt': '2' }, 'second (#62)');
      expect((await h.cycle()).outcome).toBe('promoted');

      const [c61, ...more61] = h.prComments.get(61) ?? [];
      expect(more61).toEqual([]);
      expect(c61).toContain('**Integration train: promoted.**');
      expect(c61).toContain(`reached \`main\` as ${first}`);
      // A batch: the first PR was verified as part of the later head.
      expect(c61).toContain(`passed on \`staging\` at ${head}, which contains this commit at 2026-01-01T00:00:00.000Z`);
      expect(c61).toContain('Next: nothing. Issue(s) #610 closed.');
      expect(c61).toContain(trainPrCommentMarker('promoted', first));
      const [c62, ...more62] = h.prComments.get(62) ?? [];
      expect(more62).toEqual([]);
      expect(c62).toContain('passed on this commit at 2026-01-01T00:00:00.000Z');
      expect(c62).toContain('Next: nothing.');

      // Later cycles, idle or promoting something else, add nothing to these.
      expect((await h.cycle()).outcome).toBe('idle');
      h.commit('staging', { 'c.txt': '3' }, 'third (#63)');
      expect((await h.cycle()).outcome).toBe('promoted');
      expect(h.prComments.get(61)).toHaveLength(1);
      expect(h.prComments.get(62)).toHaveLength(1);
      expect(h.prComments.get(63)).toHaveLength(1);
    });

    it('does not comment when the promotion push is rejected, and comments once when the retry goes through', async () => {
      h = makeHarness();
      h.commit('staging', { 'a.txt': '1' }, 'one (#64)');
      h.rejectMainPush = true;
      expect((await h.cycle()).outcome).toBe('retry');
      expect(h.prComments.get(64)).toBeUndefined();
      expect((await h.cycle()).outcome).toBe('promoted');
      expect(h.prComments.get(64)).toHaveLength(1);
    });

    it('comments once on a reverted pull request with the revert, a short failing tail and the fix task; never "promoted"', async () => {
      h = makeHarness();
      h.issues.set(72, [{ number: 720, state: 'open' }]);
      h.commit('staging', { 'a.txt': '1' }, 'good (#71)');
      const bad = h.commit('staging', { 'bad.txt': 'x' }, 'broken (#72)');
      const after = h.commit('staging', { 'c.txt': '3' }, 'after (#73)');
      expect((await h.cycle()).outcome).toBe('reverted');
      const revertSha = h.originRef('staging');

      const comments = h.prComments.get(72) ?? [];
      expect(comments).toHaveLength(1);
      const [c] = comments;
      expect(c).toContain('**Integration train: reverted.**');
      expect(c).toContain(`commit ${bad} failed the full test suite on \`staging\``);
      expect(c).toContain(`reverted it with ${revertSha}`);
      expect(c).toContain('AssertionError: bad.txt exists');
      expect(c).toMatch(/Next: the train started fix task `train-fix-issue-720-1-[0-9a-f]{10}` \(automatic re-land 1 of 3\)/);
      expect(c).toContain('Issue(s) #720 stay open until then.');
      expect(c).toContain(trainPrCommentMarker('reverted', bad));
      expect(c).not.toContain('promoted');
      // The PRs around it reached main and say so; the reverted one does not.
      expect(h.prComments.get(71)?.[0]).toContain('promoted');
      expect(h.prComments.get(73)?.[0]).toContain(`as ${after}`);

      expect((await h.cycle()).outcome).toBe('idle');
      expect(h.prComments.get(72)).toHaveLength(1);
      expect(h.prComments.get(71)).toHaveLength(1);
      expect(h.prComments.get(73)).toHaveLength(1);
    });

    it('says "needs a human" on the pull request once the fix budget is spent', async () => {
      h = makeHarness();
      h.issues.set(81, [{ number: 810, state: 'open' }]);
      h.state.fixTasks['issue-810'] = MAX_AUTOMATIC_RELANDS;
      h.commit('staging', { 'bad.txt': 'x' }, 'broken (#81)');
      expect((await h.cycle()).outcome).toBe('reverted');
      const [c] = h.prComments.get(81) ?? [];
      expect(c).toContain('Next: needs a human: 3 automatic fix task(s), the limit of 3, were already started for this issue');
      expect(h.spawns).toEqual([]);
    });

    it('speaks of the change, not an issue, when a budget with no linked issue is spent', async () => {
      h = makeHarness();
      h.state.fixTasks['ref-83'] = 3;
      h.commit('staging', { 'bad.txt': 'x' }, 'broken, no linked issue (#83)');
      expect((await h.cycle()).outcome).toBe('reverted');
      const [c] = h.prComments.get(83) ?? [];
      expect(c).toContain('Next: needs a human: 3 automatic fix task(s), the limit of 3, were already started for this change');
      expect(c).not.toContain('this issue');
      const exhausted = h.notes.find((n) => n.kind === 'fix-budget-exhausted');
      expect(exhausted?.detail).toContain('3 automatic fix task(s), the limit, were already started for this change');
      expect(exhausted?.detail).not.toContain('this issue');
      expect(h.spawns).toEqual([]);
    });

    it('keeps the failing tail in the pull-request comment short', async () => {
      h = makeHarness();
      const bad = h.commit('staging', { 'bad.txt': 'x' }, 'broken (#82)');
      const long = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n');
      const verify = h.deps.verify;
      h.deps.verify = async (sha) => {
        const r = await verify(sha);
        return r.ok ? r : { ...r, tail: long };
      };
      expect((await h.cycle()).outcome).toBe('reverted');
      const [c] = h.prComments.get(82) ?? [];
      expect(c).toContain(bad);
      expect(c).toContain('line 50');
      expect(c).toContain('line 31');
      expect(c).not.toContain('line 30\n');
    });

    it('a comment that fails to post does not stop the cycle', async () => {
      h = makeHarness();
      h.deps.github.commentPullRequest = async () => { throw new Error('gh: HTTP 502'); };
      const head = h.commit('staging', { 'a.txt': '1' }, 'one (#91)');
      expect((await h.cycle()).outcome).toBe('promoted');
      expect(h.originRef('main')).toBe(head);
    });
  });

  describe('commits that reach main without the train (#3803)', () => {
    it('notices a direct merge, then verifies main once even though the integration branch equals it', async () => {
      h = makeHarness();
      // The #3802 shape: a squash-merge straight into main while staging is behind.
      const direct = h.commit('main', { 'flip.txt': '1' }, 'feat: the flip (#3802)');
      expect((await h.cycle()).outcome).toBe('reconciled');
      expect(h.originRef('staging')).toBe(direct);
      expect(h.notes).toHaveLength(1);
      expect(h.notes[0].kind).toBe('main-bypassed');
      expect(h.notes[0].detail).toContain('feat: the flip (#3802)');
      expect(h.state.alerting).toBe(false); // a notice, so no "recovered" follows

      const r = await h.cycle();
      expect(r.outcome).toBe('idle');
      expect(h.verifyCalls).toEqual([direct]);
      expect(h.state.verifiedGreen).toContain(direct);
      expect(h.mainPushes).toEqual([]);

      expect((await h.cycle()).outcome).toBe('idle');
      expect(h.verifyCalls).toEqual([direct]); // verified once, not every cycle
      expect(h.healthyCalls).toBe(0);
    });

    it('halts main-unverified-red on a red direct merge, names it, and recovers through a fix on the integration branch', async () => {
      h = makeHarness();
      const ok = h.commit('main', { 'ok.txt': '1' }, 'fine direct merge (#70)');
      const bad = h.commit('main', { 'bad.txt': 'x' }, 'broken direct merge (#71)');
      expect((await h.cycle()).outcome).toBe('reconciled');
      expect(h.notes[0].detail).toContain('broken direct merge (#71)');
      expect(h.notes[0].detail).toContain('fine direct merge (#70)');

      const r = await h.cycle();
      expect(r).toMatchObject({ outcome: 'halted', reason: 'main-unverified-red' });
      expect(r.detail).toContain('broken direct merge (#71)');
      expect(r.detail).toContain('fine direct merge (#70)');
      expect(r.detail).not.toContain('base');
      expect(h.notes.map((n) => n.kind)).toEqual(['main-bypassed', 'halted']);
      expect(h.originRef('main')).toBe(bad);
      expect(h.state.verifiedGreen).not.toContain(bad);
      expect(h.state.verifiedGreen).not.toContain(ok);

      const calls = h.verifyCalls.length;
      expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'main-unverified-red' });
      expect(h.verifyCalls.length).toBe(calls); // a standing halt stays quiet
      expect(h.notes).toHaveLength(2);

      const fix = h.commit('staging', { 'bad.txt': '' }, 'fix: repair main (#72)');
      expect((await h.cycle()).outcome).toBe('promoted');
      expect(h.originRef('main')).toBe(fix);
      expect(h.healthyCalls).toBe(1);
    });

    it('halts main-unverified-red, not base-red, when a red head sits on a red main that skipped the train', async () => {
      h = makeHarness();
      h.commit('staging', { 's.txt': 's' }, 'staging work (#80)');
      h.commit('main', { 'bad.txt': 'x' }, 'broken direct merge (#81)');
      expect((await h.cycle()).outcome).toBe('reconciled');
      const r = await h.cycle();
      expect(r).toMatchObject({ outcome: 'halted', reason: 'main-unverified-red' });
      expect(r.detail).toContain('broken direct merge (#81)');
      expect(h.mainPushes).toEqual([]);
      expect(h.spawns).toEqual([]);
    });

    it('verifies main on the first cycle of a train with no history', async () => {
      h = makeHarness({ seedVerified: false });
      const main = h.originRef('main');
      expect((await h.cycle()).outcome).toBe('idle');
      expect(h.verifyCalls).toEqual([main]);
      expect(h.state.verifiedGreen).toEqual([main]);
      expect(h.notes).toEqual([]);
    });

    it('halts verify-infra, not main-unverified-red, when the suite cannot run on an unverified main', async () => {
      h = makeHarness({ seedVerified: false });
      h.infra.add(h.originRef('main'));
      expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'verify-infra' });
    });
  });

  describe('plugin version bump (#3793)', () => {
    const versionAt = (ref: string): string | null =>
      pluginVersionOf(git(h.origin, 'show', `${ref}:${PLUGIN_JSON_PATH}`));

    for (const order of [['a', 'b'], ['b', 'a']]) {
      it(`bumps once for two plugin PRs merged in order ${order.join(', ')}, then promotes the bump`, async () => {
        h = makeHarness({ pluginVersion: '0.1.9' });
        // Neither PR touches plugin.json, so they cannot conflict on it.
        for (const name of order) h.commit('staging', { [`plugin/skills/${name}.md`]: name }, `skill ${name} (#${name === 'a' ? 1 : 2})`);
        const prHead = h.originRef('staging');

        const bumped = await h.cycle();
        expect(bumped).toMatchObject({ outcome: 'version-bumped', detail: 'plugin version 0.1.10' });
        expect(h.verifyCalls).toEqual([]); // verify happens on the next cycle
        expect(h.mainPushes).toEqual([]);
        const bumpSha = h.originRef('staging');
        expect(git(h.origin, 'rev-parse', `${bumpSha}^`)).toBe(prHead);
        expect(git(h.origin, 'diff', '--name-only', prHead, bumpSha)).toBe(PLUGIN_JSON_PATH);
        expect(git(h.origin, 'show', `${bumpSha}:${PLUGIN_JSON_PATH}`)).toBe(pluginJson('0.1.10').trim());
        expect(git(h.origin, 'log', '-1', '--format=%B', bumpSha)).toContain(TRAIN_VERSION_BUMP_TRAILER);

        expect((await h.cycle()).outcome).toBe('promoted');
        expect(h.originRef('main')).toBe(bumpSha);
        expect(versionAt('main')).toBe('0.1.10');
        expect(git(h.origin, 'show', 'main:plugin/skills/a.md')).toBe('a');
        expect(git(h.origin, 'show', 'main:plugin/skills/b.md')).toBe('b');
        expect((await h.cycle()).outcome).toBe('idle');

        // The next batch with plugin content gets the next version.
        h.commit('staging', { 'plugin/skills/c.md': 'c' }, 'skill c (#3)');
        expect((await h.cycle()).outcome).toBe('version-bumped');
        expect((await h.cycle()).outcome).toBe('promoted');
        expect(versionAt('main')).toBe('0.1.11');
      });
    }

    it('never changes the version for a batch that does not touch plugin/', async () => {
      h = makeHarness({ pluginVersion: '0.1.0' });
      const sha = h.commit('staging', { 'src.txt': 'x' }, 'not plugin (#1)');
      expect((await h.cycle()).outcome).toBe('promoted');
      expect(h.originRef('main')).toBe(sha);
      expect(versionAt('main')).toBe('0.1.0');
    });

    it('does not bump again when the batch already ships a higher version', async () => {
      h = makeHarness({ pluginVersion: '0.1.0' });
      const sha = h.commit('staging', {
        'plugin/skills/a.md': 'a', [PLUGIN_JSON_PATH]: pluginJson('0.2.0'),
      }, 'skill with a manual bump (#1)');
      expect((await h.cycle()).outcome).toBe('promoted');
      expect(h.originRef('main')).toBe(sha);
      expect(versionAt('main')).toBe('0.2.0');
    });

    it('does not bump a batch that only edits plugin.json', async () => {
      h = makeHarness({ pluginVersion: '0.1.0' });
      const sha = h.commit('staging', { [PLUGIN_JSON_PATH]: pluginJson('0.1.0').replace('demo', 'other') }, 'describe (#1)');
      expect((await h.cycle()).outcome).toBe('promoted');
      expect(h.originRef('main')).toBe(sha);
    });

    it('retries when the bump push is rejected, and halts after repeated rejections', async () => {
      h = makeHarness({ pluginVersion: '0.1.0' });
      const sha = h.commit('staging', { 'plugin/skills/a.md': 'a' }, 'skill (#1)');
      h.rejectPushesTo.add('staging');
      expect(await h.cycle()).toMatchObject({ outcome: 'retry', detail: 'plugin version bump push rejected' });
      expect(h.originRef('staging')).toBe(sha);
      expect((await h.cycle()).outcome).toBe('retry');
      expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'push-rejected' });
      h.rejectPushesTo.clear();
    });

    it('computes the next version and rewrites only the version value', () => {
      expect(nextPluginVersion('0.16.114', '0.16.114')).toBe('0.16.115');
      expect(nextPluginVersion('0.16.114', '0.16.99')).toBe('0.16.115');
      expect(nextPluginVersion('0.16.99', '0.16.114')).toBeNull();
      expect(nextPluginVersion('0.16.114', '0.17.0')).toBeNull();
      expect(nextPluginVersion('1.0.0', '0.99.99')).toBe('1.0.1');
      expect(nextPluginVersion('0.16.114-rc.1', '0.16.114-rc.1')).toBeNull();
      const text = '{\n  "name": "kookr-toolkit",\n  "version":  "0.1.0",\n  "x": {"version": "9"}\n}\n';
      expect(withPluginVersion(text, '0.1.1')).toBe(text.replace('"version":  "0.1.0"', '"version":  "0.1.1"'));
      expect(pluginVersionOf('{"name": "x"}')).toBeNull();
    });
  });
});

describe('bisect with the failing part only (#3995)', () => {
  // The two red runs of head 531c5664b9 on 16 Nov, as the train kept them
  // (verify-531c5664b9.run1.report.json and verify-531c5664b9.report.json).
  const REAL_HEAD = '531c5664b9680df629281d160d21f616509fa3e2';
  const REAL_REPORT_TEXT = `{
  "version": 1,
  "head": "${REAL_HEAD}",
  "status": "failed",
  "exitCode": 1,
  "failures": [
    {
      "lane": "unit_lane",
      "step": "Running tests",
      "command": "unit_tests",
      "testFiles": [
        "src/core/documented-env-var-verifier.test.ts"
      ]
    },
    {
      "lane": "static_checks",
      "step": "Validating documented environment variables",
      "command": "pnpm validate:docs-env-vars"
    }
  ]
}
`;
  const real = (): VerifyReport => parseVerifyReport(REAL_REPORT_TEXT) as VerifyReport;
  const failed = (head: string, failures: VerifyReport['failures']): VerifyReport => ({ head, status: 'failed', failures });
  const unit = (...testFiles: string[]) => ({ lane: 'unit_lane', step: 'Running tests', command: 'unit_tests', testFiles });
  const step = (command: string) => ({ lane: 'static_checks', step: command, command });

  describe('parseVerifyReport', () => {
    it('reads the report scripts/verify.sh wrote on 16 Nov', () => {
      expect(real()).toEqual({
        head: REAL_HEAD,
        status: 'failed',
        failures: [
          { lane: 'unit_lane', step: 'Running tests', command: 'unit_tests', testFiles: ['src/core/documented-env-var-verifier.test.ts'] },
          { lane: 'static_checks', step: 'Validating documented environment variables', command: 'pnpm validate:docs-env-vars' },
        ],
      });
    });

    it.each([
      ['not JSON', '{'],
      ['another version', JSON.stringify({ version: 2, head: 'a', status: 'failed', failures: [] })],
      ['an unknown status', JSON.stringify({ version: 1, head: 'a', status: 'red', failures: [] })],
      ['no failures list', JSON.stringify({ version: 1, head: 'a', status: 'failed' })],
      ['a failure without its command', JSON.stringify({ version: 1, head: 'a', status: 'failed', failures: [{ lane: 'x', step: 'y' }] })],
      ['test files that are not a list of paths', JSON.stringify({
        version: 1, head: 'a', status: 'failed', failures: [{ lane: 'unit_lane', step: 's', command: 'unit_tests', testFiles: [''] }],
      })],
    ])('rejects %s', (_what, text) => {
      expect(parseVerifyReport(text)).toBeNull();
    });
  });

  describe('narrowScope', () => {
    it('keeps the steps and unit test files of the real 16 Nov red runs', () => {
      expect(narrowScope([real(), real()], REAL_HEAD)).toEqual({
        steps: ['pnpm validate:docs-env-vars', 'unit_tests'],
        testFiles: ['src/core/documented-env-var-verifier.test.ts'],
      });
    });

    it('keeps only what failed in every red run', () => {
      const scope = narrowScope([
        failed('h', [step('pnpm check:a'), step('pnpm check:b'), unit('src/a.test.ts', 'src/b.test.ts')]),
        failed('h', [step('pnpm check:a'), unit('src/b.test.ts', 'src/c.test.ts')]),
      ], 'h');
      expect(scope).toEqual({ steps: ['pnpm check:a', 'unit_tests'], testFiles: ['src/b.test.ts'] });
    });

    it('names no test files when the unit lane is not among the steps', () => {
      expect(narrowScope([failed('h', [step('pnpm check:a')])], 'h')).toEqual({ steps: ['pnpm check:a'], testFiles: [] });
    });

    it.each<[string, Array<VerifyReport | undefined>]>([
      ['no red run', []],
      ['a red run without a report', [real(), undefined]],
      ['a run stopped by a signal (its unfinished steps did not fail)', [real(), { head: REAL_HEAD, status: 'interrupted', failures: [] }]],
      ['a report of another commit', [real(), { ...real(), head: 'f'.repeat(40) }]],
      ['a red run that names no failing step', [real(), failed(REAL_HEAD, [])]],
      ['a passed report', [real(), { head: REAL_HEAD, status: 'passed', failures: [] }]],
      ['a unit-lane failure without its test files', [real(), failed(REAL_HEAD, [{ lane: 'unit_lane', step: 'Running tests', command: 'unit_tests' }])]],
      ['two runs that share no failing step', [failed(REAL_HEAD, [step('pnpm check:a')]), failed(REAL_HEAD, [step('pnpm check:b')])]],
      ['two runs whose unit lanes share no failing file', [failed(REAL_HEAD, [unit('src/a.test.ts')]), failed(REAL_HEAD, [unit('src/b.test.ts')])]],
      ['a step command with a line break', [failed(REAL_HEAD, [step('pnpm a\npnpm b')])]],
    ])('is null (full-suite bisect) for %s', (_what, reports) => {
      expect(narrowScope(reports, REAL_HEAD)).toBeNull();
    });
  });

  describe('cycle', () => {
    beforeEach(() => { h = undefined as unknown as Harness; });
    const kinds = () => h.runs.map((r) => `${r.scope ? 'narrow' : 'full'} ${r.sha.slice(0, 7)}`);
    const fullRunsAfterHead = () => h.runs.slice(2).filter((r) => r.scope === null).length;

    /** main <- 1 <- 2 <- 3 (culprit, adds bad.txt) <- 4 <- 5 (head), with verify reports. */
    function brokenStaging(): { c2: string; c3: string; head: string } {
      h = makeHarness();
      h.reportFor = (sha, failures) => ({ head: sha, status: 'failed', failures });
      h.issues.set(13, [{ number: 130, state: 'closed' }]);
      h.issues.set(12, [{ number: 120, state: 'open' }]);
      h.commit('staging', { '1.txt': '1' }, 'one (#11)');
      const c2 = h.commit('staging', { '2.txt': '2' }, 'two (#12)');
      const c3 = h.commit('staging', { 'bad.txt': 'x' }, 'three (#13)');
      h.commit('staging', { '4.txt': '4' }, 'four (#14)');
      const head = h.commit('staging', { '5.txt': '5' }, 'five (#15)');
      return { c2, c3, head };
    }

    it('bisects a head that fails in one step with that step only; one full run, for the revert', async () => {
      const { c2, c3, head } = brokenStaging();
      const mainBefore = h.originRef('main');
      const r = await h.cycle();
      expect(r.outcome).toBe('reverted');

      const revert = h.originRef('staging');
      expect(git(h.origin, 'log', '-1', '--format=%B', revert)).toContain(`This reverts commit ${c3}`);
      const short = (s: string) => s.slice(0, 7);
      // 2 full red runs of the head, then: the step alone on the head and on
      // main, two bisect steps, the culprit's confirmation, and the revert in full.
      expect(kinds()).toEqual([
        `full ${short(head)}`, `full ${short(head)}`,
        `narrow ${short(head)}`, `narrow ${short(mainBefore)}`,
        `narrow ${short(c2)}`, `narrow ${short(h.runs[5].sha)}`, `narrow ${short(c3)}`,
        `full ${short(revert)}`,
      ]);
      expect(h.runs[5].sha).toBe(c3);
      expect(fullRunsAfterHead()).toBe(1);
      for (const run of h.runs.filter((x) => x.scope !== null)) {
        expect(run.scope).toEqual({ steps: ['pnpm check:a'], testFiles: [] });
      }

      // The last good commit passed only the narrow run: it is not promoted on
      // its own. Main moves with the revert, verified with the full suite.
      expect(h.mainPushes).toEqual([revert]);
      expect(h.state.verifiedGreen).not.toContain(c2);
      expect(h.originRef('main')).toBe(revert);
      // the commits before the culprit reached main with the revert: their issues close
      expect(h.ghLog.some((l) => l.startsWith('close 120: '))).toBe(true);
      expect(h.ghLog).toContain('reopen 130');
      expect(h.ghLog.find((l) => l.startsWith('comment 130:'))).toContain('(narrow)');
      expect(h.spawns).toHaveLength(1);
    });

    it('bisects a unit-lane failure with its test files only', async () => {
      h = makeHarness();
      h.reportFor = (sha, failures) => ({ head: sha, status: 'failed', failures });
      h.commit('staging', { '1.txt': '1' }, 'one (#11)');
      const culprit = h.commit('staging', { 'bad2.txt': 'x' }, 'two (#12)');
      h.commit('staging', { '3.txt': '3' }, 'three (#13)');
      expect((await h.cycle()).outcome).toBe('reverted');
      expect(git(h.origin, 'log', '-1', '--format=%B', h.originRef('staging'))).toContain(`This reverts commit ${culprit}`);
      expect(h.runs.find((x) => x.scope !== null)?.scope).toEqual({ steps: ['unit_tests'], testFiles: ['src/b.test.ts'] });
      expect(fullRunsAfterHead()).toBe(1);
    });

    it.each<[string, (sha: string, failures: VerifyReport['failures']) => VerifyReport | undefined]>([
      ['the red runs wrote no report', () => undefined],
      ['a signal stopped the run', (sha) => ({ head: sha, status: 'interrupted', failures: [] })],
      ['the report names no failing step', (sha) => ({ head: sha, status: 'failed', failures: [] })],
      ['the report describes another commit', (_sha, failures) => ({ head: 'f'.repeat(40), status: 'failed', failures })],
      ['the unit lane failed without naming its files', (sha) => ({
        head: sha, status: 'failed', failures: [{ lane: 'unit_lane', step: 'Running tests', command: 'unit_tests' }],
      })],
    ])('bisects with the full suite when %s', async (_what, reportFor) => {
      const { c2, c3 } = brokenStaging();
      h.reportFor = reportFor;
      expect((await h.cycle()).outcome).toBe('reverted');
      expect(h.runs.every((x) => x.scope === null)).toBe(true);
      expect(git(h.origin, 'log', '-1', '--format=%B', h.originRef('staging'))).toContain(`This reverts commit ${c3}`);
      // the full bisect verified the last good commit: it is promoted first, as before
      expect(h.mainPushes[0]).toBe(c2);
    });

    it('bisects with the full suite when the failing step passes alone on the head', async () => {
      const { c2, c3, head } = brokenStaging();
      h.scriptedNarrow.set(head, [true]);
      expect((await h.cycle()).outcome).toBe('reverted');
      expect(h.runs.filter((x) => x.scope !== null).map((x) => x.sha)).toEqual([head]);
      expect(git(h.origin, 'log', '-1', '--format=%B', h.originRef('staging'))).toContain(`This reverts commit ${c3}`);
      expect(h.mainPushes[0]).toBe(c2);
    });

    it('checks main with the full suite when it fails the narrow run, and bisects in full when main passes', async () => {
      const { c3 } = brokenStaging();
      const main = h.originRef('main');
      h.scriptedNarrow.set(main, [false]);
      expect((await h.cycle()).outcome).toBe('reverted');
      expect(kinds().slice(2, 5)).toEqual([
        `narrow ${h.runs[0].sha.slice(0, 7)}`, `narrow ${main.slice(0, 7)}`, `full ${main.slice(0, 7)}`,
      ]);
      expect(h.runs.slice(5).every((x) => x.scope === null)).toBe(true);
      expect(git(h.origin, 'log', '-1', '--format=%B', h.originRef('staging'))).toContain(`This reverts commit ${c3}`);
    });

    it('halts base-red only when main also fails the full suite', async () => {
      brokenStaging();
      const main = h.originRef('main');
      h.scriptedNarrow.set(main, [false]);
      h.scripted.set(main, [false]);
      const stagingBefore = h.originRef('staging');
      expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'base-red' });
      expect(h.runs.filter((x) => x.sha === main).map((x) => x.scope === null)).toEqual([false, true]);
      expect(h.originRef('staging')).toBe(stagingBefore);
      expect(h.mainPushes).toEqual([]);
    });

    it('checks a main the train never verified with the full suite, then bisects narrowly', async () => {
      h = makeHarness({ seedVerified: false });
      h.reportFor = (sha, failures) => ({ head: sha, status: 'failed', failures });
      const main = h.originRef('main');
      h.commit('staging', { '1.txt': '1' }, 'one (#11)');
      const culprit = h.commit('staging', { 'bad.txt': 'x' }, 'two (#12)');
      h.commit('staging', { '3.txt': '3' }, 'three (#13)');
      expect((await h.cycle()).outcome).toBe('reverted');
      expect(h.runs.filter((x) => x.sha === main).map((x) => x.scope)).toEqual([null]);
      expect(h.runs.some((x) => x.sha !== h.runs[0].sha && x.scope !== null)).toBe(true);
      expect(git(h.origin, 'log', '-1', '--format=%B', h.originRef('staging'))).toContain(`This reverts commit ${culprit}`);
    });

    it('reverts nothing and promotes nothing when the culprit passes its narrow re-run', async () => {
      const { c3 } = brokenStaging();
      h.scriptedNarrow.set(c3, [false, true]);
      const stagingBefore = h.originRef('staging');
      expect(await h.cycle()).toMatchObject({ outcome: 'retry', detail: 'culprit passed on re-run' });
      expect(h.originRef('staging')).toBe(stagingBefore);
      expect(h.mainPushes).toEqual([]);
      expect(h.state.pendingRevert).toBeNull();
    });

    it('halts without pushing when a narrow bisect blames a commit whose revert fails the full suite', async () => {
      const { c3 } = brokenStaging();
      // The head is also broken by bad2.txt, which the red runs did not name.
      h.commit('staging', { 'bad2.txt': 'x' }, 'six (#16)');
      h.reportFor = (sha, failures) => ({ head: sha, status: 'failed', failures: failures.filter((f) => f.command !== 'unit_tests') });
      const stagingBefore = h.originRef('staging');
      expect(await h.cycle()).toMatchObject({ outcome: 'halted', reason: 'revert-not-sufficient' });
      expect(h.state.halted?.reason).toBe('revert-not-sufficient');
      expect(h.originRef('staging')).toBe(stagingBefore);
      expect(h.mainPushes).toEqual([]);
      expect(h.notes.some((n) => n.detail.includes(c3.slice(0, 10)))).toBe(true);
    });
  });
});

describe('the train\'s issue comments are automation, not operator replies (#4033)', () => {
  const asComment = (body: string) => ({ id: 1, body, createdAt: '2026-11-16T00:00:00Z', url: 'https://x/1', authorAssociation: 'OWNER' });

  it('marks the close comment, so the opinion sweep does not read it as a reply', () => {
    const body = verifiedOnMainComment('0123456789');
    expect(body.split('\n')[0]).toBe('<!-- kookr:automation -->');
    expect(body).toContain('Verified on main in 0123456789.');
    expect(parseOpinionReply(asComment(body))).toBeUndefined();
    // without the marker, the same words are a reply: the marker is what keeps it out
    expect(parseOpinionReply(asComment('Verified on main in 0123456789.'))).toBeDefined();
  });

  it('marks every comment a cycle posts on an issue: the close and the revert', async () => {
    h = makeHarness();
    h.issues.set(12, [{ number: 120, state: 'open' }]);
    h.issues.set(13, [{ number: 130, state: 'closed' }]);
    h.commit('staging', { '2.txt': '2' }, 'two (#12)');
    h.commit('staging', { 'bad.txt': 'x' }, 'three (#13)');
    expect((await h.cycle()).outcome).toBe('reverted');
    const bodies = h.ghLog
      .filter((l) => /^(close|comment) \d+: /.test(l))
      .map((l) => l.replace(/^(close|comment) \d+: /, ''));
    expect(bodies.length).toBe(2);
    for (const body of bodies) {
      expect(body.startsWith('<!-- kookr:automation -->\n')).toBe(true);
      expect(parseOpinionReply(asComment(body))).toBeUndefined();
    }
    // the train's pull-request comments carry their own marker
    for (const body of [...h.prComments.values()].flat()) expect(parseOpinionReply(asComment(body))).toBeUndefined();
  });
});
