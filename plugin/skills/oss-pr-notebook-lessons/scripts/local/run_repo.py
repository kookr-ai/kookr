#!/usr/bin/env python3
"""Mine one repository end to end with a LOCAL model: fetch dump -> chunk -> mine -> deterministic filters -> local judge -> staged lessons.

usage: run_repo.py owner/repo --base-url http://127.0.0.1:18000/v1 --model NAME [--judge [--judge-base-url U --judge-model M]] [--run-id ID]
                   [--n-prs 200] [--chunk-prs 35] [--max-lessons 12] [--out-dir ~/.kookr/local-lessons] [--limit-chunks N]

Writes ONLY: <state>/dumps/, <state>/cache/<slug>/, <out-dir>/<slug>.jsonl and <out-dir>/_stats.jsonl, where <state> is $LOCAL_LESSONS_STATE
(default ~/.kookr/playbook-state/oss-pr-lessons-to-notebooks/local) and <out-dir> defaults to $LOCAL_LESSONS_DIR or ~/.kookr/local-lessons.
The LLM judge stage is OFF unless --judge is given: measured with the miner as its own judge it gained about 4 points of precision and dropped
31% of the good lessons (--no-judge is still accepted and does nothing).
Never touches notebooks (no `nb`), never posts to GitHub, never marks the main registry.
Resumable: dump, mined chunks and judge verdicts are cached; rerunning skips finished work (filters are deterministic and re-run from the cache).
Exit status: 0 ok, 75 GitHub rate limit (retry later), 2 model endpoint failing, 1 permanent failure (repo missing, no qualifying PRs).
"""
import argparse, hashlib, http.client, json, os, pathlib, re, subprocess, sys, time, urllib.parse
from dataclasses import replace

HERE = pathlib.Path(__file__).resolve().parent
STATE = pathlib.Path(os.environ.get("LOCAL_LESSONS_STATE") or pathlib.Path.home() / ".kookr" / "playbook-state" / "oss-pr-lessons-to-notebooks" / "local")
sys.path.insert(0, str(HERE))
import filters as F
import judge_local as J

DUMPS = STATE / "dumps"
CACHE = STATE / "cache"
FETCH = HERE.parent / "fetch_prs.py"
DEFAULT_OUT = pathlib.Path(os.environ.get("LOCAL_LESSONS_DIR") or pathlib.Path.home() / ".kookr" / "local-lessons")
TRANSIENT = re.compile(r"HTTP 50[234]|timeout|timed out|connection reset|EOF", re.I)
FETCH_RETRY_WAIT = 30
HDR = re.compile(r"^#(\d+) (?:MERGED|CLOSED-UNMERGED)\b")

PROMPT = ("Goal: extract durable lessons for AI coding agents (they write patches, review code, write tests, verify changes) "
 "from real code review on a popular open-source repository. A lesson is one line, <= 190 characters, imperative, concrete, "
 "true at another commit and on another task: a correctness trap reviewers keep catching, an API/compatibility/deprecation rule, "
 "a testing or benchmarking expectation, a performance or security pitfall, a repo convention (changelog/news fragments, "
 "commit/PR title format, where tests live, required tooling, CI gates, backports), or a recurring reason PRs get closed unmerged. "
 "NOT generic contribution etiquette (link the issue, fill the template, keep PRs small, add tests, be polite) unless the repo has a specific, "
 "checkable version of it. NOT a restatement of a PR title or release note. NOT something only maintainers or bots do (running CI jobs, merging, labelling). "
 "State the rule in the direction reviewers actually asked for; if a PR was rejected, the lesson is why it was rejected, not the rejected change. "
 "Never put PR numbers (#123) inside the lesson text. "
 "Every lesson cites evidence: the PR numbers from the dump plus a short VERBATIM quote copied from that PR's text. "
 "Return AT MOST {max_lessons} lessons, best first, each about a different rule; stop when you run out of distinct rules. Never repeat or rephrase a lesson. "
 "Note some repos merge through a bot so 'CLOSED-UNMERGED' may still be merged.\n\n"
 "Output format: respond with ONLY one JSON object, no prose, no code fences: "
 '{{"lessons":[{{"lesson":"<one line, <=190 chars>","evidence":"<PR numbers like #123, #456 + a short verbatim quote>",'
 '"support":<integer number of independent PRs>,"scope":"<repo-wide or the area/subsystem it applies to>"}}]}}\n\n'
 "Here is the dump of closed pull requests with human review comments:\n\n")


def log(msg):
    print(time.strftime("%H:%M:%S ") + msg, flush=True)


def atomic_write(path, text):
    path = pathlib.Path(path); path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp"); tmp.write_text(text); os.replace(tmp, path)


# ------------------------------------------------------------------ fetch + chunk
def resolve_slug(repo):
    r = subprocess.run(["gh", "api", f"repos/{repo}", "--jq", ".full_name"], capture_output=True, text=True)
    out = r.stdout.strip()
    if r.returncode != 0 and re.search(r"rate limit", r.stderr + r.stdout, re.I):
        sys.exit(75)
    if r.returncode != 0 or not re.fullmatch(r"[\w.-]+/[\w.-]+", out):
        log(f"cannot resolve {repo}: {(r.stderr or r.stdout).strip()[:200]}"); sys.exit(1)
    return out, out.lower().replace("/", "-")


def ensure_dump(repo, slug, n):
    meta = DUMPS / f"{slug}.meta.json"
    if meta.exists():
        return json.loads(meta.read_text())
    log(f"fetching {n} PRs of {repo}")
    cmd = [sys.executable, str(FETCH), repo, str(n), "--out", str(DUMPS)]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode not in (0, 75) and TRANSIENT.search(r.stderr + r.stdout):   # GitHub 502s are transient: one retry
        log(f"fetch failed with a transient error; retrying once in {FETCH_RETRY_WAIT}s")
        time.sleep(FETCH_RETRY_WAIT)
        r = subprocess.run(cmd, capture_output=True, text=True)
    sys.stderr.write(r.stderr[-600:])
    if r.returncode == 75:
        sys.exit(75)
    if r.returncode != 0 or not meta.exists():
        log(f"fetch failed ({r.returncode}): {(r.stderr or r.stdout).strip()[-300:]}"); sys.exit(1)
    return json.loads(meta.read_text())


def split_prs(text):
    blocks, cur = [], None
    for line in text.splitlines():
        m = HDR.match(line)
        if m:
            if cur:
                blocks.append(cur)
            cur = [int(m.group(1)), [line]]
        elif cur is not None:
            cur[1].append(line)
    if cur:
        blocks.append(cur)
    return [(n, "\n".join(ls).rstrip() + "\n") for n, ls in blocks]


def make_chunks(repo, slug, size):
    """All PRs of both halves (part0 then part1), `size` PRs per chunk; a tail of < size/3 PRs is merged into the previous chunk. -> [(idx, text, first, last)]"""
    prs = []
    for part in ("part0", "part1"):
        p = DUMPS / f"{slug}.{part}.txt"
        if p.exists():
            prs += split_prs(p.read_text())
    groups = [prs[i:i + size] for i in range(0, len(prs), size)]
    if len(groups) > 1 and len(groups[-1]) < size // 3:
        tail = groups.pop(); groups[-1] += tail
    return [(k, f"REPO {repo} — PRs {g[0][0]}..{g[-1][0]}\n\n" + "\n".join(b for _, b in g), g[0][0], g[-1][0]) for k, g in enumerate(groups)]


# ------------------------------------------------------------------ mining
_LOOP_NOISE = re.compile(r'"(?:support|scope)"\s*:\s*(?:"[^"]*"|\d+)|"(?:lesson|evidence)"\s*:|[{}\[\]\s,"]+')

def loop_detected(text, width=60, times=3):
    """True when the same `width`-char substring (JSON scaffolding removed) of the tail occurs `times` times: a repetition loop."""
    norm = _LOOP_NOISE.sub(" ", text)
    return len(norm) > width * times and norm.count(norm[-width:]) >= times


def stream_chat(base_url, body, timeout, loop_guard=True):
    u = urllib.parse.urlparse(base_url)
    conn = http.client.HTTPConnection(u.hostname, u.port or 80, timeout=timeout)
    t0 = time.time()
    conn.request("POST", u.path.rstrip("/") + "/chat/completions", json.dumps(body), {"Content-Type": "application/json", "Authorization": "Bearer none"})
    r = conn.getresponse()
    if r.status != 200:
        raise RuntimeError(f"HTTP {r.status}: {r.read()[:300]!r}")
    parts, usage, finish, size, checked = [], None, None, 0, 0
    while True:
        line = r.readline()
        if not line:
            break
        line = line.decode("utf-8", "replace").strip()
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if data == "[DONE]":
            break
        try:
            ev = json.loads(data)
        except ValueError:
            continue
        usage = ev.get("usage") or usage
        for ch in ev.get("choices") or []:
            c = (ch.get("delta") or {}).get("content")
            if c:
                parts.append(c); size += len(c)
            finish = ch.get("finish_reason") or finish
        if loop_guard and size - checked >= 40:
            checked = size
            if loop_detected("".join(parts)):
                finish = "repetition_loop"; break
    conn.close()
    return dict(content="".join(parts), usage=usage, finish=finish, total=time.time() - t0)


def mine_chunk(args, text):
    prompt = PROMPT.format(max_lessons=args.max_lessons) + text
    body = {"model": args.model, "stream": True, "stream_options": {"include_usage": True}, "max_tokens": args.max_tokens, "temperature": args.temperature,
            "messages": [{"role": "user", "content": prompt}], "frequency_penalty": args.frequency_penalty, "repeat_penalty": args.repeat_penalty}
    if not args.think:
        body["chat_template_kwargs"] = {"enable_thinking": False}
    if args.response_format == "json_object":
        body["response_format"] = {"type": "json_object"}
    try:
        return stream_chat(args.base_url, body, args.timeout)
    except RuntimeError as e:
        if "HTTP 400" not in str(e):
            raise
        for k in ("frequency_penalty", "repeat_penalty", "chat_template_kwargs", "response_format", "stream_options"):   # strict server: drop optional knobs
            body.pop(k, None)
        return stream_chat(args.base_url, body, args.timeout)


# ------------------------------------------------------------------ shelf guess
TEST_RX = re.compile(r"\b(tests?|testing|assert\w*|fixtures?|flaky|mocks?|snapshots?|coverage|benchmarks?|regression|parametri[sz]e\w*|mdtest|pytest|loom|miri)\b", re.I)
REVIEW_RX = re.compile(r"\b(reviewers?|changelog|release notes?|news fragments?|commit messages?|pr titles?|backports?|labels?|ci\b|closed|cla\b|template)\b", re.I)

def guess_shelf(text):
    t, r = len(TEST_RX.findall(text)), len(REVIEW_RX.findall(text))
    if t >= 2 or (t and not r):
        return "test-quality-reviewer"
    if r:
        return "code-review"
    return "patch-author"


def uid(repo, text):
    return hashlib.sha1(f"{repo.lower()}\n{' '.join(text.lower().split())}".encode()).hexdigest()[:12]


# ------------------------------------------------------------------ main
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("repo"); ap.add_argument("--base-url", required=True); ap.add_argument("--model", required=True)
    ap.add_argument("--judge-base-url"); ap.add_argument("--judge-model")
    ap.add_argument("--judge", action="store_true", help="run the LLM verification stage (off by default)")
    ap.add_argument("--no-judge", action="store_true", help="accepted for compatibility; the judge is already off by default")
    ap.add_argument("--run-id", default=time.strftime("run-%Y%m%dT%H%M%S"))
    ap.add_argument("--n-prs", type=int, default=200); ap.add_argument("--chunk-prs", type=int, default=35)
    ap.add_argument("--max-lessons", type=int, default=12); ap.add_argument("--max-tokens", type=int, default=2500)
    ap.add_argument("--temperature", type=float, default=0.3)
    ap.add_argument("--frequency-penalty", type=float, default=0.3); ap.add_argument("--repeat-penalty", type=float, default=1.1)
    ap.add_argument("--response-format", choices=["none", "json_object"], default="none")
    ap.add_argument("--think", action="store_true", help="do not send enable_thinking=false")
    ap.add_argument("--timeout", type=int, default=1800); ap.add_argument("--limit-chunks", type=int, default=0)
    ap.add_argument("--out-dir", default=str(DEFAULT_OUT))
    args = ap.parse_args()
    args.no_judge = not args.judge
    t_start = time.time()
    out_dir = pathlib.Path(args.out_dir); out_dir.mkdir(parents=True, exist_ok=True)

    repo, slug = resolve_slug(args.repo)
    meta = ensure_dump(repo, slug, args.n_prs)
    chunks = make_chunks(repo, slug, args.chunk_prs)
    if args.limit_chunks:
        chunks = chunks[:args.limit_chunks]
    cdir = CACHE / slug
    log(f"{repo}: {meta['prs']} PRs -> {len(chunks)} chunks, model {args.model}")

    # 1. mine (cached per chunk)
    mined, resumed, fails, secs_model = {}, 0, 0, 0.0
    for k, text, first, last in chunks:
        cf = cdir / f"chunk{k:02d}.mine.json"
        if cf.exists():
            mined[k] = json.loads(cf.read_text()); resumed += 1; continue
        try:
            r = mine_chunk(args, text)
        except Exception as e:     # connection refused, timeout, HTTP 5xx: do not cache
            fails += 1; log(f"chunk {k}: mining failed: {e!r}")
            if fails >= 2:
                log("two consecutive endpoint failures; stopping (rerun to resume)"); sys.exit(2)
            continue
        fails = 0
        lessons, mode = F.parse_lessons(r["content"])
        rec = dict(chunk=k, prs=f"{first}..{last}", model=args.model, finish=r["finish"], parse_mode=mode, seconds=round(r["total"], 1),
                   usage=r["usage"], raw_text=r["content"], lessons=lessons)
        atomic_write(cf, json.dumps(rec, indent=1)); mined[k] = rec; secs_model += r["total"]
        log(f"chunk {k}: {len(lessons)} lessons parse={mode} finish={r['finish']} {r['total']:.0f}s")

    # 2. deterministic filters, chunks in order so earlier chunks feed the cross-chunk dedup
    stats = {"mined": 0, "basic": 0, "evidence": 0, "banned": 0, "title": 0, "dedup": 0}
    kept_items, prior, loops = [], [], 0
    for k, text, first, last in chunks:
        if k not in mined:
            continue
        rec = mined[k]
        loops += rec["finish"] == "repetition_loop"
        ids = [(k, i) for i in range(len(rec["lessons"]))]
        res = F.run_filters(rec["lessons"], text, replace(F.FINAL, prior=list(prior)), ids)
        stats["mined"] += len(rec["lessons"])
        for st in ("basic", "evidence", "banned", "title", "dedup"):
            stats[st] += res["by_stage"].get(st, 0)
        for it in res["kept"]:
            kept_items.append((k, text, it))
        prior += res["kept"]

    # 3. local judge (cached per lesson)
    jfile = cdir / "judge.jsonl"
    jcache = {}
    if jfile.exists():
        for line in jfile.read_text().splitlines():
            try:
                o = json.loads(line); jcache[o["key"]] = o["judge"]
            except ValueError:
                pass
    jb, jm = args.judge_base_url or args.base_url, args.judge_model or args.model
    judged, rows = 0, []
    for k, text, it in kept_items:
        pub = F.public_lesson(it)
        key = hashlib.sha1((pub["text"] + json.dumps(pub["evidence"]["prs"]) + jm).encode()).hexdigest()
        if args.no_judge:
            verdict = {"verdict": "keep", "reason": "not judged", "judged": False}
        elif key in jcache:
            verdict = jcache[key]
        else:
            try:
                t0 = time.time()
                verdict = J.judge_one(dict(it, lesson=pub["text"]), text, jb, jm, no_think=not args.think)
                secs_model += time.time() - t0
            except Exception as e:
                log(f"judge failed: {e!r}"); sys.exit(2)
            jcache[key] = verdict
            with open(jfile, "a") as f:
                f.write(json.dumps({"key": key, "judge": verdict}) + "\n")
        if verdict["verdict"] == "keep":
            rows.append({"uid": uid(repo, pub["text"]), "repo": repo, "shelf": guess_shelf(pub["text"]), "text": pub["text"], "evidence": pub["evidence"],
                         "model": args.model, "judge": {"model": None if args.no_judge else jm, "reason": verdict.get("reason", ""), "class": verdict.get("class")},
                         "run": args.run_id})
        judged += 1
    # final cross-chunk uid dedup (same text), keep first
    seen, final = set(), []
    for r in rows:
        if r["uid"] not in seen:
            seen.add(r["uid"]); final.append(r)
    atomic_write(out_dir / f"{slug}.jsonl", "".join(json.dumps(r, ensure_ascii=False) + "\n" for r in final))
    complete = len(mined) == len(chunks)
    st = dict(repo=repo, slug=slug, run=args.run_id, model=args.model, judge_model=None if args.no_judge else jm, prs=meta["prs"], chunks=len(chunks),
              chunks_mined=len(mined), chunks_resumed=resumed, complete=complete, loop_stops=loops, lessons_mined=stats["mined"],
              after_basic=stats["basic"], after_evidence=stats["evidence"], after_banned=stats["banned"], after_title=stats["title"], after_dedup=stats["dedup"],
              judged=judged, lessons_kept=len(final), model_seconds=round(secs_model, 1), seconds=round(time.time() - t_start, 1),
              at=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
    with open(out_dir / "_stats.jsonl", "a") as f:
        f.write(json.dumps(st) + "\n")
    log(f"done {repo}: mined {stats['mined']} -> filtered {stats['dedup']} -> kept {len(final)} ({'complete' if complete else 'INCOMPLETE'})")
    sys.exit(0 if complete else 2)


if __name__ == "__main__":
    main()
