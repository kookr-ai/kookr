"""Tests for the local-model route scripts that have no test file of their own (run_repo, queue_loop, build_queue, split_parts).
No network, no model, no notebook: `gh` is a fake script on PATH and the model endpoint is never called."""
import json, os, pathlib, stat, subprocess, sys, tempfile, unittest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
_tmp_state = tempfile.mkdtemp(prefix="local-lessons-state-")
os.environ["LOCAL_LESSONS_STATE"] = _tmp_state      # must be set before the modules compute their paths
import run_repo as R, queue_loop as Q, build_queue as B, split_parts as S


def dump(n_prs):
    return "".join(f"#{i} MERGED title {i}\nbody {i}\n" for i in range(1, n_prs + 1))


class MakeChunks(unittest.TestCase):
    def chunks(self, n_prs, size=35):
        with tempfile.TemporaryDirectory() as d:
            (pathlib.Path(d) / "o-r.part0.txt").write_text(dump(n_prs))
            old, R.DUMPS = R.DUMPS, pathlib.Path(d)
            try:
                return R.make_chunks("o/r", "o-r", size)
            finally:
                R.DUMPS = old

    def prs_of(self, chunk):
        return [int(l.split()[0][1:]) for l in chunk[1].splitlines() if R.HDR.match(l)]

    def test_short_tail_of_a_two_chunk_repo_is_merged_not_a_crash(self):
        # 40 PRs: chunks of 35 + 5; the 5-PR tail (< 35/3) joins the first chunk. This crashed with IndexError before the fix.
        cs = self.chunks(40)
        self.assertEqual(len(cs), 1)
        self.assertEqual(self.prs_of(cs[0]), list(range(1, 41)))

    def test_short_tail_keeps_every_pr_exactly_once(self):
        # 180 PRs: 5 full chunks + a 5-PR tail. The old code dropped one chunk and duplicated another.
        cs = self.chunks(180)
        self.assertEqual(len(cs), 5)
        seen = [n for c in cs for n in self.prs_of(c)]
        self.assertEqual(seen, list(range(1, 181)))

    def test_long_tail_stays_its_own_chunk(self):
        cs = self.chunks(50)        # tail of 15 >= 35/3
        self.assertEqual([len(self.prs_of(c)) for c in cs], [35, 15])


class FetchRetry(unittest.TestCase):
    def run_fetch(self, results):
        calls = []
        with tempfile.TemporaryDirectory() as d:
            old = (R.DUMPS, R.subprocess.run, R.FETCH_RETRY_WAIT)
            R.DUMPS, R.FETCH_RETRY_WAIT = pathlib.Path(d), 0

            def fake(cmd, **kw):
                rc, err = results[len(calls)]; calls.append(cmd)
                if rc == 0:
                    (pathlib.Path(d) / "o-r.meta.json").write_text(json.dumps({"prs": 7}))
                return subprocess.CompletedProcess(cmd, rc, "", err)
            R.subprocess.run = fake
            try:
                try:
                    return R.ensure_dump("o/r", "o-r", 200), len(calls)
                except SystemExit as e:
                    return e.code, len(calls)
            finally:
                R.DUMPS, R.subprocess.run, R.FETCH_RETRY_WAIT = old

    def test_a_502_is_retried_once_and_then_succeeds(self):
        meta, n = self.run_fetch([(1, "graphql failed: gh: HTTP 502"), (0, "")])
        self.assertEqual((meta, n), ({"prs": 7}, 2))

    def test_a_second_502_is_a_failure(self):
        self.assertEqual(self.run_fetch([(1, "HTTP 502"), (1, "HTTP 502")]), (1, 2))

    def test_no_reviewed_prs_is_permanent_and_not_retried(self):
        self.assertEqual(self.run_fetch([(1, "no closed PRs with human review found")]), (1, 1))

    def test_rate_limit_exits_75_without_retry(self):
        self.assertEqual(self.run_fetch([(75, "rate limit")]), (75, 1))


class Paths(unittest.TestCase):
    def test_state_and_scripts_resolve_outside_the_plugin_directory(self):
        self.assertEqual(str(R.DUMPS), os.path.join(_tmp_state, "dumps"))
        self.assertEqual(str(Q.STAGED), os.path.join(_tmp_state, "staged-registry.json"))
        self.assertTrue(R.FETCH.exists(), R.FETCH)            # the skill's fetch_prs.py, one directory up
        self.assertTrue(Q.REGISTRY_PY.exists(), Q.REGISTRY_PY)

    def test_deadline_forms(self):
        import time
        self.assertAlmostEqual(Q.parse_deadline("+2h") - time.time(), 7200, delta=5)
        self.assertAlmostEqual(Q.parse_deadline("+30m") - time.time(), 1800, delta=5)
        self.assertEqual(Q.parse_deadline("1796200000"), 1796200000.0)
        self.assertIsNone(Q.parse_deadline(None))

    def test_run_repo_judge_is_off_unless_asked(self):
        src = (HERE / "run_repo.py").read_text()
        self.assertIn("args.no_judge = not args.judge", src)


class BuildQueue(unittest.TestCase):
    def test_name_filter(self):
        for n in ["donnemartin/system-design-primer", "sindresorhus/awesome", "mathiasbynens/dotfiles", "powerline/fonts", "x/coding-interview-university"]:
            self.assertTrue(B.looks_non_code(n), n)
        # the owner name must not count: `facebook` contains `book`
        for n in ["rust-lang/rust", "golang/go", "django/django", "microsoft/terminal", "opencv/opencv", "facebook/react", "facebook/jest", "facebookresearch/faiss"]:
            self.assertFalse(B.looks_non_code(n), n)

    def test_names_in_reads_keys_and_strings(self):
        out = set()
        B.names_in({"processed": {"Foo/Bar": {"at": "x"}}, "excluded": ["a/b", "not a repo"], "staged": {"C/D": 1}}, out)
        self.assertEqual(out, {"foo/bar", "a/b", "c/d"})

    def test_appends_only_new_code_repositories(self):
        with tempfile.TemporaryDirectory() as d:
            gh = pathlib.Path(d) / "gh"
            gh.write_text("#!/bin/sh\necho '[{\"fullName\":\"new/repo\"},{\"fullName\":\"Old/Repo\"},{\"fullName\":\"x/awesome-list\"},{\"fullName\":\"reg/done\"},{\"fullName\":\"facebook/react\"}]'\n")
            gh.chmod(gh.stat().st_mode | stat.S_IEXEC)
            q = pathlib.Path(d) / "queue.txt"; q.write_text("old/repo\n")
            reg = pathlib.Path(d) / "registry.json"; reg.write_text(json.dumps({"processed": {"reg/done": {}}}))
            env = dict(os.environ, PATH=f"{d}:{os.environ['PATH']}", LOCAL_LESSONS_STATE=d)
            r = subprocess.run([sys.executable, str(HERE / "build_queue.py"), "--queue", str(q), "--registry", str(reg), "--languages", "Rust,Go"],
                               capture_output=True, text=True, env=env)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(q.read_text().split(), ["old/repo", "new/repo", "facebook/react"])   # second language adds nothing twice
            self.assertIn("x/awesome-list", (pathlib.Path(d) / "queue_dropped.txt").read_text())


class QueueLoopRouting(unittest.TestCase):
    """The daemon's contract: what each run_repo.py exit status does to the staged registry and to the loop."""

    def loop(self, queue, codes, in_registry=(), argv=()):
        from unittest import mock
        with tempfile.TemporaryDirectory() as d:
            d = pathlib.Path(d)
            (d / "queue.txt").write_text("".join(r + "\n" for r in queue))
            calls, sleeps = [], []

            def run_one(repo, args, deadline, stop_file):
                calls.append(repo)
                return codes[len(calls) - 1]
            with mock.patch.object(Q, "STAGED", d / "staged-registry.json"), mock.patch.object(Q, "run_one", run_one), \
                 mock.patch.object(Q, "in_main_registry", lambda r: r in in_registry), mock.patch.object(Q, "graphql_state", lambda: (5000, 0)), \
                 mock.patch.object(Q, "last_stats", lambda r: {"lessons_kept": 7, "prs": 200, "run": "t"}), \
                 mock.patch.object(Q, "sleep_until", lambda ts, dl, sf: sleeps.append(ts)), mock.patch.object(Q, "_stop", {"flag": False, "child": None}), \
                 mock.patch.object(sys, "argv", ["queue_loop.py", "--base-url", "http://x/v1", "--model", "m", "--queue", str(d / "queue.txt"),
                                                 "--stop-file", str(d / "STOP"), *argv]), \
                 mock.patch.object(Q.signal, "signal", lambda *a: None), mock.patch.object(Q, "log", lambda m: None):
                Q.main()
                reg = Q.load_staged()
            return reg, calls, sleeps

    def test_exit_0_stages_and_exit_1_fails_permanently(self):
        reg, calls, _ = self.loop(["a/ok", "b/bad", "c/ok"], [0, 1, 0])
        self.assertEqual(calls, ["a/ok", "b/bad", "c/ok"])
        self.assertEqual(sorted(reg["staged"]), ["a/ok", "c/ok"])
        self.assertEqual(reg["staged"]["a/ok"]["lessons"], 7)
        self.assertEqual(reg["failed"], {"b/bad": "run_repo exit 1"})

    def test_rate_limit_waits_and_retries_without_recording_a_failure(self):
        # exit 75 any number of times must never use up the 3 attempts or mark the repository failed
        reg, calls, sleeps = self.loop(["a/b"], [75, 75, 75, 75, 0])
        self.assertEqual(calls, ["a/b"] * 5)
        self.assertEqual((sorted(reg["staged"]), reg["failed"]), (["a/b"], {}))
        self.assertEqual(len(sleeps), 4)

    def test_five_endpoint_failures_in_a_row_stop_the_loop_and_fail_nothing(self):
        reg, calls, _ = self.loop(["a/1", "a/2", "a/3"], [2] * 9)
        self.assertEqual(calls, ["a/1"] * 3 + ["a/2"] * 2)       # 3 attempts per repository, 5 failures in a row in all
        self.assertEqual((reg["staged"], reg["failed"]), ({}, {}))

    def test_a_success_resets_the_endpoint_failure_count(self):
        reg, calls, _ = self.loop(["a/1", "a/2", "a/3"], [2, 2, 0, 2, 2, 0, 2, 2, 0])
        self.assertEqual(sorted(reg["staged"]), ["a/1", "a/2", "a/3"])

    def test_repositories_of_the_main_registry_or_already_staged_are_skipped(self):
        reg, calls, _ = self.loop(["done/x", "a/new"], [0], in_registry={"done/x"})
        self.assertEqual(calls, ["a/new"])
        self.assertEqual(reg["failed"], {"done/x": "in main registry"})

    def test_max_repos_stops_after_that_many_staged(self):
        reg, calls, _ = self.loop(["a/1", "a/2", "a/3"], [0, 0, 0], argv=["--max-repos", "2"])
        self.assertEqual(calls, ["a/1", "a/2"])


class SplitParts(unittest.TestCase):
    def test_repositories_are_never_split_and_nothing_is_lost(self):
        lines = [f"r{r}:{i} | o/r{r} | lesson {r}-{i}" for r in range(10) for i in range(55)]
        parts = S.split_slice(lines, 180)
        self.assertEqual(len(parts), 3)
        self.assertEqual(sum(len(p) for p, _ in parts), 550)
        self.assertEqual(sum(n for _, n in parts), 10)
        for p, _ in parts:
            self.assertEqual(len(p) % 55, 0)

    def test_main_leaves_out_lessons_without_evidence_and_cuts_on_cluster_boundaries(self):
        with tempfile.TemporaryDirectory() as d:
            dd = pathlib.Path(d) / "distill"; dd.mkdir()
            rows = [{"uid": f"a-b:{i}", "repo": "a/b", "text": f"t{i}", "evidence": {"prs": [1], "quotes": ["q"] if i else []}} for i in range(4)]
            (dd / "corpus.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
            (dd / "slice-go.txt").write_text("".join(f"{r['uid']} | a/b | {r['text']}\n" for r in rows))
            (dd / "clusters.txt").write_text("## cluster C0 - 2 lessons\na-b:0 | a/b | t0\na-b:1 | a/b | t1\n\n## cluster C1 - 1 lessons\na-b:2 | a/b | t2\n")
            r = subprocess.run([sys.executable, str(HERE / "split_parts.py"), "--run-dir", d, "--cluster-chars", "50"], capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            parts = json.loads((dd / "parts.json").read_text())
            self.assertEqual([(p["file"], p.get("lessons", p.get("clusters"))) for p in parts],
                             [("slice-go-00.txt", 3), ("clusters-00.txt", 1), ("clusters-01.txt", 1)])
            self.assertNotIn("a-b:0", (dd / "parts" / "slice-go-00.txt").read_text() + (dd / "parts" / "clusters-00.txt").read_text())


if __name__ == "__main__":
    unittest.main()
