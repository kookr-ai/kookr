/**
 * The sentinel's facts adapters (RFC `docs/rfc/rfc-supervisor-sentinel.md` §1, issue #4239).
 *
 * `createSentinelFactsPort` reads what the guard's pure duties need from the running server and
 * returns one `SentinelFacts` per lead per tick. Everything here is read-only. A value that
 * cannot be read is `UNKNOWN`, never 0, `null` or "healthy" (R3).
 *
 * Source check for the RFC's "Not verified at source" items (issue #4239, 21 Nov):
 * - **Live descendant processes**: the session's process table, rooted at the dtach master and
 *   filtered by `selectSessionJobs` (the same filter the reaper's job hold uses), so the agent,
 *   its shells and its startup helpers are excluded. Commands are sanitised. `UNKNOWN` when the
 *   session root or the process table cannot be read (no `/proc`, for example).
 * - **Last screen change**: `Watchdog.getState(session).lastPaneChangeAt`. It starts at
 *   registration time, so a fresh registration looks like a screen change.
 * - **Operator input over the CLI**: not identifiable. `kookr reply` records actor `cli` whoever
 *   runs it and writes no delivery record, so operator activity covers the dashboard, Telegram
 *   `directReply`, Lucy and `operator-via-sentinel` only.
 */
import { stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProcessInfo } from '../../core/long-running-jobs.js';
import { sanitizeCommand, selectSessionJobs } from '../../core/long-running-jobs.js';
import { readDispositionEntries, type DispositionEntry } from '../../core/disposition-ledger.js';
import { OPERATOR_RECENT_MS } from '../../core/sentinel/progress.js';
import {
  UNKNOWN,
  type ChildFact,
  type DescendantProcess,
  type DispositionFact,
  type HandoffFacts,
  type Known,
  type LeadFacts,
  type OperatorActivityFacts,
  type SentinelFacts,
  type SentinelState,
  type TranscriptFacts,
} from '../../core/sentinel/types.js';
import { isTerminalStatus } from '../../shared/contracts/task-status.js';
import type { UserInputDeliverySnapshot, UserInputDeliverySource } from '../../shared/contracts/user-input-delivery.js';
import type { Task } from '../../core/tasks.js';
import { readTranscriptFacts } from './transcript-facts.js';
import { liveSessionIdOf } from '../session-job-snapshot.js';

/** Delivery sources that are the operator's own words. `sentinel` is deliberately absent. */
export const OPERATOR_DELIVERY_SOURCES: ReadonlySet<UserInputDeliverySource> = new Set([
  'respond',
  'directReply',
  'lucy_operator',
  'operator-via-sentinel',
]);

/** A ledger entry written within this long before the terminal receipt still belongs to it. */
const DISPOSITION_SLACK_MS = 5 * 60_000;

export interface SentinelFactsDeps {
  taskStore: { getTask(id: string): Task | undefined; viewTasks(): readonly Task[] };
  watchdog: { getState(agentId: string): { lastPaneChangeAt: number } | undefined };
  /** Root pid of a session's process tree (`TerminalBackend.getSessionRootPid`). */
  getSessionRootPid: (sessionId: string) => Promise<number | null>;
  readProcessTable: () => ProcessInfo[];
  /** The user-input delivery log of a session (in memory: it starts empty at each server boot). */
  getDeliveries: (sessionId: string) => readonly UserInputDeliverySnapshot[];
  dispositionLedgerPath: string;
  /** When this server process started: the delivery log cannot see before it. */
  serverStartedAtMs: number;
  now?: () => number;
  /** Test seam; defaults to reading the transcript file. */
  readTranscript?: (path: string | undefined) => Promise<TranscriptFacts>;
}

/** `undefined` when the lead task no longer exists. */
export type SentinelFactsPort = (state: SentinelState, nowMs: number) => Promise<SentinelFacts | undefined>;

function toMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

async function readLedger(path: string): Promise<Known<DispositionEntry[]>> {
  try {
    return await readDispositionEntries(path);
  } catch {
    return UNKNOWN;
  }
}

function dispositionOf(
  ledger: Known<DispositionEntry[]>,
  taskId: string,
  terminalAtMs: number,
): Known<DispositionFact | null> {
  if (ledger === UNKNOWN) return UNKNOWN;
  let best: DispositionEntry | undefined;
  let bestAt = -Infinity;
  for (const e of ledger) {
    if (e.taskId !== taskId) continue;
    const at = Date.parse(e.at);
    if (!Number.isFinite(at) || at < terminalAtMs - DISPOSITION_SLACK_MS) continue;
    if (at >= bestAt) {
      best = e;
      bestAt = at;
    }
  }
  return best ? { kind: best.disposition, source: best.source, detail: best.detail } : null;
}

function terminalOf(task: Task, ledger: Known<DispositionEntry[]>): LeadFacts['terminal'] {
  if (!isTerminalStatus(task.status)) return undefined;
  const receipt = task.terminalReceipt;
  const terminalAtMs = toMs(receipt?.at) ?? (task.finishedAt ?? task.updatedAt).getTime();
  return {
    status: task.status as 'completed' | 'terminated' | 'cancelled',
    transitionSource: receipt?.source ?? 'unknown_legacy',
    reason: receipt?.reason ?? 'unknown_legacy',
    terminalAtMs,
    disposition: dispositionOf(ledger, task.id, terminalAtMs),
  };
}

export function createSentinelFactsPort(deps: SentinelFactsDeps): SentinelFactsPort {
  const readTranscript = deps.readTranscript ?? ((p: string | undefined) => readTranscriptFacts(p));

  async function descendantsOf(sessionId: string | undefined, nowMs: number): Promise<Known<DescendantProcess[]>> {
    if (!sessionId) return UNKNOWN;
    try {
      const rootPid = await deps.getSessionRootPid(sessionId);
      if (rootPid === null || rootPid <= 1) return UNKNOWN;
      const table = deps.readProcessTable();
      // An empty table is a missing /proc (macOS) or a failed read, not "no processes".
      if (table.length === 0 || !table.some((p) => p.pid === rootPid)) return UNKNOWN;
      return selectSessionJobs(rootPid, table, { nowMs }).map((job) => ({
        pid: job.pid,
        command: sanitizeCommand(job.command),
        startedAtMs: nowMs - job.ageMs,
      }));
    } catch {
      return UNKNOWN;
    }
  }

  function operatorActivity(task: Task, nowMs: number): OperatorActivityFacts {
    let latest: number | undefined;
    for (const session of task.sessions) {
      for (const delivery of deps.getDeliveries(session.tmuxSession)) {
        if (!OPERATOR_DELIVERY_SOURCES.has(delivery.source)) continue;
        const at = Date.parse(delivery.createdAt);
        if (Number.isFinite(at) && (latest === undefined || at > latest)) latest = at;
      }
    }
    if (latest !== undefined) return { lastOperatorInputAtMs: latest };
    // The log lives in memory: right after a boot, "no input" cannot be told from "lost on restart".
    return { lastOperatorInputAtMs: nowMs - deps.serverStartedAtMs < OPERATOR_RECENT_MS ? UNKNOWN : null };
  }

  function childrenOf(lead: Task, ledger: Known<DispositionEntry[]>): ChildFact[] {
    const out: ChildFact[] = [];
    for (const t of deps.taskStore.viewTasks()) {
      if (t.parentTaskId !== lead.id) continue;
      const fact: ChildFact = { taskId: t.id, name: t.name ?? t.id, startedAtMs: t.createdAt.getTime() };
      const terminal = terminalOf(t, ledger);
      if (terminal) {
        const disposition = terminal.disposition;
        fact.ended = {
          atMs: terminal.terminalAtMs,
          status: terminal.status,
          source: disposition === UNKNOWN ? UNKNOWN : (disposition?.source ?? terminal.transitionSource),
          delivered: terminal.status === 'completed',
        };
      }
      out.push(fact);
    }
    return out;
  }

  async function handoffOf(dir: string): Promise<HandoffFacts> {
    const mtime = async (name: string): Promise<Known<number | null>> => {
      try {
        return (await stat(join(dir, name))).mtimeMs;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'ENOENT' ? null : UNKNOWN;
      }
    };
    return {
      handoffMtimeMs: await mtime('handoff.md'),
      fleetStateMtimeMs: await mtime('fleet-state.json'),
      declaredJobs: await declaredJobsOf(join(dir, 'fleet-state.json')),
    };
  }

  return async (state, nowMs) => {
    const lead = deps.taskStore.getTask(state.leadTaskId);
    if (!lead) return undefined;
    const ledger = await readLedger(deps.dispositionLedgerPath);
    const sessionId = liveSessionIdOf(lead);
    const latestSession = lead.sessions[lead.sessions.length - 1];
    const live = lead.status === 'inProgress';

    const paneAt = latestSession ? deps.watchdog.getState(latestSession.tmuxSession)?.lastPaneChangeAt : undefined;
    const finishedSignalMs = toMs(lead.finishedSignalAt);
    const leadFacts: LeadFacts = {
      taskId: lead.id,
      name: lead.name ?? lead.id,
      live,
      ...(isTerminalStatus(lead.status) ? { terminal: terminalOf(lead, ledger) } : {}),
      lastScreenChangeAtMs: paneAt === undefined ? UNKNOWN : paneAt,
      descendants: live ? await descendantsOf(sessionId, nowMs) : UNKNOWN,
      completionReadyAtMs: finishedSignalMs ?? null,
    };
    return {
      lead: leadFacts,
      transcript: await readTranscript(latestSession?.transcriptPath),
      children: childrenOf(lead, ledger),
      operator: operatorActivity(lead, nowMs),
      handoff: await handoffOf(state.handoffDir),
    };
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Long jobs the lead declared in `fleet-state.json`: `{ "jobs": [{ "pid": 123, "expectedEnd": "<ISO>" }] }`.
 * `expectedEnd` is optional. A missing file is "no declared jobs"; an unreadable or malformed one is
 * `UNKNOWN`, so a broken file never explains a stall.
 */
async function declaredJobsOf(path: string): Promise<HandoffFacts['declaredJobs']> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? [] : UNKNOWN;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const jobs = (parsed as { jobs?: unknown } | null)?.jobs;
    if (jobs === undefined) return [];
    if (!Array.isArray(jobs)) return UNKNOWN;
    const out: Array<{ pid: number; alive: boolean; expectedEndAtMs?: number }> = [];
    for (const job of jobs) {
      const pid = (job as { pid?: unknown } | null)?.pid;
      if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 1) return UNKNOWN;
      const end = toMs(typeof (job as { expectedEnd?: unknown }).expectedEnd === 'string' ? (job as { expectedEnd: string }).expectedEnd : undefined);
      out.push({ pid, alive: isPidAlive(pid), ...(end !== undefined ? { expectedEndAtMs: end } : {}) });
    }
    return out;
  } catch {
    return UNKNOWN;
  }
}
