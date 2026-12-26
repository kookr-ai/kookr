/**
 * Pure policy for playbook chains (RFC: docs/rfc/rfc-playbook-chains.md).
 *
 * The server's chain advancer calls these functions on the chain's newest task
 * (the "tip") each sweep. Nothing here does I/O: it validates a launch spec,
 * classifies how an iteration ended, decides what the chain does next, and
 * renders the short notice prepended to each iteration's prompt.
 *
 * Two steps, kept apart on purpose:
 *  1. {@link classifyIteration} turns the tip's task record into an outcome
 *     (still running / stopped by the operator / finished healthy / finished
 *     unhealthy). It only reads what the task lifecycle already recorded.
 *  2. {@link decideChainStep} applies the chain's own policy — bounds, stop
 *     requests, the runaway breaker — to that outcome.
 */

import type { AskResolution, AskState } from '../shared/contracts/asks.js';
import {
  CHAIN_MAX_DURATION_MINUTES,
  CHAIN_MAX_ITERATIONS_LIMIT,
  CHAIN_TIME_ONLY_SAFETY_CAP,
  type ChainEndReason,
  type ChainSpec,
  type TaskChainState,
} from '../shared/contracts/playbook-chain.js';
import type { TaskStatus } from './types.js';

/** Max characters kept for one question or answer field in the chain preamble. */
export const CHAIN_ASK_FIELD_MAX_CHARS = 200;
/** Max resolved (non-pending) prior asks listed in the chain preamble; all pending asks are always kept. */
export const CHAIN_ASK_MAX_RESOLVED = 10;

/** Compact view of an earlier iteration's operator ask, rendered into the next iteration's prompt. */
export interface ChainAskSummary {
  id: string;
  iteration: number;
  state: AskState;
  resolution?: AskResolution;
  question: string;
  answer?: string;
}

/** An iteration that finished faster than this counts as unhealthy. */
export const CHAIN_MIN_HEALTHY_ITERATION_MS = 2 * 60_000;
/** This many unhealthy iterations in a row end the chain with `runaway`. */
export const CHAIN_RUNAWAY_STREAK = 3;
/** This many consecutive failed successor launches end the chain with `launch_failed`. */
export const CHAIN_MAX_LAUNCH_FAILURES = 3;

export type ChainSpecValidation =
  | { ok: true; value: ChainSpec }
  | { ok: false; error: string };

/**
 * Validate a launcher-supplied chain spec. At least one bound is required;
 * both may be given, and the first one reached wins.
 */
export function validateChainSpec(raw: unknown): ChainSpecValidation {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'chain must be an object with maxIterations and/or durationMinutes' };
  }
  const { maxIterations, durationMinutes } = raw as Record<string, unknown>;
  const value: ChainSpec = {};
  if (maxIterations !== undefined && maxIterations !== null) {
    if (!Number.isInteger(maxIterations) || (maxIterations as number) < 1 || (maxIterations as number) > CHAIN_MAX_ITERATIONS_LIMIT) {
      return { ok: false, error: `chain.maxIterations must be an integer from 1 to ${CHAIN_MAX_ITERATIONS_LIMIT}` };
    }
    value.maxIterations = maxIterations as number;
  }
  if (durationMinutes !== undefined && durationMinutes !== null) {
    if (!Number.isInteger(durationMinutes) || (durationMinutes as number) < 1 || (durationMinutes as number) > CHAIN_MAX_DURATION_MINUTES) {
      return { ok: false, error: `chain.durationMinutes must be an integer from 1 to ${CHAIN_MAX_DURATION_MINUTES}` };
    }
    value.durationMinutes = durationMinutes as number;
  }
  if (value.maxIterations === undefined && value.durationMinutes === undefined) {
    return { ok: false, error: 'chain needs maxIterations, durationMinutes, or both' };
  }
  return { ok: true, value };
}

/**
 * Chain state for iteration 1. `chainId` is filled in by the caller once the
 * first task exists (it is that task's id); until then it is empty.
 */
export function initialChainState(spec: ChainSpec, now: Date): TaskChainState {
  return {
    chainId: '',
    iteration: 1,
    ...(spec.maxIterations !== undefined ? { maxIterations: spec.maxIterations } : {}),
    ...(spec.durationMinutes !== undefined
      ? { deadlineAt: new Date(now.getTime() + spec.durationMinutes * 60_000).toISOString() }
      : {}),
    startedAt: now.toISOString(),
    unhealthyStreak: 0,
  };
}

/** The fields of a task the chain policy reads. */
export interface ChainTipView {
  status: TaskStatus;
  chain: TaskChainState;
  createdAt: Date | string;
  finishedAt?: Date | string;
  /** Earliest session start, if a session ever started. */
  firstSessionAt?: Date | string;
  /** Number of agent sessions the task ever had; 0 for a task whose launch failed. */
  sessionCount: number;
  terminalReceipt?: { source?: string; reason?: string };
}

/** The fields of a task {@link chainTipView} reads. */
export interface ChainTipSource {
  status: TaskStatus;
  chain: TaskChainState;
  createdAt: Date | string;
  finishedAt?: Date | string;
  sessions: readonly { createdAt: Date | string }[];
  terminalReceipt?: { source?: string; reason?: string };
}

/**
 * Project a chain task onto the view the chain policy reads. Shared by the
 * chain service (which advances the chain) and worktree cleanup (which asks
 * whether the chain will run another iteration in a worktree), so both read
 * the same facts and reach the same decision.
 */
export function chainTipView(task: ChainTipSource): ChainTipView {
  const firstSessionAt = earliestSessionStart(task.sessions);
  return {
    status: task.status,
    chain: task.chain,
    createdAt: task.createdAt,
    finishedAt: task.finishedAt,
    ...(firstSessionAt ? { firstSessionAt } : {}),
    sessionCount: task.sessions.length,
    terminalReceipt: task.terminalReceipt,
  };
}

/** Earliest valid session start, or undefined when no session ever started. */
export function earliestSessionStart(sessions: readonly { createdAt: Date | string }[]): Date | undefined {
  let earliest: Date | undefined;
  for (const session of sessions) {
    const at = session.createdAt instanceof Date ? session.createdAt : new Date(session.createdAt);
    if (!Number.isFinite(at.getTime())) continue;
    if (!earliest || at < earliest) earliest = at;
  }
  return earliest;
}

export type IterationOutcome =
  /** Not terminal yet. */
  | { kind: 'running' }
  /** The operator cancelled or manually terminated it — the chain ends. */
  | { kind: 'operator_stopped' }
  /**
   * It finished; `healthy` is false for a failed, `delivered_sweep`-closed
   * (post-merge close before the agent signalled completion), short, or
   * early-stalled idle-closed run. `neverStarted` marks a task whose launch
   * failed before any agent session existed.
   */
  | { kind: 'finished'; healthy: boolean; why?: string; neverStarted?: true };

/**
 * How did the tip's iteration end? Reads only what the task lifecycle already
 * recorded: status and the terminal receipt (who drove the transition and
 * why). Startup recovery has already run by the time the advancer looks at a
 * tip (the advancer is started after it), so a `terminated` task here is one
 * recovery chose not to resume.
 */
export function classifyIteration(tip: ChainTipView): IterationOutcome {
  if (tip.status !== 'completed' && tip.status !== 'cancelled' && tip.status !== 'terminated') {
    return { kind: 'running' };
  }
  if (tip.status !== 'completed' && tip.terminalReceipt?.source === 'user') {
    return { kind: 'operator_stopped' };
  }
  if (tip.sessionCount === 0) {
    return { kind: 'finished', healthy: false, why: 'the iteration never started (launch failed)', neverStarted: true };
  }
  if (tip.status !== 'completed') {
    const reason = tip.terminalReceipt?.reason;
    return { kind: 'finished', healthy: false, why: `iteration ${tip.status}${reason ? ` (${reason})` : ''}` };
  }
  if (tip.terminalReceipt?.source === 'delivered_sweep') {
    return {
      kind: 'finished',
      healthy: false,
      why: 'Kookr closed the iteration after its merge before the agent signalled completion',
    };
  }
  if (tip.chain.idleClosedAfterActiveMs !== undefined) {
    return tip.chain.idleClosedAfterActiveMs < CHAIN_MIN_HEALTHY_ITERATION_MS
      ? { kind: 'finished', healthy: false, why: 'the agent stalled within 2 minutes and never closed its task' }
      : { kind: 'finished', healthy: true };
  }
  const startMs = toMs(tip.firstSessionAt) ?? toMs(tip.createdAt);
  const endMs = toMs(tip.finishedAt);
  if (startMs !== undefined && endMs !== undefined && endMs - startMs < CHAIN_MIN_HEALTHY_ITERATION_MS) {
    return { kind: 'finished', healthy: false, why: 'iteration finished in under 2 minutes' };
  }
  return { kind: 'finished', healthy: true };
}

export type ChainDecision =
  | { kind: 'wait' }
  | { kind: 'end'; reason: ChainEndReason; detail?: string }
  /** Launch the next iteration with this chain state. */
  | { kind: 'launch'; next: TaskChainState };

/**
 * What should the chain do now that its tip is in this state? Already-ended
 * chains always `wait` (nothing left to do). For a finished iteration the
 * first matching rule wins: stop request, iteration count, deadline, safety
 * cap, runaway breaker, otherwise launch the next iteration.
 */
export function decideChainStep(tip: ChainTipView, now: Date): ChainDecision {
  const chain = tip.chain;
  if (chain.ended) return { kind: 'wait' };
  const outcome = classifyIteration(tip);
  if (outcome.kind === 'running') return { kind: 'wait' };
  if (outcome.kind === 'operator_stopped') {
    return { kind: 'end', reason: 'iteration_cancelled', detail: `iteration ${chain.iteration} was ${tip.status} by the operator` };
  }

  if (chain.stopRequest) {
    return { kind: 'end', reason: 'stopped', ...(chain.stopRequest.reason ? { detail: chain.stopRequest.reason } : {}) };
  }
  if (chain.maxIterations !== undefined && chain.iteration >= chain.maxIterations) {
    return { kind: 'end', reason: 'iterations_reached', detail: `${chain.iteration} of ${chain.maxIterations} iterations ran` };
  }
  if (chain.deadlineAt !== undefined && Date.parse(chain.deadlineAt) <= now.getTime()) {
    return { kind: 'end', reason: 'deadline_reached', detail: `deadline ${chain.deadlineAt} passed after iteration ${chain.iteration}` };
  }
  if (chain.maxIterations === undefined && chain.iteration >= CHAIN_TIME_ONLY_SAFETY_CAP) {
    return { kind: 'end', reason: 'safety_cap', detail: `a time-bounded chain stops after ${CHAIN_TIME_ONLY_SAFETY_CAP} iterations` };
  }
  const unhealthyStreak = outcome.healthy ? 0 : chain.unhealthyStreak + 1;
  if (unhealthyStreak >= CHAIN_RUNAWAY_STREAK) {
    return {
      kind: 'end',
      reason: outcome.kind === 'finished' && outcome.neverStarted ? 'launch_failed' : 'runaway',
      detail: `${unhealthyStreak} unhealthy iterations in a row; last: ${outcome.why ?? 'unhealthy'}`,
    };
  }
  return { kind: 'launch', next: nextIterationState(chain, unhealthyStreak) };
}

/** Bounds copied forward, control fields reset, position advanced. */
function nextIterationState(chain: TaskChainState, unhealthyStreak: number): TaskChainState {
  return {
    chainId: chain.chainId,
    iteration: chain.iteration + 1,
    ...(chain.maxIterations !== undefined ? { maxIterations: chain.maxIterations } : {}),
    ...(chain.deadlineAt !== undefined ? { deadlineAt: chain.deadlineAt } : {}),
    startedAt: chain.startedAt,
    unhealthyStreak,
  };
}

/**
 * Short block prepended to every iteration's prompt. Informational: the chain
 * continues even if the agent ignores it. Its job is to stop an agent from
 * also spawning a successor out of habit, and to tell it how to end the chain
 * when there is no work left.
 *
 * When earlier runs of the same chain asked the operator questions (`priorAsks`),
 * a concise summary is appended so the new run sees prior answers and knows the
 * ids of any still-open questions it can withdraw.
 */
export function renderChainPreamble(chain: TaskChainState, priorAsks?: readonly ChainAskSummary[]): string {
  const bounds: string[] = [];
  if (chain.maxIterations !== undefined) bounds.push(`of ${chain.maxIterations}`);
  const until = chain.deadlineAt ? ` (runs until ${formatUtc(chain.deadlineAt)})` : '';
  const lines = [
    `## Kookr chain — iteration ${chain.iteration}${bounds.length > 0 ? ` ${bounds.join(' ')}` : ''}${until}`,
    '',
    'This task is one iteration of a Kookr playbook chain. Kookr launches the next',
    'iteration automatically after this task completes. Do NOT spawn a successor',
    'task for this chain yourself, even if the instructions below say to.',
    'Do one iteration of the playbook below, then finish the way you normally do.',
    'If there is no work left, or continuing would cause harm, end the chain with:',
    '  kookr chain stop --reason "<why>"',
  ];
  if (priorAsks && priorAsks.length > 0) {
    lines.push('', '### Earlier questions in this chain');
    const resolved = priorAsks.filter((a) => a.state !== 'pending');
    const omittedCount = Math.max(0, resolved.length - CHAIN_ASK_MAX_RESOLVED);
    const dropped = new Set(resolved.slice(0, omittedCount));
    if (omittedCount > 0) {
      lines.push(`(${omittedCount} earlier resolved ${omittedCount === 1 ? 'question' : 'questions'} omitted)`);
    }
    const kept = omittedCount > 0 ? priorAsks.filter((a) => !dropped.has(a)) : priorAsks;
    for (const ask of kept) {
      lines.push(formatChainAskLine(ask));
    }
  }
  return lines.join('\n');
}

function formatChainAskLine(ask: ChainAskSummary): string {
  const question = truncateAskField(ask.question);
  if (ask.state === 'answered') {
    const answer = truncateAskField(ask.answer ?? '');
    return `- [iter ${ask.iteration}] Q: ${question} -> A: ${answer}`;
  }
  if (ask.state === 'pending') {
    return `- [iter ${ask.iteration}] [open — withdraw with: kookr ask cancel ${ask.id}] Q: ${question}`;
  }
  if (ask.state === 'cancelled' && ask.resolution === 'dismissed') {
    return `- [iter ${ask.iteration}] [declined] Q: ${question}`;
  }
  return `- [iter ${ask.iteration}] [${ask.state}] Q: ${question}`;
}

function truncateAskField(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= CHAIN_ASK_FIELD_MAX_CHARS) return normalized;
  return `${normalized.slice(0, CHAIN_ASK_FIELD_MAX_CHARS - 1).trimEnd()}…`;
}

function toMs(value: Date | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function formatUtc(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}
