#!/usr/bin/env python3
"""Durable registry of repositories whose PR lessons are already in the notebooks.

usage: registry.py [has|add|exclude|list|import-progress] ... [--registry <path>]

Shape: {"version":1,"processed":{"owner/repo":{"at","lessons","prs","run"}},"excluded":{"owner/repo":"reason"}}
Lookups ignore case. Writes are atomic so a crash never leaves a half-written file.
"""
import argparse, datetime, json, os, sys

DEFAULT = '~/.kookr/playbook-state/oss-pr-lessons-to-notebooks/registry.json'


def load(path):
    if not os.path.exists(path):
        return {'version': 1, 'processed': {}, 'excluded': {}}
    d = json.load(open(path))
    d.setdefault('processed', {})
    d.setdefault('excluded', {})
    return d


def save(path, d):
    os.makedirs(os.path.dirname(path) or '.', exist_ok=True)
    tmp = path + '.tmp'
    with open(tmp, 'w') as f:
        json.dump(d, f, indent=1)
    os.replace(tmp, path)


def find(section, repo):
    for k in section:
        if k.lower() == repo.lower():
            return k
    return None


def now():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--registry', default=DEFAULT)
    sub = ap.add_subparsers(dest='cmd', required=True)
    sub.add_parser('has').add_argument('repo')
    p = sub.add_parser('add')
    p.add_argument('repo')
    p.add_argument('--lessons', type=int, default=0)
    p.add_argument('--prs', type=int, default=0)
    p.add_argument('--run', default='')
    p = sub.add_parser('exclude')
    p.add_argument('repo')
    p.add_argument('--reason', required=True)
    sub.add_parser('list')
    sub.add_parser('import-progress').add_argument('progress')
    a = ap.parse_args()
    path = os.path.expanduser(a.registry)
    d = load(path)

    if a.cmd == 'has':
        if find(d['processed'], a.repo):
            print('processed'); return 0
        if find(d['excluded'], a.repo):
            print('excluded'); return 0
        return 1
    if a.cmd == 'add':
        old = find(d['processed'], a.repo)
        if old:
            del d['processed'][old]
        d['processed'][a.repo] = {'at': now(), 'lessons': a.lessons, 'prs': a.prs, 'run': a.run}
        save(path, d)
    elif a.cmd == 'exclude':
        if not find(d['excluded'], a.repo):
            d['excluded'][a.repo] = a.reason
            save(path, d)
    elif a.cmd == 'list':
        for k in sorted(d['processed'], key=str.lower):
            print(f'{k}\tprocessed')
        for k in sorted(d['excluded'], key=str.lower):
            print(f'{k}\texcluded')
    elif a.cmd == 'import-progress':
        prog = json.load(open(a.progress))
        n = 0
        for k, v in (prog.get('processed') or {}).items():
            if v.get('status') == 'done' and not find(d['processed'], k):
                d['processed'][k] = {'at': v.get('at', now()), 'lessons': v.get('repo_lessons_added', 0), 'prs': 0, 'run': 'imported'}
                n += 1
        for k in prog.get('excluded_already_processed') or []:
            if not find(d['processed'], k) and not find(d['excluded'], k):
                d['excluded'][k] = 'already processed before the registry existed'
                n += 1
        save(path, d)
        print(f'imported {n} entries')
    return 0


sys.exit(main())
