/**
 * Rolling spend for Lucy's board and her `read_spend` tool (issue #4365).
 *
 * The figure is the dashboard's own: the outcome ledger's window, which counts the tasks
 * that STARTED in the window and sums the cost each has reported. A task started earlier
 * that is still burning tokens is not split by hour (Kookr keeps one running total per
 * task), so it is counted apart, and the report never presents its cost as part of the
 * window's spend.
 */

import { buildOutcomeLedger } from '../outcome-ledger.js';
import { projectDisplayName } from '../project-identity.js';
import { isTerminalStatus, type Task } from '../tasks.js';
import type { TokenUsage } from '../usage-types.js';

/** The windows `read_spend` offers, in hours. */
export const LUCY_SPEND_WINDOWS = { '24h': 24, '7d': 168 } as const;
export type LucySpendWindow = keyof typeof LUCY_SPEND_WINDOWS;

const HOUR_MS = 3_600_000;
const MAX_TOP_TASKS = 5;

export interface LucySpendReport {
  window: LucySpendWindow;
  /** Cost reported by the tasks that started in the window, in US dollars. */
  spentUsd: number;
  /** Tasks that started in the window, and how many of them have reported a cost. */
  tasks: number;
  costKnownTasks: number;
  /** Share of the window's tasks with a known cost, 0 to 1; null when no task started. */
  coverage: number | null;
  /** The same figure for the equal span just before; null when no task of it reported a cost. */
  priorUsd: number | null;
  /** Tasks that started before the window but were worked on in it, and what they have cost in all. */
  carriedOver: { tasks: number; lifetimeUsd: number; costKnownTasks: number };
  /** Spend by project, largest first. `project` is Kookr's display name, or "no project". */
  byProject: Array<{ project: string; usd: number; tasks: number; costKnownTasks: number }>;
  /** The costliest tasks of the window, largest first. */
  top: Array<{ taskId: string; usd: number }>;
}

function costOf(task: Task, liveUsage?: ReadonlyMap<string, TokenUsage>): number | null {
  const usd = (liveUsage?.get(task.id) ?? task.tokenUsage)?.costUsd;
  return typeof usd === 'number' && Number.isFinite(usd) ? usd : null;
}

export function summarizeLucySpend(tasks: Task[], window: LucySpendWindow, nowMs: number, liveUsage?: Map<string, TokenUsage>): LucySpendReport {
  const span = LUCY_SPEND_WINDOWS[window] * HOUR_MS;
  const startMs = nowMs - span;
  const ledger = (endMs: number) =>
    buildOutcomeLedger({ tasks, window: '24h', windowStartMs: endMs - span, windowEndMs: endMs, ...(liveUsage ? { liveUsage } : {}) });
  const current = ledger(nowMs);
  // Ends one millisecond before the current window starts: the ledger's bounds are inclusive.
  const prior = ledger(startMs - 1);

  const projects = new Map<string, { usd: number; tasks: number; costKnownTasks: number }>();
  for (const row of current.tasks) {
    const name = row.projectId ? projectDisplayName(row.projectId) : 'no project';
    const entry = projects.get(name) ?? { usd: 0, tasks: 0, costKnownTasks: 0 };
    if (row.knownCostUsd != null && Number.isFinite(row.knownCostUsd)) {
      entry.usd += row.knownCostUsd;
      entry.costKnownTasks += 1;
    }
    entry.tasks += 1;
    projects.set(name, entry);
  }

  const carried = tasks.filter((task) => {
    if (new Date(task.createdAt).getTime() >= startMs) return false;
    const touched = new Date(task.finishedAt ?? task.terminatedAt ?? task.updatedAt).getTime();
    return !isTerminalStatus(task.status) || touched >= startMs;
  });
  let carriedLifetimeUsd = 0;
  let carriedCostKnownTasks = 0;
  for (const task of carried) {
    const usd = costOf(task, liveUsage);
    if (usd !== null) {
      carriedLifetimeUsd += usd;
      carriedCostKnownTasks += 1;
    }
  }

  return {
    window,
    spentUsd: current.summary.totalKnownCostUsd,
    tasks: current.tasks.length,
    costKnownTasks: current.quality.costKnownTasks,
    coverage: current.quality.costCoverage,
    // With no cost reported by any task of the span before, there is nothing to compare with (not a zero).
    priorUsd: prior.quality.costKnownTasks > 0 ? prior.summary.totalKnownCostUsd : null,
    carriedOver: { tasks: carried.length, lifetimeUsd: carriedLifetimeUsd, costKnownTasks: carriedCostKnownTasks },
    byProject: [...projects].map(([project, v]) => ({ project, ...v })).sort((a, b) => b.usd - a.usd),
    top: current.tasks
      .filter((row) => (row.knownCostUsd ?? 0) > 0)
      .sort((a, b) => (b.knownCostUsd ?? 0) - (a.knownCostUsd ?? 0))
      .slice(0, MAX_TOP_TASKS)
      .map((row) => ({ taskId: row.taskId, usd: row.knownCostUsd ?? 0 })),
  };
}

/** "+12%" or "-18%" of `current` against `prior`; null when there is nothing to compare with. */
function deltaWords(current: number, prior: number | null): string | null {
  if (prior === null) return null;
  if (prior <= 0) return 'nothing was spent in the span before';
  const pct = Math.round(((current - prior) / prior) * 100);
  return `${pct > 0 ? '+' : ''}${pct}% against the span before`;
}

/**
 * The facts of a window in one sentence, or null when no honest figure exists: nothing is wired,
 * or tasks started but none has reported a cost (a "$0.00" there would be a false zero).
 */
export function spendWords(report: LucySpendReport | null | undefined, label: string): string | null {
  if (!report) return null;
  let words: string;
  if (report.tasks === 0) {
    words = `$0.00, no task started in the ${label}`;
  } else {
    if (report.costKnownTasks === 0) return null;
    const notes = [deltaWords(report.spentUsd, report.priorUsd), report.coverage === null ? null : `cost known for ${Math.round(report.coverage * 100)}% of them`].filter((n): n is string => n !== null);
    words = `$${report.spentUsd.toFixed(2)} from ${report.tasks} task${report.tasks === 1 ? '' : 's'} started in the ${label}${notes.length ? ` (${notes.join('; ')})` : ''}`;
  }
  // Long-running tasks are never left out silently, even when nothing new started (issue #4365).
  if (report.carriedOver.tasks > 0) {
    words += `. ${report.carriedOver.tasks} older task${report.carriedOver.tasks === 1 ? ' was' : 's were'} also worked on in that time: ${report.carriedOver.tasks === 1 ? 'its' : 'their'} spend is not split by day and is not in this figure`;
  }
  return words;
}
