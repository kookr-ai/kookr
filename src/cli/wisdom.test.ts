// Tests for the `wisdom` read-path CLI (issue #4316, M1). All fixtures are
// synthetic and live in temp dirs; no real store is ever read.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { resolveStoreDir, runWisdomCli } from './wisdom.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'kookr-wisdom-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const SRC3 = [
  { kind: 'lesson', ref: 'a', task: 't1' },
  { kind: 'notebook', ref: 'b', task: 't2' },
  { kind: 'correction', ref: 'c', task: 't3' },
];

function yamlOf(o: Record<string, unknown>): string { return JSON.stringify(o); } // JSON is valid YAML

function write(layer: string, id: string, fm: Record<string, unknown>, body = ''): void {
  mkdirSync(join(dir, layer), { recursive: true });
  writeFileSync(join(dir, layer, `${id}.md`), `---\n${yamlOf(fm)}\n---\n${body}\n`);
}

function entry(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'w-alpha', kind: 'technique', claim: 'Run the narrow test before the full suite',
    applies_when: 'a change touches one module', fails_when: 'the change alters shared fixtures',
    opposite: { text: 'Run everything first', cue: 'shared fixtures changed' },
    triggers: ['commit'], tags: ['testing'], sources: SRC3, status: 'active',
    created: '2026-01-01', updated: '2026-01-02', ...over,
  };
}

function run(args: string[], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  let out = ''; let err = '';
  const code = runWisdomCli(args, {
    env: { KOOKR_WISDOM_DIR: dir, ...env },
    io: { out: (s) => { out += s + '\n'; }, err: (s) => { err += s + '\n'; } },
    now: () => new Date('2026-03-04T05:06:07.000Z'),
  });
  return { code, out, err };
}

function validateJson(extra: string[] = []) {
  const r = run(['validate', '--json', ...extra]);
  return { code: r.code, ...JSON.parse(r.out) as { errors: { file: string; message: string }[]; warnings: { file: string; message: string }[] } };
}

function seed(): void {
  write('techniques', 'w-alpha', entry());
  write('values', 'w-beta', entry({ id: 'w-beta', kind: 'value', claim: 'Prefer small reversible steps', applies_when: 'a deploy is risky', triggers: ['merge', 'plan'], tags: ['deploy', 'testing'] }));
  write('core', 'w-core', entry({ id: 'w-core', kind: 'core', claim: 'Never fabricate results', applies_when: 'reporting any outcome', triggers: ['any'], tags: [], opposite: undefined, status: 'candidate' }));
  write('precedents', 'p-one', { id: 'p-one', situation: 'speed vs safety', ruling: 'win', winner: 'w-alpha', loser: 'w-beta', cue: 'blast radius', created: '2026-02-01', sources: SRC3 });
}

describe('validate', () => {
  it('accepts a valid store', () => {
    seed();
    const r = validateJson();
    expect(r.code).toBe(0);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('treats a missing store directory as a note, exit 0', () => {
    rmSync(dir, { recursive: true });
    const r = run(['validate']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('does not exist');
  });

  it.each([
    ['schema violation', 'techniques', 'w-alpha', entry({ claim: undefined }), 'claim is required'],
    ['claim too long', 'techniques', 'w-alpha', entry({ claim: 'x'.repeat(301) }), 'max 300'],
    ['layer/kind mismatch', 'values', 'w-alpha', entry(), 'does not match layer'],
    ['filename mismatch', 'techniques', 'w-other', entry(), 'does not match filename'],
    ['bad id pattern', 'techniques', 'W_bad', entry({ id: 'W_bad' }), 'must match'],
    ['empty triggers', 'techniques', 'w-alpha', entry({ triggers: [] }), 'triggers'],
    ['bad trigger', 'techniques', 'w-alpha', entry({ triggers: ['nope'] }), 'trigger "nope"'],
    ['bad source kind', 'techniques', 'w-alpha', entry({ sources: [{ kind: 'x', ref: 'r' }] }), 'sources[0].kind'],
    ['bad date', 'techniques', 'w-alpha', entry({ created: 'yesterday' }), 'created'],
    ['missing opposite cue', 'techniques', 'w-alpha', entry({ opposite: { text: 't' } }), 'opposite.cue'],
    ['impossible date', 'techniques', 'w-alpha', entry({ created: '2026-02-30' }), 'created must be an ISO date'],
    ['impossible updated date', 'techniques', 'w-alpha', entry({ updated: '2026-13-01' }), 'updated must be an ISO date'],
    ['bogus status', 'techniques', 'w-alpha', entry({ status: 'bogus' }), 'status must be one of'],
    ['non-string source task', 'techniques', 'w-alpha', entry({ sources: [{ kind: 'lesson', ref: 'r', task: 5 }] }), 'sources[0].task must be a string'],
    ['non-string opposite.entry', 'techniques', 'w-alpha', entry({ opposite: { text: 't', cue: 'c', entry: 5 } }), 'opposite.entry must be a string id'],
    ['bad precedent ruling', 'precedents', 'p-x', { id: 'p-x', situation: 's', ruling: 'bogus', cue: 'c', created: '2026-01-01', sources: [] }, 'ruling must be one of win|draw|open'],
    ['dangling opposite.entry', 'techniques', 'w-alpha', entry({ opposite: { text: 't', cue: 'c', entry: 'w-ghost' } }), 'does not exist'],
  ])('reports %s', (_n, layer, id, fm, msg) => {
    write(layer, id, fm);
    const r = validateJson();
    expect(r.code).toBe(1);
    expect(r.errors.map((e) => e.message).join('\n')).toContain(msg);
  });

  it('reports duplicate ids across layers', () => {
    write('techniques', 'w-alpha', entry());
    write('values', 'w-alpha', entry({ kind: 'value' }));
    const r = validateJson();
    expect(r.code).toBe(1);
    expect(r.errors.some((e) => e.message.includes('duplicate id'))).toBe(true);
  });

  it('reports unparseable YAML', () => {
    mkdirSync(join(dir, 'techniques'));
    writeFileSync(join(dir, 'techniques', 'w-bad.md'), '---\nid: [unclosed\n---\n');
    const r = validateJson();
    expect(r.code).toBe(1);
    expect(r.errors[0].message).toContain('unparseable YAML');
  });

  it('allows a core entry without opposite text/cue', () => {
    write('core', 'w-core', entry({ id: 'w-core', kind: 'core', opposite: undefined }));
    expect(validateJson().code).toBe(0);
  });

  it('requires winner/loser on a win precedent and checks they exist', () => {
    write('techniques', 'w-alpha', entry());
    write('precedents', 'p-a', { id: 'p-a', situation: 's', ruling: 'win', cue: 'c', created: '2026-01-01', sources: [] });
    write('precedents', 'p-b', { id: 'p-b', situation: 's', ruling: 'win', winner: 'w-alpha', loser: 'w-ghost', cue: 'c', created: '2026-01-01', sources: [] });
    write('precedents', 'p-c', { id: 'p-c', situation: 's', ruling: 'draw', cue: 'c', created: '2026-01-01', sources: [] });
    const msgs = validateJson().errors.map((e) => `${e.file}: ${e.message}`);
    expect(msgs.some((m) => m.startsWith('precedents/p-a.md') && m.includes('winner is required'))).toBe(true);
    expect(msgs.some((m) => m.startsWith('precedents/p-b.md') && m.includes('loser "w-ghost" does not exist'))).toBe(true);
    expect(msgs.some((m) => m.startsWith('precedents/p-c.md'))).toBe(false);
  });

  describe('source-count warnings', () => {
    it('warns on fewer than 3 sources, exit 0; --strict makes it exit 1', () => {
      write('techniques', 'w-alpha', entry({ sources: SRC3.slice(0, 2) }));
      const r = validateJson();
      expect(r.code).toBe(0);
      expect(r.warnings[0].message).toContain('2 source(s)');
      const s = validateJson(['--strict']);
      expect(s.code).toBe(1);
      expect(s.errors.length).toBe(1);
      expect(s.warnings).toEqual([]);
    });

    it('warns when sources come from fewer than 2 distinct tasks', () => {
      write('values', 'w-beta', entry({ id: 'w-beta', kind: 'value', sources: SRC3.map((s) => ({ ...s, task: 't1' })) }));
      const r = validateJson();
      expect(r.code).toBe(0);
      expect(r.warnings.map((w) => w.message).join()).toContain('1 distinct task');
    });

    it('counts all wisdom-kb sources as one in total', () => {
      const kb = [1, 2, 3].map((i) => ({ kind: 'wisdom-kb', ref: `k${i}`, task: `t${i}` }));
      write('techniques', 'w-alpha', entry({ sources: kb }));
      const r = validateJson();
      expect(r.warnings.map((w) => w.message).join()).toContain('1 source(s)');
      // two real sources + many kb sources = 3, no count warning
      write('techniques', 'w-alpha', entry({ sources: [...kb, { kind: 'lesson', ref: 'a', task: 'x' }, { kind: 'lesson', ref: 'b', task: 'y' }] }));
      expect(validateJson().warnings).toEqual([]);
    });

    it('adds at most one task from wisdom-kb sources (kb adds exactly one)', () => {
      const lessons = [1, 2, 3].map((i) => ({ kind: 'lesson', ref: `l${i}`, task: 't1' }));
      const kb = ['t2', 't3', 't4'].map((t) => ({ kind: 'wisdom-kb', ref: `k${t}`, task: t }));
      // t1 + one kb task (t2) = 2 distinct tasks: no task warning. Dropping the kb task would warn.
      write('techniques', 'w-alpha', entry({ sources: [...lessons, ...kb] }));
      expect(validateJson().warnings.map((w) => w.message).join()).not.toContain('distinct task');
      // No real task: kb contributes exactly one task, so 1 distinct task (warns). Adding all kb tasks would not.
      const untasked = [1, 2, 3].map((i) => ({ kind: 'lesson', ref: `u${i}` }));
      write('techniques', 'w-alpha', entry({ sources: [...untasked, ...kb] }));
      expect(validateJson().warnings.map((w) => w.message).join()).toContain('1 distinct task');
    });

    it('never warns for an active core entry with few sources', () => {
      write('core', 'w-core', entry({ id: 'w-core', kind: 'core', opposite: undefined, sources: [] }));
      expect(validateJson().warnings).toEqual([]);
    });

    it('does not warn for candidate entries', () => {
      write('techniques', 'w-alpha', entry({ status: 'candidate', sources: [] }));
      expect(validateJson().warnings).toEqual([]);
    });
  });

  it('prints human output with counts', () => {
    seed();
    const r = run(['validate']);
    expect(r.out).toContain('4 file(s) checked: 0 error(s), 0 warning(s)');
  });
});

describe('list and show', () => {
  it('lists with layer and status filters', () => {
    seed();
    const all = JSON.parse(run(['list', '--json']).out);
    expect(all.map((e: { id: string }) => e.id).sort()).toEqual(['p-one', 'w-alpha', 'w-beta', 'w-core']);
    expect(JSON.parse(run(['list', '--layer', 'values', '--json']).out).map((e: { id: string }) => e.id)).toEqual(['w-beta']);
    expect(JSON.parse(run(['list', '--status', 'candidate', '--json']).out).map((e: { id: string }) => e.id)).toEqual(['w-core']);
    expect(run(['list', '--layer', 'bogus']).code).toBe(2);
  });

  it('prints list rows tab-separated: id, layer, kind, status, claim', () => {
    seed();
    const lines = run(['list', '--layer', 'techniques']).out.trim().split('\n');
    expect(lines).toEqual(['w-alpha\ttechniques\ttechnique\tactive\tRun the narrow test before the full suite']);
  });

  it('shows an entry in human and JSON form', () => {
    seed();
    const h = run(['show', 'w-alpha']);
    expect(h.code).toBe(0);
    expect(h.out).toContain('w-alpha [technique]');
    expect(h.out).toContain('opposite: Run everything first');
    expect(JSON.parse(run(['show', 'w-alpha', '--json']).out).claim).toContain('narrow test');
    expect(run(['show', 'p-one']).out).toContain('w-alpha beats w-beta');
  });

  it('exits 1 for an unknown id', () => {
    seed();
    const r = run(['show', 'w-nope']);
    expect(r.code).toBe(1);
    expect(r.err).toContain('no entry');
  });
});

describe('lookup', () => {
  function ids(args: string[]): { id: string; score: number }[] {
    return JSON.parse(run(['lookup', ...args, '--json', '--no-log']).out);
  }

  it('scores claim/applies_when tokens plus 2x tag matches, sorted by score', () => {
    write('techniques', 'w-a', entry({ id: 'w-a', claim: 'alpha bravo', applies_when: 'charlie', tags: [] }));
    write('techniques', 'w-b', entry({ id: 'w-b', claim: 'alpha', applies_when: 'x', tags: ['bravo'] }));
    // query tokens: alpha, bravo, charlie. w-a = 3. w-b = alpha(1) + bravo tag(2) = 3
    write('techniques', 'w-c', entry({ id: 'w-c', claim: 'alpha', applies_when: 'x', tags: [] }));
    const r = ids(['alpha bravo charlie']);
    expect(r.map((x) => [x.id, x.score])).toEqual([['w-a', 3], ['w-b', 3], ['w-c', 1]]);
  });

  it('ranks a higher score above a lower one even when the id sorts later', () => {
    write('techniques', 'w-0', entry({ id: 'w-0', claim: 'alpha', applies_when: 'x', tags: [] }));
    write('techniques', 'w-z', entry({ id: 'w-z', claim: 'alpha bravo charlie', applies_when: 'x', tags: [] }));
    expect(ids(['alpha bravo charlie']).map((x) => [x.id, x.score])).toEqual([['w-z', 3], ['w-0', 1]]);
  });

  it('lowercases tags before matching', () => {
    write('techniques', 'w-a', entry({ claim: 'unrelated words', applies_when: 'x', tags: ['Testing'] }));
    expect(ids(['testing']).map((x) => [x.id, x.score])).toEqual([['w-alpha', 2]]);
  });

  it('breaks ties by id', () => {
    write('techniques', 'w-z', entry({ id: 'w-z', claim: 'gamma', tags: [] }));
    write('techniques', 'w-m', entry({ id: 'w-m', claim: 'gamma', tags: [] }));
    expect(ids(['gamma']).map((x) => x.id)).toEqual(['w-m', 'w-z']);
  });

  it('drops short tokens and stopwords, and counts each query token once', () => {
    write('techniques', 'w-a', entry({ claim: 'with the testing testing', applies_when: 'zz', tags: [] }));
    expect(ids(['the with zz']).length).toBe(0);
    expect(ids(['testing testing testing'])[0].score).toBe(1);
  });

  it('considers only active entries plus every core entry', () => {
    write('techniques', 'w-cand', entry({ id: 'w-cand', claim: 'delta', status: 'candidate' }));
    write('techniques', 'w-ret', entry({ id: 'w-ret', claim: 'delta', status: 'retired' }));
    write('techniques', 'w-act', entry({ id: 'w-act', claim: 'delta' }));
    write('core', 'w-core', entry({ id: 'w-core', kind: 'core', claim: 'delta', status: 'candidate', opposite: undefined }));
    expect(ids(['delta']).map((x) => x.id)).toEqual(['w-act', 'w-core']);
  });

  it('filters by --point, keeping entries with that trigger or any', () => {
    write('techniques', 'w-c', entry({ id: 'w-c', claim: 'epsilon', triggers: ['commit'] }));
    write('techniques', 'w-m', entry({ id: 'w-m', claim: 'epsilon', triggers: ['merge'] }));
    write('techniques', 'w-any', entry({ id: 'w-any', claim: 'epsilon', triggers: ['any'] }));
    expect(ids(['epsilon']).length).toBe(3);
    expect(ids(['epsilon', '--point', 'commit']).map((x) => x.id)).toEqual(['w-any', 'w-c']);
    expect(run(['lookup', 'epsilon', '--point', 'bogus']).code).toBe(2);
  });

  it('defaults to 3 results and clamps --limit to 3', () => {
    for (const n of ['a', 'b', 'c', 'd', 'e']) write('techniques', `w-${n}`, entry({ id: `w-${n}`, claim: 'zeta' }));
    expect(ids(['zeta']).length).toBe(3);
    expect(ids(['zeta', '--limit', '10']).length).toBe(3);
    expect(ids(['zeta', '--limit', '2']).length).toBe(2);
    expect(run(['lookup', 'zeta', '--limit', '0']).code).toBe(2);
  });

  it('prints a clear no-match line, and an empty list in JSON, exit 0', () => {
    seed();
    const h = run(['lookup', 'quantum chromodynamics', '--no-log']);
    expect(h.code).toBe(0);
    expect(h.out.trim()).toBe('no matching entry');
    expect(JSON.parse(run(['lookup', 'quantum', '--json', '--no-log']).out)).toEqual([]);
  });

  it('renders compact human output with applies/fails/opposite/cue', () => {
    seed();
    const out = run(['lookup', 'narrow test', '--no-log']).out;
    expect(out).toContain('w-alpha [technique, score 2]');
    expect(out).toContain('applies: a change touches one module');
    expect(out).toContain('fails: the change alters shared fixtures');
    expect(out).toContain('opposite: Run everything first');
    expect(out).toContain('cue: shared fixtures changed');
  });

  describe('log', () => {
    const logPath = () => join(dir, 'lookups.jsonl');

    it('appends one JSON line with the documented fields', () => {
      seed();
      run(['lookup', 'x'.repeat(500) + ' narrow', '--role', 'hook', '--point', 'commit'], { KOOKR_TASK_ID: 'task-9', KOOKR_REPO_SLUG: 'o-r' });
      run(['lookup', 'narrow test']);
      const lines = readFileSync(logPath(), 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
      expect(lines.length).toBe(2);
      expect(lines[0]).toEqual({
        ts: '2026-03-04T05:06:07.000Z', task: 'task-9', repo: 'o-r', role: 'hook', point: 'commit',
        query: ('x'.repeat(500) + ' narrow').slice(0, 400), returned: [{ id: 'w-alpha', score: 1 }],
      });
      expect(lines[1]).toMatchObject({ task: null, repo: null, role: null, point: null, returned: [{ id: 'w-alpha', score: 2 }] });
    });

    it('does not log with --no-log', () => {
      seed();
      run(['lookup', 'narrow', '--no-log']);
      expect(existsSync(logPath())).toBe(false);
    });

    it('fails open when the log cannot be written', () => {
      seed();
      mkdirSync(logPath()); // appending to a directory throws EISDIR
      const r = run(['lookup', 'narrow test']);
      expect(r.code).toBe(0);
      expect(r.out).toContain('w-alpha');
    });
  });

  it('on a missing store: no match, exit 0, and creates nothing', () => {
    rmSync(dir, { recursive: true });
    const r = run(['lookup', 'anything']);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('no matching entry');
    expect(existsSync(dir)).toBe(false);
  });
});

describe('resolveStoreDir', () => {
  it('defaults to ~/.kookr/wisdom and honours KOOKR_WISDOM_DIR', () => {
    expect(resolveStoreDir({})).toBe(join(homedir(), '.kookr', 'wisdom'));
    expect(resolveStoreDir({ KOOKR_WISDOM_DIR: '/x/y' })).toBe('/x/y');
  });
});

describe('cli misc', () => {
  it('documents all commands in --help', () => {
    const r = run(['--help']);
    for (const c of ['validate', 'list', 'show', 'lookup', '--strict', '--no-log', '--point']) expect(r.out).toContain(c);
  });
  it('rejects unknown commands and options', () => {
    expect(run(['frobnicate']).code).toBe(2);
    expect(run(['list', '--wat']).code).toBe(2);
  });
});

describe('bin/wisdom shim (spawned process)', () => {
  const shim = join(process.cwd(), 'bin', 'wisdom');
  const sh = (args: string[]) => spawnSync(shim, args, { env: { ...process.env, KOOKR_WISDOM_DIR: dir }, encoding: 'utf-8' });

  it('runs validate, lookup and show end to end with exit codes', () => {
    seed();
    expect(sh(['validate']).status).toBe(0);
    const l = sh(['lookup', 'narrow test', '--point', 'commit', '--no-log']);
    expect(l.status).toBe(0);
    expect(l.stdout).toContain('w-alpha [technique');
    expect(l.stderr).toBe('');
    expect(sh(['show', 'w-missing']).status).toBe(1);
    write('techniques', 'w-broken', entry({ id: 'w-broken', claim: undefined }));
    expect(sh(['validate']).status).toBe(1);
  });

  it('prints help', () => {
    const r = sh(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('wisdom lookup');
  });
});
