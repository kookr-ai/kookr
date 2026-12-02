#!/usr/bin/env python3
"""Split the distill corpus into reader-sized parts for consolidate-workflow.js (read-only on its inputs).

usage: split_parts.py --run-dir <dir> [--slice-lessons 900] [--cluster-chars 110000]

Reads <run-dir>/distill/{corpus.jsonl, slice-<eco>.txt, clusters.txt} (staging_corpus.py and cluster_lessons.py write them) and writes
  <run-dir>/distill/parts/slice-<eco>-NN.txt   about --slice-lessons lessons each, cut on repository boundaries so a
                                               repository is never split across two readers
  <run-dir>/distill/parts/clusters-NN.txt      about --cluster-chars characters each, cut on cluster boundaries
  <run-dir>/distill/parts.json                 the list the workflow takes as args.parts
Why: with thousands of lessons a whole ecosystem slice no longer fits one reader's context (17,800 lessons gave a
250k-token JS/TS slice). Lessons with no evidence quote are left out of every part: in an audit they were all weak.
"""
import argparse, glob, json, os, re, sys


def split_slice(lines, target_lessons):
    """Group `uid | owner/repo | text` lines by repository, then pack whole repositories into about-equal parts."""
    by_repo = {}
    for l in lines:
        by_repo.setdefault(l.split(' | ')[1], []).append(l)
    n = max(1, round(len(lines) / target_lessons))
    target = len(lines) / n
    parts, cur, repos = [], [], 0
    for ls in by_repo.values():
        if cur and len(cur) + len(ls) / 2 > target and len(parts) < n - 1:
            parts.append((cur, repos)); cur, repos = [], 0
        cur += ls; repos += 1
    if cur:
        parts.append((cur, repos))
    return parts


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--run-dir', required=True)
    ap.add_argument('--slice-lessons', type=int, default=900); ap.add_argument('--cluster-chars', type=int, default=110000)
    a = ap.parse_args()
    d = os.path.join(os.path.expanduser(a.run_dir), 'distill')
    noev = set()
    for l in open(os.path.join(d, 'corpus.jsonl')):
        o = json.loads(l)
        if not ((o.get('evidence') or {}).get('quotes') or []):
            noev.add(o['uid'])
    keep = lambda l: l.split(' | ')[0] not in noev
    os.makedirs(os.path.join(d, 'parts'), exist_ok=True)
    for old in glob.glob(os.path.join(d, 'parts', '*.txt')):
        os.remove(old)
    parts = []
    for f in sorted(glob.glob(os.path.join(d, 'slice-*.txt'))):
        eco = os.path.basename(f)[len('slice-'):-len('.txt')]
        lines = [l for l in open(f).read().splitlines() if l.strip() and ' | ' in l and keep(l)]
        for k, (ls, repos) in enumerate(split_slice(lines, a.slice_lessons) if lines else []):
            fn = f'slice-{eco}-{k:02d}.txt'
            open(os.path.join(d, 'parts', fn), 'w').write('\n'.join(ls) + '\n')
            parts.append({'file': fn, 'kind': 'slice', 'eco': eco, 'lessons': len(ls), 'repos': repos})
    cpath = os.path.join(d, 'clusters.txt')
    clusters = [c for c in re.split(r'(?m)^(?=## cluster )', open(cpath).read()) if c.strip()] if os.path.exists(cpath) else []
    cur, n, k = '', 0, 0

    def flush():
        nonlocal cur, n, k
        if cur:
            fn = f'clusters-{k:02d}.txt'
            open(os.path.join(d, 'parts', fn), 'w').write(cur)
            parts.append({'file': fn, 'kind': 'clusters', 'clusters': n})
            cur, n, k = '', 0, k + 1
    for c in clusters:
        c = '\n'.join(l for l in c.splitlines() if l.startswith('##') or (l.strip() and keep(l))) + '\n'
        if cur and len(cur) + len(c) > a.cluster_chars:
            flush()
        cur += c; n += 1
    flush()
    json.dump(parts, open(os.path.join(d, 'parts.json'), 'w'), indent=1)
    ns = sum(p['kind'] == 'slice' for p in parts)
    print(f"{len(parts)} parts ({ns} slice, {len(parts) - ns} cluster) -> {os.path.join(d, 'parts.json')}; {len(noev)} lessons without an evidence quote left out")
    if not parts:
        sys.exit(1)


if __name__ == '__main__':
    main()
