// Shared by the scripts/integration-train*.test.ts files, which are split so
// that they can run at the same time: each test runs dozens of git processes.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, expect } from 'vitest';
import { gitExecEnv } from '../src/core/git-helpers.js';
import {
  type ClosingIssue,
  type CycleResult,
  type GitResult,
  type TrainDeps,
  type TrainEventKind,
  type TrainState,
  type VerifyReport,
  type VerifyScope,
  emptyTrainState,
  PLUGIN_JSON_PATH,
  runTrainCycle,
} from './lib/integration-train-core.js';

// Every git call runs against mkdtemp directories with the repo's sanitized env
// (the pre-push hook exports GIT_DIR, which would otherwise point git at the
// real worktree).
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Train Test', GIT_AUTHOR_EMAIL: 'train@test.invalid',
  GIT_COMMITTER_NAME: 'Train Test', GIT_COMMITTER_EMAIL: 'train@test.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', env: { ...gitExecEnv(), ...IDENTITY }, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function gitSoft(cwd: string, args: string[]): GitResult {
  try {
    return { ok: true, stdout: git(cwd, ...args), stderr: '' };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? '') };
  }
}

export interface Harness {
  root: string;
  origin: string;
  seed: string;
  train: string;
  state: TrainState;
  /** SHAs a full verify run saw green (a narrow green is no verification). */
  greens: string[];
  verifyCalls: string[];
  /** Every verify run in order, with its scope (null for a full run). */
  runs: Array<{ sha: string; scope: VerifyScope | null }>;
  /**
   * The report a red full run returns; the default names the step that
   * `bad.txt` breaks and the unit file `bad2.txt` breaks. Unset: no report.
   */
  reportFor: ((sha: string, failures: VerifyReport['failures']) => VerifyReport | undefined) | null;
  /** Scripted results of narrow runs, per SHA, like `scripted` for full runs. */
  scriptedNarrow: Map<string, boolean[]>;
  mainPushes: string[];
  scripted: Map<string, boolean[]>;
  /** SHAs whose verify cannot run at all (checkout or install failure). */
  infra: Set<string>;
  /** When set, the next push to main is rejected (someone else moved main). */
  rejectMainPush: boolean;
  /** Every push to these branches is rejected until the set is cleared. */
  rejectPushesTo: Set<string>;
  issues: Map<number, ClosingIssue[]>;
  ghLog: string[];
  /** Comments on each pull request, as GitHub would hold them across cycles and restarts. */
  prComments: Map<number, string[]>;
  spawns: Array<{ idempotencyKey: string; prompt: string }>;
  /** Key prefixes the fake server already holds a task for: spawning one replays it (#3986). */
  replayKeys: Set<string>;
  notes: Array<{ kind: TrainEventKind; detail: string }>;
  healthyCalls: number;
  deps: TrainDeps;
  commit(branch: string, files: Record<string, string>, subject: string): string;
  cycle(): Promise<CycleResult>;
  originRef(branch: string): string;
}

const roots: string[] = [];

type RepoOptions = { config?: boolean; integrationBranch?: boolean; pluginVersion?: string };

const templates = new Map<string, string>();

/**
 * The origin, seed and train repositories a scenario starts from, built once
 * per set of options and copied for each test: creating them takes about a
 * dozen git processes.
 */
function templateRepos(opts: RepoOptions): string {
  const key = JSON.stringify([opts.config !== false, opts.integrationBranch !== false, opts.pluginVersion ?? null]);
  const existing = templates.get(key);
  if (existing !== undefined) return existing;
  const root = mkdtempSync(join(tmpdir(), 'integration-train-template-'));
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const train = join(root, 'train');
  mkdirSync(origin);
  git(origin, 'init', '--bare', '-q', '--initial-branch=main');
  git(root, 'clone', '-q', origin, seed);
  git(seed, 'checkout', '-q', '-b', 'main');
  if (opts.config !== false) {
    mkdirSync(join(seed, '.kookr'));
    writeFileSync(join(seed, '.kookr/delivery-gate.json'), '{"integrationBranch":"staging","prePushGate":"fast"}\n');
  }
  writeFileSync(join(seed, 'README.md'), 'base\n');
  if (opts.pluginVersion !== undefined) {
    mkdirSync(join(seed, 'plugin/.claude-plugin'), { recursive: true });
    writeFileSync(join(seed, PLUGIN_JSON_PATH), pluginJson(opts.pluginVersion));
    writeFileSync(join(seed, 'plugin/README.md'), 'plugin\n');
  }
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'base');
  git(seed, 'push', '-q', 'origin', 'main');
  if (opts.integrationBranch !== false) {
    git(seed, 'push', '-q', 'origin', 'main:refs/heads/staging');
  }
  git(root, 'clone', '-q', origin, train);
  templates.set(key, root);
  return root;
}

afterAll(() => {
  for (const dir of templates.values()) rmSync(dir, { recursive: true, force: true });
});

export function makeHarness(opts: { config?: boolean; integrationBranch?: boolean; seedVerified?: boolean; pluginVersion?: string } = {}): Harness {
  const root = mkdtempSync(join(tmpdir(), 'integration-train-'));
  roots.push(root);
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const train = join(root, 'train');
  const template = templateRepos(opts);
  cpSync(template, root, { recursive: true });
  // The clones name their origin by absolute path.
  for (const clone of [seed, train]) {
    const config = join(clone, '.git/config');
    writeFileSync(config, readFileSync(config, 'utf8').replaceAll(join(template, 'origin.git'), origin));
  }

  const h = {
    root, origin, seed, train,
    state: emptyTrainState(),
    greens: [] as string[],
    verifyCalls: [] as string[],
    runs: [] as Array<{ sha: string; scope: VerifyScope | null }>,
    reportFor: null,
    scriptedNarrow: new Map<string, boolean[]>(),
    mainPushes: [] as string[],
    scripted: new Map<string, boolean[]>(),
    infra: new Set<string>(),
    rejectMainPush: false,
    rejectPushesTo: new Set<string>(),
    issues: new Map<number, ClosingIssue[]>(),
    ghLog: [] as string[],
    prComments: new Map<number, string[]>(),
    spawns: [] as Array<{ idempotencyKey: string; prompt: string }>,
    replayKeys: new Set<string>(),
    notes: [] as Array<{ kind: TrainEventKind; detail: string }>,
    healthyCalls: 0,
  } as unknown as Harness;

  h.deps = {
    async writeFile(path, content) {
      writeFileSync(join(train, path), content);
    },
    async git(args) {
      const push = args.find((a) => /:refs\/heads\/main$/.test(a));
      const target = args[0] === 'push' ? /:refs\/heads\/(.+)$/.exec(args[args.length - 1])?.[1] : undefined;
      if (target !== undefined && h.rejectPushesTo.has(target)) {
        return { ok: false, stdout: '', stderr: `! [remote rejected] ${target} (protected branch hook declined)` };
      }
      if (args[0] === 'push' && push && h.rejectMainPush) {
        h.rejectMainPush = false;
        return { ok: false, stdout: '', stderr: '! [rejected] (fetch first)' };
      }
      const r = gitSoft(train, args);
      if (args[0] === 'push' && push && r.ok) h.mainPushes.push(push.split(':')[0]);
      return r;
    },
    async verify(sha, scope) {
      h.verifyCalls.push(sha);
      h.runs.push({ sha, scope: scope ?? null });
      const has = (f: string): boolean => gitSoft(train, ['cat-file', '-e', `${sha}:${f}`]).ok;
      // bad.txt breaks the step `pnpm check:a`; bad2.txt breaks the unit file src/b.test.ts.
      const failures: VerifyReport['failures'] = [];
      if (has('bad.txt')) failures.push({ lane: 'static_checks', step: 'Check A', command: 'pnpm check:a' });
      if (has('bad2.txt')) failures.push({ lane: 'unit_lane', step: 'Running tests', command: 'unit_tests', testFiles: ['src/b.test.ts'] });
      const script = (scope ? h.scriptedNarrow : h.scripted).get(sha);
      let ok: boolean;
      if (script && script.length > 0) ok = script.shift() as boolean;
      else if (scope) {
        ok = !failures.some((f) => scope.steps.includes(f.command)
          && (f.command !== 'unit_tests' || (f.testFiles ?? []).some((t) => scope.testFiles.includes(t))));
      } else ok = failures.length === 0;
      if (h.infra.has(sha)) return { ok: false, infra: true, tail: 'pnpm install failed: registry unreachable' };
      if (ok && !scope) h.greens.push(sha);
      const tail = ok ? '' : `FAIL at ${sha.slice(0, 7)}${scope ? ' (narrow)' : ''}\nAssertionError: bad.txt exists`;
      const report = !ok && !scope && h.reportFor ? h.reportFor(sha, failures) : undefined;
      return { ok, tail, ...(report ? { report } : {}) };
    },
    github: {
      async closingIssues(pr) {
        return (h.issues.get(pr) ?? []).map((i) => ({ ...i }));
      },
      async reopenIssue(n) {
        h.ghLog.push(`reopen ${n}`);
        for (const list of h.issues.values()) for (const i of list) if (i.number === n) i.state = 'open';
      },
      async closeIssue(n, comment) {
        h.ghLog.push(`close ${n}: ${comment}`);
        for (const list of h.issues.values()) for (const i of list) if (i.number === n) i.state = 'closed';
      },
      async commentIssue(n, body) {
        h.ghLog.push(`comment ${n}: ${body}`);
      },
      async commentPullRequest(pr, marker, body) {
        // The contract of the real implementation: skip when a comment already carries the marker.
        const list = h.prComments.get(pr) ?? [];
        if (list.some((c) => c.includes(marker))) return;
        list.push(body);
        h.prComments.set(pr, list);
      },
    },
    spawner: {
      async spawn(req) {
        h.spawns.push(req);
        const replayed = [...h.replayKeys].some((k) => req.idempotencyKey.startsWith(k));
        return { replayed, taskId: `task-${req.idempotencyKey}` };
      },
    },
    notifier: {
      async notify(kind, detail) { h.notes.push({ kind, detail }); },
      async healthy() { h.healthyCalls++; },
    },
    state: { load: () => h.state, save: (s) => { h.state = s; } },
    log: () => {},
    now: () => new Date('2026-01-01T00:00:00Z'),
  };

  h.commit = (branch, files, subject) => {
    git(seed, 'fetch', '-q', 'origin');
    git(seed, 'checkout', '-q', '-B', branch, `origin/${branch}`);
    for (const [name, content] of Object.entries(files)) {
      if (content === '') git(seed, 'rm', '-q', '-f', name);
      else {
        mkdirSync(dirname(join(seed, name)), { recursive: true });
        writeFileSync(join(seed, name), content);
      }
    }
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', subject);
    git(seed, 'push', '-q', 'origin', branch);
    return git(seed, 'rev-parse', 'HEAD');
  };
  h.cycle = () => runTrainCycle(h.deps);
  h.originRef = (branch) => git(origin, 'rev-parse', `refs/heads/${branch}`);
  // The base commit stands for a main the train already verified, as it is in
  // steady state. `seedVerified: false` is a train with no history yet.
  if (opts.seedVerified !== false) h.state.verifiedGreen.push(h.originRef('main'));
  return h;
}

/** A fix-task key without its culprit suffix (`train-fix-issue-1-2-<10 hex>` -> `train-fix-issue-1-2`). */
export const keyBase = (key: string): string => key.replace(/-[0-9a-f]{10}$/, '');

export function pluginJson(version: string): string {
  return `{\n  "name": "kookr-toolkit",\n  "version": "${version}",\n  "description": "demo"\n}\n`;
}

/** For a file's afterEach: checks the invariant of every scenario and deletes its repositories. */
export function finishScenario(h: Harness | undefined): void {
  // Invariant for every scenario: main only ever received SHAs the fake verify saw green.
  if (h) for (const sha of h.mainPushes) expect(h.greens).toContain(sha);
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
}
