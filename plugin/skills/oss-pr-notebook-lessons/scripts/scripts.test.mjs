// Tests for the oss-pr-notebook-lessons helper scripts. They run the real Python scripts with a
// fake `nb` first on PATH, so no real notebook is ever touched. The fake keeps shelves as JSON
// files under NB_DIR, logs every call to nb-calls.log, and evicts the lowest-scored entry when a
// shelf holds 2 entries, which mimics the real 50-line cap.
import { describe, expect, it, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
    print(json.dumps({'shelf': sys.argv[2], 'entries': load(sys.argv[2]), 'exists': True}))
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
    env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, NB_DIR: root };
    registry = join(root, 'registry.json');
    run = join(root, 'run');
    mkdirSync(join(run, 'dumps'), { recursive: true });
    writeJson(join(run, 'progress.json'), { queue: ['Foo/Bar'], processed: {}, generic_pool: [] });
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
});
