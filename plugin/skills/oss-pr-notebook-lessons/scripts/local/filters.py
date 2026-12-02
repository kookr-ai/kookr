#!/usr/bin/env python3
"""Deterministic filter stage for locally mined PR lessons (stdlib only, no model calls).

Pipeline per chunk:  parse_lessons (tolerant JSON repair)  ->  run_filters:
  basic    (b) drop empty / > max_len chars; move '#123' PR numbers from the text into the evidence
  evidence (d) cited PRs must be '#<num>' headers of the chunk; a cited verbatim quote must appear in a cited PR block
  banned   (e) conservative regexes for generic etiquette seen as class B, and maintainer duties phrased as contributor rules
  title    (f) lesson that mostly restates the cited PR's TITLE line
  dedup    (c) near-duplicates within the chunk and against earlier chunks of the same repo, plus repetition-tail cut
  cap      optional: keep only the first max_keep survivors per chunk (off by default)
Every dropped lesson records (stage, reason, representative id) so the evaluator can tell a real loss from a merge into a kept twin.
"""
import json, re, difflib, functools
from dataclasses import dataclass, field, replace

# ----------------------------------------------------------------------------- config
@dataclass
class Config:
    max_len: int = 190
    min_len: int = 20
    # evidence
    quote_ratio: float = 0.85
    quote_min_chars: int = 12
    strict_all_prs: bool = False       # drop when ANY cited PR is missing from the chunk (default: only when none is valid)
    require_quote: bool = False        # drop lessons that give no verbatim quote at all
    implicit_quotes: bool = False      # treat free text after 'PR #n ...:' as a quote even without quote marks
    # title copy
    title_overlap: float = 0.7
    title_min_tokens: int = 3
    # dedup
    jaccard: float = 0.6
    ngram_overlap: float = 0.5         # fraction of the smaller 5-gram set shared; 0 disables
    same_pr_jaccard: float = 0.0       # lower Jaccard bar when both lessons cite the same PR set; 0 disables
    max_keep: int = 0                  # keep only the first N survivors per chunk (models list best first); 0 = off
    tail_n: int = 4                    # stop accepting after N consecutive near-duplicates; 0 disables
    stages: tuple = ("basic", "evidence", "banned", "title", "dedup", "cap")
    prior: list = field(default_factory=list)   # kept items of earlier chunks of the same repo (cross-chunk dedup)

# Shipped default (tuned on the three benchmark models, see FILTER_RESULTS.md section 4): spec thresholds except looser dup bars.
FINAL = Config(jaccard=0.3, same_pr_jaccard=0.2)

# ----------------------------------------------------------------------------- JSON repair
def _strip(text):
    t = re.sub(r"<think>.*?</think>", "", text or "", flags=re.S)
    if "</think>" in t:
        t = t.split("</think>", 1)[1]
    return re.sub(r"```(?:json)?", "", t)

_KEY_AFTER_COMMA = re.compile(r'\s*(?:"[^"\n]{1,40}"\s*:|[{}\]])')

def _scan(t, i):
    """Scan one JSON value starting at t[i] ('{'). Escapes inner quotes that cannot be string terminators.
    A '"' closes a string only if followed by ':' '}' ']' end-of-text or ', "key":'. Returns (fixed_text, end, closed, in_string_at_end)."""
    out, depth, in_str, n, j = [], 0, False, len(t), i
    while j < n:
        ch = t[j]
        if in_str:
            if ch == "\\" and j + 1 < n:
                out.append(t[j:j + 2]); j += 2; continue
            if ch == '"':
                k = j + 1
                while k < n and t[k] in " \t\r\n":
                    k += 1
                nxt = t[k] if k < n else ""
                if nxt in (":", "}", "]", "") or (nxt == "," and (k + 1 >= n or _KEY_AFTER_COMMA.match(t, k + 1))):
                    in_str = False; out.append('"')
                else:
                    out.append('\\"')
            elif ch == "\n": out.append("\\n")
            elif ch == "\r": out.append("\\r")
            elif ch == "\t": out.append("\\t")
            else: out.append(ch)
        else:
            if ch == '"': in_str = True
            elif ch in "{[": depth += 1
            elif ch in "}]":
                depth -= 1
                if depth == 0:
                    out.append(ch); return "".join(out), j + 1, True, False
            out.append(ch)
        j += 1
    return "".join(out), n, False, in_str

def parse_lessons(text):
    """Tolerant parse of a model answer -> (list of lesson dicts, mode). mode: full | salvaged | none.
    Handles code fences/think text, a missing final brace/bracket, unescaped inner quotes, and keeps every complete object."""
    t = _strip(text)
    dec = json.JSONDecoder(strict=False)
    for m in re.finditer(r"[{\[]", t):
        try:
            obj, _ = dec.raw_decode(t[m.start():])
        except ValueError:
            continue
        if isinstance(obj, dict) and isinstance(obj.get("lessons"), list):
            return [x for x in obj["lessons"] if isinstance(x, dict)], "full"
        if isinstance(obj, list) and obj and all(isinstance(x, dict) and "lesson" in x for x in obj):
            return obj, "full"
    res, pos = [], 0
    for m in re.finditer(r'\{\s*"lesson"\s*:', t):
        if m.start() < pos:
            continue
        fixed, end, closed, in_str = _scan(t, m.start())
        pos = end
        if not closed:
            if in_str:           # truncated inside a string: the text is cut, do not trust it
                continue
            fixed = re.sub(r",\s*$", "", fixed.rstrip()) + "}"
        try:
            obj = json.loads(fixed, strict=False)
        except ValueError:
            continue
        if isinstance(obj, dict) and str(obj.get("lesson", "")).strip():
            res.append(obj)
    return res, ("salvaged" if res else "none")

# ----------------------------------------------------------------------------- chunk helpers
HDR = re.compile(r"^#(\d+) (?:MERGED|CLOSED-UNMERGED)\b", re.M)

def pr_blocks(chunk_text):
    """{pr_number: block text} for every '#<num> MERGED|CLOSED-UNMERGED' header."""
    ms = list(HDR.finditer(chunk_text))
    return {int(m.group(1)): chunk_text[m.start(): ms[i + 1].start() if i + 1 < len(ms) else len(chunk_text)] for i, m in enumerate(ms)}

def pr_title(block):
    m = re.search(r"^\s*TITLE:\s*(.+)$", block, re.M)
    return m.group(1).strip() if m else ""

_QT = str.maketrans({"‘": "'", "’": "'", "“": '"', "”": '"', "…": "..."})
def _ws(s):
    return re.sub(r"\s+", " ", (s or "").translate(_QT)).strip().casefold()

# ----------------------------------------------------------------------------- tokens
STOP = set("a an the of to in on for and or is are be it that this with as by at from when if not do does don't dont should must can "
           "use using used you your any all so than then into over under per via also only just more most too very but which what while".split())

def _stem(w):
    return w[:-1] if len(w) > 3 and w.endswith("s") and not w.endswith("ss") else w

def toks(s, drop_stop=True):
    ws = re.findall(r"[a-z0-9_]+", (s or "").translate(_QT).lower())
    return [_stem(w) for w in ws if not (drop_stop and w in STOP)]

def jaccard(a, b):
    a, b = set(a), set(b)
    return len(a & b) / len(a | b) if a and b else 0.0

def ngrams(ws, n=5):
    return {tuple(ws[i:i + n]) for i in range(len(ws) - n + 1)}

def specificity(text):
    """Count concrete markers: code spans, identifiers (snake/Camel/dotted/paths), digits, flags."""
    return (len(re.findall(r"`[^`]+`", text)) + len(re.findall(r"\b\w+_\w+\b|\b[a-z]+[A-Z]\w+\b|\b[A-Z][a-z]+[A-Z]\w*\b|\w+::\w+|\w+\.\w+\(|/\w+/", text))
            + len(re.findall(r"\b\d+(?:\.\d+)?\b", text)) + len(re.findall(r"(?<!\w)--?[a-z][\w-]+", text)))

# ----------------------------------------------------------------------------- evidence parsing
def evidence_text(item):
    ev = item.get("evidence", "")
    if not isinstance(ev, str):
        ev = json.dumps(ev, ensure_ascii=False)
    for k in ("quote", "quotes"):
        if item.get(k):
            ev += " " + (item[k] if isinstance(item[k], str) else " ".join(map(str, item[k])))
    return ev

_QUOTE_RES = [re.compile(p) for p in (r'"([^"]{8,}?)"', r"“([^”]{8,}?)”", r"‘([^’]{8,}?)’",
                                      r"(?<![\w])'([^']{8,}?)'(?![\w])")]

def evidence_prs(ev):
    return sorted({int(x) for x in re.findall(r"#(\d{1,7})\b", ev)})

def evidence_quotes(ev, implicit=False, min_chars=12):
    qs = []
    for rx in _QUOTE_RES:
        qs += [q.strip() for q in rx.findall(ev)]
    if implicit and not qs:
        rest = re.sub(r"(?:PR|pr|pull)\s*#?\d+|#\d+|\bthread\b|\bcomment\b|\breview\b|[\w./-]+\.\w{1,5}:|\b[\w-]+:\s", " ", ev)
        rest = rest.strip(" :;,-")
        if len(rest) >= 30:
            qs = [rest]
    return [q for q in qs if len(q) >= min_chars]

@functools.lru_cache(maxsize=None)
def quote_in_block(q, block, ratio):
    """True if q (whitespace/quote-normalised, '...' fragments) appears in block exactly or fuzzily (>= ratio of q's chars matched)."""
    nb = _ws(block)
    frags = [f.strip() for f in re.split(r"\.\.\.", _ws(q)) if len(f.strip()) >= 8] or [_ws(q)]
    frag = max(frags, key=len)
    if frag in nb:
        return True
    if ratio >= 1 or len(frag) > 600:
        return False
    sm = difflib.SequenceMatcher(None, nb, frag, autojunk=False)
    return sum(b.size for b in sm.get_matching_blocks()) / len(frag) >= ratio

# ----------------------------------------------------------------------------- banned generics (derived from judged class B; see FILTER_RESULTS.md)
# Each regex matches the START-anchored shape of etiquette that carries no repo-specific content. Conservative: they must NOT hit class-A lessons.
BANNED = [
    ("dup_pr",        r"\b(do not|don't|avoid|never) (file|open|submit|create) (multiple |duplicate )?(\w+ )?(prs?|pull requests?)\b.*\b(duplicate|same issue|existing)"),
    ("dup_pr2",       r"\b(do not|don't|avoid) (open|file) duplicate (prs?|pull requests?)\b"),
    ("close_favor",   r"\bwhen a pr is closed (in favor of|as superseded|for inactivity|unmerged|as out of scope)\b"),
    ("pr_title_sync", r"\bkeep (the )?(pr )?(title|description|summary)s?( and (the )?(pr )?(title|description|summary|benchmarks))? (up to date|in sync)\b"),
    ("pr_focus",      r"\bkeep (prs?|pull requests?) (focused|tight|small|scoped|minimal)\b"),
    ("one_topic",     r"\b(one|single) (topic|concern|change|issue) per (pr|pull request|commit)\b"),
    ("no_bundle",     r"\bdo not bundle unrelated\b"),
    # NOT banned: "do not file AI slop PRs" -- judged class A for vuejs/core (a real, checkable repo rule); only bare disclosure etiquette is generic
    ("ai_disclosure", r"\b(disclose|declare|mention|state) (the )?(use of )?(ai|llm)\b|\bai[- ]?disclosure\b"),
    ("ping",          r"\bdo not ping\b|\bdon't ping\b"),
    ("polite",        r"\b(be|stay) (polite|respectful|courteous|patient)\b"),
    ("link_issue",    r"^(always )?(link|reference|mention) (the )?(related |relevant )?(issue|ticket)s?\b(?!.*\b(use|format|via|with `))"),
    ("fill_template", r"\b(fill (in|out)|complete) the (pr|pull request) template\b"),
    ("sign_off",      r"^(always )?(sign|read) (off|the contributing)\b"),
    ("edge_cases",    r"^(ensure|make sure|verify) (that )?(tests?|test coverage) (cover|include)s? (all )?(edge cases|branches|scenarios)\b"),
    ("verify_nobreak",r"^(verify|ensure|check) that (changes|the fix|your change) (does|do) not break (existing|valid)\b"),
    ("reuse_util",    r"^use existing (utility|helper) functions? instead of duplicating\b"),
    ("remove_redundant_tests", r"\bremove (redundant|unnecessary|duplicate) (tests?|test cases?|assertions?)\b"),
    ("no_unneeded_tests", r"\b(do not|don't|avoid) add(ing)? (unnecessary|redundant|unneeded|duplicate)\b.*\btests?\b"),
    ("ecosystem_ci",  r"/?ecosystem[- ]ci\b"),
    ("maintainer_duty", r"\bbefore merging\b.*\b(ecosystem|downstream)\b"),
]
_BANNED_RX = [(n, re.compile(p, re.I)) for n, p in BANNED]

def banned_hit(text):
    for n, rx in _BANNED_RX:
        if rx.search(text):
            return n
    return None

# ----------------------------------------------------------------------------- stages
def _drop(it, stage, reason, rep=None):
    return {"item": it, "stage": stage, "reason": reason, "rep": rep}

def stage_basic(items, ctx, cfg):
    kept, dropped = [], []
    for it in items:
        text = str(it.get("lesson", "")).strip()
        if not text:
            dropped.append(_drop(it, "basic", "empty")); continue
        nums = [int(x) for x in re.findall(r"#(\d{1,7})\b", text)]
        if nums:   # move PR numbers to the evidence, strip them from the text
            t2 = re.sub(r"\s*\((?:see |in |from |via )?(?:PRs? )?#\d+(?:[,/ ]+(?:and )?#?\d+)*\)", "", text)
            t2 = re.sub(r"\b(?:in |see |from |via )?(?:PRs? |pull request )?#\d+(?:[,/ ]+(?:and )?#?\d+)*", "", t2)
            text = re.sub(r"\s{2,}", " ", re.sub(r"\s+([,.;:])", r"\1", t2)).strip(" -:;,")
            it = dict(it, lesson=text, _moved_prs=sorted(set(nums)))
        if len(text) > cfg.max_len:
            dropped.append(_drop(it, "basic", "too_long")); continue
        if len(text) < cfg.min_len:
            dropped.append(_drop(it, "basic", "too_short")); continue
        kept.append(it)
    return kept, dropped

def stage_evidence(items, ctx, cfg):
    blocks = ctx["blocks"]
    kept, dropped = [], []
    for it in items:
        ev = evidence_text(it)
        cited = sorted(set(evidence_prs(ev)) | set(it.get("_moved_prs", [])))
        valid = [n for n in cited if n in blocks]
        if not valid:
            dropped.append(_drop(it, "evidence", "no_valid_pr")); continue
        if cfg.strict_all_prs and len(valid) != len(cited):
            dropped.append(_drop(it, "evidence", "unknown_pr")); continue
        quotes = evidence_quotes(ev, cfg.implicit_quotes, cfg.quote_min_chars)
        ok_q = [q for q in quotes if any(quote_in_block(q, blocks[n], cfg.quote_ratio) for n in valid)]
        if quotes and not ok_q:
            dropped.append(_drop(it, "evidence", "quote_not_found")); continue
        if cfg.require_quote and not ok_q:
            dropped.append(_drop(it, "evidence", "no_quote")); continue
        kept.append(dict(it, _prs=valid, _quotes=ok_q))
    return kept, dropped

def stage_banned(items, ctx, cfg):
    kept, dropped = [], []
    for it in items:
        h = banned_hit(str(it["lesson"]))
        (dropped.append(_drop(it, "banned", h)) if h else kept.append(it))
    return kept, dropped

def stage_title(items, ctx, cfg):
    blocks = ctx["blocks"]
    kept, dropped = [], []
    for it in items:
        lt = set(toks(it["lesson"]))
        hit = None
        for n in it.get("_prs") or evidence_prs(evidence_text(it)):
            tt = set(toks(pr_title(blocks.get(n, ""))))
            tt -= {"fix", "feat", "chore", "docs", "test", "refactor", "perf"}
            if len(tt) >= cfg.title_min_tokens and lt and len(lt & tt) / len(lt) >= cfg.title_overlap:
                hit = n; break
        (dropped.append(_drop(it, "title", f"copies_title_of_#{hit}")) if hit else kept.append(it))
    return kept, dropped

def _is_dup(a, b, cfg):
    ta, tb = a["_t"], b["_t"]
    j = jaccard(ta, tb)
    if j >= cfg.jaccard:
        return True
    if cfg.same_pr_jaccard and j >= cfg.same_pr_jaccard and a.get("_prs") and set(a["_prs"]) == set(b.get("_prs") or []):
        return True
    if cfg.ngram_overlap:
        ga, gb = a["_g"], b["_g"]
        if ga and gb and len(ga & gb) / min(len(ga), len(gb)) >= cfg.ngram_overlap:
            return True
    return False

def _better(new, old):
    """True when `new` should replace `old` as the cluster representative: more specific, else shorter."""
    sn, so = specificity(new["lesson"]), specificity(old["lesson"])
    if sn != so:
        return sn > so
    return len(new["lesson"]) < len(old["lesson"])

def stage_dedup(items, ctx, cfg):
    """Greedy order-preserving clustering. Items of earlier chunks (cfg.prior) win ties; within a chunk the better twin replaces the first.
    After tail_n consecutive near-duplicates every later lesson is rejected (repetition loop)."""
    kept, dropped, prior = [], [], list(cfg.prior)
    consec, tail = 0, False
    for it in items:
        it = dict(it)
        wt = toks(it["lesson"]); it["_t"] = wt; it["_g"] = ngrams(toks(it["lesson"], drop_stop=False))
        if tail:
            dropped.append(_drop(it, "dedup", "repetition_tail")); continue
        twin = next((p for p in prior if _is_dup(it, p, cfg)), None)
        if twin is not None:
            dropped.append(_drop(it, "dedup", "dup_of_prior_chunk", twin.get("_id"))); consec += 1
        else:
            twin = next((k for k in kept if _is_dup(it, k, cfg)), None)
            if twin is None:
                kept.append(it); consec = 0; continue
            consec += 1
            if _better(it, twin):
                i = kept.index(twin)
                it["_cluster"] = twin.get("_cluster", twin.get("_id"))
                kept[i] = it
                dropped.append(_drop(twin, "dedup", "dup_replaced_by_better", it.get("_id")))
            else:
                dropped.append(_drop(it, "dedup", "dup_in_chunk", twin.get("_id")))
        if cfg.tail_n and consec >= cfg.tail_n:
            tail = True
    return kept, dropped

def stage_cap(items, ctx, cfg):
    if not cfg.max_keep:
        return items, []
    return items[:cfg.max_keep], [_drop(it, "cap", f"beyond_first_{cfg.max_keep}") for it in items[cfg.max_keep:]]

STAGE_FUNCS = {"cap": stage_cap, "basic": stage_basic, "evidence": stage_evidence, "banned": stage_banned, "title": stage_title, "dedup": stage_dedup}

def run_filters(lessons, chunk_text, cfg=None, ids=None):
    """lessons: list of dicts (lesson, evidence, ...). Returns {"kept": [...], "dropped": [{item, stage, reason, rep}], "by_stage": {stage: kept count}}.
    Each item gets '_id' (from ids, else its index). cfg.prior carries kept items of earlier chunks of the same repo."""
    cfg = cfg or Config()
    ctx = {"blocks": pr_blocks(chunk_text)}
    cur = [dict(x, _id=(ids[i] if ids else i)) for i, x in enumerate(lessons)]
    dropped, by_stage = [], {"input": len(cur)}
    for st in cfg.stages:
        cur, d = STAGE_FUNCS[st](cur, ctx, cfg)
        dropped += d; by_stage[st] = len(cur)
    return {"kept": cur, "dropped": dropped, "by_stage": by_stage}

def public_lesson(it):
    """Strip private keys; evidence in the staged-lesson shape."""
    return {"text": it["lesson"], "evidence": {"prs": it.get("_prs") or evidence_prs(evidence_text(it)), "quotes": it.get("_quotes", [])},
            "support": it.get("support"), "scope": it.get("scope")}
