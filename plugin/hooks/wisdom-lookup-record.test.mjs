// Tests for wisdom-lookup-record.sh (issue #4316, slice U1): run the real hook
// (the .sh wrapper, as Claude Code does) on PreToolUse events, with the real
// `wisdom` command (bin/wisdom-lib.js and the agent-wisdom package) over a copy
// of the package's example store, and read the lookup log it leaves behind.
// The committed core pin is the operator's and refuses the example store, so
// `wisdom` here is a temp entry that runs the shim's main() with a pin file
// holding the example store's own fingerprint (see src/cli/wisdom-bin.test.ts
// for the real entry and the pin itself).
//
// The hook's environment is built from scratch: the suite itself runs inside
// Kookr tasks (KOOKR_TASK_ID, CLAUDE_CODE_ENTRYPOINT=cli and the store location
// are set there) and in CI (where none of them are). HOME is a temp directory,
// so neither ~/.kookr/wisdom nor ~/.kookr/hook-errors.log is ever touched.
// The secret cases are ported from agent-wisdom's src/hooks.test.ts.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fingerprintLayer } from 'agent-wisdom';
import { pointFor, queryFor } from './wisdom-lookup-record.mjs';

const HOOK = join(import.meta.dirname, 'wisdom-lookup-record.sh');
const ROOT = join(import.meta.dirname, '..', '..');
const EXAMPLE_STORE = join(ROOT, 'node_modules', 'agent-wisdom', 'examples', 'store');

let tmp; // everything below lives here
let home; // HOME of the hook
let store; // KOOKR_WISDOM_DIR
let realBin; // a `wisdom` that runs this checkout's shim, pinned to the example store's core
let repo; // staged: src/parser/lexer-core.ts, docs.md; branch feature/review-helper_v2
let plain; // no repository

const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (args, cwd = repo) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8', env: { ...process.env, ...GIT_ENV } });
  expect(r.status, r.stderr).toBe(0);
};

/** A directory holding one executable `wisdom` with this body. */
function binWith(body) {
  const dir = mkdtempSync(join(tmp, 'bin-'));
  writeFileSync(join(dir, 'wisdom'), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, 'wisdom'), 0o755);
  return dir;
}

/** The hook's environment: a Kookr task's own Claude Code session, nothing inherited but PATH. */
function taskEnv(over = {}) {
  return {
    PATH: `${realBin}:${process.env.PATH}`,
    HOME: home,
    KOOKR_TASK_ID: 'task-u1',
    KOOKR_REPO_SLUG: 'owner-repo',
    KOOKR_WISDOM_DIR: store,
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    GIT_CEILING_DIRECTORIES: tmpdir(),
    ...over,
  };
}

const logPath = () => join(store, 'lookups.jsonl');
const logLines = () => (existsSync(logPath()) ? readFileSync(logPath(), 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

/** Runs the hook; returns its exit code, output and the log lines it appended. */
function runHook(payload, env = taskEnv()) {
  const before = logLines().length;
  const started = Date.now();
  const r = spawnSync('bash', [HOOK], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf-8',
    env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)),
  });
  return { code: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - started, added: logLines().slice(before) };
}
const bash = (command, cwd = repo) => ({ tool_name: 'Bash', tool_input: { command }, cwd });

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'kookr-wisdom-record-'));
  home = join(tmp, 'home');
  mkdirSync(home);
  store = join(tmp, 'store');
  cpSync(EXAMPLE_STORE, store, { recursive: true });
  const pin = join(tmp, 'wisdom-core.fingerprint');
  writeFileSync(pin, `${fingerprintLayer(store, 'core').fingerprint}\n`);
  const entry = join(tmp, 'wisdom-entry.mjs');
  const lib = pathToFileURL(join(ROOT, 'bin', 'wisdom-lib.js')).href;
  writeFileSync(entry, `import { main } from ${JSON.stringify(lib)};\nawait main(${JSON.stringify(pin)});\n`);
  realBin = binWith(`exec node ${JSON.stringify(entry)} "$@"`);
  plain = mkdtempSync(join(tmp, 'plain-'));
  repo = mkdtempSync(join(tmp, 'repo-'));
  git(['init', '-q', '-b', 'main']);
  writeFileSync(join(repo, 'README.md'), 'x');
  git(['add', 'README.md']);
  git(['commit', '-q', '-m', 'init']);
  git(['checkout', '-q', '-b', 'feature/review-helper_v2']);
  mkdirSync(join(repo, 'src', 'parser'), { recursive: true });
  writeFileSync(join(repo, 'src', 'parser', 'lexer-core.ts'), 'x');
  writeFileSync(join(repo, 'docs.md'), 'x');
  git(['add', 'src/parser/lexer-core.ts', 'docs.md']);
});
afterAll(() => { rmSync(tmp, { recursive: true, force: true }); });

describe('wisdom-lookup-record: what it records', () => {
  it('records the lookup at git commit, prints nothing and exits 0, even when entries match', () => {
    // Staged path words that the example store matches, so the discarded answer is not empty.
    const matching = mkdtempSync(join(tmp, 'matching-'));
    git(['init', '-q', '-b', 'main'], matching);
    mkdirSync(join(matching, 'change'));
    writeFileSync(join(matching, 'change', 'one-module.ts'), 'x');
    git(['add', '.'], matching);
    const r = runHook(bash('git commit -m "wip"', matching));
    expect(r).toMatchObject({ code: 0, out: '', err: '' });
    expect(r.added).toHaveLength(1);
    expect(r.added[0]).toMatchObject({ role: 'hook', point: 'commit', task: 'task-u1', repo: 'owner-repo', query: 'commit change one module ts' });
    expect(r.added[0].returned.map((e) => e.id)).toContain('w-narrow-test-first');
  });

  it('builds the commit query from the staged paths and the PR query from the branch', () => {
    const commit = runHook(bash('git commit -m "x"'));
    expect(commit.added.map((l) => [l.point, l.query])).toEqual([['commit', 'commit docs md src parser lexer core ts']]);
    const pr = runHook(bash('gh pr create --fill'));
    expect(pr.added.map((l) => [l.point, l.query])).toEqual([['pr-create', 'open pull request feature review helper v2']]);
    expect(pr.out).toBe('');
  });

  it('falls back to the fixed words outside a git repository', () => {
    expect(runHook(bash('git commit -m x', plain)).added.map((l) => l.query)).toEqual(['commit']);
    expect(runHook(bash('gh pr create', plain)).added.map((l) => l.query)).toEqual(['open pull request']);
  });

  it('is registered as a PreToolUse Bash hook with a timeout', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, 'hooks.json'), 'utf-8'));
    const entry = manifest.hooks.PreToolUse.find((m) => m.matcher === 'Bash').hooks
      .find((h) => h.command === '${CLAUDE_PLUGIN_ROOT}/hooks/wisdom-lookup-record.sh');
    expect(entry).toMatchObject({ type: 'command', timeout: 10 });
  });

  it('records nothing for other commands, other tools and gh pr merge', () => {
    for (const payload of [bash('ls -la'), bash('git status'), bash('gh pr merge 12 --squash'), bash('echo git commit'),
      { tool_name: 'Edit', tool_input: { file_path: 'commit.txt' }, cwd: repo }]) {
      expect(runHook(payload)).toMatchObject({ code: 0, out: '', added: [] });
    }
  });
});

describe('wisdom-lookup-record: gates', () => {
  it('records only in a Kookr task, without the kill switch, in the task\'s own interactive session', () => {
    const cmd = bash('git commit -m x');
    // Positive control: the same event records with the task environment.
    expect(runHook(cmd).added).toHaveLength(1);
    expect(runHook(cmd, taskEnv({ KOOKR_TASK_ID: undefined })).added).toEqual([]);
    expect(runHook(cmd, taskEnv({ KOOKR_TASK_ID: '' })).added).toEqual([]);
    expect(runHook(cmd, taskEnv({ KOOKR_WISDOM_LOOKUP_RECORD_SKIP: '1' })).added).toEqual([]);
    // A child `claude -p` inherits KOOKR_TASK_ID but runs as sdk-cli.
    expect(runHook(cmd, taskEnv({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })).added).toEqual([]);
    expect(runHook(cmd, taskEnv({ CLAUDE_CODE_ENTRYPOINT: undefined })).added).toEqual([]);
    // CLAUDE_CODE_CHILD_SESSION is set in top-level hooks too, so it does not gate.
    expect(runHook(cmd, taskEnv({ CLAUDE_CODE_CHILD_SESSION: '1' })).added).toHaveLength(1);
  });
});

describe('wisdom-lookup-record: fails open', () => {
  const errorsLog = () => (existsSync(join(home, '.kookr', 'hook-errors.log')) ? readFileSync(join(home, '.kookr', 'hook-errors.log'), 'utf-8') : '');

  it('exits 0 with nothing printed on garbage input', () => {
    expect(runHook('not json')).toMatchObject({ code: 0, out: '', err: '', added: [] });
    expect(runHook('{"tool_name":"Bash","tool_input":{"command":42},"cwd":"/x"} commit')).toMatchObject({ code: 0, out: '', err: '' });
  });

  it('logs a missing wisdom command without the command text, and prints nothing', () => {
    const r = runHook(bash('git commit -m "SECRETMISSING"'), taskEnv({ PATH: `${dirname(process.execPath)}:/usr/bin:/bin` }));
    expect(r).toMatchObject({ code: 0, out: '', err: '', added: [] });
    expect(errorsLog()).toMatch(/wisdom-lookup-record: wisdom lookup at commit did not run: ENOENT/);
    expect(errorsLog()).not.toContain('SECRETMISSING');
  });

  it('prints nothing when wisdom itself prints and fails', () => {
    const noisy = binWith('echo \'{"hookSpecificOutput":{"permissionDecision":"deny"}}\'; echo oops >&2; exit 1');
    const r = runHook(bash('git commit -m x'), taskEnv({ PATH: `${noisy}:${process.env.PATH}` }));
    expect(r).toMatchObject({ code: 0, out: '', err: '' });
    expect(errorsLog()).toMatch(/wisdom lookup at commit exited 1/);
  });

  it('gives up on a slow lookup within the 5 s budget', () => {
    const slow = binWith('exec sleep 20');
    const r = runHook(bash('git commit -m x'), taskEnv({ PATH: `${slow}:${process.env.PATH}` }));
    expect(r).toMatchObject({ code: 0, out: '', err: '' });
    expect(r.ms).toBeLessThan(5_000);
    expect(errorsLog()).toMatch(/did not run: ETIMEDOUT/);
  }, 15_000);
});

describe('wisdom-lookup-record: no command text reaches the query or the log', () => {
  it('never contains the commit message', () => {
    const r = runHook(bash('git commit -m "UNIQUEWORD fix"'));
    expect(r.added).toHaveLength(1);
    expect(r.added[0].query).toBe(queryFor('commit', repo));
    expect(JSON.stringify(r.added)).not.toContain('UNIQUEWORD');
  });

  it('never sends a secret from the command to the lookup or the log', () => {
    // [command, the decision point it is at]
    const cases = [
      ['git commit -m "change one module" && curl -H "Authorization: Bearer SECRET0" -d token=SECRET0 https://example.test', 'commit'],
      ['gh pr create -H "Authorization: Bearer SECRET0" --fill', 'pr-create'],
      ['git commit -m "ok"\ncurl -m SECRET1 https://x', 'commit'],
      ['git commit -m ok & mycli -m SECRET2', 'commit'],
      ['echo commit -m SECRET5 && git commit -m ok', 'commit'],
      ['git commit -m ok `tool -m SECRET7`', 'commit'],
      ['git commit -m ok $(tool -m SECRET9)', 'commit'],
      ['git commit -m ok; tool --message=SECRET3', 'commit'],
      ['git commit -m ok || tool --message SECRET4', 'commit'],
      ['git commit -m ok |& tool -m SECRET6', 'commit'],
      ['(git commit -m ok) && tool -m SECRET10', 'commit'],
      ['gh pr create --title "x"\ngh api -H "Authorization: Bearer SECRET8" --title SECRET8', 'pr-create'],
      ['FOO=SECRET11 git commit -m ok', 'commit'],
      ["git commit -m ok \\' ; curl -m SECRET12 ; echo \\'", 'commit'],
      ['git commit -m ok \\" ; curl -m SECRET13 ; echo \\"', 'commit'],
      ["git commit -m $'it\\'s' ; curl -m SECRET14", 'commit'],
      ['git commit -m ok # curl -m SECRET15', 'commit'],
      ["git commit -m ok\n# a comment with ' unbalanced\ncurl -m SECRET16", 'commit'],
      ['cat <<EOF\ngit commit -m SECRET17\nEOF\ngit commit -m ok', 'commit'],
      ["git commit -F - <<'EOF'\nSECRET18 body\nEOF", 'commit'],
      ['git commit -- SECRET19 -m SECRET19', 'commit'],
      ['git commit -Sm SECRET20', 'commit'],
      ['git commit -SSECRET21m', 'commit'],
      // Kookr's extra prefixes
      ['env TOKEN=SECRET22 git commit -m ok', 'commit'],
      ['timeout 30 gh pr create --body SECRET23', 'pr-create'],
      // #4320: git -C now resolves to the target repo, so point it at repo (still testing secret stripping).
      [`git -C ${repo} -c user.signingkey=SECRET24 commit -m ok`, 'commit'],
    ];
    const expected = { commit: queryFor('commit', repo), 'pr-create': queryFor('pr-create', repo) };
    const before = logLines().length;
    for (const [command, point] of cases) {
      const r = runHook(bash(command));
      expect(r.out, command).toBe('');
      expect(r.added.map((l) => [l.point, l.query]), command).toEqual([[point, expected[point]]]);
    }
    const appended = readFileSync(logPath(), 'utf-8').trim().split('\n').slice(before);
    expect(appended).toHaveLength(cases.length);
    expect(appended.join('\n')).not.toMatch(/SECRET|Bearer|Authorization|curl|token/);
  }, 60_000); // spawns the hook and the CLI ~26 times
});

describe('wisdom-lookup-record: what counts as a decision point (detection only)', () => {
  it('recognises git commit and gh pr create, anchored at the start of a command', () => {
    expect(pointFor('git commit -m x')).toBe('commit');
    expect(pointFor('git -C /tmp/r commit --amend')).toBe('commit');
    expect(pointFor('git -C /tmp/r -c user.name=x commit -m a')).toBe('commit');
    expect(pointFor('git --git-dir=/x commit')).toBe('commit');
    expect(pointFor('FOO=1 git commit')).toBe('commit');
    expect(pointFor('gh pr create --fill')).toBe('pr-create');
    expect(pointFor('gh repo create foo && gh pr create --title t')).toBe('pr-create');
    expect(pointFor('cd /w && git add a && git commit -m a')).toBe('commit');
    // The prefixes merge-retarget-guard.mjs strips.
    expect(pointFor('env FOO=1 git commit')).toBe('commit');
    expect(pointFor('command git commit')).toBe('commit');
    expect(pointFor('timeout 60 gh pr create')).toBe('pr-create');
    expect(pointFor('/usr/bin/git commit')).toBe('commit');
  });

  it('ignores other commands, mentions and the merge decision point', () => {
    for (const c of ['git status', 'echo commit', 'echo git commit', 'gh repo create foo', 'git merge main', 'gh pr merge 3',
      'git merge main && gh pr merge 3', 'gh pr view', 'git log --grep commit', 'grep "git commit" notes.md']) {
      expect(pointFor(c), c).toBeNull();
    }
  });

  it('does not count comments or heredoc bodies, and still sees commands after them', () => {
    expect(pointFor('# git commit -m x')).toBeNull();
    expect(pointFor('echo hi # git commit')).toBeNull();
    expect(pointFor('echo a#b; git commit')).toBe('commit');
    expect(pointFor('cat <<EOF\ngit commit -m x\nEOF')).toBeNull();
    expect(pointFor("cat <<'EOF'\ngit commit\nEOF\ngit commit -m real")).toBe('commit');
    expect(pointFor('cat <<-EOF\n\tgit commit\n\tEOF\nls')).toBeNull();
  });

  it('treats a backslash outside quotes as literal and fails closed on an unterminated quote', () => {
    expect(pointFor("echo \\' ; git commit -m x")).toBe('commit');
    expect(pointFor('echo \\" ; gh pr create')).toBe('pr-create');
    expect(pointFor("echo $'a\\'b' ; git commit")).toBe('commit');
    expect(pointFor('echo "git commit')).toBeNull();
    expect(pointFor("git commit -m 'unterminated")).toBeNull();
    expect(pointFor('echo "a ; git commit"')).toBeNull();
  });
});

describe('wisdom-lookup-record: the query (git state only)', () => {
  it('reads unusual staged file names as themselves, not git-quoted', () => {
    const odd = mkdtempSync(join(tmp, 'odd-'));
    git(['init', '-q', '-b', 'main'], odd);
    writeFileSync(join(odd, 'résumé-notes.md'), 'x');
    writeFileSync(join(odd, 'say "hi".txt'), 'x');
    git(['add', '.'], odd);
    expect(queryFor('commit', odd)).toBe('commit résumé notes md say hi txt');
  });

  it('keeps only the first 20 staged paths', () => {
    // 25 short names: the query stays far below 200 characters, so only the path cap can drop f20..f24.
    const many = mkdtempSync(join(tmp, 'many-'));
    git(['init', '-q', '-b', 'main'], many);
    for (let i = 0; i < 25; i++) writeFileSync(join(many, `f${String(i).padStart(2, '0')}`), 'x');
    git(['add', '.'], many);
    const q = queryFor('commit', many);
    expect(q).toBe(`commit ${Array.from({ length: 20 }, (_, i) => `f${String(i).padStart(2, '0')}`).join(' ')}`);
  });

  it('cuts the query at 200 characters', () => {
    // 10 paths of 40-character words: about 420 characters before the cut.
    const long = mkdtempSync(join(tmp, 'long-'));
    git(['init', '-q', '-b', 'main'], long);
    for (let i = 0; i < 10; i++) writeFileSync(join(long, `${String(i)}${'w'.repeat(39)}`), 'x');
    git(['add', '.'], long);
    const q = queryFor('commit', long);
    expect(q).toHaveLength(200);
    expect(q.startsWith(`commit 0${'w'.repeat(39)} 1`)).toBe(true);
  });

  it('keeps the path words when the staged names exceed 1 MiB of git output', () => {
    const big = mkdtempSync(join(tmp, 'big-'));
    git(['init', '-q', '-b', 'main'], big);
    writeFileSync(join(big, 'blob'), 'x');
    const blob = spawnSync('git', ['hash-object', '-w', 'blob'], { cwd: big, encoding: 'utf-8' }).stdout.trim();
    const lines = Array.from({ length: 6000 }, (_, i) => `100644 ${blob}\tlongdir${'x'.repeat(180)}/item${i}.txt`).join('\n') + '\n';
    const r = spawnSync('git', ['update-index', '--add', '--index-info'], { cwd: big, input: lines, encoding: 'utf-8' });
    expect(r.status, r.stderr).toBe(0);
    expect(queryFor('commit', big)).toContain('longdir');
  }, 30_000);

  it('adds no branch words on a detached HEAD', () => {
    const detached = mkdtempSync(join(tmp, 'detached-'));
    git(['init', '-q', '-b', 'main'], detached);
    writeFileSync(join(detached, 'a.txt'), 'x');
    git(['add', 'a.txt'], detached);
    git(['commit', '-q', '-m', 'init'], detached);
    git(['checkout', '-q', '--detach'], detached);
    expect(queryFor('pr-create', detached)).toBe('open pull request');
  });

  it('resolves cd / pushd / git -C target directories without leaking the directory path into the query (#4320)', () => {
    const wt = mkdtempSync(join(tmp, 'secret-wt-name-'));
    git(['init', '-q', '-b', 'fix/worktree-branch'], wt);
    writeFileSync(join(wt, 'README.md'), 'init');
    git(['add', 'README.md'], wt);
    git(['commit', '-q', '-m', 'init'], wt);
    mkdirSync(join(wt, 'change'));
    writeFileSync(join(wt, 'change', 'one-module.ts'), 'x');
    git(['add', 'change/one-module.ts'], wt);

    const rCd = runHook(bash(`cd "${wt}" && git commit -m "wip"`, plain));
    expect(rCd.added).toHaveLength(1);
    expect(rCd.added[0].query).toBe('commit change one module ts');
    expect(rCd.added[0].query).not.toContain('secret-wt-name');

    const rGitC = runHook(bash(`git -C "${wt}" commit -m "wip"`, plain));
    expect(rGitC.added).toHaveLength(1);
    expect(rGitC.added[0].query).toBe('commit change one module ts');
    expect(rGitC.added[0].query).not.toContain('secret-wt-name');

    const rPr = runHook(bash(`pushd "${wt}" && gh pr create --title "t"`, plain));
    expect(rPr.added).toHaveLength(1);
    expect(rPr.added[0].query).toBe('open pull request fix worktree branch');
    expect(rPr.added[0].query).not.toContain('secret-wt-name');
  });
});
