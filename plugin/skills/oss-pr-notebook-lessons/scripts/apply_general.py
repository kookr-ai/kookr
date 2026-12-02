#!/usr/bin/env python3
"""Gate and write the general lessons that the distill workflow produced (step 4 of the distill phase).

usage: apply_general.py <workflow-result.json> --run-dir <dir> [--apply] [--min-repos 3]
         [--min-shelf-lessons 4] [--max-shelf-lines 45] [--general-shelves <path>] [--notebooks-dir <dir>]

Dry-run by default: prints the lessons kept per shelf and EVERY rejection with its reason, and writes
<runDir>/final-lessons.json (each kept lesson with the repositories and source uids that support it, so a
general lesson stays traceable after the repository shelves are archived). With --apply it writes the
lessons and shelf descriptions with `nb add` and `nb describe`.

The gates live here, not in the prompts, because a prompt is not enforcement. A lesson is rejected when:
  * the skeptic's verdict is missing or DROP (KEEP and REWORD pass; REWORD replaces the text);
  * its shelf already exists and is not one of this playbook's own general shelves. Existing shelves hold
    the operator's private lessons and every add to a full shelf evicts one, so they are never written.
    "Exists" is decided two ways: `nb show`, and <runDir>/preexisting-shelves.json (the shelves present
    before the run). Either one is enough, so a wrong --notebooks-dir cannot make a private shelf look new.
    With --apply, a failing `nb show` stops the script instead of reading as an empty shelf;
  * the shelf name is not [a-z0-9-]+, or the text is over 200 characters or has a line break, or it carries a PR number;
  * fewer than --min-repos distinct repositories remain after removing the skeptic's bad_uids.
A new shelf left with fewer than --min-shelf-lessons lessons is skipped, because each unscoped shelf adds a
line to every session's index.

A shelf that this playbook created in an earlier distillation (listed in --general-shelves, default
<state dir>/general-shelves.json) may receive more lessons, but never beyond --max-shelf-lines lines: the
lessons that do not fit are refused and printed instead of evicting an older one. The file is updated
after a successful --apply, and a copy of the shelves touched is written to <runDir>/general-shelves.json.
"""
import argparse, collections, datetime, html, json, os, re, subprocess, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nbcommon import DEFAULT_STATE, expand, load_json, nb_env, nb_show, save_json

ap = argparse.ArgumentParser()
ap.add_argument('result')
ap.add_argument('--run-dir', required=True)
ap.add_argument('--apply', action='store_true')
ap.add_argument('--min-repos', type=int, default=3)
ap.add_argument('--min-shelf-lessons', type=int, default=4)
ap.add_argument('--max-shelf-lines', type=int, default=45)
ap.add_argument('--general-shelves', default=DEFAULT_STATE + '/general-shelves.json')
ap.add_argument('--notebooks-dir')
a = ap.parse_args()

RUN = expand(a.run_dir)
DIST = os.path.join(RUN, 'distill')
GEN = expand(a.general_shelves)
env = nb_env(a.notebooks_dir)
FINAL = os.path.join(RUN, 'final-lessons.json')

res = json.load(open(expand(a.result)))
res = res.get('result', res) if isinstance(res, dict) else res
if isinstance(res, str):
    res = json.loads(res)
if not isinstance(res, dict) or 'lessons' not in res:
    sys.exit('the workflow result has no lessons (' + str(res.get('error', 'unexpected shape'))[:100] + '); nothing to apply')
os.makedirs(os.path.join(DIST, 'out'), exist_ok=True)
save_json(os.path.join(DIST, 'out', 'workflow-result.json'), res)

corpus = {}
for line in open(os.path.join(DIST, 'corpus.jsonl')):
    if line.strip():
        r = json.loads(line)
        corpus[r['uid']] = r
general_ok = set(load_json(GEN, []) or [])
PRE_PATH = os.path.join(RUN, 'preexisting-shelves.json')
pre = load_json(PRE_PATH)
if pre is None and a.apply:
    sys.exit(f'REFUSED: {PRE_PATH} is missing: preflight must record the shelves present before the run')
preexisting = {x[:-3] if x.endswith('.md') else x for x in (pre or [])}
checks = {c['id']: c for c in res.get('checks', [])}
descriptions = {s['name']: html.unescape(s.get('description', '')).strip() for s in res.get('shelves', [])}

final = collections.defaultdict(list)
rejected = []
rej_count = collections.Counter()


def reject(l, text, why):
    rej_count[why.split(' (')[0]] += 1
    rejected.append({'id': l.get('id'), 'shelf': l.get('shelf'), 'reason': why, 'text': text[:100]})
    print(f"REJECT {l.get('id')} {l.get('shelf')}: {why} | {text[:80]}")


shelf_state = {}  # name -> (exists, entries) read once per shelf


def state(sh):
    if sh not in shelf_state:
        try:
            d = nb_show(sh, env, strict=a.apply)
        except RuntimeError as e:
            sys.exit('REFUSED: ' + str(e))
        shelf_state[sh] = (bool(d.get('exists')) or bool(d.get('entries')) or sh in preexisting, len(d.get('entries', [])))
    return shelf_state[sh]


for l in res['lessons']:
    c = checks.get(l['id'])
    sh = l['shelf']
    text = html.unescape(c['reword'] if c and c['verdict'] == 'REWORD' and c.get('reword') else l['lesson']).strip()
    if not c:
        reject(l, text, 'no skeptic verdict'); continue
    if c['verdict'] == 'DROP':
        reject(l, text, 'skeptic DROP (' + c.get('why', '')[:50] + ')'); continue
    if c['verdict'] not in ('KEEP', 'REWORD'):
        reject(l, text, 'unknown verdict ' + str(c['verdict'])); continue
    bad = set(c.get('bad_uids') or [])
    uids = [u for u in l.get('uids', []) if u in corpus and u not in bad]
    repos = {corpus[u]['repo'] for u in uids}
    if not re.fullmatch(r'[a-z0-9-]+', sh):
        why = 'bad shelf name'
    elif state(sh)[0] and sh not in general_ok:
        why = 'shelf already exists and is not a general shelf of this playbook'
    elif len(text) > 200 or '\n' in text:
        why = f'text too long or multi-line ({len(text)} characters)'
    elif re.search(r'#\d{3,}', text):
        why = 'carries a PR number'
    elif len(repos) < a.min_repos:
        why = f'support {len(repos)} distinct repos, need {a.min_repos}'
    else:
        why = None
    if why:
        reject(l, text, why); continue
    final[sh].append({'id': l['id'], 'text': text, 'repos': sorted(repos), 'uids': uids, 'verdict': c['verdict']})

# Shelf-level gates.
for sh in list(final):
    exists, lines = state(sh)
    if exists:
        room = max(0, a.max_shelf_lines - lines)
        for x in final[sh][room:]:
            reject({'id': x['id'], 'shelf': sh}, x['text'], f'would exceed {a.max_shelf_lines} lines on {sh} (holds {lines}); not added, nothing evicted')
        final[sh] = final[sh][:room]
    elif len(final[sh]) < a.min_shelf_lessons:
        for x in final[sh]:
            reject({'id': x['id'], 'shelf': sh}, x['text'], f'new shelf would hold only {len(final[sh])} lessons, need {a.min_shelf_lessons}')
        final[sh] = []
    if not final[sh]:
        del final[sh]

verdicts = collections.Counter(c['verdict'] for c in checks.values())
print(f"lessons {len(res['lessons'])} | verdicts {dict(verdicts)} | rejected {dict(rej_count)} | candidates {res.get('candidateCount')} | synthesizer dropped {len(res.get('dropped', []))}")
for sh, ls in sorted(final.items()):
    kind = 'ADD TO existing general shelf' if state(sh)[0] else 'NEW shelf'
    print(f"  {kind} {sh}: {len(ls)} lessons | {descriptions.get(sh, 'NO DESCRIPTION')[:90]}")
print(f"total kept {sum(map(len, final.values()))} on {len(final)} shelves; mode {'APPLY' if a.apply else 'dry-run'}")

prev = load_json(FINAL, {}) or {}
doc = {'descriptions': {s: descriptions.get(s, '') for s in final}, 'shelves': final, 'rejected': rejected,
       'applied': bool(prev.get('applied')) and not a.apply, 'min_repos': a.min_repos}
if not a.apply:
    save_json(FINAL, doc)
    print(f'dry-run: wrote {FINAL}; re-run with --apply to write the notebooks')
    sys.exit(0)

written = {}
for sh, ls in sorted(final.items()):
    new = not state(sh)[0]
    n = 0
    for x in ls:
        r = subprocess.run(['nb', 'add', sh, '-'], input=x['text'], capture_output=True, text=True, env=env)
        o = (r.stdout + r.stderr).strip().splitlines()
        if o and o[0].startswith('added'):
            n += 1
        else:
            print('NOT-ADDED', sh, o[:1], '|', x['text'][:60])
    if new and descriptions.get(sh):  # an existing shelf keeps its own description
        subprocess.run(['nb', 'describe', sh, '-'], input=descriptions[sh][:180].replace('\n', ' '), capture_output=True, text=True, env=env)
    written[sh] = n
    print(f'wrote {sh}: {n}/{len(ls)}')
doc['applied'] = True
doc['written'] = written
doc['applied_at'] = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
save_json(FINAL, doc)
touched = sorted(sh for sh, n in written.items() if n)
save_json(os.path.join(RUN, 'general-shelves.json'), touched)
save_json(GEN, sorted(general_ok | set(touched)))
print(f'applied: {sum(written.values())} lessons; general shelves now listed in {GEN}')
