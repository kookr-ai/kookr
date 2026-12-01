#!/usr/bin/env python3
"""Print small JSON workflow args for the next queued repositories that are ready.

usage: next_batch.py --run-dir <dir> [--n 6] [--registry <path>] [--min-prs 50]

Ready means: a dump with at least --min-prs (default 50) PRs exists in <runDir>/dumps and the repository is neither
processed in this run nor in the registry. Dumps are matched by the canonical name stored in
meta.json (or the name originally requested), so a renamed repository is not stuck waiting for
a file name it will never get. Repositories that are not ready are explained on stderr.
"""
import argparse, glob, json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
ap = argparse.ArgumentParser()
ap.add_argument('--run-dir', required=True)
ap.add_argument('--n', type=int, default=6)
ap.add_argument('--min-prs', type=int, default=50)
ap.add_argument('--registry', default='~/.kookr/playbook-state/oss-pr-lessons-to-notebooks/registry.json')
a = ap.parse_args()
run = os.path.expanduser(a.run_dir)
dumps = os.path.join(run, 'dumps')
prog = json.load(open(os.path.join(run, 'progress.json')))
reg_path = os.path.expanduser(a.registry)
reg = json.load(open(reg_path)) if os.path.exists(reg_path) else {}
known = {k.lower() for k in list(reg.get('processed', {})) + list(reg.get('excluded', {})) + list(prog.get('processed', {}))}

metas = {}
for f in glob.glob(os.path.join(dumps, '*.meta.json')):
    m = json.load(open(f))
    for name in (m.get('repo'), m.get('requested')):
        if name:
            metas[name.lower()] = m
failed = {}
fp = os.path.join(run, 'prefetch-failed.txt')
if os.path.exists(fp):
    for line in open(fp):
        if line.strip():
            r, _, why = line.rstrip('\n').partition('\t')
            failed[r.lower()] = why

ready = []
seen = set()
for r in prog.get('queue', []):
    m = metas.get(r.lower())
    canon = (m or {}).get('repo', r)
    if canon.lower() in known or canon.lower() in seen:
        continue
    if m is None:
        print(f'not ready: {r}: ' + (f'prefetch failed ({failed[r.lower()]})' if r.lower() in failed else 'no dump yet'), file=sys.stderr)
    elif m.get('prs', 0) < a.min_prs:
        print(f"not ready: {r}: dump holds only {m.get('prs', 0)} PRs, need {a.min_prs} (record it as excluded)", file=sys.stderr)
    elif len(ready) < a.n:
        ready.append({'repo': canon, 'slug': m['slug']})
        seen.add(canon.lower())
print(json.dumps({'dumpsDir': dumps, 'runDir': run, 'repos': ready}))
