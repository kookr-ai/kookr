import { describe, expect, it } from 'vitest';
import { ChecklistInputError } from './errors.js';
import { collectDiffFacts, resolveBase, type GitRunner } from './git.js';

type Reply = { stdout?: string; stderr?: string; exitCode?: number };

function fakeGit(map: Record<string, Reply>): GitRunner {
  return async (args) => {
    const hit = map[args.join(' ')];
    return { stdout: hit?.stdout ?? '', stderr: hit?.stderr ?? '', exitCode: hit?.exitCode ?? (hit ? 0 : 1) };
  };
}

const RANGE = 'B...HEAD';
const OK = {
  'merge-base origin/main HEAD': { stdout: 'B' },
  [`diff --name-status ${RANGE}`]: { stdout: 'A\tsrc/x.ts' },
  [`diff --unified=0 ${RANGE}`]: { stdout: '+++ b/src/x.ts\n+const t = process.env.NEW_VAR;' },
};

// Issue #4358: a failed diff used to read as an empty diff (baseUnresolved:
// false, no added lines), so the secret and env-var scans passed on exactly
// the diffs too big to read. It must fail closed instead.
describe('collectDiffFacts fails closed when a diff cannot be read', () => {
  it('collects facts from a readable diff', async () => {
    const facts = await collectDiffFacts(fakeGit(OK), 'main');
    expect(facts).toMatchObject({ baseUnresolved: false, addedFiles: ['src/x.ts'], changedPaths: ['src/x.ts'] });
    expect(facts.addedScannableLines).toEqual([{ file: 'src/x.ts', text: 'const t = process.env.NEW_VAR;' }]);
  });

  it.each([
    ['--name-status', 'a non-zero exit', { exitCode: 128, stderr: 'fatal: bad revision' }, /git diff --name-status failed: fatal: bad revision/],
    ['--unified=0', 'a non-zero exit', { exitCode: 128, stderr: 'fatal: bad revision' }, /git diff --unified=0 failed: fatal: bad revision/],
    // execGit reports a maxBuffer overflow and a timeout as exit code 1 with the
    // Node error message in stderr, and truncated (or empty) stdout.
    ['--unified=0', 'a maxBuffer overflow', { exitCode: 1, stdout: '+++ b/src/x.ts\n+partial', stderr: 'stdout maxBuffer length exceeded' }, /maxBuffer length exceeded/],
    ['--name-status', 'a timeout', { exitCode: 1, stderr: 'Command failed: git diff --name-status B...HEAD' }, /git diff --name-status failed: Command failed/],
  ])('git diff %s with %s throws ChecklistInputError', async (flag, _what, reply, message) => {
    const git = fakeGit({ ...OK, [`diff ${flag} ${RANGE}`]: reply });
    const run = collectDiffFacts(git, 'main');
    await expect(run).rejects.toBeInstanceOf(ChecklistInputError);
    await expect(run).rejects.toThrow(message);
  });

  it('a failure with no stderr still names the exit code', async () => {
    const git = fakeGit({ ...OK, [`diff --unified=0 ${RANGE}`]: { exitCode: 2 } });
    await expect(collectDiffFacts(git, 'main')).rejects.toThrow(/git diff --unified=0 failed: exit code 2/);
  });

  it('decodes C-quoted non-ASCII, tab, quote, and backslash paths so scans cannot be bypassed (#4669)', async () => {
    const secretLine = 'const key = "AKIA' + 'IOSFODNN7EXAMPLE";';
    const envLine = 'const v = process' + '.env.SUPER_SECRET_NEW_VAR;';
    const git = fakeGit({
      ...OK,
      [`diff --name-status ${RANGE}`]: {
        stdout: 'A\t"src/caf\\303\\251.ts"\nR100\tsrc/old.ts\t"src/a\\tb\\\\\\"c.ts"',
      },
      [`diff --unified=0 ${RANGE}`]: {
        stdout: [
          'diff --git "a/src/caf\\303\\251.ts" "b/src/caf\\303\\251.ts"',
          '--- /dev/null',
          '+++ "b/src/caf\\303\\251.ts"',
          '@@ -0,0 +1,2 @@',
          `+${secretLine}`,
          `+${envLine}`,
          '--- a/src/old.ts',
          '+++ "b/src/a\\tb\\\\\\"c.ts"',
          '@@ -1 +1,1 @@',
          '+++ "b/not-a-header.ts"',
        ].join('\n'),
      },
    });
    const facts = await collectDiffFacts(git, 'main');
    expect(facts.changedPaths).toEqual(['src/café.ts', 'src/a\tb\\"c.ts']);
    expect(facts.addedFiles).toEqual(['src/café.ts']);
    expect(facts.addedSourceLines).toEqual([secretLine, envLine, '++ "b/not-a-header.ts"']);
    expect(facts.addedScannableLines).toEqual([
      { file: 'src/café.ts', text: secretLine },
      { file: 'src/café.ts', text: envLine },
      { file: 'src/a\tb\\"c.ts', text: '++ "b/not-a-header.ts"' },
    ]);
  });

  it('clears currentFile on +++ /dev/null and fails closed on unparseable +++ headers (#4669)', async () => {
    const deleted = fakeGit({
      ...OK,
      [`diff --unified=0 ${RANGE}`]: {
        stdout: '+++ b/src/x.ts\n+const a = 1;\n+++ /dev/null\n+stray',
      },
    });
    expect((await collectDiffFacts(deleted, 'main')).addedScannableLines).toEqual([
      { file: 'src/x.ts', text: 'const a = 1;' },
    ]);

    const malformed = fakeGit({
      ...OK,
      [`diff --unified=0 ${RANGE}`]: {
        stdout: '--- /dev/null\n+++ "b/src/unterminated.ts\n+const a = 1;',
      },
    });
    await expect(collectDiffFacts(malformed, 'main')).rejects.toBeInstanceOf(ChecklistInputError);
  });
});

// #4279: a branch cut from `staging` was compared with `main`, so the checklist counted every
// module other merged pull requests had added.
describe('resolveBase picks the pull request\'s own merge base', () => {
  const count = (sha: string, n: number) => ({ [`rev-list --count ${sha}..HEAD`]: { stdout: String(n) } });
  // The commits on staging's own first-parent line.
  const stagingLine = (...shas: string[]) => ({ 'rev-list --first-parent origin/staging': { stdout: shas.join('\n') } });

  it('uses staging when the branch was cut from it and staging is closer to HEAD', async () => {
    const git = fakeGit({
      'merge-base origin/main HEAD': { stdout: 'M' },
      'merge-base origin/staging HEAD': { stdout: 'S' },
      ...count('M', 40),
      ...count('S', 3),
      ...stagingLine('s2', 'S', 's0'),
    });
    expect(await resolveBase(git, 'main')).toBe('S');
  });

  it('keeps the requested base when it is as close as, or closer than, staging', async () => {
    const git = fakeGit({
      'merge-base origin/main HEAD': { stdout: 'M' },
      'merge-base origin/staging HEAD': { stdout: 'S' },
      ...count('M', 3),
      ...count('S', 3),
      ...stagingLine('S'),
    });
    expect(await resolveBase(git, 'main')).toBe('M');
  });

  it('never lets staging win with an empty diff: a branch already merged into staging keeps the requested base', async () => {
    const git = fakeGit({
      'merge-base origin/main HEAD': { stdout: 'M' },
      'merge-base origin/staging HEAD': { stdout: 'HEAD' },
      ...count('M', 40),
      ...count('HEAD', 0),
      ...stagingLine('HEAD'),
    });
    expect(await resolveBase(git, 'main')).toBe('M');
  });

  it('does not trust a staging merge base reached through a merge of the branch itself (the scans would miss its earlier commits)', async () => {
    const git = fakeGit({
      'merge-base origin/main HEAD': { stdout: 'M' },
      'merge-base origin/staging HEAD': { stdout: 'E' }, // the branch's own earlier commit, merged into staging for QA
      ...count('M', 5),
      ...count('E', 1),
      ...stagingLine('s3', 'merge-of-branch', 's0'), // E is not on staging's first-parent line
    });
    expect(await resolveBase(git, 'main')).toBe('M');
  });

  it('falls back to the requested base when there is no staging branch', async () => {
    const git = fakeGit({ 'merge-base origin/main HEAD': { stdout: 'M' }, ...count('M', 3) });
    expect(await resolveBase(git, 'main')).toBe('M');
  });

  it('is unresolved when no candidate has a merge base', async () => {
    expect(await resolveBase(fakeGit({}), 'main')).toBeNull();
  });
});
