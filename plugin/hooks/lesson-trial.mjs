#!/usr/bin/env node
// Notebook-lesson trial hook (UserPromptSubmit, PostToolUse, PostToolUseFailure).
//
// A randomized trial of showing agents notebook lessons from shelves they did
// not open. Inert unless an operator writes a trial config (see README.md,
// "lesson-trial"); every path exits 0 and prints nothing on failure.
//
// Per Kookr task (KOOKR_TASK_ID), the first prompt enrolls the task while the
// trial is open: a hash of the task id puts it in the holdout arm C or the
// micro-randomized arm I. At each decision point (T0 launch, T1 a later user
// message, T2 a phase change, T4 every N tool calls; T3 an error streak is
// logged only), the hook asks a local retriever for lessons. In arm I a coin
// flip with probability pInject decides whether they are shown; arm C never
// shows them. Every decision point is logged in both arms, so the effect of
// showing lessons can be estimated against the points where they were not.
// Shown lessons are wrapped in <kookr-lessons> markers so a blind judge can
// strip them. Subagent tool calls are ignored.
import { createHash, randomInt } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULTS = {
  enabled: false,
  retrieverUrl: 'http://127.0.0.1:11437/retrieve',
  salt: '',
  holdoutShare: 0.2,
  pInject: 0.5,
  startsAt: null,
  endsAt: null,
  maxTasks: 200,
  launchLessons: 4,
  midLessons: 2,
  maxMidInjections: 3,
  maxLessons: 8,
  minGapCalls: 10,
  periodicEvery: 30,
  minReadsBeforeEdit: 5,
  timeoutMs: 900,
};
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const TEST_RE = /\b(vitest|jest|pytest|mocha|go test|cargo test|bun test|make test|tox|(?:npm|pnpm|yarn)(?: run)? test(?::[\w-]+)?)\b/;
const SHIP_RE = /\bgit\s+(?:commit|push)\b|\bgh\s+pr\s+create\b|\bpnpm\s+deliver\b/;
const NB_SHOW_RE = /\bnb\s+show\s+(?:--?[\w-]+\s+)*['"]?([A-Za-z0-9][\w.@-]*)/g;
const WINDOW = 30;

export function trialDir(env = process.env) {
  return env.KOOKR_LESSON_TRIAL_DIR || join(env.HOME || homedir(), '.kookr', 'lesson-trial');
}

export function loadConfig(dir) {
  const file = join(dir, 'config.json');
  if (!existsSync(file) || existsSync(join(dir, 'OFF'))) return null;
  const cfg = { ...DEFAULTS, ...JSON.parse(readFileSync(file, 'utf-8')) };
  return cfg.enabled === true ? cfg : null;
}

/** Deterministic arm from the task id: 'C' (holdout) or 'I' (micro-randomized). */
export function armFor(taskId, salt, holdoutShare) {
  const h = createHash('sha256').update(`${salt}:${taskId}`).digest();
  return h.readUInt32BE(0) / 2 ** 32 < holdoutShare ? 'C' : 'I';
}

/** Shelves the agent opened itself with `nb show <shelf>`. */
export function shelvesShown(command) {
  const out = [];
  for (const m of String(command || '').matchAll(NB_SHOW_RE)) out.push(m[1]);
  return out;
}

function summarize(ev) {
  const i = ev.tool_input || {};
  const what = i.command ?? i.file_path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? '';
  const err = ev.hook_event_name === 'PostToolUseFailure' ? ` FAILED: ${String(ev.error || '').slice(0, 200)}` : '';
  return `${ev.tool_name}: ${String(what).replace(/\s+/g, ' ').slice(0, 200)}${err}`;
}

/**
 * Pure trigger logic. Mutates `st` (the task state) for one event and returns
 * the decision point it creates, or null. `cfg` is the trial config.
 */
export function step(st, ev, cfg) {
  if (ev.hook_event_name === 'UserPromptSubmit') {
    const prompt = String(ev.prompt || '');
    st.prompts += 1;
    if (st.prompts === 1) {
      st.brief = prompt.slice(0, 6000);
      return { trigger: 'T0', query: st.brief, k: cfg.launchLessons, mid: false };
    }
    if (prompt.trim().length < 20) return null;
    return { trigger: 'T1', query: `${prompt.slice(0, 3000)}\n\n${st.brief.slice(0, 1000)}`, k: cfg.midLessons, mid: true };
  }
  st.calls += 1;
  st.window = [...st.window, summarize(ev)].slice(-WINDOW);
  const cmd = ev.tool_name === 'Bash' ? String(ev.tool_input?.command || '') : '';
  for (const s of shelvesShown(cmd)) if (!st.opened.includes(s)) st.opened.push(s);
  const failed = ev.hook_event_name === 'PostToolUseFailure';
  const recentFail = st.fails.some((f) => f.tool === ev.tool_name && st.calls - f.call <= 3);
  if (failed) st.fails = [...st.fails, { tool: ev.tool_name, call: st.calls }].slice(-5);
  let trigger = null;
  if (!failed && EDIT_TOOLS.has(ev.tool_name) && !st.edited) {
    st.edited = true;
    if (st.calls - 1 >= cfg.minReadsBeforeEdit) trigger = 'T2-edit';
  }
  if (!trigger && !failed && cmd && TEST_RE.test(cmd) && !st.tested) { st.tested = true; trigger = 'T2-test'; }
  if (!trigger && !failed && cmd && SHIP_RE.test(cmd) && !st.shipped) { st.shipped = true; trigger = 'T2-ship'; }
  if (!trigger && st.calls % cfg.periodicEvery === 0) trigger = 'T4';
  if (!trigger && failed && recentFail) trigger = 'T3';
  if (!trigger) return null;
  const query = `${st.brief.slice(0, 1500)}\n\nRecent activity:\n${st.window.join('\n')}`;
  return { trigger, query, k: cfg.midLessons, mid: true, ghostOnly: trigger === 'T3' };
}

/** Whether a decision point is still available after the caps. */
export function eligible(st, point, cfg) {
  if (point.ghostOnly) return true;
  if (!point.mid) return st.shown.length < cfg.maxLessons;
  if (st.midInjections >= cfg.maxMidInjections) return false;
  if (st.shown.length >= cfg.maxLessons) return false;
  return st.calls - st.lastDeliveredCall >= cfg.minGapCalls;
}

export function renderBlock(lessons) {
  const lines = lessons.map((l) => `- (${l.shelf}) ${String(l.text).replace(/\s+/g, ' ').trim()}`);
  return [
    '<kookr-lessons>',
    "Lessons from other agents' past tasks, picked for this point of your task from notebook shelves you have not opened. Apply one only if it clearly fits what you are doing; otherwise ignore it.",
    ...lines,
    '</kookr-lessons>',
  ].join('\n');
}

// A holder keeps the lock for about one retriever call (timeoutMs, 900 by
// default). The hook is killed at 5 s, and a killed hook leaves its lock behind.
// So a lock older than LOCK_STALE_MS is dead, and a waiter waits long enough
// (LOCK_WAIT_MS) to outlive it and still finish inside the 5 s budget.
const LOCK_STALE_MS = 3000;
const LOCK_WAIT_MS = 3500;

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/**
 * Remove a dead lock without letting two waiters both do it. Breaking is
 * serialized through `<lock>.break`, and the lock's age is re-read while that
 * guard is held: a waiter that saw the old lock as stale but arrives after
 * another waiter already replaced it finds a fresh lock and leaves it alone.
 */
function breakStale(lockDir, staleMs) {
  const guard = `${lockDir}.break`;
  try { mkdirSync(guard); } catch {
    try { if (Date.now() - statSync(guard).mtimeMs > staleMs * 2) rmdirSync(guard); } catch { /* raced */ }
    return;
  }
  try { if (Date.now() - statSync(lockDir).mtimeMs > staleMs) rmdirSync(lockDir); } catch { /* gone */ }
  finally { try { rmdirSync(guard); } catch { /* gone */ } }
}

export function withLock(lockDir, fn, waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS) {
  const until = Date.now() + waitMs;
  for (;;) {
    try { mkdirSync(lockDir); break; } catch {
      breakStale(lockDir, staleMs);
      if (Date.now() > until) return { locked: false };
      sleepMs(25);
    }
  }
  return Promise.resolve().then(fn).finally(() => { try { rmdirSync(lockDir); } catch { /* gone */ } });
}

function newState(taskId, arm, repoSlug) {
  return { taskId, arm, repoSlug, enrolled: true, prompts: 0, calls: 0, brief: '', window: [], opened: [], fails: [],
    edited: false, tested: false, shipped: false, shown: [], midInjections: 0, lastDeliveredCall: 0 };
}

/** True when the session transcript exists only up to its first prompt (no assistant turn yet). */
export function freshSession(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return false;
  if (!existsSync(transcriptPath)) return true;
  return !/"type"\s*:\s*"assistant"/.test(readFileSync(transcriptPath, 'utf-8'));
}

function enroll(dir, cfg, taskId, repoSlug, ev, now) {
  const inWindow = (!cfg.startsAt || now >= Date.parse(cfg.startsAt)) && (!cfg.endsAt || now < Date.parse(cfg.endsAt));
  // Only a task whose first prompt arrives while the trial is open is enrolled,
  // so a task already running when the trial starts is never half-treated. The
  // hook writes no state while it is off, so "first prompt" is read from the
  // session transcript: a session that already has an assistant turn is not new.
  if (!inWindow || ev.hook_event_name !== 'UserPromptSubmit' || !freshSession(ev.transcript_path)) return { taskId, enrolled: false };
  const file = join(dir, 'enrolled.jsonl');
  const n = existsSync(file) ? readFileSync(file, 'utf-8').split('\n').filter(Boolean).length : 0;
  if (n >= cfg.maxTasks) return { taskId, enrolled: false };
  const arm = armFor(taskId, cfg.salt, cfg.holdoutShare);
  appendFileSync(file, `${JSON.stringify({ ts: new Date(now).toISOString(), taskId, arm, repoSlug, n: n + 1 })}\n`);
  return newState(taskId, arm, repoSlug);
}

async function retrieve(cfg, body) {
  const r = await fetch(cfg.retrieverUrl, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.timeout(cfg.timeoutMs),
  });
  if (!r.ok) throw new Error(`retriever HTTP ${r.status}`);
  return r.json();
}

export async function handle(ev, env = process.env, now = Date.now(), coin = () => randomInt(1_000_000) / 1_000_000) {
  const taskId = env.KOOKR_TASK_ID;
  if (!taskId || ev.agent_id) return null;
  const dir = trialDir(env);
  const cfg = loadConfig(dir);
  if (!cfg) return null;
  const tasks = join(dir, 'tasks');
  mkdirSync(tasks, { recursive: true });
  const safe = taskId.replace(/[^\w.-]/g, '_');
  const res = await withLock(join(tasks, `${safe}.lock`), async () => {
    const file = join(tasks, `${safe}.json`);
    let st = existsSync(file) ? JSON.parse(readFileSync(file, 'utf-8')) : null;
    if (!st) {
      st = await withLock(join(dir, 'enroll.lock'), () => enroll(dir, cfg, taskId, env.KOOKR_REPO_SLUG || '', ev, now));
      if (st.locked === false) return null;
    }
    const save = () => { writeFileSync(`${file}.tmp`, JSON.stringify(st)); renameSync(`${file}.tmp`, file); };
    if (!st.enrolled) { if (!existsSync(file)) save(); return null; }
    const point = step(st, ev, cfg);
    if (!point) { save(); return null; }
    const ok = eligible(st, point, cfg);
    const rec = { ts: new Date(now).toISOString(), taskId, session_id: ev.session_id ?? null, tool_use_id: ev.tool_use_id ?? null,
      call_index: st.calls, trigger: point.trigger, arm: st.arm, p_inject: st.arm === 'I' && !point.ghostOnly ? cfg.pInject : 0,
      eligible: ok, coin: null, delivered: false, lesson_ids: [], scores: [], ranker_version: null, tokens: 0, latency_ms: null, error: null };
    let out = null;
    if (ok) {
      const k = point.mid ? Math.min(point.k, cfg.maxLessons - st.shown.length) : Math.min(point.k, cfg.maxLessons);
      const t0 = Date.now();
      try {
        const r = await retrieve(cfg, { query: point.query, repoSlug: st.repoSlug, excludeShelves: st.opened, excludeLessonIds: st.shown, k });
        rec.latency_ms = Date.now() - t0;
        // Re-check what the retriever returned: never repeat a lesson, never one
        // from a shelf the agent opened, and never a malformed entry.
        const seen = new Set(st.shown);
        const lessons = [];
        for (const l of Array.isArray(r.lessons) ? r.lessons : []) {
          if (!l || typeof l.id !== 'string' || typeof l.shelf !== 'string' || typeof l.text !== 'string') continue;
          if (seen.has(l.id) || st.opened.includes(l.shelf)) continue;
          seen.add(l.id); lessons.push(l);
          if (lessons.length >= k) break;
        }
        rec.lesson_ids = lessons.map((l) => l.id); rec.scores = lessons.map((l) => l.score); rec.ranker_version = r.ranker_version ?? null;
        if (rec.p_inject > 0) rec.coin = coin() < rec.p_inject ? 1 : 0;
        if (rec.coin === 1 && lessons.length > 0) {
          out = renderBlock(lessons);
          rec.delivered = true; rec.tokens = Math.ceil(out.length / 4);
          st.shown.push(...rec.lesson_ids); st.lastDeliveredCall = st.calls;
          if (point.mid) st.midInjections += 1;
        }
      } catch (e) {
        rec.latency_ms = Date.now() - t0; rec.error = String(e?.message || e).slice(0, 200);
      }
    }
    save();
    appendFileSync(join(dir, 'events.jsonl'), `${JSON.stringify(rec)}\n`);
    return out;
  });
  if (!res || res.locked === false) return null;
  return res;
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const ev = JSON.parse(raw || '{}');
  const block = await handle(ev);
  if (block) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: ev.hook_event_name, additionalContext: block } }));
  }
}

const invokedDirectly = (() => {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (invokedDirectly) {
  main().catch(() => {}).finally(() => process.exit(0));
}
