#!/usr/bin/env python3
"""Build or extend the mining queue with popular code repositories that were not processed yet.

usage: build_queue.py [--queue <state>/queue.txt] [--languages Rust,Go,...] [--per-language 60] [--min-stars 8000]
                      [--registry <path>] [--exclude-file <file>]... [--dry-run]

For each language it asks `gh search repos` for the most-starred, non-archived repositories, then drops:
  * repositories already in the queue, in the staged registry (<state>/staged-registry.json, staged or failed),
    in the main registry of the Claude-mined route (registry.json: processed or excluded), or in an --exclude-file;
  * repositories whose name looks like a non-code project (lists, books, tutorials, interview prep, dotfiles, fonts...).
    Star rank alone puts many of those near the top, and they have no code review to learn from.
New names are APPENDED to the queue (the running daemon re-reads the queue before each repository); dropped names
are written next to it as queue_dropped.txt with the reason. The name filter is a heuristic: read queue_dropped.txt once.
<state> is $LOCAL_LESSONS_STATE, default ~/.kookr/playbook-state/oss-pr-lessons-to-notebooks/local.
"""
import argparse, json, os, pathlib, re, subprocess, sys

STATE = pathlib.Path(os.environ.get("LOCAL_LESSONS_STATE") or pathlib.Path.home() / ".kookr" / "playbook-state" / "oss-pr-lessons-to-notebooks" / "local")
LANGS = "Rust,Go,Python,TypeScript,JavaScript,C++,C,Java,Kotlin,Swift,Ruby,PHP,C#,Scala,Zig,Haskell,Elixir,Shell"
NON_CODE = re.compile(r"primer|awesome|interview|book|tutorial|roadmap|cheat|guide|learn|course|leetcode|free-|public-apis|example|papers|101|notes|"
                      r"-docs|prompts|resources|questions|challenges|handbook|collection|wallpaper|fonts|dotfiles|til$|study|exercises|koans|"
                      r"patterns|hosts$|gitignore|algorithms|list$", re.I)


def looks_non_code(full_name):
    """Match the repository part only: the owner `facebook` contains `book` and must not drop facebook/react."""
    return bool(NON_CODE.search(full_name.split("/", 1)[-1]))


def names_in(obj, out):
    """Every 'owner/repo'-looking key or string of a JSON value, lower-cased (registries differ in shape)."""
    if isinstance(obj, dict):
        for k, v in obj.items():
            if "/" in k:
                out.add(k.lower())
            names_in(v, out)
    elif isinstance(obj, list):
        for v in obj:
            names_in(v, out)
    elif isinstance(obj, str) and re.fullmatch(r"[\w.-]+/[\w.-]+", obj):
        out.add(obj.lower())


def read_lines(path):
    try:
        return [l.strip() for l in pathlib.Path(path).read_text().splitlines() if l.strip() and not l.startswith("#")]
    except OSError:
        return []


def search(lang, limit, min_stars):
    r = subprocess.run(["gh", "search", "repos", "--language", lang, "--sort", "stars", "--limit", str(limit), "--archived=false",
                        "--json", "fullName", f"stars:>{min_stars}"], capture_output=True, text=True)
    if r.returncode != 0:
        print(f"{lang}: gh search failed: {r.stderr.strip()[:200]}", file=sys.stderr)
        return None
    try:
        return [x["fullName"] for x in json.loads(r.stdout)]
    except (ValueError, KeyError, TypeError):
        print(f"{lang}: unreadable gh output", file=sys.stderr)
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--queue", default=str(STATE / "queue.txt"))
    ap.add_argument("--languages", default=LANGS); ap.add_argument("--per-language", type=int, default=60)
    ap.add_argument("--min-stars", type=int, default=8000)
    ap.add_argument("--registry", default=str(STATE.parent / "registry.json"))
    ap.add_argument("--exclude-file", action="append", default=[])
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()
    queue = pathlib.Path(a.queue)
    known = {x.lower() for x in read_lines(queue)}
    for p in [a.registry, str(STATE / "staged-registry.json")]:
        try:
            names_in(json.loads(pathlib.Path(p).read_text()), known)
        except (OSError, ValueError):
            pass
    for p in a.exclude_file:
        known |= {x.lower() for x in read_lines(p)}
    new, dropped, failed = [], [], 0
    for lang in [l for l in a.languages.split(",") if l]:
        rows = search(lang, a.per_language, a.min_stars)
        if rows is None:
            failed += 1; continue
        for n in rows:
            if n.lower() in known:
                continue
            known.add(n.lower())
            (dropped if looks_non_code(n) else new).append(n)
    print(f"{len(new)} new repositories, {len(dropped)} dropped as non-code by name, {failed} language searches failed")
    if a.dry_run:
        print("\n".join(new)); return
    if new:
        queue.parent.mkdir(parents=True, exist_ok=True)
        with open(queue, "a") as f:
            f.write("".join(n + "\n" for n in new))
    if dropped:
        queue.parent.mkdir(parents=True, exist_ok=True)
        with open(queue.with_name("queue_dropped.txt"), "a") as f:
            f.write("".join(n + "\tnon-code name\n" for n in dropped))
    sys.exit(1 if failed and not new else 0)


if __name__ == "__main__":
    main()
