#!/usr/bin/env python3
"""Build the distill corpus from the local-lessons STAGING folder (read-only on staging).

usage: staging_corpus.py --run-dir <dir> [--staging <dir, default $LOCAL_LESSONS_DIR or ~/.kookr/local-lessons>] [--since <ISO ts>]
                         [--slugs a,b,c] [--no-network]

Only repos whose newest _stats.jsonl row has complete=true are read (a daemon may be mid-mine on others).
--since keeps repos whose stats row "at" >= the given ISO timestamp; --slugs restricts to those slugs.

Output (same layout cluster_lessons.py / distill-workflow.js / apply_general.py read):
  <run-dir>/distill/corpus.jsonl   {uid, repo, lang, eco, situation, text, evidence}
                                   uid = "<slug>:<staged uid>" (unique across repos; reference uses shelf:id)
  <run-dir>/distill/slice-<eco>.txt, slices.json, lang.json   (as build_corpus.py)
  <run-dir>/manifest.json          every staged file included: sha256, bytes, line count, lessons used.
Each staged file is read ONCE; hash and lessons come from the same bytes, so the manifest describes
exactly what went into the corpus. Staging is never modified.
"""
import argparse, collections, datetime, hashlib, json, os, subprocess, sys

ECO = {'Rust': 'rust', 'Python': 'python', 'Cython': 'python', 'Jupyter Notebook': 'python', 'Go': 'go',
       'TypeScript': 'js-ts', 'JavaScript': 'js-ts', 'Svelte': 'js-ts', 'Vue': 'js-ts',
       'C': 'c-cpp', 'C++': 'c-cpp', 'Zig': 'c-cpp',
       'Lean': 'proof-assistants', 'Rocq Prover': 'proof-assistants', 'Coq': 'proof-assistants',
       'Agda': 'proof-assistants', 'OCaml': 'proof-assistants',
       'Java': 'jvm-dotnet-other', 'Kotlin': 'jvm-dotnet-other', 'C#': 'jvm-dotnet-other', 'Scala': 'jvm-dotnet-other',
       'Swift': 'jvm-dotnet-other', 'Dart': 'jvm-dotnet-other', 'Ruby': 'jvm-dotnet-other', 'Julia': 'jvm-dotnet-other',
       'PHP': 'jvm-dotnet-other', 'Elixir': 'jvm-dotnet-other'}


def expand(p):
    return os.path.abspath(os.path.expanduser(p))


def load_stats(staging):
    """slug -> newest stats row (later line wins). Malformed lines are ignored."""
    out = {}
    p = os.path.join(staging, '_stats.jsonl')
    if not os.path.isfile(p):
        return out
    for line in open(p, encoding='utf-8'):
        try:
            r = json.loads(line)
        except ValueError:
            continue
        if isinstance(r, dict) and r.get('slug'):
            out[r['slug']] = r
    return out


def lookup_language(repo, cache, network):
    if repo in cache:
        return cache[repo]
    v = ''
    if network:
        try:
            r = subprocess.run(['gh', 'api', 'repos/' + repo, '--jq', '.language'], capture_output=True, text=True, timeout=60)
            v = r.stdout.strip() if r.returncode == 0 else ''
        except (OSError, subprocess.SubprocessError):
            v = ''
    cache[repo] = v if v and v != 'null' else 'unknown'
    return cache[repo]


def build(staging, run_dir, since=None, slugs=None, network=True, lang_lookup=None):
    """Returns (rows, manifest). Writes files under run_dir."""
    staging, run_dir = expand(staging), expand(run_dir)
    out = os.path.join(run_dir, 'distill')
    os.makedirs(out, exist_ok=True)
    stats = load_stats(staging)
    lp = os.path.join(out, 'lang.json')
    cache = json.load(open(lp)) if os.path.isfile(lp) else {}
    lookup = lang_lookup or (lambda repo: lookup_language(repo, cache, network))
    rows, files, skipped = [], [], []
    for slug in sorted(stats):
        st = stats[slug]
        if slugs and slug not in slugs:
            continue
        if st.get('complete') is not True:
            skipped.append({'slug': slug, 'reason': 'not complete'}); continue
        if since and str(st.get('at') or '') < since:
            skipped.append({'slug': slug, 'reason': f"older than --since ({st.get('at')})"}); continue
        path = os.path.join(staging, slug + '.jsonl')
        if not os.path.isfile(path):
            skipped.append({'slug': slug, 'reason': 'file missing'}); continue
        data = open(path, 'rb').read()
        repo, bad, used, nlines = None, 0, 0, 0
        file_rows = []
        for raw in data.decode('utf-8', 'replace').splitlines():
            if not raw.strip():
                continue
            nlines += 1
            try:
                d = json.loads(raw)
                text, uid = d['text'], d['uid']
                assert isinstance(text, str) and text.strip() and uid
            except (ValueError, KeyError, AssertionError, TypeError):
                bad += 1; continue
            repo = repo or d.get('repo') or st.get('repo') or slug
            file_rows.append((d, uid, text))
        repo = repo or st.get('repo') or slug
        if not file_rows:
            skipped.append({'slug': slug, 'reason': 'no usable lessons'}); continue
        lg = lookup(repo)
        eco = ECO.get(lg, 'other')
        for d, uid, text in file_rows:
            rows.append({'uid': f'{slug}:{uid}', 'repo': repo, 'lang': lg, 'eco': eco,
                         'situation': d.get('shelf', ''), 'text': text, 'evidence': d.get('evidence')})
            used += 1
        files.append({'file': slug + '.jsonl', 'slug': slug, 'repo': repo, 'sha256': hashlib.sha256(data).hexdigest(),
                      'bytes': len(data), 'lines': nlines, 'lessons_in_corpus': used, 'unparseable_lines': bad,
                      'stats_at': st.get('at'), 'stats_run': st.get('run')})
    json.dump(cache, open(lp, 'w'), indent=1)
    with open(os.path.join(out, 'corpus.jsonl'), 'w') as f:
        f.write(''.join(json.dumps(r) + '\n' for r in rows))
    by = collections.defaultdict(list)
    for r in rows:
        by[r['eco']].append(r)
    slices = []
    for eco, rs in sorted(by.items()):
        with open(os.path.join(out, f'slice-{eco}.txt'), 'w') as f:
            f.write(''.join(f"{r['uid']} | {r['repo']} | {r['text']}\n" for r in rs))
        slices.append({'name': eco, 'lessons': len(rs), 'repos': len({r['repo'] for r in rs})})
    json.dump(slices, open(os.path.join(out, 'slices.json'), 'w'), indent=1)
    manifest = {'created': datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
                'staging_dir': staging, 'since': since, 'slugs_filter': sorted(slugs) if slugs else None,
                'corpus': os.path.join(out, 'corpus.jsonl'), 'total_lessons': len(rows), 'files': files, 'skipped': skipped}
    json.dump(manifest, open(os.path.join(run_dir, 'manifest.json'), 'w'), indent=1)
    return rows, manifest, slices


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('--run-dir', required=True)
    ap.add_argument('--staging', default=os.environ.get('LOCAL_LESSONS_DIR') or '~/.kookr/local-lessons',
                    help='staging folder; default $LOCAL_LESSONS_DIR, else ~/.kookr/local-lessons (the folder the daemon writes)')
    ap.add_argument('--since')
    ap.add_argument('--slugs')
    ap.add_argument('--no-network', action='store_true', help='do not call gh; languages come from lang.json or become unknown')
    a = ap.parse_args(argv)
    slugs = {s for s in (a.slugs or '').split(',') if s} or None
    rows, m, slices = build(a.staging, a.run_dir, a.since, slugs, not a.no_network)
    for s in slices:
        print(f"{s['name']}: {s['lessons']} lessons, {s['repos']} repos")
    for s in m['skipped']:
        print(f"skipped {s['slug']}: {s['reason']}")
    print(f"total {len(rows)} lessons from {len(m['files'])} staged files -> {m['corpus']}; manifest {a.run_dir}/manifest.json")
    return 0 if rows else 1


if __name__ == '__main__':
    sys.exit(main())
