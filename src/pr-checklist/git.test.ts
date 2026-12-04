import { describe, expect, it } from 'vitest';
import { ChecklistInputError } from './errors.js';
import { collectDiffFacts, type GitRunner } from './git.js';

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
});
