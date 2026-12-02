import hashlib, json, os, sys, tempfile, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import staging_corpus as sc, archive_staging as ar, rank_cap as rc


def w(path, text):
    with open(path, 'w') as f:
        f.write(text)


def lesson(uid, repo, text='t'):
    return json.dumps({'uid': uid, 'repo': repo, 'shelf': 'code-review', 'text': text, 'evidence': {'prs': [1], 'quotes': ['q']}}) + '\n'


class Base(unittest.TestCase):
    def setUp(self):
        self.t = tempfile.TemporaryDirectory(); self.addCleanup(self.t.cleanup)
        self.st = os.path.join(self.t.name, 'stage'); os.mkdir(self.st)
        self.run = os.path.join(self.t.name, 'run')
        w(os.path.join(self.st, 'a-a.jsonl'), lesson('u1', 'a/a', 'one') + '\n' + lesson('u2', 'a/a', 'two') + 'not json\n')
        w(os.path.join(self.st, 'b-b.jsonl'), lesson('u1', 'b/b', 'three'))
        w(os.path.join(self.st, 'c-c.jsonl'), lesson('u9', 'c/c'))      # incomplete
        w(os.path.join(self.st, 'd-d.jsonl'), lesson('u9', 'd/d'))      # no stats row at all
        w(os.path.join(self.st, '_stats.jsonl'),
          json.dumps({'slug': 'a-a', 'repo': 'a/a', 'complete': True, 'at': '2026-12-01T00:00:00Z'}) + '\n' +
          json.dumps({'slug': 'b-b', 'repo': 'b/b', 'complete': True, 'at': '2026-12-02T00:00:00Z'}) + '\n' +
          json.dumps({'slug': 'c-c', 'repo': 'c/c', 'complete': False, 'at': '2026-12-02T00:00:00Z'}) + '\n')
        self.lang = lambda repo: {'a/a': 'Go', 'b/b': 'Rust'}.get(repo, 'unknown')

    def build(self, **kw):
        return sc.build(self.st, self.run, lang_lookup=self.lang, **kw)


class StagingCorpus(Base):
    def test_complete_only_and_format(self):
        rows, m, slices = self.build()
        self.assertEqual({f['slug'] for f in m['files']}, {'a-a', 'b-b'})
        self.assertEqual([s['reason'] for s in m['skipped']], ['not complete'])
        self.assertEqual(len(rows), 3)
        r = rows[0]
        self.assertEqual(set(r), {'uid', 'repo', 'lang', 'eco', 'situation', 'text', 'evidence'})
        self.assertEqual((r['uid'], r['lang'], r['eco']), ('a-a:u1', 'Go', 'go'))
        disk = [json.loads(l) for l in open(os.path.join(self.run, 'distill', 'corpus.jsonl'))]
        self.assertEqual(disk, rows)
        self.assertIn('a-a:u1 | a/a | one', open(os.path.join(self.run, 'distill', 'slice-go.txt')).read())

    def test_manifest_hash_and_lines(self):
        _, m, _ = self.build()
        e = {f['slug']: f for f in m['files']}['a-a']
        self.assertEqual(e['sha256'], hashlib.sha256(open(os.path.join(self.st, 'a-a.jsonl'), 'rb').read()).hexdigest())
        self.assertEqual((e['lines'], e['lessons_in_corpus'], e['unparseable_lines']), (3, 2, 1))
        self.assertEqual(json.load(open(os.path.join(self.run, 'manifest.json')))['total_lessons'], 3)

    def test_since_and_slugs(self):
        _, m, _ = self.build(since='2026-12-02T00:00:00Z')
        self.assertEqual([f['slug'] for f in m['files']], ['b-b'])
        _, m, _ = self.build(slugs={'a-a'})
        self.assertEqual([f['slug'] for f in m['files']], ['a-a'])

    def test_staging_untouched(self):
        before = {n: open(os.path.join(self.st, n), 'rb').read() for n in os.listdir(self.st)}
        self.build()
        self.assertEqual(before, {n: open(os.path.join(self.st, n), 'rb').read() for n in os.listdir(self.st)})


class StagingCorpusCli(Base):
    def test_default_staging_folder_follows_LOCAL_LESSONS_DIR(self):
        # the daemon writes to $LOCAL_LESSONS_DIR; the corpus must be built from the same folder when --staging is not given
        import subprocess
        env = dict(os.environ, LOCAL_LESSONS_DIR=self.st, HOME=self.t.name)
        r = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'staging_corpus.py'),
                            '--run-dir', self.run, '--no-network'], capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        m = json.load(open(os.path.join(self.run, 'manifest.json')))
        self.assertEqual({f['slug'] for f in m['files']}, {'a-a', 'b-b'})

    def test_without_the_variable_the_default_is_the_home_staging_folder(self):
        import subprocess
        env = {k: v for k, v in os.environ.items() if k != 'LOCAL_LESSONS_DIR'}
        env['HOME'] = self.t.name                                   # empty home: no staged files, so an empty corpus and exit 1
        r = subprocess.run([sys.executable, os.path.join(os.path.dirname(os.path.abspath(__file__)), 'staging_corpus.py'),
                            '--run-dir', self.run, '--no-network'], capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 1, r.stderr + r.stdout)


class Archive(Base):
    def setUp(self):
        super().setUp()
        _, self.m, _ = self.build()
        self.root = os.path.join(self.t.name, 'arc')

    def run_ar(self, apply, **kw):
        return ar.archive(self.m, 'x', apply, self.root, today='2026-12-02', log=lambda *a: None, **kw)

    def test_dry_run_moves_nothing(self):
        r = self.run_ar(False)
        self.assertEqual(r['moved'], [])
        self.assertTrue(os.path.exists(os.path.join(self.st, 'a-a.jsonl')))
        self.assertFalse(os.path.exists(self.root))

    def test_apply_moves_only_manifest_files(self):
        r = self.run_ar(True)
        self.assertEqual(r['moved'], ['a-a.jsonl', 'b-b.jsonl'])
        left = set(os.listdir(self.st))
        self.assertEqual(left, {'c-c.jsonl', 'd-d.jsonl', '_stats.jsonl'})
        d = r['dir']
        self.assertTrue(os.path.isfile(os.path.join(d, 'README.md')))
        smap = json.load(open(os.path.join(d, 'source-map.json')))
        self.assertEqual(smap['a-a:u2'], {'file': 'a-a.jsonl', 'line': 3})
        self.assertEqual(smap['b-b:u1'], {'file': 'b-b.jsonl', 'line': 1})

    def test_changed_file_skipped(self):
        with open(os.path.join(self.st, 'a-a.jsonl'), 'a') as f:
            f.write(lesson('u3', 'a/a'))
        r = self.run_ar(True)
        self.assertEqual(r['moved'], ['b-b.jsonl'])
        self.assertTrue(os.path.exists(os.path.join(self.st, 'a-a.jsonl')))
        self.assertEqual(r['skipped'][0][0], 'a-a.jsonl')

    def test_missing_and_traversal_refused(self):
        os.remove(os.path.join(self.st, 'b-b.jsonl'))
        self.m['files'].append({'file': '_stats.jsonl', 'slug': 's', 'sha256': 'x', 'lines': 1})
        self.m['files'].append({'file': '../stage/c-c.jsonl', 'slug': 's', 'sha256': 'x', 'lines': 1})
        r = self.run_ar(True)
        self.assertEqual(r['moved'], ['a-a.jsonl'])
        self.assertEqual(len(r['skipped']), 3)
        self.assertTrue(os.path.exists(os.path.join(self.st, '_stats.jsonl')))
        self.assertTrue(os.path.exists(os.path.join(self.st, 'c-c.jsonl')))

    def test_second_cycle_gets_new_dir(self):
        d1 = self.run_ar(True)['dir']
        _, self.m, _ = self.build()  # nothing left that is complete+present -> rebuild after re-staging
        w(os.path.join(self.st, 'a-a.jsonl'), lesson('u1', 'a/a'))
        _, self.m, _ = self.build(slugs={'a-a'})
        d2 = self.run_ar(True)['dir']
        self.assertNotEqual(d1, d2)

    def test_unapplied_final_lessons_refused(self):
        fl = os.path.join(self.t.name, 'final.json'); w(fl, json.dumps({'applied': False}))
        with self.assertRaises(SystemExit):
            self.run_ar(True, final_lessons=fl)
        self.assertTrue(os.path.exists(os.path.join(self.st, 'a-a.jsonl')))
        w(fl, json.dumps({'applied': True}))
        self.assertEqual(len(self.run_ar(True, final_lessons=fl)['moved']), 2)


class RankCap(unittest.TestCase):
    def test_rank_and_cap(self):
        corpus = {f'u{i}': {'repo': f'r{i}'} for i in range(6)}
        res = {'lessons': [
            {'id': 'L1', 'shelf': 's', 'lesson': 'a', 'uids': ['u0', 'u1', 'u2']},
            {'id': 'L2', 'shelf': 's', 'lesson': 'b', 'uids': ['u0', 'u1', 'u2', 'u3', 'u4']},
            {'id': 'L3', 'shelf': 's', 'lesson': 'c', 'uids': ['u0', 'u1']},
            {'id': 'L4', 'shelf': 's', 'lesson': 'd', 'uids': ['u0', 'u1', 'u2', 'u3']},
            {'id': 'L5', 'shelf': 's', 'lesson': 'e', 'uids': ['u0', 'u1', 'u2', 'u5']}],
            'checks': [{'id': 'L1', 'verdict': 'KEEP'}, {'id': 'L2', 'verdict': 'REWORD'},
                       {'id': 'L3', 'verdict': 'KEEP'}, {'id': 'L4', 'verdict': 'DROP'},
                       {'id': 'L5', 'verdict': 'KEEP', 'bad_uids': ['u5', 'u2']}]}
        out = rc.rank(res, corpus, {'s': 2}, 45, 3)
        self.assertEqual([l['id'] for l in out['lessons']], ['L2', 'L1'])  # L3 <3 repos, L4 DROP, L5 only 2 after bad uids


if __name__ == '__main__':
    unittest.main()
