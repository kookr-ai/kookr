#!/usr/bin/env node
// kookr-stop-nudge — advisory Stop-hook nudge (RFC: rfc-agent-signal-surface §7).
//
// Reminds an agent, at most once per task, that it can raise an explicit
// completion signal (`kookr signal completion-ready`) IF it believes the whole
// Kookr task is finished. It NEVER decides completion and NEVER raises a signal
// itself — a clean Stop is not a reliable proxy for task completion, so the
// agent judges in every case.
//
// HARD FAIL-OPEN: every code path exits 0, including on uncaught errors or any
// inability to verify state. A non-zero Stop-hook exit becomes a StopFailure,
// which Kookr maps to `blocked` — trapping the agent and suppressing Complete.
// The nudge must never be able to do that. The ONLY non-trivial output is a
// single `{"decision":"block","reason":...}` line on the fully-qualified path.
//
// Loop-safety: the Stop payload's `stop_hook_active` flag (true when the agent
// is already continuing because of a stop hook) plus a durable per-task marker
// guarantee at most one extra turn per task.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, writeFileSync, realpathSync, statSync, unlinkSync, readFileSync, renameSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const STDIN_TIMEOUT_MS = 2000;
const API_TIMEOUT_MS = 2500;
const DEFAULT_MIN_TASK_AGE_MS = 45_000;
const KILL_MARKER = '/dev/shm/.kookr-nudge-disabled';
// How long one background subagent may stay `running` before the task stops deferring
// the reminder for it (issue #4261). Same value as
// plugin/hooks/nb-retro.mjs (kept in step by hand; a test pins the two together).
const SUBAGENT_WAIT_BOUND_MS = 30 * 60_000;

// Keep in sync with LESSON_DECISION_TEMPLATE in src/core/lesson-decision.ts
// (issue #3695). This script runs as plain node without the TS build, so the
// text is duplicated here; kookr-stop-nudge.test.ts pins the two together.
const LESSON_DECISION_TEMPLATE = [
  'Record the post-task lesson decision in ONE Bash call. The gate accepts either form equally:',
  '(a) a generic lesson. The body goes on stdin, never as an argument; keep the three "## " headings and the blank lines:',
  "cat <<'EOF' | kb remember --lesson --title=\"<short headline>\" --stdin --yes",
  '## Mistake',
  '',
  '<what action led to the unwanted outcome>',
  '',
  '## Why it happened',
  '',
  '<root cause, not the symptom>',
  '',
  '## Better next time',
  '',
  '<a generic rule: no PR numbers, branch names, file paths or proper nouns>',
  'EOF',
  "(b) no generic lesson: printf 'No generic KB lesson: %s\\n' '<one-line reason>'",
  'If kb exits 3 (similarity guard), a similar lesson already exists: do not rephrase and retry. '
    + "Record the decision with printf 'No generic KB lesson: %s\\n' 'covered by <path kb printed>', "
    + 'or re-run the same command with --force only when your lesson is genuinely new.',
].join('\n');

const NUDGE_REASON =
  'If you consider this Kookr task fully complete and ready to be closed: first record the '
  + 'post-task lesson decision. If this task hit code, a doc, a tool or a check that should be '
  + 'deleted, merged, simplified or corrected (not a new feature), record it with `kookr idea add` '
  + '(`kookr idea --help` gives the format; most tasks have none). Then run '
  + '`kookr signal completion-ready` (optionally with '
  + '--note "..."). Completion-ready is rejected without that decision (issue #1538).\n'
  + LESSON_DECISION_TEMPLATE
  + '\nThe user will then review and complete it. If there is more to do — or this is just a '
  + 'turn boundary, not the end of the task — simply continue or stop as you judge. '
  + 'This reminder fires at most once per task.';

/** Exit 0 always. Optionally emit a block decision first. */
function done(block) {
  if (block) {
    try {
      // Exit only after the pipe flushes — process.exit() before the async
      // write completes truncates the block decision on a pipe. A backstop
      // timer guarantees we still exit if the flush callback never fires.
      const backstop = setTimeout(() => process.exit(0), 1500);
      if (backstop.unref) backstop.unref();
      process.stdout.write(JSON.stringify({ decision: 'block', reason: NUDGE_REASON }), () => process.exit(0));
      return;
    } catch {
      // fall through to a plain exit — never escalate to a non-zero exit
    }
  }
  process.exit(0);
}

function markerDir() {
  return join(homedir(), '.kookr', 'stop-nudge');
}

function markerPath(taskId) {
  // Sanitize so a hostile/odd task id can't escape the marker dir.
  const safe = String(taskId).replace(/[^A-Za-z0-9_-]/g, '_');
  return join(markerDir(), safe);
}

function resolveBaseUrl(env) {
  const explicit = env.KOOKR_API_BASE_URL && env.KOOKR_API_BASE_URL.trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const port = env.KOOKR_PORT && env.KOOKR_PORT.trim();
  if (port && /^\d+$/.test(port)) return `http://127.0.0.1:${port}`;
  return null;
}

async function readStdin() {
  return await new Promise((resolve) => {
    let data = '';
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const timer = setTimeout(() => finish(data), STDIN_TIMEOUT_MS);
    if (timer.unref) timer.unref();
    try {
      process.stdin.setEncoding('utf-8');
      process.stdin.on('data', (chunk) => {
        data += chunk;
      });
      process.stdin.on('end', () => {
        clearTimeout(timer);
        finish(data);
      });
      process.stdin.on('error', () => {
        clearTimeout(timer);
        finish(data);
      });
    } catch {
      clearTimeout(timer);
      finish(data);
    }
  });
}

function isTerminalStatus(status) {
  return status === 'completed' || status === 'cancelled' || status === 'terminated';
}

async function fetchTask(baseUrl, taskId) {
  const res = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(taskId)}`, {
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const task = await res.json();
  return task && typeof task === 'object' ? task : null;
}

async function main(env = process.env) {
  // 1. Runtime kill switch (env: spawn-time; file marker: in-flight).
  if (env.KOOKR_NUDGE_DISABLED && env.KOOKR_NUDGE_DISABLED !== '0' && env.KOOKR_NUDGE_DISABLED !== 'false') {
    return done(false);
  }
  try {
    if (existsSync(KILL_MARKER)) return done(false);
  } catch {
    // ignore
  }

  // 2. Loop-safety: never re-block while already continuing from a stop hook.
  const raw = await readStdin();
  let payload = {};
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    return done(false);
  }
  if (payload && payload.stop_hook_active === true) return done(false);

  // 3. Must be a managed task.
  const taskId = env.KOOKR_TASK_ID && env.KOOKR_TASK_ID.trim();
  if (!taskId) return done(false);

  // 4. At most once per task (durable marker survives restart).
  const mark = markerPath(taskId);
  try {
    if (existsSync(mark)) return done(false);
  } catch {
    return done(false);
  }

  // 4b. The agent is waiting on delegated work, not finishing (issue #4231): a
  // background subagent is still running. Stay silent WITHOUT writing the marker,
  // so the once-per-task reminder lands at a later stop, after the work is back.
  // Bounded (issue #4261): once a subagent the task is waiting on has stayed
  // `running` for SUBAGENT_WAIT_BOUND_MS, it no longer defers the reminder; the stop
  // then goes through the usual gates below. A subagent started later gets its own
  // clock, and a stop with no running subagent deletes the stamp.
  const waitStamp = waitStampPath(taskId);
  const runningIds = runningSubagentIds(payload && payload.background_tasks);
  if (runningIds.length > 0) {
    if (withinWaitBound(waitStamp, runningIds)) return done(false);
  } else {
    removeQuietly(waitStamp);
  }

  // 5. Verify state via the API. If we can't verify, never nudge blind.
  const baseUrl = resolveBaseUrl(env);
  if (!baseUrl) return done(false);
  let task;
  try {
    task = await fetchTask(baseUrl, taskId);
  } catch {
    return done(false);
  }
  if (!task) return done(false);
  if (isTerminalStatus(task.status)) return done(false);
  // Operator marked this task "not complete yet" — stay silent without writing
  // the once-per-task marker so future stops behave normally once hold clears.
  if (task.completionHold) return done(false);
  if (task.pendingSignal) {
    // Already signaled — nothing to remind. When the raised signal is an
    // accepted completion_ready, persist the once-per-task marker now. Its
    // presence means the #1538 lesson-decision gate already passed (a decision
    // is on record), so the whole ritual is done. Without this, the ephemeral
    // pendingSignal is the only thing keeping the nudge quiet: once the signal
    // is acked/cleared while the task is still non-terminal (e.g. a follow-up
    // turn), the next stop would re-fire the full lesson-decision + re-signal
    // dance (issue #1538 defect B). The durable marker makes the silence stick.
    if (task.pendingSignal.kind === 'completion_ready') {
      try {
        mkdirSync(markerDir(), { recursive: true });
        writeFileSync(mark, new Date().toISOString(), { flag: 'wx' });
      } catch {
        // Best-effort: already-present marker (wx) or unwritable dir — stay
        // silent for this stop regardless.
      }
      removeQuietly(waitStamp);
    }
    return done(false);
  }

  // 6. Minimal activity gate: don't spend the one nudge on a trivial first stop.
  const minAgeMs = parseMinAge(env.KOOKR_NUDGE_MIN_TASK_AGE_MS);
  const createdAt = task.createdAt ? new Date(task.createdAt).getTime() : NaN;
  if (Number.isFinite(createdAt) && Date.now() - createdAt < minAgeMs) {
    return done(false);
  }

  // 7. Commit the once-per-task marker BEFORE blocking. If we can't persist it,
  // don't block — re-nudging on every stop is worse than missing one nudge.
  try {
    mkdirSync(markerDir(), { recursive: true });
    writeFileSync(mark, new Date().toISOString(), { flag: 'wx' });
  } catch {
    return done(false);
  }
  removeQuietly(waitStamp);

  return done(true);
}

/** The task's wait stamp. Sanitized task ids hold no `.`, so it never names a marker. */
function waitStampPath(taskId) {
  return `${markerPath(taskId)}.waiting`;
}

/**
 * The ids of the background subagents a Stop payload lists as running. An entry with
 * no id gets a placeholder, so it still counts and is still bounded.
 */
function runningSubagentIds(tasks) {
  if (!Array.isArray(tasks)) return [];
  return tasks
    .filter((t) => t && t.type === 'subagent' && t.status === 'running')
    .map((t) => (typeof t.id === 'string' && t.id !== '' ? t.id : '(no id)'));
}

/**
 * True while this stop should still defer (issue #4261). The stamp holds the ids of
 * the subagents that were running when it was written, and its mtime is when that
 * wait began. While one of those ids is still running, the wait goes on, and once
 * the stamp is SUBAGENT_WAIT_BOUND_MS old that subagent has run at least that long:
 * it is treated as hung and the stop no longer defers. When none of them is running
 * any more (they finished and new ones started, or the stamp is from an earlier run
 * or unreadable), the stamp is rewritten for the subagents running now, so a fresh
 * subagent always gets its own clock. If the stamp cannot be written or its age
 * read, keep deferring (the #4231 behaviour).
 */
function withinWaitBound(stamp, running) {
  let recorded = [];
  try {
    const parsed = JSON.parse(readFileSync(stamp, 'utf-8'));
    if (Array.isArray(parsed)) recorded = parsed;
  } catch {
    /* absent or unreadable: a new wait */
  }
  if (recorded.some((id) => running.includes(id))) {
    try {
      return Date.now() - statSync(stamp).mtimeMs < SUBAGENT_WAIT_BOUND_MS;
    } catch {
      return true;
    }
  }
  // Write-then-rename, so a racing stop never reads a half-written stamp.
  const tmp = `${stamp}.tmp-${process.pid}`;
  try {
    mkdirSync(markerDir(), { recursive: true });
    writeFileSync(tmp, JSON.stringify(running));
    renameSync(tmp, stamp);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to clean */
    }
  }
  return true;
}

function removeQuietly(path) {
  try {
    unlinkSync(path);
  } catch {
    // absent or unremovable: nothing to do
  }
}

/**
 * True when a Stop payload's `background_tasks` lists a subagent still running.
 * Only subagents count: a running shell or monitor can outlive the task, and
 * waiting on it would hold the reminder back for no reason. Same rule as
 * plugin/hooks/nb-retro.mjs (the plugin ships without this file, so the two are
 * kept in step by hand).
 */
function waitingOnSubagent(tasks) {
  return runningSubagentIds(tasks).length > 0;
}

function parseMinAge(raw) {
  if (raw === undefined || raw === '') return DEFAULT_MIN_TASK_AGE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_TASK_AGE_MS;
}

function isInvokedDirectly() {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return pathToFileURL(realpathSync(argv1)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isInvokedDirectly()) {
  // Backstop: any unanticipated error or rejection still exits 0 (no block).
  process.on('uncaughtException', () => done(false));
  process.on('unhandledRejection', () => done(false));
  main().catch(() => done(false));
}

export { resolveBaseUrl, markerPath, waitStampPath, isTerminalStatus, parseMinAge, waitingOnSubagent, runningSubagentIds, SUBAGENT_WAIT_BOUND_MS, NUDGE_REASON, LESSON_DECISION_TEMPLATE, done, main };
