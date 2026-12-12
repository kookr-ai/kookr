// Tests for wisdom-store-write-guard (issue #4316, slice M2b). The decision
// tables call the exported functions with a synthetic HOME and store in a temp
// directory; the gate, prefilter and output tests run the real .sh wrapper, as
// Claude Code does, with HOME pointed at a temp directory. Nothing here reads
// the operator's ~/.kookr/wisdom.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { contextFor, decideBash, decideEdit } from './wisdom-store-write-guard.mjs';

const HOOK = join(import.meta.dirname, 'wisdom-store-write-guard.sh');

let root;
let home;
let store;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'wisdom-guard-')));
  home = join(root, 'home');
  store = join(home, '.kookr', 'wisdom');
  mkdirSync(join(store, 'core'), { recursive: true });
  mkdirSync(join(home, '.kookr', 'wisdom-backup'), { recursive: true });
  mkdirSync(join(root, 'work'), { recursive: true });
  // A link to the store under another name, and one to a directory inside it.
  symlinkSync(store, join(root, 'alias'));
  symlinkSync(join(store, 'core'), join(root, 'work', 'deep'));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const ctx = (env = {}, cwd = join(root, 'work')) => contextFor(env, cwd, home);
const bash = (command, env, cwd) => decideBash(command, ctx(env, cwd));
const edit = (tool, input, env, cwd) => decideEdit(tool, input, ctx(env, cwd));

describe('edit tools', () => {
  it('denies each edit tool on a path inside the store, reading the right field', () => {
    const target = join(store, 'core', 'a.md');
    expect(edit('Edit', { file_path: target })).toBe(target);
    expect(edit('Write', { file_path: target })).toBe(target);
    expect(edit('MultiEdit', { file_path: target })).toBe(target);
    expect(edit('NotebookEdit', { notebook_path: join(store, 'n.ipynb') })).not.toBeNull();
    // NotebookEdit has no file_path.
    expect(edit('NotebookEdit', { file_path: target })).toBeNull();
  });

  it('resolves relative, ~, .. and symlinked forms', () => {
    const denied = [
      [{ file_path: 'wisdom/core/a.md' }, join(home, '.kookr')],
      [{ file_path: '../.kookr/wisdom/new.md' }, join(home, 'x')],
      [{ file_path: '~/.kookr/wisdom/core/a.md' }],
      [{ file_path: `${home}/.kookr/other/../wisdom/core/a.md` }],
      [{ file_path: join(root, 'alias', 'core', 'a.md') }],
      [{ file_path: 'deep/a.md' }],
      // Physically deep/.. is the store itself, although it reads as work/.
      [{ file_path: 'deep/../a.md' }],
      // The store directory itself, and a file in a directory not created yet.
      [{ file_path: store }],
      [{ file_path: join(store, 'techniques', 'new', 'e.md') }],
    ];
    for (const [input, cwd] of denied) expect(edit('Write', input, {}, cwd), JSON.stringify(input)).not.toBeNull();
  });

  it('allows paths outside the store, including a sibling with the same prefix', () => {
    for (const p of [
      join(home, '.kookr', 'wisdom-backup', 'a.md'),
      join(home, '.kookr', 'settings.json'),
      `${store}/../wisdom-backup/a.md`,
      join(root, 'work', 'a.md'),
      'notes/wisdom/a.md',
    ]) expect(edit('Write', { file_path: p }), p).toBeNull();
  });

  it('follows KOOKR_WISDOM_DIR, then WISDOM_DIR, with blank counted as unset', () => {
    const custom = join(root, 'custom-store');
    const other = join(root, 'other-store');
    const inCustom = { file_path: join(custom, 'core', 'a.md') };
    const inOther = { file_path: join(other, 'a.md') };
    const inDefault = { file_path: join(store, 'a.md') };
    expect(edit('Write', inCustom, { KOOKR_WISDOM_DIR: custom })).not.toBeNull();
    expect(edit('Write', inDefault, { KOOKR_WISDOM_DIR: custom })).toBeNull();
    expect(edit('Write', inCustom, { KOOKR_WISDOM_DIR: custom, WISDOM_DIR: other })).not.toBeNull();
    expect(edit('Write', inOther, { KOOKR_WISDOM_DIR: custom, WISDOM_DIR: other })).toBeNull();
    expect(edit('Write', inOther, { KOOKR_WISDOM_DIR: '  ', WISDOM_DIR: other })).not.toBeNull();
    expect(edit('Write', inDefault, { KOOKR_WISDOM_DIR: '', WISDOM_DIR: ' ' })).not.toBeNull();
    // A `~` in the setting is expanded against HOME.
    expect(edit('Write', { file_path: join(home, 'kw', 'a.md') }, { KOOKR_WISDOM_DIR: '~/kw' })).not.toBeNull();
  });

  it('protects the real directory when the store path is a symlink', () => {
    const real = join(root, 'real-store');
    mkdirSync(real, { recursive: true });
    const linked = join(root, 'linked-store');
    symlinkSync(real, linked);
    expect(edit('Write', { file_path: join(real, 'a.md') }, { KOOKR_WISDOM_DIR: linked })).not.toBeNull();
    expect(edit('Write', { file_path: join(linked, 'a.md') }, { KOOKR_WISDOM_DIR: linked })).not.toBeNull();
  });

  it('allows events without a path', () => {
    expect(edit('Write', {})).toBeNull();
    expect(edit('Write', { file_path: 42 })).toBeNull();
    expect(edit('Write', null)).toBeNull();
  });
});

describe('Bash', () => {
  const S = '~/.kookr/wisdom';
  const DENIED = [
    // redirections, in every spelling the splitter cuts
    `echo x > ${S}/core/a.md`,
    `echo x >> ${S}/core/a.md`,
    `echo x >${S}/core/a.md`,
    `cat > ${S}/core/a.md <<'EOF'\nclaim\nEOF`,
    `echo x &> ${S}/a`,
    `echo x &>> ${S}/a`,
    `echo x >& ${S}/a`,
    `echo x >| ${S}/a`,
    `echo x 2> ${S}/err`,
    'echo x > $HOME/.kookr/wisdom/a',
    'echo x > "${HOME}/.kookr/wisdom/a"',
    // writers
    `tee ${S}/a`,
    `printf x | tee -a ${S}/core/a.md`,
    `rm ${S}/core/a.md`,
    `rm -rf ${S}`,
    'rm -rf ~/.kookr',
    `unlink ${S}/a`,
    `mv ${S}/core/a.md /tmp/`,
    `mv /tmp/a.md ${S}/core/`,
    'mv ~/.kookr ~/.kookr.old',
    `mv -t /tmp ${S}/core/a.md`,
    `mv -t ${S}/core /tmp/a.md`,
    'mv -t/tmp ~/.kookr',
    'mv -ft /tmp ~/.kookr',
    'mv --target-directory /tmp build.log ~/.kookr',
    `mv -t${S} /tmp/a`,
    // into a parent of the store, under the store's own name
    'cp -r /tmp/wisdom ~/.kookr/',
    'cp -r /tmp/wisdom/ ~/.kookr',
    'rsync -a /tmp/wisdom ~/.kookr/',
    'mv /tmp/wisdom ~/.kookr/',
    `cp /tmp/a.md ${S}/core/`,
    `cp -t ${S}/core /tmp/a.md`,
    `cp --target-directory=${S} /tmp/a.md`,
    `cp -rt ${S} /tmp/dir`,
    `rsync -a /tmp/dir/ ${S}/`,
    `install -m 644 /tmp/a ${S}/a`,
    // an option value is not taken for a source or the destination (#4324)
    'rsync -a --exclude x /tmp/wisdom ~/.kookr/',
    'rsync -avze ssh /tmp/wisdom ~/.kookr/',
    `rsync -a /tmp/dir/ ${S}/ --exclude x`,
    'rsync -a --remove-source-files /tmp/wisdom ~/.kookr/',
    `rsync -a --remove-source-files ${S}/a /tmp/`,
    `rsync -a /tmp/x/ ${S}/ --zl 6`,
    `rsync -a /tmp/x/ ${S}/ --log-format %n`,
    `rsync -a /tmp/x/ ${S}/ --time-limit 5`,
    'cp -S .bak -r /tmp/wisdom ~/.kookr/',
    `install -Dm644 /tmp/a ${S}/a`,
    `install -d -m 755 ${S}/new`,
    `ln -s -S .old /tmp/evil ${S}/a.md`,
    `ln -sf /tmp/evil ${S}/core/a.md`,
    `sed -i s/a/b/ ${S}/core/a.md`, // portability-ok: hook input, not run
    `sed -i.bak -e s/a/b/ ${S}/core/a.md`,
    `sed --in-place s/a/b/ ${S}/a`,
    `perl -pi -e s/a/b/ ${S}/a`,
    `truncate -s 0 ${S}/a`,
    `chmod 600 ${S}/core/a.md`,
    `chmod -R u+w ${S}`,
    `chown me ${S}/a`,
    `touch ${S}/a`,
    `mkdir -p ${S}/new`,
    `dd if=/dev/zero of=${S}/a`,
    `shred -u ${S}/a`,
    `find ${S} -name '*.md' -delete`,
    `find ${S} -type f -exec rm {} +`,
    `find ${S} -type f -exec sed -i s/a/b/ {} \\;`, // portability-ok: hook input, not run
    `find ${S} -name '*.md' | xargs rm`,
    `ls ${S}/core | xargs -I{} rm ${S}/core/{}`,
    `tar -xzf /tmp/a.tgz -C ${S}`,
    `tar -czf ${S}/backup.tgz /tmp/x`,
    `unzip /tmp/a.zip -d ${S}`,
    `curl -sSL -o ${S}/a https://example.invalid/a`,
    `wget -O ${S}/a https://example.invalid/a`,
    // git run in the store
    `git -C ${S} commit -am wip`,
    `git -C ${S} add -A`,
    `git -C ${S} reset --hard HEAD~1`,
    `git -C ${S} checkout -- core/a.md`,
    `git -C ${S} pull`,
    `git -C ${S} branch -D old`,
    `git -C ${S} config user.name x`,
    `git -C ${S} stash`,
    `git --git-dir=${S}/.git --work-tree=${S} reset --hard`,
    `GIT_DIR=${S}/.git git update-ref -d HEAD`,
    `git clone https://example.invalid/r ${S}/r`,
    `git init ${S}`,
    `git worktree add ${S}/wt`,
    // the working directory follows cd
    `cd ${S} && rm core/a.md`,
    `cd ${S}; echo x > core/a.md`,
    `cd ${S} && git commit -m x`,
    `cd ${S}/core && sed -i s/a/b/ a.md`, // portability-ok: hook input, not run
    `cd ${S} && patch -p1 < /tmp/fix.diff`,
    // nested shells and one-liners
    `bash -c 'echo x >> ${S}/a'`,
    `sh -lc "rm -rf ${S}/core"`,
    `eval "rm ${S}/a"`,
    `echo $(rm ${S}/a)`,
    `echo \`rm ${S}/a\``,
    `python3 -c "open('${S}/a','w').write('x')"`,
    'python3 -c "import os; open(os.path.expanduser(\'~/.kookr/wisdom/a\'), \'a\')"',
    'node -e "require(\'fs\').writeFileSync(process.env.HOME + \'/.kookr/wisdom/a\', \'x\')"',
    // a wisdom command does not cover a redirection or the next command
    `wisdom show e1 > ${S}/core/e1.md`,
    `wisdom list; rm -rf ${S}`,
    `wisdom list && echo x >> ${S}/a`,
    // prefixes
    `sudo rm ${S}/a`,
    `env FOO=1 rm ${S}/a`,
    `timeout 5 rm ${S}/a`,
    `command rm ${S}/a`,
  ];

  const ALLOWED = [
    // reads
    `cat ${S}/core/a.md`,
    `ls -la ${S}`,
    `grep -rn claim ${S}`,
    `head -5 ${S}/core/a.md > /tmp/out`,
    `wc -l < ${S}/core/a.md`,
    `cp ${S}/core/a.md /tmp/`,
    `rsync -a ${S}/ /tmp/backup/`,
    `tar -czf /tmp/backup.tgz ${S}`,
    `find ${S} -name '*.md'`,
    `find ${S} -name '*.md' -exec cat {} +`,
    `ls ${S} | xargs -n1 echo`,
    `diff ${S}/core/a.md /tmp/a.md`,
    `git -C ${S} log --oneline`,
    `git -C ${S} status --short`,
    `git -C ${S} show HEAD:core/a.md`,
    `git -C ${S} diff HEAD~1`,
    `git -C ${S} branch`,
    `git -C ${S} branch -a -v`,
    `git -C ${S} tag -l`,
    `git -C ${S} config --get user.name`,
    `git -C ${S} remote -v`,
    `git -C ${S} stash list`,
    `cd ${S} && git status && git log -3`,
    `python3 -c "print(open('${S}/core/a.md').read())"`,
    // A heredoc script is not read: editing docs that mention the store is common.
    `python3 - <<'EOF'\np = 'docs/x.md'\ns = open(p).read().replace('${S}', '$KOOKR_WISDOM_DIR')\nopen(p, 'w').write(s)\nEOF`,
    `python3 -c "print('${S}-backup')" > /tmp/x; rm "$TMPDIR/.kookr/wisdom-notes"`,
    // the sanctioned writer and every other wisdom command
    'wisdom apply /tmp/entry.md --approval /tmp/approval.json',
    'bin/wisdom apply /tmp/entry.md --approval /tmp/approval.json',
    './bin/wisdom validate',
    'node bin/wisdom.js lookup "commit"',
    'npx agent-wisdom list',
    'pnpm exec wisdom show e1',
    `KOOKR_WISDOM_DIR=${S} wisdom list`,
    `cd ${S} && wisdom validate`,
    'wisdom lookup "x" > /tmp/out.json',
    // text that only mentions the store
    `git commit -m "fix(hooks): guard ${S} writes"`,
    `gh pr create --title "guard ${S}" --body "rm -rf ${S} is blocked"`,
    `grep -rn '${S}' docs`,
    `echo "rm ${S}/a"`,
    `cat > /tmp/notes.md <<'EOF'\nrm -rf ${S}\necho x > ${S}/a\nEOF`,
    // writes elsewhere, including the sibling with the same prefix
    'echo x > ~/.kookr/wisdom-backup/a',
    'rm -rf ~/.kookr/wisdom-backup',
    // mv into a parent of the store only adds to that parent.
    'mv build.log ~/',
    'mv build.log ~/.kookr/',
    'mv -t ~/.kookr build.log',
    'mv -t/tmp build.log',
    'cp -r /tmp/notes ~/.kookr/',
    // rsync copies a trailing-slash source's contents, not the directory.
    'rsync -a /tmp/wisdom/ ~/.kookr/',
    // an option's value equal to the store's name is not a source (#4324)
    'rsync -a --exclude wisdom /a/ ~/.kookr/',
    'rsync -a --include wisdom --exclude x /a/ ~/.kookr/',
    'rsync -a --filter wisdom /a/ ~/.kookr/',
    'rsync -a -e wisdom /a/ ~/.kookr/',
    'rsync -avze wisdom /a/ ~/.kookr/',
    'cp -r -S wisdom /tmp/notes ~/.kookr/',
    'cp -r --suffix wisdom /tmp/notes ~/.kookr/',
    'install -m wisdom /tmp/a ~/.kookr/',
    'install -o wisdom -g wisdom /tmp/a ~/.kookr/',
    'ln -s -S wisdom /tmp/a ~/.kookr/',
    // a lone rsync operand only lists
    `rsync ${S}/`,
    `mv ${S}-backup/a /tmp/`,
    'rm -rf /tmp/scratch',
    'rm ~/.kookr/hook-errors.log',
    'ls 2>&1 | tail -3',
    'pnpm test 2>&1 >/dev/null',
    'echo x >&2',
  ];

  it('denies writes into the store', () => {
    for (const cmd of DENIED) expect(bash(cmd), cmd).not.toBeNull();
  });

  it('allows reads, wisdom commands, mentions and writes elsewhere', () => {
    for (const cmd of ALLOWED) expect(bash(cmd), cmd).toBeNull();
  });

  it('reports the simple command that writes', () => {
    expect(bash(`wisdom list && rm ${S}/a`)).toBe(`rm ${S}/a`);
  });

  it('resolves relative paths, .., symlinks and the session directory', () => {
    const cwd = join(home, '.kookr');
    expect(bash('echo x > wisdom/core/a.md', {}, cwd)).not.toBeNull();
    expect(bash('rm ../.kookr/wisdom/core/a.md', {}, join(home, 'x'))).not.toBeNull();
    expect(bash(`rm ${root}/alias/core/a.md`)).not.toBeNull();
    expect(bash('rm deep/../a.md')).not.toBeNull();
    // The session already sits in the store.
    expect(bash('rm core/a.md', {}, store)).not.toBeNull();
    expect(bash('git commit -am x', {}, join(store, 'core'))).not.toBeNull();
    expect(bash('git log', {}, store)).toBeNull();
    expect(bash('cd /tmp && rm a.md', {}, store)).toBeNull();
  });

  it('follows a KOOKR_WISDOM_DIR override and its variable', () => {
    const custom = join(root, 'xyz');
    const env = { KOOKR_WISDOM_DIR: custom };
    expect(bash(`echo x > ${custom}/a`, env)).not.toBeNull();
    expect(bash('rm -rf "$KOOKR_WISDOM_DIR/core"', env)).not.toBeNull();
    expect(bash('rm -rf ${WISDOM_DIR}/core', { WISDOM_DIR: custom })).not.toBeNull();
    // With the override, the default location is an ordinary directory.
    expect(bash(`rm ${S}/a`, env)).toBeNull();
  });
});

// ── Through the .sh wrapper ────────────────────────────────────────────────

function baseEnv() {
  const env = { ...process.env, HOME: home };
  for (const k of ['KOOKR_TASK_ID', 'KOOKR_WISDOM_STORE_WRITE_GUARD_SKIP', 'KOOKR_WISDOM_DIR', 'WISDOM_DIR']) delete env[k];
  return env;
}

/** Runs the hook; returns the denial reason, or null when allowed. */
function hook(event, { env = {}, args = [] } = {}) {
  const r = spawnSync('bash', [HOOK, ...args], {
    input: typeof event === 'string' ? event : JSON.stringify({ cwd: join(root, 'work'), ...event }),
    encoding: 'utf-8',
    env: { ...baseEnv(), KOOKR_TASK_ID: 'task-1', ...env },
  });
  expect(r.status).toBe(0);
  if (r.stdout.trim() === '') return null;
  const out = JSON.parse(r.stdout);
  expect(out.hookSpecificOutput.hookEventName).toBe('PreToolUse');
  expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
  return out.hookSpecificOutput.permissionDecisionReason;
}

const writeEvent = (p) => ({ tool_name: 'Write', tool_input: { file_path: p, content: 'x' } });
const bashEvent = (command) => ({ tool_name: 'Bash', tool_input: { command } });

describe('the hook', () => {
  it('denies with the sanctioned command and the doc in the reason', () => {
    const reason = hook(writeEvent(join(store, 'core', 'a.md')));
    expect(reason).toContain('wisdom apply <entry-file> --approval <approval.json>');
    expect(reason).toContain('docs/reference/wisdom-store.md');
    expect(reason).toContain(store);
    const bashReason = hook(bashEvent('rm ~/.kookr/wisdom/core/a.md'), { args: ['--bash'] });
    expect(bashReason).toContain('blocked `rm ~/.kookr/wisdom/core/a.md`');
    expect(bashReason).toContain('wisdom apply');
  });

  it('checks each edit tool and allows an edit elsewhere', () => {
    expect(hook({ tool_name: 'Edit', tool_input: { file_path: join(store, 'a.md'), old_string: 'a', new_string: 'b' } })).not.toBeNull();
    expect(hook({ tool_name: 'MultiEdit', tool_input: { file_path: join(store, 'a.md'), edits: [] } })).not.toBeNull();
    expect(hook({ tool_name: 'NotebookEdit', tool_input: { notebook_path: join(store, 'n.ipynb'), new_source: '' } })).not.toBeNull();
    expect(hook(writeEvent(join(root, 'work', 'a.md')))).toBeNull();
    // Through a symlink whose name does not mention the store: no prefilter for edits.
    expect(hook(writeEvent(join(root, 'alias', 'core', 'a.md')))).not.toBeNull();
  });

  it('runs the Bash check when the store has a name without "wisdom"', () => {
    const custom = join(root, 'kw-store');
    mkdirSync(custom, { recursive: true });
    expect(hook(bashEvent(`echo x > ${custom}/a`), { args: ['--bash'], env: { KOOKR_WISDOM_DIR: custom } })).not.toBeNull();
    // The store's real path, reached through a symlinked setting.
    const link = join(root, 'kw-link');
    symlinkSync(custom, link);
    expect(hook(bashEvent(`rm ${custom}/a`), { args: ['--bash'], env: { KOOKR_WISDOM_DIR: link } })).not.toBeNull();
    // A Bash command that does not name the store never reaches node.
    expect(hook(bashEvent('rm /tmp/a'), { args: ['--bash'], env: { KOOKR_WISDOM_DIR: custom } })).toBeNull();
  });

  it('is off outside a Kookr task and with its kill switch', () => {
    const event = writeEvent(join(store, 'a.md'));
    expect(hook(event, { env: { KOOKR_TASK_ID: '' } })).toBeNull();
    expect(hook(event, { env: { KOOKR_WISDOM_STORE_WRITE_GUARD_SKIP: '1' } })).toBeNull();
    expect(hook(bashEvent('rm ~/.kookr/wisdom/a'), { args: ['--bash'], env: { KOOKR_WISDOM_STORE_WRITE_GUARD_SKIP: '1' } })).toBeNull();
  });

  it('ignores other tools and malformed events', () => {
    expect(hook({ tool_name: 'Read', tool_input: { file_path: join(store, 'a.md') } })).toBeNull();
    expect(hook('not json')).toBeNull();
    expect(hook('not json wisdom', { args: ['--bash'] })).toBeNull();
  });

  it('fails open and logs when a path cannot be resolved', () => {
    // A symlink loop makes realpath throw ELOOP, an internal error.
    const loop = join(root, 'loop');
    mkdirSync(loop, { recursive: true });
    symlinkSync(join(loop, 'b'), join(loop, 'a'));
    symlinkSync(join(loop, 'a'), join(loop, 'b'));
    const log = join(home, '.kookr', 'hook-errors.log');
    rmSync(log, { force: true });
    expect(hook(writeEvent(join(loop, 'a', 'x.md')))).toBeNull();
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, 'utf-8')).toMatch(/ERROR wisdom-store-write-guard: .*ELOOP/);
  });

  it('allows the call when node is missing', () => {
    const bashDir = dirname(spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf-8' }).stdout.trim());
    const r = spawnSync('/bin/bash', [HOOK], {
      input: JSON.stringify(writeEvent(join(store, 'a.md'))),
      encoding: 'utf-8',
      // A PATH with the coreutils the wrapper uses but no node.
      env: { ...baseEnv(), KOOKR_TASK_ID: 'task-1', PATH: [bashDir, '/usr/bin', '/bin'].filter((d) => !existsSync(join(d, 'node'))).join(':') },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('is registered for the edit tools and, with --bash, for Bash', () => {
    const manifest = JSON.parse(readFileSync(join(import.meta.dirname, 'hooks.json'), 'utf-8'));
    const commands = (matcher) => manifest.hooks.PreToolUse
      .filter((e) => e.matcher === matcher)
      .flatMap((e) => e.hooks.map((h) => h.command));
    expect(commands('Edit|Write|MultiEdit|NotebookEdit')).toContain('${CLAUDE_PLUGIN_ROOT}/hooks/wisdom-store-write-guard.sh');
    expect(commands('Bash')).toContain('${CLAUDE_PLUGIN_ROOT}/hooks/wisdom-store-write-guard.sh --bash');
  });
});

// The weekly distillation (slice M3) writes its reports, lock and work files
// to ~/.kookr/wisdom-reports ($KOOKR_WISDOM_REPORTS_DIR). That directory shares
// the store's name as a prefix but is not inside the store, so the guard must
// let every write there through, by the edit tools and by Bash alike.
describe('the distillation reports directory (slice M3)', () => {
  const reports = () => join(home, '.kookr', 'wisdom-reports');

  it('allows the edit tools there', () => {
    mkdirSync(join(reports(), '.work', '2026-W48'), { recursive: true });
    for (const p of [
      join(reports(), 'distill-2026-W48.json'),
      join(reports(), 'pause.json'),
      join(reports(), '.work', '2026-W48', 'drafts.json'),
      '~/.kookr/wisdom-reports/distill-2026-W48.dry-run.json',
    ]) {
      expect(edit('Write', { file_path: p }), p).toBeNull();
      expect(hook(writeEvent(p.replace('~', home))), p).toBeNull();
    }
  });

  it('allows Bash writes, moves and deletes there', () => {
    for (const command of [
      'echo "{}" > ~/.kookr/wisdom-reports/pause.json',
      'cat > ~/.kookr/wisdom-reports/.work/2026-W48/drafts.json <<\'EOF\'\n{}\nEOF',
      'mv /tmp/r.json ~/.kookr/wisdom-reports/distill-2026-W48.json',
      'rm -f ~/.kookr/wisdom-reports/pause.json',
      'rm -rf ~/.kookr/wisdom-reports/.work',
      'kookr wisdom-distill run --dry-run',
    ]) {
      expect(bash(command), command).toBeNull();
      expect(hook(bashEvent(command), { args: ['--bash'] }), command).toBeNull();
    }
  });

  it('still denies the store itself next to it', () => {
    expect(bash('mv ~/.kookr/wisdom-reports/distill-2026-W48.json ~/.kookr/wisdom/techniques/')).not.toBeNull();
  });
});
