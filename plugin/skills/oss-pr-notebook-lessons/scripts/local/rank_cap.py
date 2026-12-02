#!/usr/bin/env python3
"""Rank and cap workflow lessons per shelf BEFORE apply_general.py (which truncates in list order, not by quality).

usage: rank_cap.py <workflow-result.json> --run-dir <dir> --out <ranked.json> [--cap N] [--min-repos 3]

Score = distinct supporting repos after removing the skeptic's bad_uids (+0.5 if the skeptic KEPT unchanged).
Lessons failing the repo/DROP/no-verdict gate are removed here too. Per shelf, keep the top N (default: the
room left from --existing-lines JSON {shelf: lines}, else --max-shelf-lines), ordered best first,
so apply_general.py's room truncation drops the weakest, and a full shelf never evicts a stronger line.
"""
import argparse, json, os, sys


def rank(res, corpus, caps, default_cap, min_repos):
    checks = {c['id']: c for c in res.get('checks', [])}
    by = {}
    for l in res['lessons']:
        c = checks.get(l['id'])
        if not c or c['verdict'] == 'DROP':
            continue
        bad = set(c.get('bad_uids') or [])
        repos = {corpus[u]['repo'] for u in l.get('uids', []) if u in corpus and u not in bad}
        if len(repos) < min_repos:
            continue
        by.setdefault(l['shelf'], []).append((len(repos) + (0.5 if c['verdict'] == 'KEEP' else 0), l))
    out = []
    for sh, ls in by.items():
        ls.sort(key=lambda t: -t[0])
        out += [l for _, l in ls[:caps.get(sh, default_cap)]]
    return {**res, 'lessons': out}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument('result')
    ap.add_argument('--run-dir', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--min-repos', type=int, default=3)
    ap.add_argument('--max-shelf-lines', type=int, default=45)
    ap.add_argument('--existing-lines', help='JSON file {shelf: current line count}')
    a = ap.parse_args(argv)
    res = json.load(open(os.path.expanduser(a.result)))
    res = res.get('result', res)
    corpus = {}
    for line in open(os.path.join(os.path.expanduser(a.run_dir), 'distill', 'corpus.jsonl')):
        if line.strip():
            r = json.loads(line); corpus[r['uid']] = r
    have = json.load(open(a.existing_lines)) if a.existing_lines else {}
    caps = {s: max(0, a.max_shelf_lines - n) for s, n in have.items()}
    new = rank(res, corpus, caps, a.max_shelf_lines, a.min_repos)
    json.dump(new, open(a.out, 'w'), indent=1)
    print(f"{len(res['lessons'])} -> {len(new['lessons'])} lessons ranked/capped -> {a.out}")
    return 0


if __name__ == '__main__':
    sys.exit(main())
