#!/usr/bin/env python3
"""Archive exactly the staged files named in a staging_corpus.py manifest.

usage: archive_staging.py --manifest <manifest.json> [--apply] [--archive-root ~/.kookr/local-lessons-archive]
                          [--run-dir <dir>] [--final-lessons <final-lessons.json>] [--allow-unapplied]

Dry-run by default. For each manifest file: it must exist directly in manifest.staging_dir and its sha256 must
equal the manifest's. A changed or missing file is skipped and reported, never moved. Nothing outside the
manifest is touched (names with a path separator are refused). With --apply: copy to
<archive-root>/<YYYY-MM-DD>[-n]/, verify the copy's hash, re-check the source hash, then delete the source.
Also writes README.md, source-map.json (corpus uid -> file:line) and a copy of the manifest, and --run-dir's
corpus.jsonl / final-lessons.json when present. If --final-lessons is given, --apply refuses unless it says
applied=true (the general lessons must exist before their sources leave staging) or --allow-unapplied.
"""
import argparse, datetime, hashlib, json, os, shutil, sys


def expand(p):
    return os.path.abspath(os.path.expanduser(p))


def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1 << 20), b''):
            h.update(b)
    return h.hexdigest()


def plan(manifest):
    """-> (ok, skipped); ok entries are manifest rows whose file is present with the recorded hash."""
    staging = expand(manifest['staging_dir'])
    ok, skipped = [], []
    for e in manifest['files']:
        name = e['file']
        if os.path.basename(name) != name or name.startswith('.') or not name.endswith('.jsonl') or name == '_stats.jsonl':
            skipped.append((name, 'refused: not a plain staged lesson file name')); continue
        p = os.path.join(staging, name)
        if os.path.islink(p) or not os.path.isfile(p):
            skipped.append((name, 'missing (or a symlink)')); continue
        if sha(p) != e['sha256']:
            skipped.append((name, 'changed since the corpus was built (sha256 differs); left in staging')); continue
        ok.append(e)
    return ok, skipped


def source_map(staging, entries):
    m = {}
    for e in entries:
        with open(os.path.join(staging, e['file']), encoding='utf-8') as f:
            for i, raw in enumerate(f, 1):
                if not raw.strip():
                    continue
                try:
                    uid = json.loads(raw)['uid']
                except (ValueError, KeyError, TypeError):
                    continue
                m[f"{e['slug']}:{uid}"] = {'file': e['file'], 'line': i}
    return m


def pick_dir(root, today):
    d, n = os.path.join(root, today), 1
    while os.path.exists(d):
        n += 1
        d = os.path.join(root, f'{today}-{n}')
    return d


def archive(manifest, manifest_path, apply, root, run_dir=None, final_lessons=None, allow_unapplied=False, today=None, log=print):
    staging = expand(manifest['staging_dir'])
    ok, skipped = plan(manifest)
    for n, why in skipped:
        log(f'SKIP {n}: {why}')
    log(f'{len(ok)} of {len(manifest["files"])} manifest files archivable from {staging}')
    if not apply:
        for e in ok[:10]:
            log(f"  would move {e['file']} ({e['lines']} lines)")
        log('dry-run: nothing moved; re-run with --apply')
        return {'moved': [], 'skipped': skipped, 'dir': None}
    if final_lessons and not allow_unapplied:
        fl = json.load(open(expand(final_lessons))) if os.path.isfile(expand(final_lessons)) else None
        if not fl or not fl.get('applied'):
            raise SystemExit('REFUSED: final-lessons.json is missing or not applied=true; run apply_general.py --apply first')
    if not ok:
        raise SystemExit('REFUSED: nothing archivable')
    dest = pick_dir(expand(root), today or datetime.date.today().isoformat())
    os.makedirs(dest)
    smap = source_map(staging, ok)
    moved = []
    for e in ok:
        src, dst = os.path.join(staging, e['file']), os.path.join(dest, e['file'])
        shutil.copyfile(src, dst)
        if sha(dst) != e['sha256'] or sha(src) != e['sha256']:
            os.remove(dst)
            skipped.append((e['file'], 'changed during copy; left in staging')); log(f"SKIP {e['file']}: changed during copy")
            continue
        os.remove(src)
        moved.append(e)
    names = {e['file'] for e in moved}
    smap = {k: v for k, v in smap.items() if v['file'] in names}
    json.dump(smap, open(os.path.join(dest, 'source-map.json'), 'w'), indent=1)
    json.dump({**manifest, 'moved': sorted(names), 'skipped_at_archive': [list(s) for s in skipped]},
              open(os.path.join(dest, 'manifest.json'), 'w'), indent=1)
    for src, nm in ((run_dir and os.path.join(expand(run_dir), 'distill', 'corpus.jsonl'), 'corpus.jsonl'),
                    (final_lessons and expand(final_lessons), 'final-lessons.json')):
        if src and os.path.isfile(src):
            shutil.copyfile(src, os.path.join(dest, nm))
    open(os.path.join(dest, 'README.md'), 'w').write(f"""# Archived local-lessons staging files

Archived {datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')} from `{staging}`.
{len(moved)} files, {sum(e['lines'] for e in moved)} lines; each was verified by sha256 against the corpus manifest before moving.

- `<slug>.jsonl`: the staged lesson files, byte-identical to what was distilled.
- `manifest.json`: files with sha256, line counts, and any file skipped (left in staging).
- `source-map.json`: corpus uid (`<slug>:<staged uid>`) -> {{file, line}}. Maps a general lesson's source uids
  in `final-lessons.json` back to the exact staged line.
- `corpus.jsonl` / `final-lessons.json`: copied when available.

Restore one repo: `cp {dest}/<slug>.jsonl {staging}/` (only if the daemon has not re-mined that slug; check first).
""")
    log(f'archived {len(moved)} files to {dest}; {len(skipped)} skipped')
    return {'moved': sorted(names), 'skipped': skipped, 'dir': dest}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--manifest', required=True)
    ap.add_argument('--apply', action='store_true')
    ap.add_argument('--dry-run', action='store_true', help='default; accepted for clarity')
    ap.add_argument('--archive-root', default='~/.kookr/local-lessons-archive')
    ap.add_argument('--run-dir')
    ap.add_argument('--final-lessons')
    ap.add_argument('--allow-unapplied', action='store_true')
    a = ap.parse_args(argv)
    if a.apply and a.dry_run:
        sys.exit('--apply and --dry-run conflict')
    m = json.load(open(expand(a.manifest)))
    archive(m, a.manifest, a.apply, a.archive_root, a.run_dir, a.final_lessons, a.allow_unapplied)
    return 0


if __name__ == '__main__':
    sys.exit(main())
