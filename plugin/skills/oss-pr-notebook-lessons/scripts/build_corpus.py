#!/usr/bin/env python3
"""Build the lesson corpus that the distillation reads (step 1 of the distill phase).

usage: build_corpus.py --run-dir <dir> [--shelves-file <json list> | --registry <path> --since-run <id>]
                       [--notebooks-dir <dir>]

After mining, a run holds hundreds of one-line lessons spread over repository shelves
(`patch-author@<slug>`, `code-review@<slug>`). The distillation turns them into a few general lessons.
This script collects those lessons into one file with a stable id per lesson, plus one small text file
per language ecosystem so that each reader agent has a manageable slice.

Which shelves are read is a safety question: the distilled shelves are archived later, so they must be
exactly the repository shelves THIS process wrote. apply_batch.py records them in
<runDir>/written-shelves.json and that list is the allowlist here:
  * default: every shelf in written-shelves.json;
  * --shelves-file: a JSON list of shelf names; the script refuses (exit 1) if any is not in the allowlist;
  * --registry + --since-run: only the shelves of repositories the registry shows as processed by a run
    whose id is >= <id> (run ids are UTC timestamps, so string order is time order); still a subset of
    the allowlist, never a superset.

Output, under <runDir>/distill/: corpus.jsonl (uid = <shelf>:<id>, repo, lang, eco, situation, text),
slice-<eco>.txt (`uid | repo | text` per line), slices.json (name, lessons, repos per slice) and
lang.json (cache of the language lookups). Lessons in progress.json's generic_pool are included as
`pool:<n>` uids in a `pool` slice.
"""
import argparse, collections, json, os, subprocess, sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nbcommon import expand, load_json, nb_env, nb_show, save_json

ap = argparse.ArgumentParser()
ap.add_argument('--run-dir', required=True)
ap.add_argument('--shelves-file')
ap.add_argument('--registry')
ap.add_argument('--since-run')
ap.add_argument('--notebooks-dir')
a = ap.parse_args()
if bool(a.registry) != bool(a.since_run):
    sys.exit('--registry and --since-run go together')
if a.shelves_file and a.registry:
    sys.exit('use either --shelves-file or --registry with --since-run, not both')

RUN = expand(a.run_dir)
OUT = os.path.join(RUN, 'distill')
env = nb_env(a.notebooks_dir)

allowed = load_json(os.path.join(RUN, 'written-shelves.json'))
if allowed is None:
    sys.exit(f'{RUN}/written-shelves.json is missing: apply_batch.py writes it. For an older run, write the list of '
             'repository shelves that run created into that file by hand first.')
allowed_set = set(allowed)

prog = load_json(os.path.join(RUN, 'progress.json'), {}) or {}
# slug -> canonical owner/repo, from the run's own progress and (when given) the durable registry
slug2repo = {r.lower().replace('/', '-'): r for r in prog.get('processed', {})}
reg = {}
if a.registry:
    reg = (load_json(expand(a.registry), {}) or {}).get('processed', {})
    for r in reg:
        slug2repo.setdefault(r.lower().replace('/', '-'), r)

if a.shelves_file:
    wanted = load_json(expand(a.shelves_file))
    if not isinstance(wanted, list):
        sys.exit('--shelves-file must hold a JSON list of shelf names')
    foreign = sorted(set(wanted) - allowed_set)
    if foreign:
        sys.exit('refusing shelves that this process did not write (not in written-shelves.json): ' + ', '.join(foreign))
    shelves = sorted(set(wanted))
elif a.registry:
    slugs = {r.lower().replace('/', '-') for r, v in reg.items() if str(v.get('run') or '') >= a.since_run}
    shelves = sorted(s for s in allowed_set if s.split('@', 1)[-1] in slugs)
else:
    shelves = sorted(allowed_set)
if not shelves:
    sys.exit('no shelves selected')

# Language ecosystems. Anything unmapped or unknown goes to `other`, which still gets read.
ECO = {'Rust': 'rust', 'Python': 'python', 'Cython': 'python', 'Jupyter Notebook': 'python', 'Go': 'go',
       'TypeScript': 'js-ts', 'JavaScript': 'js-ts', 'Svelte': 'js-ts', 'Vue': 'js-ts',
       'C': 'c-cpp', 'C++': 'c-cpp', 'Zig': 'c-cpp',
       'Lean': 'proof-assistants', 'Rocq Prover': 'proof-assistants', 'Coq': 'proof-assistants',
       'Agda': 'proof-assistants', 'OCaml': 'proof-assistants',
       'Java': 'jvm-dotnet-other', 'Kotlin': 'jvm-dotnet-other', 'C#': 'jvm-dotnet-other', 'Scala': 'jvm-dotnet-other',
       'Swift': 'jvm-dotnet-other', 'Dart': 'jvm-dotnet-other', 'Ruby': 'jvm-dotnet-other', 'Julia': 'jvm-dotnet-other',
       'PHP': 'jvm-dotnet-other', 'Elixir': 'jvm-dotnet-other'}
LP = os.path.join(OUT, 'lang.json')
lang = load_json(LP, {}) or {}


def language(repo):
    """Primary language from GitHub. A failed lookup (offline, rate limit, deleted repo) must not stop the run."""
    if repo in lang:
        return lang[repo]
    try:
        r = subprocess.run(['gh', 'api', 'repos/' + repo, '--jq', '.language'], capture_output=True, text=True, timeout=60)
        v = r.stdout.strip() if r.returncode == 0 else ''
    except (OSError, subprocess.SubprocessError):
        v = ''
    lang[repo] = v if v and v != 'null' else 'unknown'
    return lang[repo]


rows = []
for shelf in shelves:
    sit, _, slug = shelf.partition('@')
    repo = slug2repo.get(slug, slug)
    lg = language(repo)
    eco = ECO.get(lg, 'other')
    for e in nb_show(shelf, env).get('entries', []):
        text = e.get('text') or e.get('lesson')
        if text:
            rows.append({'uid': f"{shelf}:{e['id']}", 'repo': repo, 'lang': lg, 'eco': eco, 'situation': sit, 'text': text})
for i, g in enumerate(prog.get('generic_pool', [])):
    rows.append({'uid': f'pool:{i}', 'repo': g.get('repo', '?'), 'lang': lang.get(g.get('repo'), '?'), 'eco': 'pool',
                 'situation': g.get('shelf', ''), 'text': g['lesson']})

os.makedirs(OUT, exist_ok=True)
save_json(LP, lang)
with open(os.path.join(OUT, 'corpus.jsonl'), 'w') as f:
    f.write(''.join(json.dumps(r) + '\n' for r in rows))
by = collections.defaultdict(list)
for r in rows:
    by[r['eco']].append(r)
slices = []
for eco, rs in sorted(by.items()):
    with open(os.path.join(OUT, f'slice-{eco}.txt'), 'w') as f:
        f.write(''.join(f"{r['uid']} | {r['repo']} | {r['text']}\n" for r in rs))
    slices.append({'name': eco, 'lessons': len(rs), 'repos': len({r['repo'] for r in rs})})
    print(f"{eco}: {len(rs)} lessons, {slices[-1]['repos']} repos")
save_json(os.path.join(OUT, 'slices.json'), slices)
print(f'total {len(rows)} lessons from {len(shelves)} shelves -> {OUT}/corpus.jsonl')
