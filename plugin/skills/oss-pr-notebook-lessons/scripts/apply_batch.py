#!/usr/bin/env python3
"""Write one batch's verified lessons to the `nb` notebooks and record progress.

usage: apply_batch.py <workflow-output.json> --run-dir <dir> [--registry <path>] [--dry-run]
         [--promotion-min-repos 3] [--promotions-per-batch 1] [--domain-shelves a,b,c] [--max-lessons-per-repo 14]
         [--min-code-review-lessons 4]

The prompts ask for few promotions, but a prompt is not enforcement: the shelf whitelist, the
distinct-repository threshold and the per-batch cap are enforced here, and so are the per-repository
lesson cap, the minimum of code-review lessons per repository (fewer go to patch-author@<slug>) and the
removal of PR and issue numbers from lesson text. Every add to a full shelf
evicts the lowest-scored entry, so evictions caused by a promotion are logged to
<runDir>/evictions.jsonl for later restoration.

Every repository shelf this script writes is appended to <runDir>/written-shelves.json. That list is the
only set of shelves the later distill and archive steps (build_corpus.py, archive_shelves.py) are allowed
to read and remove, so a shelf that this process did not create can never be archived. Promotions go to
domain shelves, which are not repository shelves, so they are never listed there.

A repository lesson is never written to a shelf listed in <runDir>/preexisting-shelves.json (the shelves
that existed before the run's first write): such a shelf holds the operator's own lessons, and an add to
a full one would evict one. The lesson is reported as NOT-ADDED, and a repository whose lessons were all
refused for that reason is dropped from the queue without being registered. Outside a dry-run, the
script refuses to start when that file is missing.
"""
import argparse, datetime, json, os, re, subprocess, sys

ap = argparse.ArgumentParser()
ap.add_argument('output')
ap.add_argument('--run-dir', required=True)
ap.add_argument('--registry', default='~/.kookr/playbook-state/oss-pr-lessons-to-notebooks/registry.json')
ap.add_argument('--dry-run', action='store_true')
ap.add_argument('--promotion-min-repos', type=int, default=3)
ap.add_argument('--promotions-per-batch', type=int, default=1)
ap.add_argument('--domain-shelves', default='patch-author,code-review,test-quality-reviewer,change-verifier,failure-mode-analyst')
ap.add_argument('--max-lessons-per-repo', type=int, default=14)
ap.add_argument('--min-code-review-lessons', type=int, default=4)
a = ap.parse_args()

RUN = os.path.expanduser(a.run_dir)
PROG = os.path.join(RUN, 'progress.json')
REG = os.path.expanduser(a.registry)
DOMAIN = {s.strip() for s in a.domain_shelves.split(',') if s.strip()}
HERE = os.path.dirname(os.path.abspath(__file__))
res = json.load(open(a.output))
res = res.get('result', res)
prog = json.load(open(PROG))
prog.setdefault('processed', {}); prog.setdefault('queue', []); prog.setdefault('generic_pool', [])
now = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
run_id = os.path.basename(RUN.rstrip('/'))
PRE_PATH = os.path.join(RUN, 'preexisting-shelves.json')
if os.path.exists(PRE_PATH):
    PRE = {x[:-3] if x.endswith('.md') else x for x in json.load(open(PRE_PATH))}
elif a.dry_run:
    PRE = set()
else:
    sys.exit(f'REFUSED: {PRE_PATH} is missing: preflight must record the shelves present before the run')


def strip_refs(t):
    """Remove PR and issue numbers: parenthesised groups like "(see #123, #456)" first, then bare "in #63373"."""
    t = re.sub(r'\s*\((?:[^()#]*?)#\d+[^)]*\)', '', t)
    t = re.sub(r'\s*(?<![\w&])(?:\b(?:in|see|by|via|since|from|per)\s+)?#\d+\b', '', t, flags=re.I)
    return re.sub(r'\s+([.,;:])', r'\1', t).strip()


def clean(t):
    t = strip_refs(t)
    return t.replace('&gt;', '>').replace('&lt;', '<').replace('&amp;', '&').strip()


def route_repo_lessons(lessons, slug, cap, min_cr):
    """Apply the per-repository cap, force the batch repo's slug and move a thin code-review shelf to patch-author."""
    kept = lessons[:cap]
    base = lambda l: l['shelf'].strip().lower().split('@')[0]
    n_cr = sum(base(l) == 'code-review' for l in kept)
    out = []
    for l in kept:
        b = base(l)
        if b == 'code-review' and n_cr < min_cr:
            b = 'patch-author'
        out.append((b + '@' + slug, l['lesson']))
    return out


def append_jsonl(name, obj):
    with open(os.path.join(RUN, name), 'a') as f:
        f.write(json.dumps(obj) + '\n')


def nb_show(shelf):
    r = subprocess.run(['nb', 'show', shelf, '--json'], capture_output=True, text=True)
    try:
        return json.loads(r.stdout).get('entries', [])
    except ValueError:
        return []


def nbadd(shelf, text, kind):
    """Returns the first line nb printed, or 'ok'. 'skipped: ...' means nothing was sent."""
    if kind == 'repo_lesson' and shelf in PRE:
        return 'skipped: pre-existing shelf'
    text = clean(text)
    if len(text) > 200:
        return 'skipped: over 200 characters'
    if not re.fullmatch(r'[a-z0-9-]+(@[a-z0-9._-]+)?', shelf):
        return 'skipped: invalid shelf name'
    if a.dry_run:
        append_jsonl('candidates.jsonl', {'kind': kind, 'shelf': shelf, 'lesson': text})
        return 'added (dry-run)'
    r = subprocess.run(['nb', 'add', shelf, '-'], input=text, capture_output=True, text=True)
    out = (r.stdout + r.stderr).strip()
    return out.splitlines()[0][:80] if out else 'ok'


def record_written(shelves):
    """Append repository shelves that nb really wrote to <runDir>/written-shelves.json (sorted, no duplicates)."""
    if a.dry_run or not shelves:
        return
    path = os.path.join(RUN, 'written-shelves.json')
    cur = json.load(open(path)) if os.path.exists(path) else []
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(sorted(set(cur) | set(shelves)), f, indent=1)
    os.replace(tmp, path)


def write_progress():
    tmp = PROG + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(prog, f, indent=1)
    os.replace(tmp, PROG)


def is_added(o):
    return o.startswith('added')


for r in res.get('repos', []):
    if r.get('failed'):
        # Mining or curation produced nothing: leave the repository unregistered so a later batch can retry it.
        print(f"{r['repo']}: FAILED (no curated output); left in the queue and not registered")
        continue
    mp = os.path.join(RUN, 'dumps', r['slug'] + '.meta.json')
    meta = json.load(open(mp)) if os.path.exists(mp) else {}
    if meta.get('prs', 0) == 0:
        print(f"{r['repo']}: SKIPPED (no dump; {len(r['repo_lessons'])} lessons discarded)")
        continue
    added = 0
    refused_pre = 0
    wrote = set()
    # A lesson placed on another repository's shelf would pollute it, so the batch repo's slug is forced.
    for shelf, lesson in route_repo_lessons(r['repo_lessons'], r['slug'], a.max_lessons_per_repo, a.min_code_review_lessons):
        o = nbadd(shelf, lesson, 'repo_lesson')
        if is_added(o):
            added += 1
            wrote.add(shelf)
        else:
            refused_pre += o == 'skipped: pre-existing shelf'
            print('  NOT-ADDED', shelf, o[:60], '|', lesson[:60])
    if refused_pre and not added:
        print(f"{r['repo']}: SKIPPED (every shelf already existed before the run); not registered")
        prog['queue'] = [q for q in prog['queue'] if q.lower() not in {r['repo'].lower(), (meta.get('requested') or '').lower()}]
        prog['processed'][r['repo']] = {'status': 'skipped-preexisting', 'at': now, 'dry_run': a.dry_run}
        continue
    for shelf, desc in (r.get('shelf_descriptions') or {}).items():
        shelf = shelf.strip().lower()
        if shelf.endswith('@' + r['slug']) and shelf not in PRE and desc:
            d = desc[:180].replace('\n', ' ')
            if a.dry_run:
                append_jsonl('candidates.jsonl', {'kind': 'describe', 'shelf': shelf, 'description': d})
            else:
                subprocess.run(['nb', 'describe', shelf, '-'], input=d, capture_output=True, text=True)
    record_written(wrote)
    prog['processed'][r['repo']] = {'status': 'done', 'at': now, 'repo_lessons_added': added,
                                    'dropped_by_skeptic': r.get('dropped', 0), 'dry_run': a.dry_run}
    # A repository queued under its old name (meta.requested) must leave the queue as well.
    gone = {r['repo'].lower(), (meta.get('requested') or '').lower()}
    prog['queue'] = [q for q in prog['queue'] if q.lower() not in gone]
    if not a.dry_run:
        subprocess.run([sys.executable, os.path.join(HERE, 'registry.py'), '--registry', REG, 'add', r['repo'],
                        '--lessons', str(added), '--prs', str(meta.get('prs', 0)), '--run', run_id], check=True)
    print(f"{r['repo']}: {added} repo lessons added")

promoted = []
for p in res.get('promote', []):
    sh = p['shelf'].strip().lower().split('@')[0]
    nrep = len({x.strip().lower() for x in p.get('repos', [])})
    reason = None
    if sh not in DOMAIN:
        reason = 'shelf is not a domain shelf'
    elif nrep < a.promotion_min_repos:
        reason = f'only {nrep} distinct repos, need {a.promotion_min_repos}'
    elif len(promoted) >= a.promotions_per_batch:
        reason = f'batch cap of {a.promotions_per_batch} reached'
    if reason:
        print('PROMOTE-REFUSED', sh, 'repos=%d' % nrep, f'({reason})', p['lesson'][:70])
        continue
    before = [] if a.dry_run else nb_show(sh)
    o = nbadd(sh, p['lesson'], 'promotion')
    if not is_added(o):
        print('PROMOTE-NOT-ADDED', sh, o[:60], '|', p['lesson'][:60])
        continue
    promoted.append(p['lesson'][:60])
    print('PROMOTE', sh, o)
    if not a.dry_run:
        after = {e['text'] for e in nb_show(sh)}
        for e in before:
            if e['text'] not in after:
                append_jsonl('evictions.jsonl', {'shelf': sh, 'text': e['text'], 'score': e.get('score'), 'time': now})
                print('  EVICTED', sh, e.get('score'), e['text'][:70])

# Candidates that were not promoted stay in the pool for later batches.
pl = [clean(x)[:60] for x in promoted]
for g in res.get('genericNew', []):
    c = clean(g['lesson'])
    if not any(c[:40] in x or x[:40] in c for x in pl):
        prog['generic_pool'].append({'lesson': c, 'shelf': g['shelf'], 'repo': g['repo'], 'support': g.get('support', 0)})
prog['generic_pool'] = prog['generic_pool'][-120:]
write_progress()
print('pool size', len(prog['generic_pool']), '| processed', len(prog['processed']), '| queue', len(prog['queue']))
