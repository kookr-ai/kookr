// Tests for the oss-pr-notebook-lessons helper scripts. They run the real Python scripts with a
// fake `nb` first on PATH, so no real notebook is ever touched. The fake keeps shelves as JSON
// files under NB_DIR, logs every call to nb-calls.log, and evicts the lowest-scored entry when a
// shelf holds 2 entries, which mimics the real 50-line cap.
import { describe, expect, it, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HERE = import.meta.dirname;
const hasPython = spawnSync('python3', ['--version']).status === 0;

const FAKE_NB = `#!/usr/bin/env python3
import json, os, sys
d = os.environ['NB_DIR']
open(os.path.join(d, 'nb-calls.log'), 'a').write(' '.join(sys.argv[1:]) + '\\n')
cmd = sys.argv[1]
def path(s): return os.path.join(d, s + '.json')
def load(s): return json.load(open(path(s))) if os.path.exists(path(s)) else []
if cmd == 'show':
    print(json.dumps({'shelf': sys.argv[2], 'entries': load(sys.argv[2]), 'exists': os.path.exists(path(sys.argv[2]))}))
elif cmd == 'add':
    text = sys.stdin.read().strip()
    es = load(sys.argv[2])
    if len(es) >= 2:
        es.sort(key=lambda e: e['score'])
        es.pop(0)
    es.append({'id': 'x%d' % len(es), 'score': 0, 'text': text})
    json.dump(es, open(path(sys.argv[2]), 'w'))
    print('added ' + sys.argv[2])
`;

// A fake `gh` that always fails, so language lookups never reach the network and fall back to "unknown".
const FAKE_GH = '#!/bin/sh\nexit 1\n';
const hasSklearn = hasPython && spawnSync('python3', ['-c', 'import sklearn, numpy']).status === 0;

const rmSyncSafe = (p, recursive = false) => rmSync(p, { recursive, force: true });

function sh(cmd, args, env) {
  return spawnSync(cmd, args, { encoding: 'utf8', env });
}

describe.skipIf(!hasPython)('oss-pr-notebook-lessons scripts', () => {
  let root, env, registry, run;
  const script = (n) => join(HERE, n);
  const py = (n, args) => sh('python3', [script(n), ...args], env);
  const nbLog = () => (existsSync(join(root, 'nb-calls.log')) ? readFileSync(join(root, 'nb-calls.log'), 'utf8') : '');
  const nbLogReset = () => writeFileSync(join(root, 'nb-calls.log'), '');
  const writeJson = (p, o) => writeFileSync(p, JSON.stringify(o));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'oss-lessons-test-'));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'nb'), FAKE_NB);
    chmodSync(join(bin, 'nb'), 0o755);
    writeFileSync(join(bin, 'gh'), FAKE_GH);
    chmodSync(join(bin, 'gh'), 0o755);
    env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, NB_DIR: root };
    registry = join(root, 'registry.json');
    run = join(root, 'run');
    mkdirSync(join(run, 'dumps'), { recursive: true });
    writeJson(join(run, 'progress.json'), { queue: ['Foo/Bar'], processed: {}, generic_pool: [] });
    writeJson(join(run, 'preexisting-shelves.json'), []);
    writeJson(join(run, 'dumps', 'foo-bar.meta.json'), { repo: 'Foo/Bar', slug: 'foo-bar', prs: 120 });
  });

  const batch = (extra = {}) => ({
    repos: [{ repo: 'Foo/Bar', slug: 'foo-bar', repo_lessons: [{ shelf: 'patch-author@foo-bar', lesson: 'Run tox before pushing.' }], shelf_descriptions: {}, dropped: 0 }],
    genericNew: [],
    promote: [],
    ...extra,
  });
  const apply = (out, args = []) => {
    const f = join(root, 'out.json');
    writeJson(f, out);
    return py('apply_batch.py', [f, '--run-dir', run, '--registry', registry, ...args]);
  };
  const promo = (shelf, repos, lesson = 'Pin the lockfile.') => ({ shelf, lesson, repos, why: 'x' });

  it('registry add and has ignore case and add is idempotent', () => {
    expect(py('registry.py', ['--registry', registry, 'has', 'Foo/Bar']).status).toBe(1);
    expect(py('registry.py', ['--registry', registry, 'add', 'Foo/Bar', '--lessons', '3', '--prs', '100', '--run', 'r1']).status).toBe(0);
    expect(py('registry.py', ['--registry', registry, 'has', 'foo/BAR']).status).toBe(0);
    py('registry.py', ['--registry', registry, 'add', 'foo/bar', '--lessons', '4', '--prs', '100', '--run', 'r2']);
    const reg = JSON.parse(readFileSync(registry, 'utf8'));
    expect(Object.keys(reg.processed)).toHaveLength(1);
    expect(reg.version).toBe(1);
  });

  it('registry import-progress is idempotent and keeps only done repos', () => {
    const p = join(root, 'progress.json');
    writeJson(p, { processed: { 'a/b': { status: 'done', at: 't', repo_lessons_added: 5 }, 'c/d': { status: 'failed' } }, excluded_already_processed: ['openai/codex'] });
    expect(py('registry.py', ['--registry', registry, 'import-progress', p]).status).toBe(0);
    const first = readFileSync(registry, 'utf8');
    py('registry.py', ['--registry', registry, 'import-progress', p]);
    expect(readFileSync(registry, 'utf8')).toBe(first);
    const reg = JSON.parse(first);
    expect(Object.keys(reg.processed)).toEqual(['a/b']);
    expect(reg.processed['a/b'].lessons).toBe(5);
    expect(reg.excluded['openai/codex']).toBeTruthy();
    expect(py('registry.py', ['--registry', registry, 'has', 'OpenAI/Codex']).status).toBe(0);
  });

  it('dry-run writes candidates.jsonl, calls no nb write and no registry write', () => {
    const r = apply(batch({ promote: [promo('patch-author', ['a/a', 'b/b', 'c/c'])] }), ['--dry-run']);
    expect(r.status).toBe(0);
    const cands = readFileSync(join(run, 'candidates.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(cands.map((c) => c.kind)).toEqual(['repo_lesson', 'promotion']);
    expect(nbLog()).not.toMatch(/add|describe|rm|vote|merge|move/);
    expect(existsSync(registry)).toBe(false);
  });

  it('refuses promotions with too few repos, outside the whitelist, and beyond the batch cap', () => {
    const r = apply(batch({
      promote: [
        promo('patch-author', ['a/a', 'b/b'], 'Two repos only.'),
        promo('fleet-global', ['a/a', 'b/b', 'c/c'], 'Wrong shelf.'),
        promo('code-review', ['a/a', 'b/b', 'c/c'], 'First valid.'),
        promo('test-quality-reviewer', ['a/a', 'b/b', 'c/c'], 'Second valid.'),
      ],
    }));
    expect(r.stdout.match(/PROMOTE-REFUSED/g)).toHaveLength(3);
    expect(r.stdout).toMatch(/PROMOTE code-review/);
    expect(nbLog().match(/^add (code-review|test-quality-reviewer|patch-author|fleet-global)\s*-$/gm)).toEqual(['add code-review -']);
    expect(JSON.parse(readFileSync(registry, 'utf8')).processed['Foo/Bar'].lessons).toBe(1);
  });

  it('logs an evicted entry when a promotion lands on a full shelf', () => {
    writeJson(join(root, 'code-review.json'), [{ id: 'a', score: 5, text: 'keeper' }, { id: 'b', score: 1, text: 'weakest' }]);
    apply(batch({ promote: [promo('code-review', ['a/a', 'b/b', 'c/c'])] }));
    const ev = JSON.parse(readFileSync(join(run, 'evictions.jsonl'), 'utf8').trim());
    expect(ev).toMatchObject({ shelf: 'code-review', text: 'weakest', score: 1 });
  });

  it('reports a lesson over 200 characters as NOT-ADDED', () => {
    const long = 'x'.repeat(201);
    const out = batch();
    out.repos[0].repo_lessons.push({ shelf: 'patch-author@foo-bar', lesson: long });
    const r = apply(out);
    expect(r.stdout).toMatch(/NOT-ADDED patch-author@foo-bar skipped: over 200 characters/);
    expect(r.stdout).toMatch(/1 repo lessons added/);
  });


  const lessons = (shelves) => shelves.map((shelf, i) => ({ shelf, lesson: `Lesson number ${i} for the repo.` }));
  const nbAdds = () => nbLog().split('\n').filter((l) => l.startsWith('add ')).map((l) => l.split(' ')[1]);

  it('writes code-review lessons to patch-author when fewer than 4 are destined to code-review', () => {
    const out = batch();
    out.repos[0].repo_lessons = lessons(['code-review@foo-bar', 'code-review@foo-bar', 'code-review@foo-bar', 'patch-author@foo-bar']);
    apply(out);
    expect(nbAdds()).toEqual(['patch-author@foo-bar', 'patch-author@foo-bar', 'patch-author@foo-bar', 'patch-author@foo-bar']);
  });

  it('keeps the code-review shelf when at least the minimum of lessons is destined to it', () => {
    const out = batch();
    out.repos[0].repo_lessons = lessons(['code-review@foo-bar', 'code-review@foo-bar', 'code-review@foo-bar', 'code-review@foo-bar', 'patch-author@foo-bar']);
    apply(out);
    expect(nbAdds().filter((s) => s === 'code-review@foo-bar')).toHaveLength(4);
    nbLogReset();
    apply(out, ['--min-code-review-lessons', '5']);
    expect(nbAdds().every((s) => s === 'patch-author@foo-bar')).toBe(true);
  });

  it('strips PR and issue numbers from lesson text', () => {
    const out = batch();
    out.repos[0].repo_lessons = [
      { shelf: 'patch-author@foo-bar', lesson: 'Run the doc build before pushing (see #123, #456) or CI fails.' },
      { shelf: 'patch-author@foo-bar', lesson: 'The flaky test was disabled in #63373 and stays skipped.' },
    ];
    apply(out);
    const texts = JSON.parse(readFileSync(join(root, 'patch-author@foo-bar.json'), 'utf8')).map((e) => e.text);
    expect(texts).toEqual(['Run the doc build before pushing or CI fails.', 'The flaky test was disabled and stays skipped.']);
  });

  it('caps repo lessons at --max-lessons-per-repo', () => {
    const out = batch();
    out.repos[0].repo_lessons = lessons(Array(5).fill('patch-author@foo-bar'));
    const r = apply(out, ['--max-lessons-per-repo', '3']);
    expect(nbAdds()).toHaveLength(3);
    expect(r.stdout).toMatch(/Foo\/Bar: .* repo lessons added/);
  });

  it('fetch_prs.py merge detection passes its self-test', () => {
    const r = py('fetch_prs.py', ['--self-test']);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/self-test ok/);
  });

  it('prefetch.sh parses without errors and rejects unknown flags', () => {
    expect(sh('bash', ['-n', script('prefetch.sh')], env).status).toBe(0);
    expect(sh('bash', [script('prefetch.sh'), '--bogus'], env).status).toBe(2);
  });

  it('next_batch matches a renamed repository by its dump meta and skips registered ones', () => {
    writeJson(join(run, 'progress.json'), { queue: ['old/name', 'Done/Repo', 'no/dump'], processed: {}, generic_pool: [] });
    writeJson(join(run, 'dumps', 'new-name.meta.json'), { repo: 'new/name', requested: 'old/name', slug: 'new-name', prs: 90 });
    py('registry.py', ['--registry', registry, 'add', 'done/repo']);
    const r = py('next_batch.py', ['--run-dir', run, '--registry', registry]);
    expect(JSON.parse(r.stdout).repos).toEqual([{ repo: 'new/name', slug: 'new-name' }]);
    expect(r.stderr).toMatch(/no\/dump: no dump yet/);
  });
  it('does not register a repository whose curation failed and honours --min-prs', () => {
    const out = batch();
    out.repos[0].failed = true;
    out.repos[0].repo_lessons = [];
    const r = apply(out);
    expect(r.stdout).toMatch(/Foo\/Bar: FAILED/);
    expect(py('registry.py', ['--registry', registry, 'has', 'foo/bar']).status).toBe(1);
    expect(JSON.parse(readFileSync(join(run, 'progress.json'), 'utf8')).queue).toEqual(['Foo/Bar']);
    expect(JSON.parse(py('next_batch.py', ['--run-dir', run, '--registry', registry, '--min-prs', '200']).stdout).repos).toEqual([]);
  });

  it('removes a repository queued under its old name once its renamed dump is applied', () => {
    writeJson(join(run, 'progress.json'), { queue: ['old/name'], processed: {}, generic_pool: [] });
    writeJson(join(run, 'dumps', 'new-name.meta.json'), { repo: 'new/name', requested: 'old/name', slug: 'new-name', prs: 90 });
    const out = batch();
    out.repos[0] = { repo: 'new/name', slug: 'new-name', repo_lessons: [], shelf_descriptions: {}, dropped: 0 };
    apply(out);
    expect(JSON.parse(readFileSync(join(run, 'progress.json'), 'utf8')).queue).toEqual([]);
  });

  it('apply_batch records the repository shelves it wrote in written-shelves.json, not promotions or dry-runs', () => {
    const out = batch({ promote: [promo('code-review', ['a/a', 'b/b', 'c/c'])] });
    out.repos[0].repo_lessons = lessons(['patch-author@foo-bar', 'code-review@foo-bar']);
    apply(out, ['--dry-run', '--min-code-review-lessons', '1']);
    expect(existsSync(join(run, 'written-shelves.json'))).toBe(false);
    apply(out, ['--min-code-review-lessons', '1']);
    expect(JSON.parse(readFileSync(join(run, 'written-shelves.json'), 'utf8'))).toEqual(['code-review@foo-bar', 'patch-author@foo-bar']);
    apply(out, ['--min-code-review-lessons', '1']);
    expect(JSON.parse(readFileSync(join(run, 'written-shelves.json'), 'utf8'))).toHaveLength(2);
  });

  it('apply_batch never writes a repository lesson to a shelf that existed before the run', () => {
    const out = batch();
    out.repos[0].repo_lessons = lessons(['patch-author@foo-bar', 'code-review@foo-bar']);
    writeJson(join(run, 'preexisting-shelves.json'), ['patch-author@foo-bar.md']);
    const r = apply(out, ['--min-code-review-lessons', '1']);
    expect(r.stdout).toMatch(/NOT-ADDED patch-author@foo-bar skipped: pre-existing shelf/);
    expect(nbAdds()).toEqual(['code-review@foo-bar']);
    expect(JSON.parse(readFileSync(join(run, 'written-shelves.json'), 'utf8'))).toEqual(['code-review@foo-bar']);
  });

  it('apply_batch drops, without registering, a repository whose every shelf pre-existed, and refuses to run without the snapshot', () => {
    writeJson(join(run, 'preexisting-shelves.json'), ['patch-author@foo-bar']);
    const r = apply(batch());
    expect(r.stdout).toMatch(/SKIPPED \(every shelf already existed/);
    expect(nbAdds()).toEqual([]);
    expect(existsSync(join(run, 'written-shelves.json'))).toBe(false);
    expect(existsSync(registry)).toBe(false);
    expect(JSON.parse(readFileSync(join(run, 'progress.json'), 'utf8')).queue).toEqual([]);
    rmSyncSafe(join(run, 'preexisting-shelves.json'));
    const missing = apply(batch());
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toMatch(/preexisting-shelves.json is missing/);
    expect(apply(batch(), ['--dry-run']).status).toBe(0);
  });

  describe('distill phase', () => {
    const rd = (p) => JSON.parse(readFileSync(p, 'utf8'));
    const shelfFile = (name, entries) => writeJson(join(root, `${name}.json`), entries);
    const entries = (...texts) => texts.map((text, i) => ({ id: `e${i}`, score: 0, text }));

    describe('build_corpus and cluster_lessons', () => {
      beforeEach(() => {
        writeJson(join(run, 'progress.json'), { queue: [], processed: { 'a/alpha': {}, 'b/beta': {}, 'c/gamma': {} }, generic_pool: [{ lesson: 'Pool lesson about locks.', shelf: 'patch-author', repo: 'a/alpha' }] });
        for (const [slug, text] of [['a-alpha', 'Hold the mutex while reading the shared cache.'], ['b-beta', 'Hold the mutex while updating the shared cache.'], ['c-gamma', 'Never hold the mutex across an await of the shared cache.']]) {
          shelfFile(`patch-author@${slug}`, entries(text, `${text} Second.`));
        }
        shelfFile('patch-author', entries('operator private lesson'));
        writeJson(join(run, 'written-shelves.json'), ['patch-author@a-alpha', 'patch-author@b-beta', 'patch-author@c-gamma']);
      });

      it('builds corpus and slices from the written shelves, with unknown language falling back to other', () => {
        const r = py('build_corpus.py', ['--run-dir', run]);
        expect(r.status).toBe(0);
        const rows = readFileSync(join(run, 'distill', 'corpus.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        expect(rows).toHaveLength(7);
        expect(rows.find((x) => x.uid === 'patch-author@a-alpha:e0')).toMatchObject({ repo: 'a/alpha', lang: 'unknown', eco: 'other' });
        expect(rows.filter((x) => x.eco === 'pool').map((x) => x.uid)).toEqual(['pool:0']);
        expect(existsSync(join(run, 'distill', 'slice-other.txt'))).toBe(true);
        expect(rows.some((x) => x.text.includes('operator private'))).toBe(false);
      });

      it('refuses a shelf that is not in written-shelves.json', () => {
        const f = join(root, 'shelves.json');
        writeJson(f, ['patch-author@a-alpha', 'patch-author']);
        const r = py('build_corpus.py', ['--run-dir', run, '--shelves-file', f]);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/did not write.*patch-author\s*$/);
        expect(existsSync(join(run, 'distill', 'corpus.jsonl'))).toBe(false);
      });

      it('selects shelves by registry run id, and refuses to run without written-shelves.json', () => {
        py('registry.py', ['--registry', registry, 'add', 'a/alpha', '--run', '20260101T000000Z']);
        py('registry.py', ['--registry', registry, 'add', 'b/beta', '--run', '20250101T000000Z']);
        const r = py('build_corpus.py', ['--run-dir', run, '--registry', registry, '--since-run', '20260101T000000Z']);
        expect(r.stdout).toMatch(/from 1 shelves/);
        const bare = join(root, 'bare');
        mkdirSync(bare);
        expect(py('build_corpus.py', ['--run-dir', bare]).status).not.toBe(0);
      });

      // Two blocking python runs (scikit-learn import alone takes seconds on a loaded host).
      it.skipIf(!hasSklearn)('clusters the corpus into clusters.txt', { timeout: 90_000 }, () => {
        py('build_corpus.py', ['--run-dir', run]);
        const r = py('cluster_lessons.py', ['--run-dir', run, '--min-repos', '3', '--threshold', '1.1']);
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/clusters: \d+ written/);
        expect(existsSync(join(run, 'distill', 'clusters.txt'))).toBe(true);
      });
    });

    describe('apply_general', () => {
      const generalFile = () => join(root, 'general-shelves.json');
      const corpusRows = ['a/a', 'b/b', 'c/c', 'd/d'].map((repo, i) => ({ uid: `u${i}`, repo, text: 'x' }));
      beforeEach(() => {
        mkdirSync(join(run, 'distill'), { recursive: true });
        writeFileSync(join(run, 'distill', 'corpus.jsonl'), corpusRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      });
      const gen = (lessons, checks, extra = {}) => ({ shelves: [{ name: 'new-traps', description: 'Reviewing things.' }, { name: 'operator-notes', description: 'x' }], lessons, checks, dropped: [], candidateCount: 9, ...extra });
      const L = (id, shelf, uids, lesson = `General lesson ${id}.`) => ({ id, shelf, lesson, uids });
      const K = (id, verdict = 'KEEP', extra = {}) => ({ id, verdict, why: 'ok', ...extra });
      const general = (result, args = []) => {
        const f = join(root, 'wf.json');
        writeJson(f, { result });
        return py('apply_general.py', [f, '--run-dir', run, '--general-shelves', generalFile(), '--min-shelf-lessons', '1', ...args]);
      };

      it('is a dry-run by default: no nb write, final-lessons.json written with applied=false', () => {
        const r = general(gen([L('L1', 'new-traps', ['u0', 'u1', 'u2'])], [K('L1')]));
        expect(r.status).toBe(0);
        expect(nbLog()).not.toMatch(/^(add|describe)/m);
        const f = rd(join(run, 'final-lessons.json'));
        expect(f.applied).toBe(false);
        expect(f.shelves['new-traps']).toHaveLength(1);
      });

      it('accepts a new shelf and refuses an existing foreign shelf', () => {
        shelfFile('operator-notes', entries('private'));
        writeFileSync(join(root, 'operator-notes.md'), 'private');
        const r = general(gen([L('L1', 'new-traps', ['u0', 'u1', 'u2']), L('L2', 'operator-notes', ['u0', 'u1', 'u2'])], [K('L1'), K('L2')]), ['--apply']);
        expect(r.stdout).toMatch(/REJECT L2 operator-notes: shelf already exists/);
        expect(nbAdds()).toEqual(['new-traps']);
        expect(nbLog()).toMatch(/describe new-traps -/);
        expect(rd(generalFile())).toEqual(['new-traps']);
        expect(rd(join(run, 'final-lessons.json')).applied).toBe(true);
      });

      it('treats a shelf listed in preexisting-shelves.json as existing even when nb reports it empty', () => {
        writeJson(join(run, 'preexisting-shelves.json'), ['operator-notes.md']);
        const r = general(gen([L('L1', 'new-traps', ['u0', 'u1', 'u2']), L('L2', 'operator-notes', ['u0', 'u1', 'u2'])], [K('L1'), K('L2')]), ['--apply']);
        expect(r.stdout).toMatch(/REJECT L2 operator-notes: shelf already exists/);
        expect(nbAdds()).toEqual(['new-traps']);
        expect(nbLog()).not.toMatch(/describe operator-notes/);
      });

      it('with --apply, refuses to run without the snapshot or when nb show fails', () => {
        const result = gen([L('L1', 'new-traps', ['u0', 'u1', 'u2'])], [K('L1')]);
        rmSyncSafe(join(run, 'preexisting-shelves.json'));
        let r = general(result, ['--apply']);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/preexisting-shelves.json is missing/);
        writeJson(join(run, 'preexisting-shelves.json'), []);
        writeFileSync(join(root, 'bin', 'nb'), '#!/bin/sh\nexit 2\n');
        r = general(result, ['--apply']);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toMatch(/REFUSED: nb show new-traps failed/);
        expect(nbAdds()).toEqual([]);
      });

      it('rejects a lesson with 2 supporting repos, honours skeptic DROP and bad_uids', () => {
        const r = general(gen([
          L('L1', 'new-traps', ['u0', 'u1']),
          L('L2', 'new-traps', ['u0', 'u1', 'u2']),
          L('L3', 'new-traps', ['u0', 'u1', 'u2', 'u3']),
          L('L4', 'new-traps', ['u0', 'u1', 'u2', 'u3']),
          L('L5', 'new-traps', ['u0', 'u1', 'u2']),
        ], [K('L1'), K('L2', 'DROP'), K('L3', 'KEEP', { bad_uids: ['u3', 'u2'] }), K('L4', 'REWORD', { reword: 'Reworded lesson.', bad_uids: ['u3'] })]));
        expect(r.stdout).toMatch(/REJECT L1 .*support 2 distinct repos/);
        expect(r.stdout).toMatch(/REJECT L2 .*skeptic DROP/);
        expect(r.stdout).toMatch(/REJECT L3 .*support 2 distinct repos/);
        expect(r.stdout).toMatch(/REJECT L5 .*no skeptic verdict/);
        const f = rd(join(run, 'final-lessons.json'));
        expect(f.shelves['new-traps'].map((x) => [x.id, x.text])).toEqual([['L4', 'Reworded lesson.']]);
      });

      it('skips a new shelf with fewer than --min-shelf-lessons lessons', () => {
        const r = general(gen([L('L1', 'new-traps', ['u0', 'u1', 'u2'])], [K('L1')]), ['--min-shelf-lessons', '4']);
        expect(r.stdout).toMatch(/new shelf would hold only 1 lessons, need 4/);
        expect(rd(join(run, 'final-lessons.json')).shelves).toEqual({});
      });

      it('adds to an earlier general shelf but refuses what would exceed the line limit, without evicting', () => {
        shelfFile('rust-traps', entries('one', 'two'));
        writeFileSync(join(root, 'rust-traps.md'), 'x');
        writeJson(generalFile(), ['rust-traps']);
        const r = general(gen([L('L1', 'rust-traps', ['u0', 'u1', 'u2']), L('L2', 'rust-traps', ['u0', 'u1', 'u2'])], [K('L1'), K('L2')]), ['--apply', '--max-shelf-lines', '3']);
        expect(r.stdout).toMatch(/REJECT L2 rust-traps: would exceed 3 lines/);
        expect(nbAdds()).toEqual(['rust-traps']);
        expect(nbLog()).not.toMatch(/describe rust-traps/);
      });
    });

    describe('archive_shelves', () => {
      let nbrepo, arc;
      const git = (...a) => spawnSync('git', ['-C', nbrepo, ...a], { encoding: 'utf8', env });
      const archive = (args = []) => py('archive_shelves.py', ['--run-dir', run, '--archive-dir', arc, '--notebooks-dir', nbrepo, ...args]);
      beforeEach(() => {
        nbrepo = join(root, 'nbrepo');
        arc = join(root, 'archive');
        mkdirSync(nbrepo);
        env = { ...env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
        git('init', '-q');
        writeFileSync(join(nbrepo, 'patch-author@a-alpha.md'), 'alpha lessons\n');
        writeFileSync(join(nbrepo, 'code-review@a-alpha.md'), 'alpha review\n');
        writeFileSync(join(nbrepo, 'patch-author.md'), 'operator private\n');
        writeFileSync(join(nbrepo, 'patch-author@my-own-repo.md'), 'my own repo\n');
        git('add', '-A');
        git('commit', '-q', '-m', 'init');
        writeJson(join(run, 'written-shelves.json'), ['patch-author@a-alpha', 'code-review@a-alpha']);
        writeJson(join(run, 'preexisting-shelves.json'), ['patch-author', 'patch-author@my-own-repo']);
        writeJson(join(run, 'final-lessons.json'), { applied: true, shelves: {} });
        mkdirSync(join(run, 'distill'), { recursive: true });
        writeFileSync(join(run, 'distill', 'corpus.jsonl'), '{}\n');
      });

      it('refuses when a listed shelf existed before the run, or the distillation was not applied', () => {
        writeJson(join(run, 'preexisting-shelves.json'), ['patch-author', 'patch-author@a-alpha.md']);
        let r = archive(['--apply']);
        expect(r.status).toBe(1);
        expect(r.stderr).toMatch(/existed before the run.*patch-author@a-alpha/);
        expect(existsSync(join(nbrepo, 'patch-author@a-alpha.md'))).toBe(true);
        writeJson(join(run, 'preexisting-shelves.json'), []);
        writeJson(join(run, 'final-lessons.json'), { applied: false });
        r = archive(['--apply']);
        expect(r.stderr).toMatch(/dry-run/);
        rmSyncSafe(join(run, 'final-lessons.json'));
        expect(archive(['--apply']).stderr).toMatch(/final-lessons.json is missing/);
        expect(existsSync(arc)).toBe(false);
      });

      it('dry-run changes nothing', () => {
        const r = archive();
        expect(r.status).toBe(0);
        expect(r.stdout).toMatch(/2 shelf files to archive/);
        expect(existsSync(arc)).toBe(false);
        expect(existsSync(join(nbrepo, 'patch-author@a-alpha.md'))).toBe(true);
      });

      it('in a git repo removes only the listed files in one commit and leaves the others byte-identical', () => {
        const before = git('rev-list', '--count', 'HEAD').stdout.trim();
        const r = archive(['--apply']);
        expect(r.status).toBe(0);
        expect(readdirSync(nbrepo).filter((f) => f.endsWith('.md')).sort()).toEqual(['patch-author.md', 'patch-author@my-own-repo.md']);
        expect(readFileSync(join(nbrepo, 'patch-author.md'), 'utf8')).toBe('operator private\n');
        expect(readFileSync(join(nbrepo, 'patch-author@my-own-repo.md'), 'utf8')).toBe('my own repo\n');
        expect(Number(git('rev-list', '--count', 'HEAD').stdout.trim())).toBe(Number(before) + 1);
        expect(git('status', '--porcelain').stdout).toBe('');
        expect(readFileSync(join(arc, 'shelves', 'patch-author@a-alpha.md'), 'utf8')).toBe('alpha lessons\n');
        expect(readFileSync(join(arc, 'README.md'), 'utf8')).toMatch(/Restore one repository/);
        expect(existsSync(join(arc, 'corpus.jsonl'))).toBe(true);
        expect(existsSync(join(arc, 'final-lessons.json'))).toBe(true);
      });

      it('deletes plainly when the notebooks directory is not a git repository', () => {
        rmSyncSafe(join(nbrepo, '.git'), true);
        expect(archive(['--apply']).status).toBe(0);
        expect(existsSync(join(nbrepo, 'patch-author@a-alpha.md'))).toBe(false);
        expect(existsSync(join(nbrepo, 'patch-author.md'))).toBe(true);
      });
    });
  });
});
