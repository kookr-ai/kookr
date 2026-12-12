/**
 * Where the briefing Lucy writes to the operator gets its facts in the running server: the task
 * list, the findings waiting on the operator, and the questions tasks asked (`kookr ask`).
 *
 * It reads the same records, through the same `operatorAttention`, as her board and the hands-free
 * status, so all three agree on which tasks wait and why. This file only reads and maps; the
 * sentences are written in `core/lucy-operator/operator-briefing.ts`.
 */

import type { OperatorAskView } from '../../shared/contracts/asks.js';
import { operatorAttention, type AttentionFinding } from '../../core/lucy-operator/attention.js';
import type { OperatorAwayWindow, OperatorBriefingInput, OperatorBriefingTask } from '../../core/lucy-operator/operator-briefing.js';
import type { LookTask } from './look-source.js';

function toMs(value: Date | string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

export function operatorBriefingInput(
  tasks: readonly LookTask[],
  findings: readonly AttentionFinding[],
  asks: readonly OperatorAskView[],
  away?: OperatorAwayWindow,
): OperatorBriefingInput {
  return {
    ...(away ? { away } : {}),
    tasks: tasks.map((task): OperatorBriefingTask => {
      const attention = operatorAttention(task, findings);
      const endedAt = toMs(task.finishedAt) ?? toMs(task.terminatedAt);
      const costUsd = task.tokenUsage?.costUsd;
      const chainEndedAt = toMs(task.chain?.ended?.at);
      return {
        id: task.id,
        ...(task.name !== undefined ? { name: task.name } : {}),
        status: task.status,
        ...(attention ? { attention: attention.kind } : {}),
        ...(endedAt !== undefined ? { endedAt } : {}),
        ...(task.terminationReason ? { terminationReason: task.terminationReason } : {}),
        ...(typeof costUsd === 'number' && Number.isFinite(costUsd) ? { costUsd } : {}),
        ...(chainEndedAt !== undefined ? { chainEndedAt } : {}),
      };
    }),
    asks,
  };
}

/** The pull requests merged in `[sinceMs, nowMs]`, each once however many tasks cite it, as `owner/repo#number` in lower case. */
export function mergedPrsIn(
  states: ReadonlyArray<{ ref: { owner: string; repo: string; number: number }; mergedAt?: Date | string | number }>,
  sinceMs: number,
  nowMs: number,
): string[] {
  const merged = new Set<string>();
  for (const state of states) {
    const at = toMs(state.mergedAt);
    if (at === undefined || at < sinceMs || at > nowMs) continue;
    merged.add(`${state.ref.owner}/${state.ref.repo}#${state.ref.number}`.toLowerCase());
  }
  return [...merged].sort();
}
