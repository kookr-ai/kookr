"""Unit tests for filters.py.  Run:  cd pipeline && python3 -m unittest -v"""
import json, unittest
from dataclasses import replace
import filters as F

CHUNK = """REPO a/b — PRs 20..10

#20 MERGED +1/-1 files=1 author=x labels=[]
  TITLE: fix(parser): handle empty input in tokenizer
  BODY: The tokenizer panicked on empty input.
  [thread src/lex.rs] rev: Please use `checked_add` here, plain `+` overflows on 32-bit targets.

#10 CLOSED-UNMERGED +5/-0 files=1 author=y labels=[]
  TITLE: add cache layer
  [comment rev] We do not want a global cache; pass the handle explicitly so tests stay isolated.
"""

def L(lesson, evidence="#20: 'Please use `checked_add` here, plain `+` overflows'", **kw):
    return dict(lesson=lesson, evidence=evidence, support=1, scope="repo-wide", **kw)

def run(lessons, **cfg):
    return F.run_filters(lessons, CHUNK, F.Config(**cfg))

def kept_texts(r):
    return [k["lesson"] for k in r["kept"]]

class ParseTests(unittest.TestCase):
    def test_full_json(self):
        ls, mode = F.parse_lessons('{"lessons":[{"lesson":"a b c","evidence":"#1"}]}')
        self.assertEqual((mode, len(ls)), ("full", 1))

    def test_fences_and_think(self):
        ls, mode = F.parse_lessons('<think>hmm {</think>```json\n{"lessons":[{"lesson":"x y z","evidence":"#1"}]}\n```')
        self.assertEqual((mode, len(ls)), ("full", 1))

    def test_missing_final_brace_keeps_complete_objects(self):
        t = '{"lessons":[{"lesson":"one","evidence":"#1","support":1},{"lesson":"two","evidence":"#2","support":1}]'
        ls, mode = F.parse_lessons(t)
        self.assertEqual([x["lesson"] for x in ls], ["one", "two"])

    def test_truncated_last_object_missing_only_its_brace(self):
        t = '{"lessons":[{"lesson":"one","evidence":"#1"},{"lesson":"two","evidence":"#2","support":1'
        ls, _ = F.parse_lessons(t)
        self.assertEqual([x["lesson"] for x in ls], ["one", "two"])

    def test_object_cut_inside_a_string_is_dropped(self):
        t = '{"lessons":[{"lesson":"one","evidence":"#1"},{"lesson":"two is cut in the mid'
        ls, _ = F.parse_lessons(t)
        self.assertEqual([x["lesson"] for x in ls], ["one"])

    def test_unescaped_inner_quotes(self):
        t = '{"lessons":[{"lesson":"Use "strict" mode, always","evidence":"#1: "no loose" rule","support":1,"scope":"x"},{"lesson":"two","evidence":"#2"}]}'
        ls, mode = F.parse_lessons(t)
        self.assertEqual(mode, "salvaged")
        self.assertEqual(ls[0]["lesson"], 'Use "strict" mode, always'); self.assertEqual(ls[0]["evidence"], '#1: "no loose" rule')
        self.assertEqual(ls[1]["lesson"], "two")

    def test_raw_newline_in_string(self):
        ls, _ = F.parse_lessons('{"lessons":[{"lesson":"a\nb","evidence":"#1"}')
        self.assertEqual(ls[0]["lesson"], "a\nb")

    def test_garbage(self):
        self.assertEqual(F.parse_lessons("sorry, no JSON"), ([], "none"))

class BasicTests(unittest.TestCase):
    def test_drops_empty_long_short(self):
        r = run([L(""), L("x" * 191), L("tiny"), L("y" * 190)], stages=("basic",))
        self.assertEqual(len(r["kept"]), 1)
        self.assertEqual({d["reason"] for d in r["dropped"]}, {"empty", "too_long", "too_short"})

    def test_pr_numbers_moved_to_evidence(self):
        r = run([L("Use checked_add for sums (#20)", evidence="no number here")], stages=("basic", "evidence"))
        self.assertEqual(kept_texts(r), ["Use checked_add for sums"]); self.assertEqual(r["kept"][0]["_prs"], [20])

class EvidenceTests(unittest.TestCase):
    def test_unknown_pr_dropped(self):
        self.assertEqual(run([L("Use checked_add for sums", evidence="#999: 'something'")], stages=("evidence",))["kept"], [])

    def test_no_pr_dropped(self):
        self.assertEqual(run([L("Use checked_add for sums", evidence="reviewers said so")], stages=("evidence",))["kept"], [])

    def test_exact_and_whitespace_normalised_quote(self):
        ev = "#20: 'Please use `checked_add`   here,\nplain `+` overflows on 32-bit targets.'"
        self.assertEqual(len(run([L("Use checked_add for sums", evidence=ev)], stages=("evidence",))["kept"]), 1)

    def test_fuzzy_quote_passes_and_invented_quote_fails(self):
        ok = L("Use checked_add for sums", evidence="#20: 'Please use checked_add here, plain + overflows on 32 bit targets'")
        bad = L("Use checked_add for sums", evidence="#20: 'The maintainers love benchmarks written in assembly language'")
        r = run([ok, bad], stages=("evidence",))
        self.assertEqual(len(r["kept"]), 1); self.assertEqual(r["dropped"][0]["reason"], "quote_not_found")

    def test_quote_must_come_from_cited_pr(self):
        ev = "#10: 'Please use `checked_add` here, plain `+` overflows on 32-bit targets.'"   # real quote, wrong PR
        self.assertEqual(run([L("Use checked_add for sums", evidence=ev)], stages=("evidence",))["kept"], [])

    def test_quote_ellipsis_fragment(self):
        ev = "#20: 'Please use `checked_add` here... overflows on 32-bit targets.'"
        self.assertEqual(len(run([L("Use checked_add for sums", evidence=ev)], stages=("evidence",))["kept"]), 1)

    def test_pr_only_evidence_ok_unless_quote_required(self):
        l = L("Use checked_add for sums", evidence="PR #20")
        self.assertEqual(len(run([l], stages=("evidence",))["kept"]), 1)
        self.assertEqual(run([l], stages=("evidence",), require_quote=True)["kept"], [])

    def test_strict_all_prs(self):
        l = L("Use checked_add for sums", evidence="#20 and #999")
        self.assertEqual(len(run([l], stages=("evidence",))["kept"]), 1)
        self.assertEqual(run([l], stages=("evidence",), strict_all_prs=True)["kept"], [])

class BannedTests(unittest.TestCase):
    def test_generic_dropped(self):
        for t in ["Do not file duplicate PRs; check for existing fixes addressing the same issue before submitting.",
                  "Keep PR title and description in sync with the actual diff; update them when scope changes.",
                  "Run ecosystem CI (`/ecosystem-ci run`) for every PR; failures cause rejection.",
                  "Ensure tests cover edge cases like empty lists or zero values to prevent logic gaps.",
                  "Do not ping reviewers repeatedly; they will respond when they have time."]:
            self.assertIsNotNone(F.banned_hit(t), t)

    def test_specific_kept(self):
        for t in ["Use `checked_add` for 32-bit sums; plain `+` overflows.",
                  "Do not file AI slop PRs; vuejs/core maintainers close them immediately.",
                  "Add a news fragment under `changes/` named `<issue>.<type>.md` for user-facing fixes."]:
            self.assertIsNone(F.banned_hit(t), t)

class TitleTests(unittest.TestCase):
    def test_title_copy_dropped(self):
        r = run([L("Fix parser: handle empty input in tokenizer", evidence="#20")], stages=("evidence", "title"))
        self.assertEqual(r["dropped"][0]["stage"], "title")

    def test_real_lesson_kept(self):
        r = run([L("Use checked_add instead of plain + when summing 32-bit counts; plain + overflows.", evidence="#20")], stages=("evidence", "title"))
        self.assertEqual(len(r["kept"]), 1)

class DedupTests(unittest.TestCase):
    A = "Use `checked_add` instead of plain addition when summing lengths to avoid overflow."
    B = "Use checked_add instead of plain addition when summing lengths, to avoid overflow."
    def test_near_duplicate_removed_keeps_more_specific(self):
        r = run([L(self.A), L(self.B), L("Pass the cache handle explicitly so tests stay isolated.")], stages=("dedup",))
        self.assertEqual(len(r["kept"]), 2); self.assertIn("`checked_add`", kept_texts(r)[0])   # the backticked (more specific) twin survives
        self.assertEqual(r["dropped"][0]["stage"], "dedup")

    def test_distinct_lessons_survive(self):
        r = run([L("Use checked_add for sums."), L("Pass the cache handle explicitly so tests stay isolated.")], stages=("dedup",))
        self.assertEqual(len(r["kept"]), 2)

    def test_repetition_tail_cut(self):
        loop = [L(self.A + " " * 0 + s) for s in ("", " Really.", " Truly.", " Indeed.")]
        tail = L("Pass the cache handle explicitly so tests stay isolated.")
        r = run([L(self.A)] + loop + [tail], stages=("dedup",), tail_n=3)
        self.assertEqual(kept_texts(r), [self.A])
        self.assertIn("repetition_tail", {d["reason"] for d in r["dropped"]})
        r2 = run([L(self.A)] + loop + [tail], stages=("dedup",), tail_n=0)
        self.assertEqual(len(r2["kept"]), 2)

    def test_cross_chunk_prior(self):
        first = run([L(self.A)], stages=("dedup",))
        r = F.run_filters([L(self.B), L("Pass the cache handle explicitly so tests stay isolated.")], CHUNK, F.Config(stages=("dedup",), prior=first["kept"]))
        self.assertEqual(len(r["kept"]), 1); self.assertEqual(r["dropped"][0]["reason"], "dup_of_prior_chunk")

    def test_ngram_overlap_catches_shared_phrase(self):
        a = L("Reviewers want the migration guarded by a feature flag named `legacy_cache` plus documentation of the rollback path in the changelog.")
        b = L("Guard the migration by a feature flag named `legacy_cache` plus documentation of the rollback path in the changelog entry.")
        self.assertEqual(len(run([a, b], stages=("dedup",), jaccard=0.95)["kept"]), 1)
        self.assertEqual(len(run([a, b], stages=("dedup",), jaccard=0.95, ngram_overlap=0)["kept"]), 2)

class PipelineTests(unittest.TestCase):
    def test_cap_and_by_stage(self):
        ls = [L(f"Rule number {i} about `thing{i}` in the tokenizer module, distinct text {'x' * i}") for i in range(5)]
        r = run(ls, max_keep=2)
        self.assertEqual(len(r["kept"]), 2); self.assertEqual(r["by_stage"]["input"], 5)

    def test_public_lesson_shape(self):
        r = run([L("Use checked_add instead of plain + when summing 32-bit counts; plain + overflows.")])
        p = F.public_lesson(r["kept"][0])
        self.assertEqual(p["evidence"]["prs"], [20]); self.assertTrue(p["evidence"]["quotes"])

    def test_final_config_is_a_config(self):
        self.assertIsInstance(F.FINAL, F.Config)

if __name__ == "__main__":
    unittest.main()
