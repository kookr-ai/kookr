#!/usr/bin/env python3
"""Archive the repository shelves a mining run wrote, after their lessons were distilled (last step).

usage: archive_shelves.py --run-dir <dir> --archive-dir <dir> [--apply] [--notebooks-dir <dir>]

The repository shelves (`patch-author@<slug>`, `code-review@<slug>`) are only useful as raw material for
the general shelves. Once the general lessons are written, the repository shelves would just crowd the
notebook index, so they are copied to an archive and removed. Removing notebooks is the one irreversible
step of the playbook, so this script refuses unless every condition below holds:
  * <runDir>/written-shelves.json exists: only shelves listed there can be archived (apply_batch.py wrote it);
  * <runDir>/preexisting-shelves.json exists and none of the listed shelves is in it: a shelf that existed
    before the run, in particular any shelf tied to the operator's own repositories, is never archived;
  * <runDir>/final-lessons.json exists and says the distillation was applied (a dry-run writes the file too,
    but with applied=false), so the general lessons exist before their sources disappear.

With --apply it copies the shelf files, corpus.jsonl, final-lessons.json and progress.json into the archive
with a README that holds restore commands, checks that every copy is byte-identical, and only then removes the
shelf files: with `git rm` on explicit paths and one commit when the notebooks directory is a git repository
(never `git add -A`, so unrelated changes are not swept in), otherwise by plain delete. Without --apply it
prints what it would do and changes nothing.
"""
import argparse, os, shutil, subprocess, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nbcommon import expand, load_json, notebooks_dir

ap = argparse.ArgumentParser()
ap.add_argument('--run-dir', required=True)
ap.add_argument('--archive-dir', required=True)
ap.add_argument('--apply', action='store_true')
ap.add_argument('--notebooks-dir')
a = ap.parse_args()

RUN = expand(a.run_dir)
ARC = expand(a.archive_dir)
NB = notebooks_dir(a.notebooks_dir)


def die(msg):
    print('REFUSED: ' + msg, file=sys.stderr)
    sys.exit(1)


written = load_json(os.path.join(RUN, 'written-shelves.json'))
if not written:
    die(f'{RUN}/written-shelves.json is missing or empty; nothing this process wrote can be identified')
pre = load_json(os.path.join(RUN, 'preexisting-shelves.json'))
if pre is None:
    die(f'{RUN}/preexisting-shelves.json is missing: preflight must record the shelves present before the run')
clash = sorted(set(written) & {p[:-3] if p.endswith('.md') else p for p in pre})
if clash:
    die('these shelves existed before the run and will not be archived: ' + ', '.join(clash))
final = load_json(os.path.join(RUN, 'final-lessons.json'))
if final is None:
    die(f'{RUN}/final-lessons.json is missing: run apply_general.py first')
if not final.get('applied'):
    die('final-lessons.json is from a dry-run (applied is not true): run apply_general.py --apply first')
bad = [s for s in written if '/' in s or s.startswith('.') or '@' not in s]
if bad:
    die('written-shelves.json holds names that are not repository shelves: ' + ', '.join(bad))

files = []
for s in sorted(set(written)):
    p = os.path.join(NB, s + '.md')
    if os.path.isfile(p):
        files.append((s, p))
    else:
        print(f'note: {s}.md is not in {NB} (never created or already removed); skipped')
print(f'{len(files)} shelf files to archive from {NB} to {ARC}')
for s, _ in files[:10]:
    print('  ' + s)
if len(files) > 10:
    print(f'  ... and {len(files) - 10} more')
if not a.apply:
    print('dry-run: nothing copied or removed; re-run with --apply')
    sys.exit(0)
if not files:
    die('no shelf files found to archive')

os.makedirs(os.path.join(ARC, 'shelves'), exist_ok=True)
copies = [(p, os.path.join(ARC, 'shelves', s + '.md')) for s, p in files]
for name, src in (('corpus.jsonl', os.path.join(RUN, 'distill', 'corpus.jsonl')),
                  ('final-lessons.json', os.path.join(RUN, 'final-lessons.json')),
                  ('progress.json', os.path.join(RUN, 'progress.json')),
                  ('written-shelves.json', os.path.join(RUN, 'written-shelves.json'))):
    if os.path.isfile(src):
        copies.append((src, os.path.join(ARC, name)))
for src, dst in copies:
    shutil.copyfile(src, dst)
for src, dst in copies:
    if open(src, 'rb').read() != open(dst, 'rb').read():
        die(f'copy of {src} is not byte-identical; nothing was removed')


def git(*args):
    return subprocess.run(['git', '-C', NB, *args], capture_output=True, text=True)


is_git = git('rev-parse', '--is-inside-work-tree').stdout.strip() == 'true'
head = git('rev-parse', 'HEAD').stdout.strip() if is_git else ''
tracked = []
if is_git:
    tracked = [p for _, p in files if git('ls-files', '--error-unmatch', '--', p).returncode == 0]
rel = lambda p: os.path.relpath(p, NB)
restore_git = (f"git -C {NB} revert <the archive commit>  (find it with: git -C {NB} log --grep 'archive {len(files)}')"
               if is_git else '(the notebooks directory is not a git repository; use the copy commands)')
readme = f"""# Archived notebook shelves

{len(files)} repository shelves written by the OSS PR lessons run `{os.path.basename(RUN.rstrip('/'))}`, removed from the live
notebooks after their general content was distilled into the shelves listed in `final-lessons.json`.

- `shelves/`: the shelf files, byte-identical to the live ones when archived{f' (notebooks commit {head})' if head else ''}.
- `corpus.jsonl`: one line per lesson (uid = shelf:id, repo, language, text).
- `final-lessons.json`: each general lesson with the uids and repositories that support it, plus every rejection.
- `progress.json`: the run's processed repositories. `written-shelves.json`: the shelves this archive holds.

Restore one repository's shelves (for example before contributing to it):

    cp shelves/*@<slug>.md {NB}/

then, when the notebooks directory is a git repository, `git -C {NB} add -- '*@<slug>.md'` and commit.

Restore everything: `cp shelves/*.md {NB}/`, or {restore_git}.
"""
open(os.path.join(ARC, 'README.md'), 'w').write(readme)

if tracked:
    r = git('rm', '-q', '--', *[rel(p) for p in tracked])
    if r.returncode:
        die('git rm failed (archive is complete, nothing else was changed): ' + r.stderr.strip())
    # --only with explicit paths commits just these deletions, even if the operator has other staged changes.
    r = git('commit', '--only', '-q', '-m', f'chore(notebooks): archive {len(files)} OSS PR repo shelves',
            '--', *[rel(p) for p in tracked])
    if r.returncode:
        die('git commit failed; the files were removed from the index: ' + (r.stderr + r.stdout).strip())
for _, p in files:
    if os.path.exists(p):  # untracked or non-git files
        os.remove(p)
print(f'archived {len(files)} shelves to {ARC}' + (f'; removed with git rm in one commit' if tracked else '; removed by plain delete'))
