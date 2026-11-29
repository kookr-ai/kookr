// Tests for the `bin/wisdom` shim (issue #4316). Kookr does not vendor the
// wisdom CLI: bin/wisdom.js runs the published `agent-wisdom` package, pins
// Kookr's defaults (store location, lookup-log task and repo) and locks the core
// layer with the fingerprint committed in config/wisdom-core.fingerprint.
//
// Most tests call the shim's logic in-process (bin/wisdom-lib.js) with a temp pin
// file, because the committed pin is the operator's and matches no synthetic
// store. The last group spawns the real bin/wisdom to prove that the entry uses
// the committed pin and that nothing in the environment can change it. Every
// store is synthetic, in a temp directory; ~/.kookr/wisdom is never touched.
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runWisdomCli } from 'agent-wisdom';
import { runKookrWisdom } from '../../bin/wisdom-lib.js';

const BIN = join(process.cwd(), 'bin', 'wisdom');
const COMMITTED_PIN = join(process.cwd(), 'config', 'wisdom-core.fingerprint');
const SOURCES = [
  { kind: 'lesson', ref: 'a', task: 't1' },
  { kind: 'notebook', ref: 'b', task: 't2' },
  { kind: 'correction', ref: 'c', task: 't3' },
];

let root: string;
let noPin: string; // a pin path that does not exist

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kookr-wisdom-bin-'));
  noPin = join(root, 'no-such.fingerprint');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function entryText(id: string, kind: 'technique' | 'core', claim = 'Run the narrow test before the full suite'): string {
  const fm: Record<string, unknown> = {
    id, kind, claim,
    applies_when: 'a change touches one module', fails_when: 'the change alters shared fixtures',
    triggers: ['commit'], tags: ['testing'], sources: SOURCES, status: 'active',
    created: '2026-01-01', updated: '2026-01-02',
  };
  if (kind === 'technique') fm.opposite = { text: 'Run everything first', cue: 'shared fixtures changed' };
  return `---\n${JSON.stringify(fm)}\n---\n`;
}

/** Write one synthetic technique entry (JSON is valid YAML) under `store`. */
function seedStore(store: string, id = 'w-alpha'): void {
  mkdirSync(join(store, 'techniques'), { recursive: true });
  writeFileSync(join(store, 'techniques', `${id}.md`), entryText(id, 'technique'));
}

/** A store with a technique and one core entry. */
function seedStoreWithCore(store: string): void {
  seedStore(store);
  mkdirSync(join(store, 'core'), { recursive: true });
  writeFileSync(join(store, 'core', 'w-core-honest.md'), entryText('w-core-honest', 'core', 'Report only the checks you actually ran'));
}

type Result = { code: number; out: string; err: string };

/** Run the shim in-process with the pin file `pinPath`, a temp HOME and `env` only. */
function wisdom(args: string[], env: Record<string, string> = {}, pinPath = noPin): Result {
  const out: string[] = [];
  const err: string[] = [];
  const code = runKookrWisdom(args, {
    env: { HOME: join(root, 'home'), ...env },
    pinPath,
    run: runWisdomCli,
    io: { out: (s) => out.push(s), err: (s) => err.push(s) },
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

/** Run the real `bin/wisdom` with only PATH, a temp HOME and `env`. */
function spawnWisdom(args: string[], env: Record<string, string> = {}): Result {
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

/** The core fingerprint of `store`, as `wisdom fingerprint` prints it. */
function fingerprint(store: string): string {
  const r = wisdom(['fingerprint'], { KOOKR_WISDOM_DIR: store });
  expect(r.code, r.err).toBe(0);
  expect(r.out).toMatch(/^[0-9a-f]{64}$/);
  return r.out;
}

function writePin(text: string): string {
  const path = join(root, 'pin.fingerprint');
  writeFileSync(path, text);
  return path;
}

/** Change one real character of the core entry: a different claim, not a line ending or BOM. */
function tamperCore(store: string): void {
  const file = join(store, 'core', 'w-core-honest.md');
  writeFileSync(file, readFileSync(file, 'utf-8').replace('Report only', 'Report ONLY'));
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

describe('bin/wisdom core pin', () => {
  let store: string;
  let env: Record<string, string>;
  beforeEach(() => {
    store = join(root, 'store');
    seedStoreWithCore(store);
    env = { KOOKR_WISDOM_DIR: store };
  });

  test('with a matching pin the store serves, and no warning is printed', () => {
    const pin = writePin(`${fingerprint(store)}\n`);
    const r = wisdom(QUERY, env, pin);
    expect(r.code).toBe(0);
    expect(r.out).toContain('w-alpha');
    expect(r.err).toBe('');
    expect(logLines(store)[0]).not.toHaveProperty('refused');
    expect(wisdom(['validate'], env, pin).code).toBe(0);
  });

  test('after a core byte changes, lookup returns nothing, exits 0 and logs refused; validate, list and show exit 1', () => {
    const pin = writePin(`${fingerprint(store)}\n`);
    tamperCore(store);
    const r = wisdom(QUERY, env, pin);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('w-alpha');
    expect(r.err).toContain('does not match the pinned');
    const [line] = logLines(store);
    expect(line.refused).toBe('core-fingerprint');
    expect(line.returned).toEqual([]);
    for (const cmd of [['validate'], ['list'], ['show', 'w-alpha'], ['graph']]) {
      expect(wisdom(cmd, env, pin).code, cmd.join(' ')).toBe(1);
    }
  });

  test('WISDOM_CORE_FINGERPRINT in the environment cannot unpin: a matching or blank value still refuses', () => {
    const pin = writePin(`${fingerprint(store)}\n`);
    tamperCore(store);
    const tampered = fingerprint(store); // what an agent would export to unpin
    for (const value of [tampered, '', '   ']) {
      const over = { ...env, WISDOM_CORE_FINGERPRINT: value };
      const r = wisdom(QUERY, over, pin);
      expect(r.code, JSON.stringify(value)).toBe(0);
      expect(r.out, JSON.stringify(value)).not.toContain('w-alpha');
      expect(wisdom(['validate'], over, pin).code, JSON.stringify(value)).toBe(1);
    }
  });

  test('a --core-fingerprint flag cannot unpin either: it is refused with exit 2', () => {
    const pin = writePin(`${fingerprint(store)}\n`);
    tamperCore(store);
    const tampered = fingerprint(store);
    for (const args of [
      [...QUERY, '--core-fingerprint', tampered],
      [...QUERY, `--core-fingerprint=${tampered}`],
      ['validate', '--core-fingerprint', tampered],
      // With --help anywhere in argv: plain help, and a value flag that swallows
      // --help (`--task --help`), after which the package would run the command.
      ['list', `--core-fingerprint=${tampered}`, '--help'],
      ['lookup', 'narrow test', '--task', '--help', '--core-fingerprint', tampered],
      ['list', '--role', '--help', `--core-fingerprint=${tampered}`],
      ['--help', '--core-fingerprint', tampered],
    ]) {
      const r = wisdom(args, env, pin);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.err).toContain('--core-fingerprint is not accepted');
      expect(r.out).not.toContain('w-alpha');
    }
  });

  test('a missing, empty or whitespace-only pin file warns on stderr and serves', () => {
    for (const pin of [noPin, writePin(''), writePin('  \n\t\n')]) {
      const r = wisdom(QUERY, env, pin);
      expect(r.code, pin).toBe(0);
      expect(r.out, pin).toContain('w-alpha');
      expect(r.err, pin).toMatch(/^wisdom: warning: no core pin in .* \(missing or empty\)/);
      expect(r.err.split('\n')).toHaveLength(1);
    }
    expect(wisdom(['validate'], env, noPin).err).toContain('warning: no core pin');
  });

  test('--help prints no pin warning', () => {
    for (const args of [['--help'], ['help'], ['lookup', '--help']]) {
      const r = wisdom(args, env, noPin);
      expect(r.code, args.join(' ')).toBe(0);
      expect(r.err, args.join(' ')).toBe('');
    }
  });

  test('a malformed pin is passed through, so the store fails closed', () => {
    const fp = fingerprint(store);
    for (const text of ['not-a-digest\n', `${fp}\n${fp}\n`, `${fp.slice(0, 63)}\n`]) {
      const pin = writePin(text);
      const r = wisdom(QUERY, env, pin);
      expect(r.code, text).toBe(0);
      expect(r.out, text).not.toContain('w-alpha');
      expect(r.err, text).toContain('the store is refused');
      expect(wisdom(['validate'], env, pin).code, text).toBe(1);
    }
  });

  test('a pin path that cannot be read refuses the store', () => {
    const pin = join(root, 'pin-dir');
    mkdirSync(pin);
    const r = wisdom(QUERY, env, pin);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('w-alpha');
    expect(r.err).toContain('cannot read the core pin');
    expect(wisdom(['validate'], env, pin).code).toBe(1);
  });

  test('wisdom fingerprint still prints the new value under a mismatched pin', () => {
    const pin = writePin(`${fingerprint(store)}\n`);
    tamperCore(store);
    const r = wisdom(['fingerprint'], env, pin);
    expect(r.code).toBe(0);
    expect(r.out).toBe(fingerprint(store));
    expect(r.err).toContain('differs from the pinned core fingerprint');
  });
});

describe('bin/wisdom apply', () => {
  const approval = {
    approved_by: 'synthetic-panel', method: 'panel', at: '2026-11-29T10:00:00Z', evidence: ['synthetic test evidence'],
  };
  let store: string;
  let env: Record<string, string>;
  let pin: string;
  let approvalFile: string;
  beforeEach(() => {
    store = join(root, 'store');
    seedStoreWithCore(store);
    env = { KOOKR_WISDOM_DIR: store };
    pin = writePin(`${fingerprint(store)}\n`);
    approvalFile = join(root, 'approval.json');
    writeFileSync(approvalFile, JSON.stringify(approval));
  });

  test('writes a technique entry and records its approval', () => {
    const entry = join(root, 'w-gamma.md');
    writeFileSync(entry, entryText('w-gamma', 'technique', 'Read the diff before opening the pull request'));
    const r = wisdom(['apply', entry, '--approval', approvalFile], env, pin);
    expect(r.code, r.err + r.out).toBe(0);
    expect(readFileSync(join(store, 'techniques', 'w-gamma.md'), 'utf-8')).toBe(readFileSync(entry, 'utf-8'));
    const [line] = readFileSync(join(store, 'approvals.jsonl'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
    expect(line.id).toBe('w-gamma');
    expect(line.approval.approved_by).toBe('synthetic-panel');
  });

  test('refuses a core entry and leaves core/ and the pin match unchanged', () => {
    const before = fingerprint(store);
    const entry = join(root, 'w-core-new.md');
    writeFileSync(entry, entryText('w-core-new', 'core', 'A new core rule'));
    const r = wisdom(['apply', entry, '--approval', approvalFile], env, pin);
    expect(r.code).toBe(1);
    expect(existsSync(join(store, 'core', 'w-core-new.md'))).toBe(false);
    expect(existsSync(join(store, 'approvals.jsonl'))).toBe(false);
    expect(fingerprint(store)).toBe(before);
    expect(wisdom(QUERY, env, pin).out).toContain('w-alpha');
  });

  test('is refused on a store whose core no longer matches the pin', () => {
    tamperCore(store);
    const entry = join(root, 'w-gamma.md');
    writeFileSync(entry, entryText('w-gamma', 'technique', 'Read the diff before opening the pull request'));
    expect(wisdom(['apply', entry, '--approval', approvalFile], env, pin).code).toBe(1);
    expect(existsSync(join(store, 'techniques', 'w-gamma.md'))).toBe(false);
  });
});

describe('the real bin/wisdom uses the committed pin', () => {
  test('the committed pin file holds one sha256 hex digest', () => {
    expect(readFileSync(COMMITTED_PIN, 'utf-8')).toMatch(/^[0-9a-f]{64}\n?$/);
  });

  test('a synthetic store is refused even with a matching WISDOM_CORE_FINGERPRINT, a blank one, or another KOOKR_WISDOM_DIR', () => {
    const store = join(root, 'store');
    seedStoreWithCore(store);
    const own = fingerprint(store);
    for (const extra of [{}, { WISDOM_CORE_FINGERPRINT: own }, { WISDOM_CORE_FINGERPRINT: '' }, { WISDOM_DIR: store }]) {
      const label = JSON.stringify(extra);
      const r = spawnWisdom(QUERY, { KOOKR_WISDOM_DIR: store, ...extra });
      expect(r.code, label).toBe(0);
      expect(r.out, label).not.toContain('w-alpha');
      expect(r.err, label).toContain('does not match the pinned');
      expect(spawnWisdom(['validate'], { KOOKR_WISDOM_DIR: store, ...extra }).code, label).toBe(1);
    }
    expect(logLines(store).every((l) => l.refused === 'core-fingerprint')).toBe(true);
  });

  test('the real bin/wisdom refuses --core-fingerprint', () => {
    const store = join(root, 'store');
    seedStoreWithCore(store);
    const r = spawnWisdom([...QUERY, '--core-fingerprint', fingerprint(store)], { KOOKR_WISDOM_DIR: store });
    expect(r.code).toBe(2);
    expect(r.err).toContain('--core-fingerprint is not accepted');
  });

  test('the real bin/wisdom prints help without a warning', () => {
    const r = spawnWisdom(['--help']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('wisdom');
    expect(r.err).toBe('');
  });
});
