#!/usr/bin/env python3
"""LLM verification stage for staged PR lessons (runs on a LOCAL OpenAI-compatible model; stdlib only).

For each lesson that survived filters.py, only the PR blocks it cites are shown to the model (prompt stays around 3k tokens), and the model
answers one JSON object. The final verdict is the model's verdict AND a consistency rule, so a model that says "keep" while also saying
"opposite direction" or "maintainer duty" is still dropped.

usage:
  judge_local.py --dry-run --lessons L.json --chunk C.txt   # print prompts + token estimates for the first 5 lessons (no model call)
  judge_local.py --lessons L.json --chunk C.txt --base-url http://127.0.0.1:18100/v1 --model NAME [--out judged.json]
     L.json = list of {"lesson"|"text", "evidence"} dicts (raw model output or staged-lesson shape)
"""
import argparse, glob, http.client, json, pathlib, re, sys, urllib.parse

sys.path.insert(0, str(pathlib.Path(__file__).parent))
import filters as F

MAX_BLOCK_CHARS = 3200      # one PR block is trimmed to this (head kept: title, body, first review threads)
MAX_PROMPT_CHARS = 10500    # ~3k tokens at 3.6 chars/token for the whole user message

SYSTEM = """You are a strict fact-checker for a notebook of lessons that AI coding agents will read before they write patches, review code or write tests in an open-source repository.
You are given ONE candidate lesson and the text of the pull requests it cites (title, body, review comments). A weaker model wrote the lesson, so assume it may be wrong, inverted, generic or copied.

Answer these checks in order, using ONLY the PR text shown:
1. supported: does the PR text, as worded, back the lesson? "false" if the lesson claims something the text does not say, invents details, or generalises far beyond the text.
2. direction: what did the reviewers actually ask for or decide? "same" if the lesson states that rule; "opposite" if it states the reverse (e.g. the PR was rejected or the reviewer said the change is wrong, and the lesson tells agents to do it); "unclear" if you cannot tell.
3. class: how useful is it for a future agent in this repo?
   A = specific and checkable beyond this one PR: names a concrete API, file, tool, flag, command, convention or failure mode, and an agent could verify it in a diff.
   B = generic contribution etiquette that fits any repository (add tests, keep PRs small, link the issue, be polite, update the description, do not file duplicate PRs).
   C = on topic but vague or tied to one PR's details, so an agent cannot apply it without guessing.
4. maintainer_duty: "true" if the action belongs to maintainers or bots (running ecosystem CI, merging, labelling, triaging, closing stale PRs), not to a contributor writing a patch.
Verdict: "keep" only if supported is true, direction is "same", maintainer_duty is false and class is "A". Otherwise "drop".

Reply with ONE JSON object and nothing else, exactly these keys:
{"supported": true|false, "direction": "same"|"opposite"|"unclear", "class": "A"|"B"|"C", "maintainer_duty": true|false, "verdict": "keep"|"drop", "reason": "<= 20 words"}"""

EXAMPLES = [
    ("""LESSON: Use `io::ErrorKind::BrokenPipe` instead of `EBADF` for writes to a child stdin after shutdown.

PR #8619 MERGED  TITLE: Close child stdin on shutdown
  [thread tokio/src/process/unix/mod.rs] Darksonn: Instead of `EBADF`, which has `ErrorKind::Uncategorized` and usually indicates an fd management bug, could we use `BrokenPipe` instead? This matches what `TcpStream` and others return when writing after `shutdown`. || darkraider01: switched post-shutdown writes and descriptor conversions to return `io::ErrorKind::BrokenPipe` instead""",
     '{"supported": true, "direction": "same", "class": "A", "maintainer_duty": false, "verdict": "keep", "reason": "Reviewer asked for BrokenPipe over EBADF to match TcpStream; names the concrete error kinds."}'),
    ("""LESSON: Do not compute `Instant::now() + timeout` directly; clamp timeouts to avoid overflow panics.

PR #8581 CLOSED-UNMERGED  TITLE: time: avoid Instant overflow panic in DelayQueue::insert/reset
  [review COMMENTED by Darksonn] Thanks for the PR. Unfortunately, I don't think we should make this change.
  [thread tokio-util/src/time/delay_queue.rs] Darksonn: Clamping `timeout` to 30 years here does not prevent panics: `DelayQueue`'s timer wheel has a maximum duration of `MAX_DURATION` (~2.17 years) and will still panic inside `insert_idx`""",
     '{"supported": false, "direction": "opposite", "class": "C", "maintainer_duty": false, "verdict": "drop", "reason": "The PR proposing clamping was rejected because clamping does not prevent the panic; lesson reverses that."}'),
]


def est_tokens(s):
    return round(len(s) / 3.6)


def cited_blocks(lesson, chunk_text):
    """Only the PR blocks the lesson cites (evidence text + any #n in the lesson), trimmed. -> (list of (num, text), missing numbers)"""
    blocks = F.pr_blocks(chunk_text)
    ev = F.evidence_text(lesson)
    nums = sorted(set(F.evidence_prs(ev)) | set(F.evidence_prs(str(lesson.get("lesson", lesson.get("text", ""))))) | set(lesson.get("_prs", [])))
    out, missing = [], []
    for n in nums:
        if n in blocks:
            b = blocks[n].strip()
            out.append((n, b if len(b) <= MAX_BLOCK_CHARS else b[:MAX_BLOCK_CHARS] + " [...cut]"))
        else:
            missing.append(n)
    return out, missing


def build_messages(lesson, chunk_text):
    text = str(lesson.get("lesson", lesson.get("text", ""))).strip()
    blocks, missing = cited_blocks(lesson, chunk_text)
    ex = "\n\n".join(f"### Example {i + 1}\n{q}\nANSWER: {a}" for i, (q, a) in enumerate(EXAMPLES))
    head = f"{ex}\n\n### Now judge this one\nLESSON: {text}\n\n"
    body, budget = [], MAX_PROMPT_CHARS - len(head) - len(SYSTEM)
    for n, b in blocks:
        piece = f"PR text:\n{b}\n"
        if budget - len(piece) < 0:
            piece = piece[:max(budget, 0)] + "\n[...cut]"
        body.append(piece); budget -= len(piece)
    user = head + "\n".join(body) + "\nANSWER:"
    return [{"role": "system", "content": SYSTEM}, {"role": "user", "content": user}], missing


def parse_answer(content):
    """Tolerant: first JSON object in the reply; coerces types; returns dict or None."""
    t = re.sub(r"<think>.*?</think>", "", content or "", flags=re.S)
    m = re.search(r"\{.*?\}", t, re.S)
    for cand in ([m.group(0)] if m else []) + [t]:
        try:
            o = json.loads(cand, strict=False)
            if isinstance(o, dict) and "verdict" in o:
                return o
        except ValueError:
            pass
    return None


def finalize(ans, keep_classes=("A",)):
    """Verdict = model verdict AND consistency rule. Unparseable answers are dropped, never kept."""
    if not ans:
        return dict(verdict="drop", **{"class": "?"}, reason="unparseable judge answer", judged=False)
    cls = str(ans.get("class", "?")).strip().upper()[:1]
    ok = (str(ans.get("verdict", "")).lower() == "keep" and ans.get("supported") is True and str(ans.get("direction", "")).lower() == "same"
          and ans.get("maintainer_duty") is not True and cls in keep_classes)
    return {"verdict": "keep" if ok else "drop", "class": cls, "reason": " ".join(str(ans.get("reason", "")).split()[:20]), "judged": True,
            "supported": ans.get("supported"), "direction": ans.get("direction"), "maintainer_duty": ans.get("maintainer_duty")}


def chat(base_url, body, timeout=300):
    u = urllib.parse.urlparse(base_url)
    conn = http.client.HTTPConnection(u.hostname, u.port or 80, timeout=timeout)
    conn.request("POST", u.path.rstrip("/") + "/chat/completions", json.dumps(body), {"Content-Type": "application/json", "Authorization": "Bearer none"})
    r = conn.getresponse(); data = r.read(); conn.close()
    if r.status != 200:
        raise RuntimeError(f"HTTP {r.status}: {data[:300]!r}")
    return json.loads(data)["choices"][0]["message"].get("content") or ""


def judge_one(lesson, chunk_text, base_url, model, no_think=True, keep_classes=("A",), json_mode=True, max_tokens=250):
    msgs, missing = build_messages(lesson, chunk_text)
    if missing and not any(n for n in cited_blocks(lesson, chunk_text)[0]):
        return dict(verdict="drop", **{"class": "?"}, reason="no cited PR in chunk", judged=False)
    body = {"model": model, "messages": msgs, "temperature": 0, "max_tokens": max_tokens, "stream": False}
    if no_think:
        body["chat_template_kwargs"] = {"enable_thinking": False}
    if json_mode:
        body["response_format"] = {"type": "json_object"}
    try:
        content = chat(base_url, body)
    except RuntimeError as e:
        if json_mode and "HTTP 400" in str(e):      # server rejects response_format: retry without
            body.pop("response_format"); content = chat(base_url, body)
        else:
            raise
    return finalize(parse_answer(content), keep_classes)


def judge_lessons(lessons, chunk_text, base_url, model, **kw):
    return [judge_one(l, chunk_text, base_url, model, **kw) for l in lessons]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--lessons"); ap.add_argument("--chunk"); ap.add_argument("--out")
    ap.add_argument("--base-url"); ap.add_argument("--model")
    ap.add_argument("--dry-run", action="store_true", help="print prompts and token estimates for 5 lessons, no model call")
    ap.add_argument("--keep-classes", default="A"); ap.add_argument("--no-json-mode", action="store_true"); ap.add_argument("--think", action="store_true")
    a = ap.parse_args()
    if a.dry_run:
        if not (a.lessons and a.chunk):
            ap.error("--dry-run needs --lessons and --chunk")
        items = [(l, pathlib.Path(a.chunk).read_text()) for l in json.load(open(a.lessons))[:5]]
        for k, (l, text) in enumerate(items, 1):
            msgs, missing = build_messages(l, text)
            total = sum(len(m["content"]) for m in msgs)
            print(f"\n{'=' * 100}\n[{k}] ~{round(total / 3.6)} tokens (system {est_tokens(msgs[0]['content'])}, user {est_tokens(msgs[1]['content'])}); missing PRs: {missing}\n{'-' * 40} SYSTEM\n{msgs[0]['content']}\n{'-' * 40} USER\n{msgs[1]['content']}")
        return
    if not (a.lessons and a.chunk and a.base_url and a.model):
        ap.error("--lessons, --chunk, --base-url and --model are required without --dry-run")
    text = pathlib.Path(a.chunk).read_text(); lessons = json.load(open(a.lessons))
    res = judge_lessons(lessons, text, a.base_url, a.model, no_think=not a.think, keep_classes=tuple(a.keep_classes), json_mode=not a.no_json_mode)
    out = [dict(l, judge=r) for l, r in zip(lessons, res)]
    (pathlib.Path(a.out).write_text(json.dumps(out, indent=1)) if a.out else print(json.dumps(out, indent=1)))
    print(f"kept {sum(r['verdict'] == 'keep' for r in res)}/{len(res)}", file=sys.stderr)


if __name__ == "__main__":
    main()
