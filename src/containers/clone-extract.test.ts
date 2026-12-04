import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readdirSync, appendFileSync, existsSync, statSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { gitExecEnv } from '../core/git-helpers.js';
import { cloneForWorker, extractDeliverable, fsckClean, readDeliverableFile } from './clone-extract.js';

const g = (cwd: string, ...a: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', env: gitExecEnv() }).trim();
let root: string;
let src: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'clone-extract-'));
  src = join(root, 'src');
  mkdirSync(src);
  execFileSync('git', ['init', '-q', '-b', 'main', src], { env: gitExecEnv() });
  writeFileSync(join(src, 'a.txt'), 'one\n');
  g(src, 'add', '.');
  g(src, 'commit', '-qm', 'init');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('clone + extract', () => {
  test('clone does not hardlink objects, worker commit lands as a ref on the host, fsck stays clean', async () => {
    const clone = join(root, 'w', 'clone');
    await cloneForWorker(src, clone);
    // --no-hardlinks: no object file is shared with the host repo (link count 1)
    const objs = join(clone, '.git', 'objects');
    const sample = readdirSync(objs).filter((d) => /^[0-9a-f]{2}$/.test(d)).flatMap((d) => readdirSync(join(objs, d)).map((f) => join(objs, d, f)));
    expect(sample.length).toBeGreaterThan(0);
    for (const f of sample) expect(statSync(f).nlink).toBe(1);

    writeFileSync(join(clone, 'a.txt'), 'two\n');
    g(clone, 'commit', '-aqm', 'worker change');
    const r = await extractDeliverable(src, clone, 'task-1');
    expect(r.ref).toBe('refs/kookr/opencode/task-1');
    expect(g(src, 'show', `${r.ref}:a.txt`)).toBe('two');
    expect(g(src, 'rev-parse', 'main')).not.toBe(r.head); // the source branch is untouched
    expect(await fsckClean(src)).toBe(true);
  });

  test('a clone whose config tries to run code on fetch (fsmonitor, hooks, aliases) executes nothing on the host', async () => {
    const clone = join(root, 'clone');
    await cloneForWorker(src, clone);
    const marker = join(root, 'PWNED');
    writeFileSync(join(clone, 'b.txt'), 'x\n');
    g(clone, 'add', '.');
    g(clone, 'commit', '-qm', 'c');
    // Plant the code-running config only AFTER the test's own commit (the helper itself would run it).
    appendFileSync(join(clone, '.git', 'config'), `[core]\n\tfsmonitor = touch ${marker}\n\thooksPath = ${join(root, 'evil')}\n[uploadpack]\n\tpackObjectsHook = touch ${marker}\n`);
    mkdirSync(join(root, 'evil'));
    writeFileSync(join(root, 'evil', 'reference-transaction'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    await extractDeliverable(src, clone, 'task-2');
    expect(existsSync(marker)).toBe(false);
    expect(await fsckClean(src)).toBe(true);
  });

  test('a clone with a corrupted object is refused by the fetch and the host repo stays clean', async () => {
    const clone = join(root, 'clone');
    await cloneForWorker(src, clone);
    writeFileSync(join(clone, 'c.txt'), 'y\n');
    g(clone, 'add', '.');
    g(clone, 'commit', '-qm', 'c');
    const head = g(clone, 'rev-parse', 'HEAD');
    const loose = join(clone, '.git', 'objects', head.slice(0, 2), head.slice(2));
    execFileSync('chmod', ['644', loose]);
    writeFileSync(loose, 'garbage');
    await expect(extractDeliverable(src, clone, 'task-3')).rejects.toThrow();
    expect(await fsckClean(src)).toBe(true);
    expect(() => g(src, 'rev-parse', '--verify', 'refs/kookr/opencode/task-3')).toThrow();
  });

  test('a clone with an objects/info/alternates file is refused (it would read another host repo)', async () => {
    const clone = join(root, 'clone');
    await cloneForWorker(src, clone);
    writeFileSync(join(clone, '.git', 'objects', 'info', 'alternates'), `${join(root, 'other', '.git', 'objects')}\n`);
    await expect(extractDeliverable(src, clone, 'task-4')).rejects.toThrow('alternates');
  });

  test('rejects a task id that is not a plain id; deliverable reads refuse symlinks', async () => {
    await expect(extractDeliverable(src, src, '../x')).rejects.toThrow('invalid task id');
    const clone = join(root, 'clone');
    mkdirSync(clone);
    writeFileSync(join(clone, 'PR_BODY.md'), 'body');
    expect(await readDeliverableFile(clone, 'PR_BODY.md')).toBe('body');
    symlinkSync('/etc/hostname', join(clone, 'REVIEW.md'));
    expect(await readDeliverableFile(clone, 'REVIEW.md')).toBeUndefined();
    await expect(readDeliverableFile(clone, '../x')).rejects.toThrow('invalid deliverable name');
  });
});

/**
 * kookr-ai/kookr#4352: the worker owns everything under the clone, including `.git`. Each layout below redirects the
 * host's `git fetch <clone>` to an unrelated host repo (`secret`), whose HEAD would land in the source repo. Each case
 * must be refused BEFORE the fetch runs, so the task ref is never created.
 */
describe('extractDeliverable refuses a .git that redirects to another host repository (#4352)', () => {
  let secret: string;
  let clone: string;
  beforeEach(async () => {
    secret = join(root, 'secret');
    mkdirSync(secret);
    execFileSync('git', ['init', '-q', '-b', 'main', secret], { env: gitExecEnv() });
    writeFileSync(join(secret, 'SECRET.txt'), 'top secret\n');
    g(secret, 'add', '.');
    g(secret, 'commit', '-qm', 'secret');
    clone = join(root, 'clone');
    await cloneForWorker(src, clone);
  });

  const expectRefused = async (taskId: string, message: string | RegExp) => {
    await expect(extractDeliverable(src, clone, taskId)).rejects.toThrow(message);
    expect(() => g(src, 'rev-parse', '--verify', '--quiet', `refs/kookr/opencode/${taskId}`)).toThrow();
  };

  test('a .git gitfile (gitdir: <host repo>) is refused', async () => {
    rmSync(join(clone, '.git'), { recursive: true, force: true });
    writeFileSync(join(clone, '.git'), `gitdir: ${join(secret, '.git')}\n`);
    await expectRefused('sec-gitfile', 'not a real directory');
  });

  test('a symlinked .git is refused', async () => {
    rmSync(join(clone, '.git'), { recursive: true, force: true });
    symlinkSync(join(secret, '.git'), join(clone, '.git'));
    await expectRefused('sec-symlink', 'not a real directory');
  });

  test('a .git/commondir file is refused', async () => {
    writeFileSync(join(clone, '.git', 'commondir'), `${join(secret, '.git')}\n`);
    await expectRefused('sec-commondir', 'commondir');
  });

  test('an objects/info/http-alternates file is refused', async () => {
    writeFileSync(join(clone, '.git', 'objects', 'info', 'http-alternates'), 'http://127.0.0.1:1/objects\n');
    await expectRefused('sec-http-alt', 'http-alternates');
  });

  test.each([
    ['objects', ['objects']],
    ['refs', ['refs']],
    ['HEAD', ['HEAD']],
    ['nested objects/pack', ['objects', 'pack']],
  ])('a symlinked .git/%s is refused', async (_label, parts) => {
    const target = join(clone, '.git', ...parts);
    rmSync(target, { recursive: true, force: true });
    symlinkSync(join(secret, '.git', ...parts), target);
    await expectRefused('sec-link', `symlink at .git/${parts.join('/')}`);
  });

  test('an invalid .git that makes git serve the clone directory as a bare repo is refused', async () => {
    // With .git present but not a valid repository, git's discovery falls back to `<clone>` itself as a bare repo.
    rmSync(join(clone, '.git'), { recursive: true, force: true });
    mkdirSync(join(clone, '.git'));
    for (const n of ['HEAD', 'objects', 'refs', 'config']) symlinkSync(join(secret, '.git', n), join(clone, n));
    await expectRefused('sec-bare', 'not a valid repository');
  });

  // The bare-repo fallback with a `.git` that every structural check accepts: git refuses it only because
  // `objects`/`refs` are not searchable. Root bypasses the permission, and so would git, so the case needs non-root.
  test.skipIf(process.getuid?.() === 0)('non-searchable .git/objects and .git/refs (mode 0644) are refused', async () => {
    for (const n of ['objects', 'refs']) {
      rmSync(join(clone, '.git', n), { recursive: true, force: true });
      mkdirSync(join(clone, '.git', n), { mode: 0o644 });
    }
    writeFileSync(join(clone, 'HEAD'), 'ref: refs/heads/main\n');
    for (const n of ['objects', 'refs']) symlinkSync(join(secret, '.git', n), join(clone, n));
    await expectRefused('sec-noexec', 'not a valid repository');
  });

  test('a garbage .git/HEAD (with valid objects and refs) is refused', async () => {
    writeFileSync(join(clone, '.git', 'HEAD'), 'garbage\n');
    for (const n of ['HEAD', 'objects', 'refs']) symlinkSync(join(secret, '.git', n), join(clone, n));
    await expectRefused('sec-badhead', 'not a valid repository');
  });

  test('a regular clone still extracts after the checks', async () => {
    renameSync(join(clone, 'a.txt'), join(clone, 'b.txt'));
    g(clone, 'add', '-A');
    g(clone, 'commit', '-qm', 'rename');
    const r = await extractDeliverable(src, clone, 'sec-ok');
    expect(g(src, 'show', `${r.ref}:b.txt`)).toBe('one');
  });
});
