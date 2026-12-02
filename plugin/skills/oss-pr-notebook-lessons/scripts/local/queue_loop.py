#!/usr/bin/env python3
"""Queue loop: mine the next unprocessed repository of queue.txt with run_repo.py until a STOP file appears, the deadline passes, or the queue is empty.

usage: queue_loop.py --base-url URL --model NAME [--judge-base-url U --judge-model M] [--deadline '+8h' | 'YYYY-MM-DDTHH:MM' | epoch]
                     [--queue <state>/queue.txt] [--stop-file <state>/STOP] [--graphql-min 500] [--max-repos N]

Skips repos already in the main registry (read-only `registry.py has`; this loop NEVER marks repos there, staged lessons are not in the notebooks yet)
and repos in the separate staged registry (<state>/staged-registry.json). <state> is $LOCAL_LESSONS_STATE
(default ~/.kookr/playbook-state/oss-pr-lessons-to-notebooks/local); lessons go to $LOCAL_LESSONS_DIR (default ~/.kookr/local-lessons). Pauses while the shared GitHub GraphQL budget is below --graphql-min.
SIGTERM/SIGINT: stop the current run_repo (its caches make the next start resume) and exit.
"""
import argparse, datetime, json, os, pathlib, re, signal, subprocess, sys, time

HERE = pathlib.Path(__file__).resolve().parent
STATE = pathlib.Path(os.environ.get("LOCAL_LESSONS_STATE") or pathlib.Path.home() / ".kookr" / "playbook-state" / "oss-pr-lessons-to-notebooks" / "local")
REGISTRY_PY = HERE.parent / "registry.py"
STAGED = STATE / "staged-registry.json"
OUT_DIR = pathlib.Path(os.environ.get("LOCAL_LESSONS_DIR") or pathlib.Path.home() / ".kookr" / "local-lessons")
_stop = {"flag": False, "child": None}


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S ") + msg, flush=True)


def on_signal(signum, _frame):
    _stop["flag"] = True
    log(f"signal {signum}: stopping")
    if _stop["child"] and _stop["child"].poll() is None:
        _stop["child"].terminate()


def parse_deadline(s):
    if not s:
        return None
    m = re.fullmatch(r"\+(\d+(?:\.\d+)?)([hm])", s)
    if m:
        return time.time() + float(m.group(1)) * (3600 if m.group(2) == "h" else 60)
    if re.fullmatch(r"\d{9,}", s):
        return float(s)
    return datetime.datetime.fromisoformat(s).timestamp()


def load_staged():
    try:
        return json.loads(STAGED.read_text())
    except (OSError, ValueError):
        return {"version": 1, "staged": {}, "failed": {}}


def save_staged(d):
    STAGED.parent.mkdir(parents=True, exist_ok=True)
    tmp = STAGED.with_name(STAGED.name + ".tmp"); tmp.write_text(json.dumps(d, indent=1, sort_keys=True)); os.replace(tmp, STAGED)


def find(section, repo):
    return next((k for k in section if k.lower() == repo.lower()), None)


def in_main_registry(repo):
    return subprocess.run([sys.executable, str(REGISTRY_PY), "has", repo], capture_output=True).returncode == 0


def graphql_state():
    r = subprocess.run(["gh", "api", "rate_limit", "--jq", ".resources.graphql | [.remaining,.reset]|@tsv"], capture_output=True, text=True)
    try:
        rem, reset = r.stdout.split(); return int(rem), int(reset)
    except ValueError:
        return None, None


def should_stop(deadline, stop_file):
    return _stop["flag"] or stop_file.exists() or (deadline is not None and time.time() >= deadline)


def sleep_until(ts, deadline, stop_file):
    while time.time() < ts and not should_stop(deadline, stop_file):
        time.sleep(min(30, max(1, ts - time.time())))


def wait_for_graphql(args, deadline, stop_file):
    """Block while GraphQL remaining < threshold (until the reset time). False if stopped meanwhile."""
    while not should_stop(deadline, stop_file):
        rem, reset = graphql_state()
        if rem is None or rem >= args.graphql_min:
            return True
        wait = max(30, reset - time.time() + 15)
        log(f"graphql remaining {rem} < {args.graphql_min}: pausing {wait:.0f}s until reset")
        sleep_until(time.time() + wait, deadline, stop_file)
    return False


def run_one(repo, args, deadline, stop_file):
    cmd = [sys.executable, str(HERE / "run_repo.py"), repo, "--base-url", args.base_url, "--model", args.model, "--out-dir", str(OUT_DIR)]
    if args.judge_base_url:
        cmd += ["--judge-base-url", args.judge_base_url]
    if args.judge_model:
        cmd += ["--judge-model", args.judge_model]
    cmd += args.extra
    log("run: " + " ".join(cmd))
    p = subprocess.Popen(cmd, stdout=sys.stdout, stderr=sys.stderr)
    _stop["child"] = p
    while p.poll() is None:
        if should_stop(deadline, stop_file):
            log("stop requested: terminating run_repo (caches keep the progress)")
            p.terminate()
            try:
                p.wait(60)
            except subprocess.TimeoutExpired:
                p.kill()
            break
        time.sleep(2)
    _stop["child"] = None
    return p.returncode


def last_stats(repo):
    try:
        for line in reversed((OUT_DIR / "_stats.jsonl").read_text().splitlines()):
            o = json.loads(line)
            if o.get("repo", "").lower() == repo.lower():
                return o
    except (OSError, ValueError):
        pass
    return {}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-url", required=True); ap.add_argument("--model", required=True)
    ap.add_argument("--judge-base-url"); ap.add_argument("--judge-model")
    ap.add_argument("--deadline"); ap.add_argument("--queue", default=str(STATE / "queue.txt"))
    ap.add_argument("--stop-file", default=str(STATE / "STOP")); ap.add_argument("--graphql-min", type=int, default=500)
    ap.add_argument("--max-repos", type=int, default=0); ap.add_argument("--poll", type=int, default=60)
    ap.add_argument("extra", nargs="*", help="extra args passed to run_repo.py (after --)")
    args = ap.parse_args()
    signal.signal(signal.SIGTERM, on_signal); signal.signal(signal.SIGINT, on_signal)
    deadline, stop_file = parse_deadline(args.deadline), pathlib.Path(args.stop_file)
    log(f"queue loop start: queue={args.queue} model={args.model} deadline={args.deadline} pid={os.getpid()}")
    done_n, endpoint_fails, attempts = 0, 0, {}
    while not should_stop(deadline, stop_file):
        staged = load_staged()
        queue = [l.strip() for l in pathlib.Path(args.queue).read_text().splitlines() if l.strip() and not l.startswith("#")]
        nxt = None
        for r in queue:
            if find(staged["staged"], r) or find(staged["failed"], r) or attempts.get(r.lower(), 0) >= 3:
                continue
            if in_main_registry(r):
                log(f"skip {r}: already in the main registry")
                staged["failed"][r] = "in main registry"; save_staged(staged); continue
            nxt = r; break
        if nxt is None:
            log("queue exhausted"); break
        if not wait_for_graphql(args, deadline, stop_file):
            break
        attempts[nxt.lower()] = attempts.get(nxt.lower(), 0) + 1
        t0 = time.time()
        rc = run_one(nxt, args, deadline, stop_file)
        if should_stop(deadline, stop_file):
            attempts[nxt.lower()] -= 1
            break
        staged = load_staged()
        if rc == 0:
            st = last_stats(nxt)
            staged["staged"][nxt] = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "lessons": st.get("lessons_kept", 0), "prs": st.get("prs", 0),
                                     "run": st.get("run", ""), "seconds": round(time.time() - t0)}
            save_staged(staged); done_n += 1; endpoint_fails = 0
            log(f"staged {nxt}: {st.get('lessons_kept', 0)} lessons")
            if args.max_repos and done_n >= args.max_repos:
                break
        elif rc == 75:
            attempts[nxt.lower()] -= 1
            rem, reset = graphql_state()
            wait = max(120, (reset or 0) - time.time() + 15) if reset else 900
            log(f"{nxt}: GitHub rate limit (exit 75); sleeping {wait:.0f}s")
            sleep_until(time.time() + wait, deadline, stop_file)
        elif rc == 2:
            endpoint_fails += 1
            log(f"{nxt}: model endpoint failure ({endpoint_fails} in a row)")
            if endpoint_fails >= 5:
                log("endpoint unreachable 5 times in a row: exiting"); break
            sleep_until(time.time() + args.poll, deadline, stop_file)
        else:
            staged["failed"][nxt] = f"run_repo exit {rc}"; save_staged(staged)
            log(f"{nxt}: permanent failure (exit {rc})")
    log("queue loop end")


if __name__ == "__main__":
    main()
