// Tests for the weekly wisdom distillation (issue #4316, slice M3). Every store
// is synthetic, in a temp directory, and pinned by a temp pin file through the
// in-process seam of bin/wisdom-lib.js (the committed pin is the operator's and
// matches no synthetic store). Sources are fixtures and the blind checker is a
// fake that records what it was sent. ~/.kookr/wisdom is never touched.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWisdomCli } from 'agent-wisdom';
import { runKookrWisdom } from '../../../bin/wisdom-lib.js';
import type { BlindChecker, BlindPayload, CheckOutcome, CheckerResolver, ModelFamily } from './gate.js';
import { acquireLock, collect, isoWeek, LOCK_STALE_MS, run, type DistillDeps, type DistillReport, type WisdomRunner } from './run.js';
import type { KbDoc, NotebookShelf, SourceReaders } from './sources.js';
import { runWisdomDistillCli } from '../../cli/kookr-wisdom-distill.js';

const NOW = new Date('2026-11-29T15:00:00Z'); // a Sunday, ISO week 2026-W48
const WEEK = '2026-W48';

let root: string;
let store: string;
let reports: string;
let pinPath: string;

function fm(obj: Record<string, unknown>): string {
  return `---\n${JSON.stringify(obj)}\n---\n`;
}

const BASE_SOURCES = [
  { kind: 'lesson', ref: 'x1', task: 'tx1' },
  { kind: 'notebook', ref: 'x2', task: 'tx2' },
  { kind: 'lesson', ref: 'x3', task: 'tx3' },
];

function seedStore(dir: string): void {
  mkdirSync(join(dir, 'core'), { recursive: true });
  mkdirSync(join(dir, 'techniques'), { recursive: true });
  writeFileSync(join(dir, 'core', 'w-core-honest.md'), fm({
    id: 'w-core-honest', kind: 'core', claim: 'Report only the checks you actually ran', applies_when: 'reporting results',
    fails_when: 'never in practice for reports', triggers: ['any'], tags: ['reporting'], sources: [], status: 'active',
    created: '2026-01-01', updated: '2026-01-01',
  }));
  writeFileSync(join(dir, 'techniques', 'w-existing.md'), fm({
    id: 'w-existing', kind: 'technique', claim: 'Run the narrow test before the full suite',
    applies_when: 'a change touches one module', fails_when: 'the change alters shared fixtures',
    opposite: { text: 'Run the whole suite first', cue: 'shared fixtures changed' }, triggers: ['commit'], tags: ['testing'],
    sources: BASE_SOURCES, status: 'active', created: '2026-01-01', updated: '2026-01-02',
  }));
}

/** The in-process `wisdom` with the temp pin: the same logic as bin/wisdom. */
function wisdomRunner(storeDir: string, pin = pinPath): WisdomRunner {
  return {
    storeDir,
    run(argv, opts) {
      const out: string[] = [];
      const err: string[] = [];
      const code = runKookrWisdom(argv, {
        env: { HOME: join(root, 'home'), KOOKR_WISDOM_DIR: opts?.storeDir ?? storeDir },
        pinPath: pin,
        run: runWisdomCli,
        io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) },
      });
      return { code, out: out.join('\n'), err: err.join('\n') };
    },
  };
}

function fingerprint(dir: string): string {
  const out: string[] = [];
  runWisdomCli(['fingerprint'], { env: { WISDOM_DIR: dir, HOME: join(root, 'home') }, io: { out: (s: string) => out.push(s), err: () => {} } });
  return out.join('').trim();
}

// ---------------------------------------------------------------------------
// Fixture sources
// ---------------------------------------------------------------------------

interface Fixture {
  lessons: KbDoc[];
  shelves: NotebookShelf[];
  tasks: Map<string, string>;
  wisdom: KbDoc[];
}

function fixture(): Fixture {
  return {
    lessons: [
      { path: 'README.md', text: '# readme', mtime: '2026-01-01T00:00:00Z' },
      { path: 'lesson-a.md', text: '## Mistake\nTrusted a cached build.\n## Better next time\nRebuild before measuring.', mtime: '2026-11-20T00:00:00Z' },
      { path: 'lesson-b.md', text: '## Mistake\nMeasured once.\n## Better next time\nRepeat the measurement three times.', mtime: '2026-11-21T00:00:00Z' },
      { path: 'lesson-secret.md', text: 'Used token ghp_abcdefghijklmnopqrstuvwxyz0123 in a curl call', mtime: '2026-11-22T00:00:00Z' }, // pragma: allowlist secret (fake token, a fixture for the filter)
      { path: 'lesson-home.md', text: 'The cache lives under /home/someone/.cache/tool and goes stale.', mtime: '2026-11-23T00:00:00Z' },
    ],
    shelves: [
      { shelf: 'code-review', entries: [
        { id: 'aa0001', score: 5, text: 'Read the whole diff before judging one hunk.' },
        { id: 'aa0002', score: 9, text: 'Check the error path, not only the happy path.' },
      ] },
      { shelf: 'patch-author', entries: [{ id: 'bb0001', score: 3, text: 'Reproduce the bug before writing the fix.' }] },
      { shelf: 'code-review@some-repo', entries: [{ id: 'cc0001', score: 50, text: 'In this repo run make check.' }] },
      { shelf: 'fleet-global', entries: [{ id: 'dd0001', score: 50, text: 'The host has no bubblewrap.' }] },
    ],
    tasks: new Map([
      ['code-review#aa0001', 'task-1'],
      ['code-review#aa0002', 'task-2'],
      ['patch-author#bb0001', 'task-2'],
    ]),
    wisdom: [
      { path: 'acceptance-gates-1.md', text: '---\ntier: wisdom\nstatus: active\n---\n# Acceptance Gates recurs across 2 KBs', mtime: '2026-11-01T00:00:00Z' },
      { path: 'old-2.md', text: '---\nstatus: superseded\n---\n# Old', mtime: '2026-11-02T00:00:00Z' },
    ],
  };
}

function readers(f: Fixture): SourceReaders {
  return {
    lessons: () => f.lessons,
    notebooks: () => f.shelves,
    notebookTasks: () => f.tasks,
    wisdomKb: () => f.wisdom,
  };
}

// ---------------------------------------------------------------------------
// Fake checker
// ---------------------------------------------------------------------------

interface FakeChecker {
  resolver: CheckerResolver;
  calls: Array<{ payload: BlindPayload; serialized: string }>;
}

function fakeChecker(opts: { family?: ModelFamily; verdicts?: CheckOutcome[]; unavailable?: string } = {}): FakeChecker {
  const calls: FakeChecker['calls'] = [];
  const verdicts = [...(opts.verdicts ?? [])];
  const checker: BlindChecker = {
    model: 'deepseek/deepseek-v4.1-flash-1017',
    family: opts.family ?? 'deepseek',
    async check(payload) {
      calls.push({ payload, serialized: JSON.stringify(payload) });
      return verdicts.shift() ?? { verdict: 'keep', reason: 'a real, general claim' };
    },
  };
  return { calls, resolver: () => (opts.unavailable ? { unavailable: opts.unavailable } : checker) };
}

function deps(f: Fixture, checker: FakeChecker, over: Partial<DistillDeps> = {}): DistillDeps {
  return { reportsDir: reports, wisdom: wisdomRunner(store), sources: readers(f), checker: checker.resolver, now: () => NOW, ...over };
}

// ---------------------------------------------------------------------------
// Drafts
// ---------------------------------------------------------------------------

const WORDS = ['amber', 'basalt', 'cobalt', 'dune', 'ember', 'fjord', 'granite', 'harbor', 'indigo', 'juniper', 'kelp', 'lagoon', 'meadow', 'nickel', 'onyx', 'prairie', 'quartz', 'reef', 'sierra', 'tundra', 'umber', 'violet', 'willow', 'xenon'];

/** A technique whose claim shares no content word with any other index. */
function technique(i: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  const w = WORDS[i % WORDS.length]!;
  return {
    outcome: 'judgment',
    kind: 'technique',
    claim: `Measure the ${w} ${w}x${i} first`,
    applies_when: `the ${w} signal is cheap to measure`,
    fails_when: `measuring ${w} costs more than a wrong guess`,
    opposite: { text: `Guess ${w} quickly and correct later`, cue: `${w} measurement cost` },
    triggers: ['plan'],
    tags: ['planning'],
    sources: ['N001', 'N002', 'L001'],
    ...over,
  };
}

function writeDrafts(candidates: unknown[], drafter = 'claude-opus-5-5', dryRun = false): void {
  const dir = join(reports, '.work', dryRun ? `${WEEK}.dry-run` : WEEK);
  writeFileSync(join(dir, 'drafts.json'), JSON.stringify({ drafter_model: drafter, candidates }));
}

function readReport(dryRun = false): DistillReport {
  return JSON.parse(readFileSync(join(reports, dryRun ? `distill-${WEEK}.dry-run.json` : `distill-${WEEK}.json`), 'utf8')) as DistillReport;
}

function storeIds(): string[] {
  const out: string[] = [];
  for (const layer of ['core', 'values', 'techniques']) {
    const dir = join(store, layer);
    if (existsSync(dir)) out.push(...readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => `${layer}/${f}`));
  }
  return out.sort();
}

/** collect, write the drafts, run. */
async function cycle(f: Fixture, checker: FakeChecker, candidates: unknown[], opts: { dryRun?: boolean; drafter?: string; over?: Partial<DistillDeps> } = {}) {
  const d = deps(f, checker, opts.over);
  const c = collect(d, { dryRun: !!opts.dryRun });
  expect(c.code, c.lines.join('\n')).toBe(0);
  writeDrafts(candidates, opts.drafter, !!opts.dryRun);
  return run(d, { dryRun: !!opts.dryRun });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kookr-wisdom-distill-test-'));
  store = join(root, 'store');
  reports = join(root, 'reports');
  seedStore(store);
  pinPath = join(root, 'core.fingerprint');
  writeFileSync(pinPath, `${fingerprint(store)}\n`);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// The pool ids the fixture produces, for reference:
//   L001 lesson-home (newest), L002 lesson-b, L003 lesson-a      (no task)
//   N001 code-review#aa0002 (task-2), N002 code-review#aa0001 (task-1), N003 patch-author#bb0001 (task-2)
//   (per shelf, entries with a recorded task come first, then by score)
//   W001 _wisdom acceptance-gates-1

describe('isoWeek', () => {
  it('computes the ISO week in UTC, including year boundaries', () => {
    expect(isoWeek(NOW)).toBe('2026-W48');
    expect(isoWeek(new Date('2027-01-01T12:00:00Z'))).toBe('2026-W53');
    expect(isoWeek(new Date('2026-01-01T00:00:00Z'))).toBe('2026-W01');
    // The week follows UTC, not the scheduler's local zone.
    expect(isoWeek(new Date('2026-11-29T23:30:00Z'))).toBe('2026-W48');
    expect(isoWeek(new Date('2026-11-30T00:00:00Z'))).toBe('2026-W49');
  });
});

describe('collect', () => {
  it('builds a bounded pool: domain shelves only, real task labels, secrets dropped, home paths redacted', () => {
    const f = fixture();
    const r = collect(deps(f, fakeChecker()), { dryRun: false });
    expect(r.code).toBe(0);
    const pool = JSON.parse(readFileSync(join(reports, '.work', WEEK, 'pool.json'), 'utf8'));
    const refs = pool.items.map((i: { ref: string }) => i.ref);
    expect(refs).toContain('nb:code-review#aa0001');
    expect(refs).not.toContain('nb:code-review@some-repo#cc0001');
    expect(refs).not.toContain('nb:fleet-global#dd0001');
    expect(refs).not.toContain('kb:agent-task-lessons/README.md');
    expect(refs).not.toContain('kb:agent-task-lessons/lesson-secret.md');
    expect(refs).not.toContain('kb:_wisdom/old-2.md');
    expect(pool.excluded.secret).toBe(1);
    const byRef = new Map(pool.items.map((i: { ref: string }) => [i.ref, i]));
    expect(byRef.get('nb:code-review#aa0001')).toMatchObject({ kind: 'notebook', task: 'task-1' });
    // A lesson records no task, so it gets none.
    expect(byRef.get('kb:agent-task-lessons/lesson-a.md')).not.toHaveProperty('task');
    expect(byRef.get('kb:_wisdom/acceptance-gates-1.md')).toMatchObject({ kind: 'wisdom-kb' });
    expect(JSON.stringify(pool)).not.toContain('/home/someone');
    expect(pool.existing.map((e: { id: string }) => e.id)).toEqual(expect.arrayContaining(['w-existing', 'w-core-honest']));
  });

  it('keeps a lesson that names an issue or file: only the drafted text must be general', () => {
    const f = fixture();
    f.lessons = [{ path: 'lesson-specific.md', text: 'In #4316 the fix to src/core/run.ts needed a rebuild first.', mtime: '2026-11-24T00:00:00Z' }];
    collect(deps(f, fakeChecker()), { dryRun: false });
    const pool = JSON.parse(readFileSync(join(reports, '.work', WEEK, 'pool.json'), 'utf8'));
    expect(pool.items.map((i: { ref: string }) => i.ref)).toContain('kb:agent-task-lessons/lesson-specific.md');
  });

  it('reads at most 120 lessons, newest first', () => {
    const f = fixture();
    f.lessons = Array.from({ length: 130 }, (_, i) => ({ path: `l-${i}.md`, text: `lesson number ${i} about caches`, mtime: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() }));
    collect(deps(f, fakeChecker()), { dryRun: false });
    const pool = JSON.parse(readFileSync(join(reports, '.work', WEEK, 'pool.json'), 'utf8'));
    const lessons = pool.items.filter((i: { kind: string }) => i.kind === 'lesson');
    expect(lessons).toHaveLength(120);
    expect(lessons[0].ref).toBe('kb:agent-task-lessons/l-129.md');
    expect(pool.scanned['agent-task-lessons']).toBe(120);
  });

  it('records a broken source as an error and keeps the others', () => {
    const f = fixture();
    const r = readers(f);
    r.lessons = () => {
      throw new Error('kb ls exited 1');
    };
    const c = collect(deps(f, fakeChecker(), { sources: r }), { dryRun: false });
    expect(c.code).toBe(0);
    const pool = JSON.parse(readFileSync(join(reports, '.work', WEEK, 'pool.json'), 'utf8'));
    expect(pool.errors).toEqual(['agent-task-lessons: kb ls exited 1']);
    expect(pool.items.some((i: { kind: string }) => i.kind === 'notebook')).toBe(true);
  });
});

describe('the gate', () => {
  it('applies a technique that passes all three checks, with an approval naming the gate results and both models', async () => {
    const checker = fakeChecker();
    const r = await cycle(fixture(), checker, [technique(0)]);
    expect(r.code, r.lines.join('\n')).toBe(0);
    const report = readReport();
    expect(report.applied).toEqual([{ id: 'w-2026-w48-01', kind: 'technique', status: 'active', claim: technique(0).claim }]);
    expect(storeIds()).toContain('techniques/w-2026-w48-01.md');
    const approvals = readFileSync(join(store, 'approvals.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(approvals).toHaveLength(1);
    const approval = approvals[0].approval;
    expect(Object.keys(approval).sort()).toEqual(['approved_by', 'at', 'evidence', 'method']);
    expect(approval.method).toBe('panel');
    expect(approval.approved_by).toContain('claude-opus-5-5');
    expect(approval.approved_by).toContain('deepseek/deepseek-v4.1-flash-1017');
    const evidence = approval.evidence.join('\n');
    expect(evidence).toContain('3 sources from 2 tasks');
    expect(evidence).toContain('validate --strict');
    expect(evidence).toContain('blind check by deepseek/deepseek-v4.1-flash-1017 (deepseek family)');
    expect(evidence).toContain('drafted by claude-opus-5-5 (anthropic family)');
    // The entry carries the real sources, with tasks only where recorded.
    const entry = readFileSync(join(store, 'techniques', 'w-2026-w48-01.md'), 'utf8');
    expect(entry).toContain('"ref": "nb:code-review#aa0001"');
    expect(entry).toContain('"task": "task-1"');
  });

  it('shows the checker only claim, applies_when, fails_when and opposite', async () => {
    const checker = fakeChecker();
    await cycle(fixture(), checker, [technique(0)]);
    expect(checker.calls).toHaveLength(1);
    const sent = JSON.parse(checker.calls[0]!.serialized);
    expect(Object.keys(sent).sort()).toEqual(['applies_when', 'claim', 'fails_when', 'opposite']);
    expect(Object.keys(sent.opposite).sort()).toEqual(['cue', 'text']);
    for (const leak of ['N001', 'task-1', 'nb:', 'Read the whole diff', 'planning']) expect(checker.calls[0]!.serialized).not.toContain(leak);
  });

  it('(b) rejects weak independence before any model call: lessons carry no task', async () => {
    const checker = fakeChecker();
    await cycle(fixture(), checker, [
      technique(0, { sources: ['L001', 'L002', 'L003'] }), // 3 sources, 0 tasks
      technique(1, { sources: ['N001', 'N003', 'L001'] }), // 3 sources, 1 task (task-2 twice)
      technique(2, { sources: ['N001', 'N002'] }), // 2 sources, 2 tasks
      technique(3, { sources: ['N001', 'N002', 'W001'] }), // _wisdom counts as one source
    ]);
    const report = readReport();
    expect(report.applied.map((a) => a.claim)).toEqual([technique(3).claim]);
    expect(report.rejected.map((x) => x.reason)).toEqual([
      'source independence: 3 sources from 0 tasks (need 3 from 2)',
      'source independence: 3 sources from 1 tasks (need 3 from 2)',
      'source independence: 2 sources from 2 tasks (need 3 from 2)',
    ]);
    expect(checker.calls).toHaveLength(1);
  });

  it('(b) refuses ids that are not in the pool', async () => {
    const checker = fakeChecker();
    await cycle(fixture(), checker, [technique(0, { sources: ['N001', 'N002', 'N999'] })]);
    expect(readReport().rejected[0]!.reason).toBe("cites ids that are not in this week's pool: N999");
    expect(checker.calls).toHaveLength(0);
  });

  it('(b) refuses a source whose text changed after collect', async () => {
    const f = fixture();
    const checker = fakeChecker();
    const d = deps(f, checker);
    collect(d, { dryRun: false });
    f.shelves[0]!.entries[0]!.text = 'Edited after the pool was built.';
    writeDrafts([technique(0)]);
    await run(d, { dryRun: false });
    expect(readReport().rejected[0]!.reason).toBe('cited sources changed or are gone since collect: nb:code-review#aa0001');
    expect(checker.calls).toHaveLength(0);
  });

  it('(a) rejects an entry that fails validate --strict, before the model call', async () => {
    const checker = fakeChecker();
    await cycle(fixture(), checker, [technique(0, { tags: ['ci'] })]);
    const report = readReport();
    expect(report.applied).toEqual([]);
    expect(report.rejected[0]!.reason).toMatch(/^wisdom validate --strict: techniques\/w-2026-w48-01\.md: tag "ci" can never match/);
    expect(checker.calls).toHaveLength(0);
  });

  it('(a) is not blocked by a problem the store already had elsewhere', async () => {
    // A pre-existing strict warning on another file (a tag that can never match).
    writeFileSync(join(store, 'techniques', 'w-old-warn.md'), fm({
      id: 'w-old-warn', kind: 'technique', claim: 'An old entry with a short tag', applies_when: 'old situations arise',
      fails_when: 'new situations arise often', opposite: { text: 'Ignore old entries entirely', cue: 'entry age' },
      triggers: ['any'], tags: ['ci'], sources: BASE_SOURCES, status: 'active', created: '2026-01-01', updated: '2026-01-01',
    }));
    await cycle(fixture(), fakeChecker(), [technique(0)]);
    expect(readReport().applied).toHaveLength(1);
  });

  it('(c) a reject verdict keeps the entry out', async () => {
    const checker = fakeChecker({ verdicts: [{ verdict: 'reject', reason: 'a platitude' }] });
    await cycle(fixture(), checker, [technique(0)]);
    const report = readReport();
    expect(report.applied).toEqual([]);
    expect(report.rejected[0]!.reason).toBe('blind check by deepseek/deepseek-v4.1-flash-1017: reject (a platitude)');
    expect(storeIds()).not.toContain('techniques/w-2026-w48-01.md');
  });

  it('(c) an unparseable verdict rejects that candidate only', async () => {
    const checker = fakeChecker({ verdicts: [{ error: 'unparseable', detail: 'no JSON object in the reply' }] });
    await cycle(fixture(), checker, [technique(0), technique(1)]);
    const report = readReport();
    expect(report.rejected[0]!.reason).toContain('gave no verdict');
    expect(report.applied.map((a) => a.claim)).toEqual([technique(1).claim]);
  });

  it('fails closed when no checker of another family is reachable', async () => {
    const checker = fakeChecker({ unavailable: 'no OpenRouter key in the environment' });
    await cycle(fixture(), checker, [technique(0), technique(1)]);
    const report = readReport();
    expect(report.applied).toEqual([]);
    expect(report.errors[0]).toMatch(/^gate unavailable: no OpenRouter key/);
    expect(report.rejected.map((x) => x.reason)).toEqual([
      'gate unavailable: no OpenRouter key in the environment',
      'gate unavailable: no OpenRouter key in the environment',
    ]);
    expect(storeIds()).toEqual(['core/w-core-honest.md', 'techniques/w-existing.md']);
  });

  it('fails closed when the checker is of the drafter\'s family, or the drafter\'s family is unknown', async () => {
    let checker = fakeChecker({ family: 'anthropic' });
    await cycle(fixture(), checker, [technique(0)], { dryRun: true });
    expect(readReport(true).errors[0]).toContain('gate unavailable: the only checker');
    expect(checker.calls).toHaveLength(0);

    checker = fakeChecker();
    await cycle(fixture(), checker, [technique(0)], { dryRun: true, drafter: 'mystery-model-7' });
    expect(readReport(true).errors[0]).toContain('cannot tell the family of the drafting model "mystery-model-7"');
    expect(checker.calls).toHaveLength(0);
  });

  it('stops checking when the provider stops answering, and keeps what was already applied', async () => {
    const checker = fakeChecker({ verdicts: [{ verdict: 'keep', reason: 'fine' }, { error: 'unavailable', detail: 'auth' }] });
    await cycle(fixture(), checker, [technique(0), technique(1), technique(2)]);
    const report = readReport();
    expect(report.applied.map((a) => a.claim)).toEqual([technique(0).claim]);
    expect(report.rejected.map((x) => x.reason)).toEqual([
      'gate unavailable: deepseek/deepseek-v4.1-flash-1017 stopped answering (auth)',
      'gate unavailable: deepseek/deepseek-v4.1-flash-1017 stopped answering (auth)',
    ]);
    expect(checker.calls).toHaveLength(2);
  });

  it('applies nothing to a store the core pin refuses', async () => {
    const wrongPin = join(root, 'wrong.fingerprint');
    writeFileSync(wrongPin, `${'0'.repeat(64)}\n`);
    const checker = fakeChecker();
    await cycle(fixture(), checker, [technique(0)], { over: { wisdom: wisdomRunner(store, wrongPin) } });
    const report = readReport();
    expect(report.applied).toEqual([]);
    expect(report.errors.some((e) => e.startsWith('wisdom list:'))).toBe(true);
    expect(checker.calls).toHaveLength(0);
    expect(existsSync(join(store, 'approvals.jsonl'))).toBe(false);
  });
});

describe('what a candidate becomes', () => {
  it('a guard goes into the report only, with no issue filed', async () => {
    const checker = fakeChecker();
    await cycle(fixture(), checker, [{ outcome: 'guard', title: 'Refuse a commit that adds a file over 5 MB', sources: ['N001'] }]);
    const report = readReport();
    expect(report.guards).toEqual([{ title: 'Refuse a commit that adds a file over 5 MB', issue_url: null }]);
    expect(report.applied).toEqual([]);
    expect(checker.calls).toHaveLength(0);
    expect(storeIds()).toEqual(['core/w-core-honest.md', 'techniques/w-existing.md']);
  });

  it('a value that passes the gate is listed, never applied', async () => {
    const checker = fakeChecker();
    await cycle(fixture(), checker, [technique(0, { kind: 'value' })]);
    const report = readReport();
    expect(report.applied).toEqual([]);
    expect(report.values).toHaveLength(1);
    expect(report.values[0]!.claim).toBe(technique(0).claim);
    expect(report.values[0]!.reason).toContain('value probes');
    expect(checker.calls).toHaveLength(1);
    expect(storeIds()).toEqual(['core/w-core-honest.md', 'techniques/w-existing.md']);
  });

  it('kind core is never written, and the core is unchanged', async () => {
    const before = fingerprint(store);
    const checker = fakeChecker();
    await cycle(fixture(), checker, [technique(0, { kind: 'core' })]);
    const report = readReport();
    expect(report.rejected[0]!.reason).toContain('kind core is never drafted');
    expect(fingerprint(store)).toBe(before);
    expect(readdirSync(join(store, 'core'))).toEqual(['w-core-honest.md']);
    expect(checker.calls).toHaveLength(0);
  });

  it('a judgment needs a real fails_when and a real opposite', async () => {
    await cycle(fixture(), fakeChecker(), [
      technique(0, { fails_when: 'never' }),
      technique(1, { opposite: { text: 'n/a', cue: 'nothing' } }),
      technique(2, { fails_when: technique(2).applies_when }),
    ]);
    expect(readReport().rejected.map((x) => x.reason)).toEqual([
      'fails_when is empty or a stock phrase; a judgment needs a real failure condition',
      'opposite.text is empty or a stock phrase; a judgment needs a real opposite',
      'fails_when restates applies_when',
    ]);
  });

  it('drafted text with a secret is withheld from the report and never sent to the checker', async () => {
    const checker = fakeChecker();
    const secret = 'sk-abcdefghijklmnopqrstuvwxyz123456'; // pragma: allowlist secret (fake key, a fixture for the filter)
    await cycle(fixture(), checker, [technique(0, { claim: `Rotate ${secret} every week when keys leak` })]);
    const raw = readFileSync(join(reports, `distill-${WEEK}.json`), 'utf8');
    expect(raw).not.toContain(secret);
    expect(readReport().rejected[0]).toEqual({ claim: '[withheld]', reason: 'drafted text looks like it carries a secret' });
    expect(checker.calls).toHaveLength(0);
  });

  it('withholds a secret or personal data on every rejection path, not only for well-formed judgments', async () => {
    const email = 'someone@example.org';
    const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123'; // pragma: allowlist secret (fake token, a fixture for the filter)
    const candidates: unknown[] = [
      { outcome: 'judgment', kind: 'technique', claim: `Ask ${email} first`, applies_when: 'x' }, // malformed: fields missing
      technique(1, { kind: `odd ${email}` }), // the kind is echoed in the reason
      technique(2, { sources: ['N001', `N9 ${token}`] }), // the source ids are echoed in the reason
      ...Array.from({ length: 17 }, (_, i) => technique(i + 3, { sources: ['L001'] })),
      technique(21, { claim: `Rotate ${token} weekly` }), // the 21st, over the bound of 20
    ];
    const checker = fakeChecker();
    await cycle(fixture(), checker, candidates);
    const raw = readFileSync(join(reports, `distill-${WEEK}.json`), 'utf8');
    expect(raw).not.toContain(email);
    expect(raw).not.toContain(token);
    const rejected = readReport().rejected;
    expect(rejected[0]).toEqual({ claim: '[withheld]', reason: 'over the bound of 20 drafted candidates per run' });
    expect(rejected[1]).toEqual({ claim: '[withheld]', reason: 'judgment needs a non-blank "fails_when"' });
    expect(rejected[2]!.reason).toMatch(/^\[withheld: /);
    expect(rejected[3]!.reason).toMatch(/^\[withheld: /);
  });

  it('withholds a checker reason that carries personal data, and never quotes an unparseable drafts file', async () => {
    const email = 'someone@example.org';
    const checker = fakeChecker({ verdicts: [{ verdict: 'keep', reason: `fine, ask ${email}` }] });
    await cycle(fixture(), checker, [technique(0, { kind: 'value' })]);
    expect(readReport().values[0]!.reason).toContain('[withheld]');
    expect(readFileSync(join(reports, `distill-${WEEK}.json`), 'utf8')).not.toContain(email);

    rmSync(join(reports, `distill-${WEEK}.json`));
    const d = deps(fixture(), fakeChecker());
    collect(d, { dryRun: false });
    writeFileSync(join(reports, '.work', WEEK, 'drafts.json'), 'xbob@example.org is not JSON');
    await run(d, { dryRun: false });
    expect(readReport().errors).toEqual(['drafts file is not valid JSON']);
  });

  it('a pause written while the run is gating stops the applies that follow', async () => {
    const checker = fakeChecker();
    const pausing: CheckerResolver = (fam) => {
      const c = checker.resolver(fam) as BlindChecker;
      return { ...c, async check(p) {
        writeFileSync(join(reports, 'pause.json'), '{}');
        return c.check(p);
      } };
    };
    await cycle(fixture(), checker, [technique(0)], { over: { checker: pausing } });
    const report = readReport();
    expect(report.paused).toBe(true);
    expect(report.applied).toEqual([]);
  });

  it('repo-specific drafted text is rejected', async () => {
    await cycle(fixture(), fakeChecker(), [technique(0, { applies_when: 'editing src/core/run.ts in kookr' })]);
    expect(readReport().rejected[0]!.reason).toBe('drafted text names a repository, issue or file; entries must be general');
  });

  it('a duplicate of a store entry, of any status, is rejected', async () => {
    await cycle(fixture(), fakeChecker(), [technique(0, { claim: 'Run the narrow test before the full suite' })]);
    expect(readReport().rejected[0]!.reason).toBe('duplicate of store entry w-existing');
  });
});

describe('bounds', () => {
  it('drafts at most 20 and applies at most 5 per run', async () => {
    const candidates = Array.from({ length: 22 }, (_, i) => technique(i));
    const checker = fakeChecker();
    await cycle(fixture(), checker, candidates);
    const report = readReport();
    expect(report.applied).toHaveLength(5);
    const reasons = report.rejected.map((x) => x.reason);
    expect(reasons.filter((r) => r === 'over the bound of 20 drafted candidates per run')).toHaveLength(2);
    expect(reasons.filter((r) => r === 'passed the gate; not applied: over the bound of 5 applied entries per run')).toHaveLength(15);
    expect(checker.calls).toHaveLength(20);
    expect(storeIds().filter((p) => p.startsWith('techniques/w-2026-w48-'))).toHaveLength(5);
  });

  it('counts entries applied before a crash toward the bound of 5', async () => {
    const f = fixture();
    const checker = fakeChecker();
    const d = deps(f, checker);
    collect(d, { dryRun: false });
    // A previous run of this week applied 4, then died before its report.
    const journal = Array.from({ length: 4 }, (_, i) => JSON.stringify({ id: `w-2026-w48-0${i + 1}`, kind: 'technique', status: 'active', claim: `earlier ${WORDS[i + 10]} claim` })).join('\n');
    writeFileSync(join(reports, '.work', WEEK, 'applied.jsonl'), `${journal}\n`);
    writeDrafts([technique(0), technique(1)]);
    await run(d, { dryRun: false });
    const report = readReport();
    expect(report.applied).toHaveLength(5);
    expect(report.applied[4]!.id).toBe('w-2026-w48-05');
    expect(report.rejected.map((x) => x.reason)).toEqual(['passed the gate; not applied: over the bound of 5 applied entries per run']);
  });
});

describe('idempotency and the lock', () => {
  it('a rerun in a week that has a report says "already ran" and never overwrites it', async () => {
    await cycle(fixture(), fakeChecker(), [technique(0)]);
    const path = join(reports, `distill-${WEEK}.json`);
    const before = readFileSync(path, 'utf8');
    const d = deps(fixture(), fakeChecker());
    const c = collect(d, { dryRun: false });
    expect(c.code).toBe(0);
    expect(c.lines[0]).toMatch(/^already ran: 2026-W48/);
    const r = await run(d, { dryRun: false });
    expect(r.code).toBe(0);
    expect(r.lines[0]).toMatch(/^already ran/);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it('does not overwrite a report that appears while the run is gating', async () => {
    const f = fixture();
    const path = join(reports, `distill-${WEEK}.json`);
    const checker = fakeChecker();
    const sneaky: CheckerResolver = (fam) => {
      const c = checker.resolver(fam) as BlindChecker;
      return { ...c, async check(p) {
        writeFileSync(path, 'someone else\n');
        return c.check(p);
      } };
    };
    const r = await cycle(f, checker, [technique(0)], { over: { checker: sneaky } });
    expect(r.lines[0]).toMatch(/^already ran/);
    expect(readFileSync(path, 'utf8')).toBe('someone else\n');
  });

  it('a second collect while a run holds the lock is refused; a stale lock is taken over', () => {
    const d = deps(fixture(), fakeChecker());
    expect(collect(d, { dryRun: false }).code).toBe(0);
    const second = collect(d, { dryRun: true });
    expect(second.code).toBe(3);
    expect(second.lines[0]).toMatch(/^locked:/);
    const old = (NOW.getTime() - LOCK_STALE_MS - 60_000) / 1000;
    utimesSync(join(reports, '.distill.lock'), old, old);
    expect(collect({ ...d, now: () => new Date() }, { dryRun: true }).code).toBe(0);
  });

  it('a run whose lock was taken over stops without applying', async () => {
    const f = fixture();
    const d = deps(f, fakeChecker());
    collect(d, { dryRun: false });
    writeDrafts([technique(0)]);
    rmSync(join(reports, '.distill.lock'));
    const r = await run(d, { dryRun: false });
    expect(r.code).toBe(3);
    expect(existsSync(join(reports, `distill-${WEEK}.json`))).toBe(false);
    expect(storeIds()).toEqual(['core/w-core-honest.md', 'techniques/w-existing.md']);
  });

  it('a run after midnight UTC on Monday finishes the week that the Sunday collect started', async () => {
    let now = new Date('2026-11-29T23:50:00Z'); // Sunday, the last day of 2026-W48
    const d = deps(fixture(), fakeChecker(), { now: () => now });
    expect(collect(d, { dryRun: false }).code).toBe(0);
    writeDrafts([technique(0)]);
    now = new Date('2026-11-30T00:20:00Z'); // Monday, 2026-W49 by the clock
    const r = await run(d, { dryRun: false });
    expect(r.code, r.lines.join('\n')).toBe(0);
    const report = readReport();
    expect(report.week).toBe('2026-W48');
    expect(report.applied.map((a) => a.id)).toEqual(['w-2026-w48-01']);
    expect(existsSync(join(reports, 'distill-2026-W49.json'))).toBe(false);
    expect(existsSync(join(reports, '.distill.lock'))).toBe(false);
  });

  it('releases the lock and removes the work files after a run', async () => {
    await cycle(fixture(), fakeChecker(), [technique(0)]);
    expect(existsSync(join(reports, '.distill.lock'))).toBe(false);
    expect(existsSync(join(reports, '.work', WEEK))).toBe(false);
    expect(readdirSync(reports).filter((n) => /^distill-.*\.json$/.test(n))).toEqual([`distill-${WEEK}.json`]);
  });

  it('a run with no drafts file still writes the report, with the error', async () => {
    const d = deps(fixture(), fakeChecker());
    collect(d, { dryRun: false });
    await run(d, { dryRun: false });
    expect(readReport().errors).toEqual([`no drafts file at ${join(reports, '.work', WEEK, 'drafts.json')}`]);
  });
});

describe('recovery after a run that died', () => {
  it('a new collect drops drafts written against the earlier pool', () => {
    const d = deps(fixture(), fakeChecker());
    collect(d, { dryRun: false });
    writeDrafts([technique(0)]);
    const old = (NOW.getTime() - LOCK_STALE_MS - 60_000) / 1000;
    utimesSync(join(reports, '.distill.lock'), old, old);
    expect(collect(d, { dryRun: false }).code).toBe(0);
    expect(existsSync(join(reports, '.work', WEEK, 'drafts.json'))).toBe(false);
  });

  it('counts an entry applied before the journal line was written as this week\'s', async () => {
    // A previous run applied w-2026-w48-01 and died before journaling it.
    writeFileSync(join(store, 'techniques', 'w-2026-w48-01.md'), fm({
      id: 'w-2026-w48-01', kind: 'technique', claim: technique(0).claim, applies_when: technique(0).applies_when,
      fails_when: technique(0).fails_when, opposite: technique(0).opposite, triggers: ['plan'], tags: ['planning'],
      sources: BASE_SOURCES, status: 'active', created: '2026-11-29', updated: '2026-11-29',
    }));
    const checker = fakeChecker();
    await cycle(fixture(), checker, [technique(0), technique(1)]);
    const report = readReport();
    expect(report.applied.map((a) => a.id)).toEqual(['w-2026-w48-01', 'w-2026-w48-02']);
    expect(report.rejected).toEqual([]);
    expect(checker.calls).toHaveLength(1);
  });

  it('a checker that throws rejects that candidate and the run still reports', async () => {
    const checker = fakeChecker();
    const throwing: CheckerResolver = (fam) => {
      const c = checker.resolver(fam) as BlindChecker;
      let first = true;
      return { ...c, async check(p) {
        if (first) {
          first = false;
          throw new TypeError('boom');
        }
        return c.check(p);
      } };
    };
    await cycle(fixture(), checker, [technique(0), technique(1)], { over: { checker: throwing } });
    const report = readReport();
    expect(report.rejected[0]!.reason).toBe('blind check by deepseek/deepseek-v4.1-flash-1017 gave no verdict (TypeError)');
    expect(report.applied).toHaveLength(1);
  });

  it('"already ran" in run releases the lock this run held', async () => {
    const d = deps(fixture(), fakeChecker());
    collect(d, { dryRun: false });
    writeFileSync(join(reports, `distill-${WEEK}.json`), '{}\n');
    const r = await run(d, { dryRun: false });
    expect(r.lines[0]).toMatch(/^already ran/);
    expect(existsSync(join(reports, '.distill.lock'))).toBe(false);
  });
});

describe('dry run and pause', () => {
  it('a dry run applies nothing, writes only the dry-run report, and does not block the real run', async () => {
    const checker = fakeChecker();
    await cycle(fixture(), checker, [technique(0)], { dryRun: true });
    const report = readReport(true);
    expect(report.dry_run).toBe(true);
    expect(report.applied).toEqual([]);
    // A passing candidate is not "rejected": a dry run's rejected count matches a real run's.
    expect(report.rejected).toEqual([]);
    expect(report.would_apply).toEqual([{ claim: technique(0).claim, kind: 'technique' }]);
    expect(existsSync(join(reports, `distill-${WEEK}.json`))).toBe(false);
    expect(storeIds()).toEqual(['core/w-core-honest.md', 'techniques/w-existing.md']);
    await cycle(fixture(), checker, [technique(0)]);
    expect(readReport().applied).toHaveLength(1);
  });

  it('a dry run stops listing would-apply candidates at the bound of 5, and counts the rest as rejected', async () => {
    const candidates = Array.from({ length: 7 }, (_, i) => technique(i));
    const r = await cycle(fixture(), fakeChecker(), candidates, { dryRun: true });
    const report = readReport(true);
    expect(report.would_apply).toHaveLength(5);
    expect(report.rejected.map((x) => x.reason)).toEqual(Array(2).fill('passed the gate; would not be applied: over the bound of 5 applied entries per run'));
    expect(r.lines[1]).toContain('would apply 5');
    expect(r.json.would_apply).toBe(5);
  });

  it('a dry run under pause.json reports the pause, not would-apply', async () => {
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, 'pause.json'), '{"reason":"two reviews skipped"}');
    await cycle(fixture(), fakeChecker(), [technique(0)], { dryRun: true });
    const report = readReport(true);
    expect(report.would_apply).toEqual([]);
    expect(report.rejected.map((x) => x.reason)).toEqual(['passed the gate; not applied (paused: pause.json is present)']);
  });

  it('pause.json: the run still drafts and reports, with paused: true, and applies nothing', async () => {
    mkdirSync(reports, { recursive: true });
    writeFileSync(join(reports, 'pause.json'), '{"reason":"two reviews skipped"}');
    const checker = fakeChecker();
    await cycle(fixture(), checker, [technique(0), { outcome: 'guard', title: 'Block oversized commits' }]);
    const report = readReport();
    expect(report.paused).toBe(true);
    expect(report.applied).toEqual([]);
    expect(report.guards).toHaveLength(1);
    expect(report.rejected).toEqual([{ claim: technique(0).claim, reason: 'passed the gate; not applied (paused: pause.json is present)' }]);
    expect(existsSync(join(store, 'approvals.jsonl'))).toBe(false);
  });
});

describe('descriptive entry ids', () => {
  it('uses the drafter\'s slug as w-<slug>, and falls back to the week-numbered id', async () => {
    await cycle(fixture(), fakeChecker(), [
      technique(0, { slug: 'check-before-guess' }),
      technique(1, { slug: 'check-before-guess' }), // taken by the first
      technique(2, { slug: 'Not A Slug!' }),         // malformed
      technique(3, { slug: 'single' }),              // one word is not a slug
      technique(4, { slug: '2026-w48-07' }),         // would look like a numbered id
      technique(5),                                  // none
    ]);
    const report = readReport();
    expect(report.applied.map((a) => a.id)).toEqual(['w-check-before-guess', 'w-2026-w48-01', 'w-2026-w48-02', 'w-2026-w48-03', 'w-2026-w48-04']);
    expect(report.rejected.map((x) => x.reason)).toEqual(['passed the gate; not applied: over the bound of 5 applied entries per run']);
    expect(storeIds()).toContain('techniques/w-check-before-guess.md');
  });

  it('an entry applied under a slug by a run that died before its journal line still counts', async () => {
    const f = fixture();
    const d = deps(f, fakeChecker());
    collect(d, { dryRun: false });
    const line = { id: 'w-check-before-guess', kind: 'technique', status: 'active', claim: 'Check the cache before you guess about speed' };
    writeFileSync(join(store, 'techniques', 'w-check-before-guess.md'), `---\n${JSON.stringify({
      ...line, applies_when: 'a run is slow', fails_when: 'the cache is cold', opposite: { text: 'Guess', cue: 'cost' }, triggers: ['plan'], tags: ['speed'],
      sources: BASE_SOURCES, created: '2026-11-29', updated: '2026-11-29', claim: line.claim,
    })}\n---\n`);
    // An intent whose apply never happened is not counted.
    writeFileSync(join(reports, '.work', WEEK, 'applying.jsonl'), `${JSON.stringify(line)}\n${JSON.stringify({ ...line, id: 'w-never-applied' })}\n`);
    writeDrafts([]);
    await run(d, { dryRun: false });
    expect(readReport().applied.map((a) => a.id)).toEqual(['w-check-before-guess']);
  });
});

describe('the lock', () => {
  const body = (over: Record<string, unknown> = {}) => ({ token: 'mine', pid: 1, started: NOW.toISOString(), week: WEEK, dry_run: false, ...over });
  const lockPath = () => join(reports, '.distill.lock');
  const seedLock = (over: Record<string, unknown> = {}, ageMs = 0) => {
    mkdirSync(reports, { recursive: true });
    writeFileSync(lockPath(), JSON.stringify(body({ token: 'theirs', ...over })));
    const t = (NOW.getTime() - ageMs) / 1000;
    utimesSync(lockPath(), t, t);
  };

  it('a taker that found the stale lock does not remove the fresh one that replaced it', () => {
    seedLock({}, LOCK_STALE_MS + 60_000);
    const result = acquireLock(reports, body(), NOW, () => {
      // Another taker wins the race first: it removes the stale lock and takes it.
      rmSync(lockPath());
      writeFileSync(lockPath(), JSON.stringify(body({ token: 'winner' })));
    });
    expect(result.ok).toBe(false);
    expect(JSON.parse(readFileSync(lockPath(), 'utf8')).token).toBe('winner');
    expect(existsSync(`${lockPath()}.break`)).toBe(false);
  });

  it('takes over a stale lock when nobody else does, and leaves no guard behind', () => {
    seedLock({}, LOCK_STALE_MS + 60_000);
    expect(acquireLock(reports, body(), NOW).ok).toBe(true);
    expect(JSON.parse(readFileSync(lockPath(), 'utf8')).token).toBe('mine');
    expect(existsSync(`${lockPath()}.break`)).toBe(false);
  });

  it('backs off while another taker holds the takeover guard', () => {
    seedLock({}, LOCK_STALE_MS + 60_000);
    writeFileSync(`${lockPath()}.break`, '');
    expect(acquireLock(reports, body(), NOW).ok).toBe(false);
    expect(JSON.parse(readFileSync(lockPath(), 'utf8')).token).toBe('theirs');
  });

  it('a retried collect of the same task takes back its own lock; another task is still refused', () => {
    const f = fixture();
    const first = collect(deps(f, fakeChecker(), { taskId: 'task-9' }), { dryRun: false });
    expect(first.code).toBe(0);
    const firstToken = JSON.parse(readFileSync(lockPath(), 'utf8')).token;
    const other = collect(deps(f, fakeChecker(), { taskId: 'task-10' }), { dryRun: false });
    expect(other.code).toBe(3);
    const retry = collect(deps(f, fakeChecker(), { taskId: 'task-9' }), { dryRun: false });
    expect(retry.code).toBe(0);
    const lock = JSON.parse(readFileSync(lockPath(), 'utf8'));
    expect(lock).toMatchObject({ task: 'task-9' });
    expect(lock.token).not.toBe(firstToken);
    // No task id (a run outside Kookr): the lock is never taken back early.
    expect(collect(deps(f, fakeChecker()), { dryRun: false }).code).toBe(3);
  });

  it('the retried collect\'s run applies, and the pool belongs to the new lock', async () => {
    const f = fixture();
    const d = deps(f, fakeChecker(), { taskId: 'task-9' });
    collect(d, { dryRun: false });
    collect(d, { dryRun: false });
    writeDrafts([technique(0)]);
    const r = await run(d, { dryRun: false });
    expect(r.code).toBe(0);
    expect(readReport().applied).toHaveLength(1);
  });

  it('a real run does not use a dry run\'s lock, even next week', async () => {
    const f = fixture();
    collect(deps(f, fakeChecker()), { dryRun: true }); // lock: 2026-W48, dry run
    const nextWeek = new Date('2026-12-01T10:00:00Z');
    const r = await run(deps(f, fakeChecker(), { now: () => nextWeek }), { dryRun: false });
    expect(r.json).toMatchObject({ status: 'no-pool', week: '2026-W49' });
  });

  it('refuses to finish a collect from a week before last, and applies nothing', async () => {
    const f = fixture();
    const d = deps(f, fakeChecker());
    collect(d, { dryRun: false });
    writeDrafts([technique(0)]);
    const later = new Date('2026-12-20T10:00:00Z'); // 2026-W51
    const r = await run({ ...d, now: () => later }, { dryRun: false });
    expect(r.code).toBe(1);
    expect(r.json).toMatchObject({ status: 'stale-week', week: '2026-W48', current: '2026-W51' });
    expect(existsSync(join(reports, `distill-${WEEK}.json`))).toBe(false);
    expect(storeIds()).toEqual(['core/w-core-honest.md', 'techniques/w-existing.md']);
  });
});

describe('contract A: the report', () => {
  it('has exactly the documented fields and types', async () => {
    await cycle(fixture(), fakeChecker(), [technique(0), technique(1, { kind: 'value' }), technique(2, { sources: ['L001'] }), { outcome: 'guard', title: 'A hook' }]);
    const report = readReport() as unknown as Record<string, unknown>;
    expect(Object.keys(report).sort()).toEqual(['applied', 'dry_run', 'errors', 'finished', 'guards', 'paused', 'rejected', 'schema', 'sources', 'started', 'values', 'week', 'would_apply'].sort());
    expect(report.schema).toBe(1);
    expect(report.week).toBe('2026-W48');
    expect(Date.parse(report.started as string)).not.toBeNaN();
    expect(Date.parse(report.finished as string)).not.toBeNaN();
    expect(report.sources).toEqual({ 'agent-task-lessons': 4, notebooks: 3, _wisdom: 1 });
    expect(Object.keys((report.applied as object[])[0]!).sort()).toEqual(['claim', 'id', 'kind', 'status']);
    expect(Object.keys((report.values as object[])[0]!).sort()).toEqual(['claim', 'reason']);
    expect(Object.keys((report.rejected as object[])[0]!).sort()).toEqual(['claim', 'reason']);
    expect(report.guards).toEqual([{ title: 'A hook', issue_url: null }]);
    expect(report.errors).toEqual([]);
  });
});

describe('kookr wisdom-distill (CLI)', () => {
  it('prints usage, refuses unknown input, and runs a step with --json', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: { log: (s: string) => out.push(s) }, err: { error: (s: string) => err.push(s) }, deps: deps(fixture(), fakeChecker()) };
    expect(await runWisdomDistillCli([], io)).toBe(2);
    expect(await runWisdomDistillCli(['collect', '--store', '/tmp/x'], io)).toBe(2);
    expect(err[0]).toBe('kookr wisdom-distill: unknown option --store');
    expect(await runWisdomDistillCli(['collect', '--json'], io)).toBe(0);
    expect(JSON.parse(out[out.length - 1]!)).toMatchObject({ status: 'collected', week: WEEK, items: 7, with_task: 3 });
  });

  it('refuses to build production dependencies without the shims bin/kookr.js passes', async () => {
    const err: string[] = [];
    const code = await runWisdomDistillCli(['collect'], { env: { HOME: join(root, 'home') }, out: { log: () => {} }, err: { error: (s) => err.push(s) } });
    expect(code).toBe(1);
    expect(err[0]).toContain('the wisdom and nb shims were not passed');
  });
});
