#!/usr/bin/env python3
"""Dump recently closed PRs with substantive human review for one repository, condensed for LLM reading.

usage: fetch_prs.py owner/repo [N=200] --out <dumpsDir> [--filter '<search qualifiers>']
       fetch_prs.py --self-test

Exit status: 0 on success, 75 when GitHub's rate limit stopped the fetch (retry after the reset), any
other non-zero status for a permanent failure (repository not found, no qualifying PRs).

Writes <out>/<slug>.part0.txt, <out>/<slug>.part1.txt and, last, <out>/<slug>.meta.json, where
slug is the lowercased canonical owner-repo. The meta file is written last so its presence
means the dump is complete.
"""
import argparse, json, os, re, subprocess, sys, time

MANUAL_LANDING = re.compile(r'\s*(Applied|Merged|Landed|Pushed) (to|in|into|as|on)\b', re.I)


def landed_outside_github(title, labels, comments):
    """True when a PR that GitHub shows as closed-unmerged was in fact merged.

    Merge bots and Gerrit close the PR after landing it elsewhere, and some projects land commits by
    hand: a bors title, the exact label "Merged" (pytorch), a Gerrit or bot comment ("has been **merged**",
    "Pull request successfully merged") or a comment that STARTS with Applied/Merged/Landed/Pushed followed
    by to|in|into|as|on (openssl "Applied to master", node "Landed in <sha>").
    """
    if (title or '').startswith('[Merged by Bors]') or 'Merged' in labels:
        return True
    return any('has been **merged**' in (b or '') or 'Pull request successfully merged' in (b or '') or bool(MANUAL_LANDING.match(b or ''))
               for b in comments)


def self_test():
    f = landed_outside_github
    assert f('[Merged by Bors] fix', [], [])
    assert f('x', ['bug', 'Merged'], [])
    assert not f('x', ['merged'], [])
    assert f('x', [], ['Change 123 has been **merged** into master'])
    assert f('x', [], ['Pull request successfully merged and closed'])
    assert f('x', [], ['Applied to master'])
    assert f('x', [], ['  Landed in 1a2b3c4'])
    assert f('x', [], ['Pushed to main as abc'])
    assert f('x', [], ['merged into the stable branch'])
    assert not f('x', [], ['I have applied to master the idea of', 'Not merged yet', 'Applied patches look fine'])
    assert not f('x', [], [None, ''])
    print('self-test ok')


if '--self-test' in sys.argv[1:]:
    self_test()
    raise SystemExit(0)

ap = argparse.ArgumentParser()
ap.add_argument('repo')
ap.add_argument('n', nargs='?', type=int, default=200)
ap.add_argument('--out', required=True)
ap.add_argument('--filter', default='is:pr is:closed comments:>2 sort:updated-desc')
a = ap.parse_args()
requested = a.repo
repo = requested

# Repositories get renamed (facebook/react is now react/react). Search on the old name
# returns nothing, and the dump would be filed under a slug the queue never looks for.
_r = subprocess.run(['gh', 'api', f'repos/{repo}', '--jq', '.full_name'], capture_output=True, text=True)
_c = _r.stdout.strip()
# gh prints the API error JSON on stdout for a 404, so trust the name only when the call succeeded.
if _r.returncode != 0 and re.search(r'rate limit', _r.stderr + _r.stdout, re.I):
    print(f'rate limit while resolving {repo}: {(_r.stderr or _r.stdout).strip()[:200]}', file=sys.stderr)
    raise SystemExit(75)
if _r.returncode != 0 or not re.fullmatch(r'[\w.-]+/[\w.-]+', _c):
    raise SystemExit(f'cannot resolve repository {repo}: {(_r.stderr or _r.stdout).strip()[:200]}')
if _c.lower() != repo.lower():
    print(f'renamed: {repo} -> {_c}', file=sys.stderr)
    repo = _c
slug = repo.lower().replace('/', '-')
os.makedirs(a.out, exist_ok=True)

Q = '''query($q:String!,$after:String){search(query:$q,type:ISSUE,first:20,after:$after){issueCount pageInfo{hasNextPage endCursor}
nodes{... on PullRequest{number title url state merged createdAt closedAt additions deletions changedFiles author{login __typename} labels(first:20){nodes{name}}
body reviews(first:8){nodes{state author{login __typename} body}}
reviewThreads(first:14){nodes{path isResolved comments(first:4){nodes{author{login __typename} body}}}}
comments(first:10){nodes{author{login __typename} body}}}}}
rateLimit{remaining cost}}'''


def gql(q, after):
    args = ['gh', 'api', 'graphql', '-f', f'query={Q}', '-f', f'q={q}']
    if after:
        args += ['-f', f'after={after}']
    r = None
    for k in range(4):
        r = subprocess.run(args, capture_output=True, text=True)
        if r.returncode == 0:
            try:
                j = json.loads(r.stdout)
            except ValueError:
                j = None
            if j and j.get('data'):
                return j
        msg = (r.stderr + r.stdout)
        if re.search(r'rate limit', msg, re.I):
            print(f'graphql rate limit exhausted: {msg.strip()[:300]}', file=sys.stderr)
            raise SystemExit(75)
        time.sleep(5 * (k + 1))
    raise SystemExit(f'graphql failed: {(r.stderr + r.stdout).strip()[:300]}')


# Some repositories run bot accounts without the "[bot]" suffix (sqla-tester, nodejs-github-bot,
# duckdb-bot, sympy-bot) and they post most of the comments; GraphQL does not type them as Bot.
BOT_NAMES = ('github-actions', 'codecov', 'netlify', 'vercel', 'changeset-bot', 'coderabbitai', 'copilot-pull-request-reviewer',
             'gemini-code-assist', 'sourcery-ai', 'mergify', 'bors', 'rust-highfive', 'rustbot', 'rust-timer', 'k8s-ci-robot',
             'pytorchmergebot', 'pytorch-bot', 'mathlib4-bot', 'leanprover-community-bot', 'github-advanced-security')


def bot(x):
    if not x:
        return True
    login = x.get('login', '')
    return (x.get('__typename') == 'Bot' or login.endswith('[bot]')
            or bool(re.search(r'(bot|robot|-tester)$', login, re.I)) or login in BOT_NAMES)


def cut(s, n):
    s = re.sub(r'<!--.*?-->', '', s or '', flags=re.S)
    s = re.sub(r'\s+', ' ', s).strip()
    return s[:n] + ('…' if len(s) > n else '')


q = f'repo:{repo} {a.filter}'
prs = []
after = None
cost = 0
rem = None
while len(prs) < a.n:
    d = gql(q, after)['data']
    s = d['search']
    cost += d['rateLimit']['cost']
    rem = d['rateLimit']['remaining']
    for p in s['nodes']:
        if not p or bot(p.get('author')):
            continue
        human = []
        for rv in p['reviews']['nodes']:
            if not bot(rv['author']) and rv['body'].strip():
                human.append(f"  [review {rv['state']} by {rv['author']['login']}] {cut(rv['body'], 400)}")
        for t in p['reviewThreads']['nodes']:
            cs = [c for c in t['comments']['nodes'] if not bot(c['author'])]
            if cs:
                human.append(f"  [thread {t['path']}{' resolved' if t['isResolved'] else ''}] " + ' || '.join(f"{c['author']['login']}: {cut(c['body'], 280)}" for c in cs))
        for c in p['comments']['nodes']:
            if not bot(c['author']):
                human.append(f"  [comment {c['author']['login']}] {cut(c['body'], 300)}")
        if len(human) < 2:
            continue
        botmerge = landed_outside_github(p['title'], [l['name'] for l in p['labels']['nodes']], [c['body'] for c in p['comments']['nodes']])
        outcome = 'MERGED' if (p['merged'] or botmerge) else 'CLOSED-UNMERGED'
        labels = ','.join(l['name'] for l in p['labels']['nodes'])
        prs.append(f"#{p['number']} {outcome} closed={(p.get('closedAt') or '')[:10]} +{p['additions']}/-{p['deletions']} files={p['changedFiles']} author={p['author']['login']} labels=[{labels}]\n"
                   f"  TITLE: {cut(p['title'], 160)}\n  BODY: {cut(p['body'], 500)}\n" + '\n'.join(human[:14]))
        if len(prs) >= a.n:
            break
    if not s['pageInfo']['hasNextPage']:
        break
    after = s['pageInfo']['endCursor']


if not prs:
    raise SystemExit(f'no closed PRs with human review found for {repo} (query: {q}); no dump written')


def atomic_write(path, text):
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        f.write(text)
    os.replace(tmp, path)


half = (len(prs) + 1) // 2
for i, part in enumerate((prs[:half], prs[half:])):
    atomic_write(f'{a.out}/{slug}.part{i}.txt', f'REPO {repo} — {len(prs)} closed PRs with human review (part {i + 1}/2)\n\n' + '\n\n'.join(part))
meta = {'repo': repo, 'requested': requested, 'slug': slug, 'prs': len(prs), 'merged': sum(' MERGED ' in p.split('\n')[0] for p in prs),
        'cost': cost, 'rate_remaining': rem, 'bytes': sum(len(p) for p in prs)}
atomic_write(f'{a.out}/{slug}.meta.json', json.dumps(meta))
print(json.dumps(meta))
