// Tests for the `bin/wisdom` shim (issue #4316). Kookr no longer vendors the
// wisdom CLI: bin/wisdom.js runs the published `agent-wisdom` package and only
// pins Kookr's defaults (store location, lookup-log task and repo). The package's
// own behavior is tested in the package; these tests spawn the real shim against
// synthetic stores in temp directories and never touch ~/.kookr/wisdom.
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const BIN = join(process.cwd(), 'bin', 'wisdom');
const SOURCES = [
  { kind: 'lesson', ref: 'a', task: 't1' },
  { kind: 'notebook', ref: 'b', task: 't2' },
  { kind: 'correction', ref: 'c', task: 't3' },
];

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kookr-wisdom-bin-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Write one synthetic technique entry (JSON is valid YAML) under `store`. */
function seedStore(store: string, id = 'w-alpha'): void {
  mkdirSync(join(store, 'techniques'), { recursive: true });
  const fm = {
    id, kind: 'technique', claim: 'Run the narrow test before the full suite',
    applies_when: 'a change touches one module', fails_when: 'the change alters shared fixtures',
    opposite: { text: 'Run everything first', cue: 'shared fixtures changed' },
    triggers: ['commit'], tags: ['testing'], sources: SOURCES, status: 'active',
    created: '2026-01-01', updated: '2026-01-02',
  };
  writeFileSync(join(store, 'techniques', `${id}.md`), `---\n${JSON.stringify(fm)}\n---\n`);
}

/** Run `bin/wisdom` with a clean environment: only PATH, a temp HOME, and `env`. */
function wisdom(args: string[], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const r = spawnSync(BIN, args, {
    env: { PATH: process.env.PATH ?? '', HOME: join(root, 'home'), ...env },
    encoding: 'utf-8',
  });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

const QUERY = ['lookup', 'narrow test before the full suite', '--point', 'commit'];

function logLines(store: string): Array<Record<string, unknown>> {
  return readFileSync(join(store, 'lookups.jsonl'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
}

describe('bin/wisdom store location', () => {
  test('uses KOOKR_WISDOM_DIR', () => {
    const store = join(root, 'kookr-store');
    seedStore(store);
    const r = wisdom(QUERY, { KOOKR_WISDOM_DIR: store });
    expect(r.code).toBe(0);
    expect(r.out).toContain('w-alpha');
    expect(existsSync(join(store, 'lookups.jsonl'))).toBe(true);
  });

  test('KOOKR_WISDOM_DIR wins over WISDOM_DIR', () => {
    const kookrStore = join(root, 'kookr-store');
    const pkgStore = join(root, 'pkg-store');
    seedStore(kookrStore, 'w-kookr');
    seedStore(pkgStore, 'w-package');
    const r = wisdom(QUERY, { KOOKR_WISDOM_DIR: kookrStore, WISDOM_DIR: pkgStore });
    expect(r.out).toContain('w-kookr');
    expect(r.out).not.toContain('w-package');
  });

  test('keeps an explicit WISDOM_DIR when KOOKR_WISDOM_DIR is unset', () => {
    const pkgStore = join(root, 'pkg-store');
    seedStore(pkgStore, 'w-package');
    expect(wisdom(QUERY, { WISDOM_DIR: pkgStore }).out).toContain('w-package');
  });

  test('defaults to $HOME/.kookr/wisdom when neither is set', () => {
    const store = join(root, 'home', '.kookr', 'wisdom');
    seedStore(store, 'w-home');
    const r = wisdom(QUERY);
    expect(r.code).toBe(0);
    expect(r.out).toContain('w-home');
    expect(existsSync(join(root, 'home', '.agent-wisdom'))).toBe(false);
  });

  test('treats a blank KOOKR_WISDOM_DIR or WISDOM_DIR as unset and keeps the Kookr default', () => {
    const store = join(root, 'home', '.kookr', 'wisdom');
    seedStore(store, 'w-home');
    for (const env of [{ KOOKR_WISDOM_DIR: '  ' }, { WISDOM_DIR: '' }, { KOOKR_WISDOM_DIR: ' ', WISDOM_DIR: '  ' }]) {
      const r = wisdom(QUERY, env);
      expect(r.out, JSON.stringify(env)).toContain('w-home');
    }
    expect(existsSync(join(root, 'home', '.agent-wisdom'))).toBe(false);
  });
});

describe('bin/wisdom lookup log', () => {
  test('records task from KOOKR_TASK_ID and repo from KOOKR_REPO_SLUG', () => {
    const store = join(root, 'store');
    seedStore(store);
    wisdom(QUERY, { KOOKR_WISDOM_DIR: store, KOOKR_TASK_ID: 'task-42', KOOKR_REPO_SLUG: 'acme-widgets' });
    const [line] = logLines(store);
    expect(line.task).toBe('task-42');
    expect(line.repo).toBe('acme-widgets');
  });

  test('does not override an explicit WISDOM_TASK or WISDOM_REPO', () => {
    const store = join(root, 'store');
    seedStore(store);
    wisdom(QUERY, {
      KOOKR_WISDOM_DIR: store, KOOKR_TASK_ID: 'task-42', KOOKR_REPO_SLUG: 'acme-widgets',
      WISDOM_TASK: 'explicit-task', WISDOM_REPO: 'explicit-repo',
    });
    const [line] = logLines(store);
    expect(line.task).toBe('explicit-task');
    expect(line.repo).toBe('explicit-repo');
  });

  test('treats a blank WISDOM_TASK or WISDOM_REPO as unset and uses the Kookr values', () => {
    const store = join(root, 'store');
    seedStore(store);
    wisdom(QUERY, {
      KOOKR_WISDOM_DIR: store, KOOKR_TASK_ID: 'task-42', KOOKR_REPO_SLUG: 'acme-widgets',
      WISDOM_TASK: '  ', WISDOM_REPO: '',
    });
    const [line] = logLines(store);
    expect(line.task).toBe('task-42');
    expect(line.repo).toBe('acme-widgets');
  });
});

describe('bin/wisdom exit codes', () => {
  test('validate on a broken store exits 1', () => {
    const store = join(root, 'store');
    mkdirSync(join(store, 'techniques'), { recursive: true });
    writeFileSync(join(store, 'techniques', 'w-broken.md'), '---\nid: w-broken\nkind: technique\n---\n');
    const r = wisdom(['validate'], { KOOKR_WISDOM_DIR: store });
    expect(r.code).toBe(1);
    expect(r.out).toContain('error:');
  });

  test('an unknown command exits 2', () => {
    expect(wisdom(['frobnicate'], { KOOKR_WISDOM_DIR: join(root, 'store') }).code).toBe(2);
  });
});

describe('bin/wisdom graph', () => {
  test('graph --json on a synthetic store exits 0 and prints nodes and edges', () => {
    const store = join(root, 'store');
    seedStore(store, 'w-alpha');
    // A second entry that names w-alpha as its opposite, so the graph has one edge.
    const fm = {
      id: 'w-beta', kind: 'technique', claim: 'Run the full suite before the narrow test',
      applies_when: 'shared fixtures changed', fails_when: 'the change stays inside one module',
      opposite: { text: 'Run the narrow test first', cue: 'the change stays inside one module', entry: 'w-alpha' },
      triggers: ['commit'], tags: ['testing'], sources: SOURCES, status: 'active',
      created: '2026-01-01', updated: '2026-01-02',
    };
    writeFileSync(join(store, 'techniques', 'w-beta.md'), `---\n${JSON.stringify(fm)}\n---\n`);
    const r = wisdom(['graph', '--json'], { KOOKR_WISDOM_DIR: store });
    expect(r.code, r.err).toBe(0);
    const graph = JSON.parse(r.out) as {
      nodes: Array<{ id: string }>;
      edges: Array<{ from: string; to: string; type: string }>;
    };
    expect(graph.nodes.map((n) => n.id).sort()).toEqual(['w-alpha', 'w-beta']);
    expect(graph.edges).toContainEqual(expect.objectContaining({ from: 'w-beta', to: 'w-alpha', type: 'opposes' }));
  });
});
