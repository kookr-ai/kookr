/**
 * Lucy writes a word when something happens to a task she did not launch.
 *
 * These events are worth one: a task failed, a task keeps hitting the same error
 * (`repeated_error`), a task hit a merge conflict (`merge_conflict`), a task's model API fails
 * (`api_error`), a task went quiet (`stale_agent`), Kookr lost contact with a task
 * (`hook_disconnected`), a task went over its spend warning (`budget_exceeded`), and a task says it
 * is finished and wants a review (`completion_ready`). Each becomes one line in her
 * thread on every open owner dashboard (`lucy_says`). Nothing is spoken.
 *
 * The rules that keep this from being a stream of noise, all decided here so every tab agrees:
 *
 * - "Finished, wants your review" is never written at once. Kookr closes almost every task that
 *   signals it is finished by itself, within minutes, so the line would be untrue almost every
 *   time. The event is held for {@link LUCY_SAYS_REVIEW_HOLD_MS} and enters the rules below only
 *   if the task is then still open and still carries the signal. The three other events enter at once.
 * - The first event is written at once, as one sentence naming the task ("Docs link audit
 *   failed."). It opens a window of {@link LUCY_SAYS_GROUP_WINDOW_MS}.
 * - Events that arrive while the window is open wait. When it closes they are written together in
 *   one line ("Two more tasks want your review: A and B."), and a new window opens. So at most one
 *   line every two minutes, however many tasks end at once. An event that is no longer true when
 *   the window closes (the task picked up again, the review was taken) is left out.
 * - The same task and the same kind of event are never written twice within
 *   {@link LUCY_SAYS_REPEAT_MS}. A finding that comes and goes keeps that clock running: each
 *   occurrence inside the ten minutes restarts it, so a flapping task is mentioned once, not every
 *   ten minutes.
 * - A task she launched herself is left out while the launch controller reports it, in the conversation
 *   that asked for it (it ended, needs the operator, went quiet, lost contact, or failed after saying it
 *   was done). One the controller no longer knows (it is kept across a restart, up to the last 200) is written about here,
 *   and so is every other kind of event about it (a conflict, repeated errors, API errors, budget).
 * - Going over budget is one line per task. The budget checker raises its finding at the project's
 *   warning threshold and again at twice it; the second, inside the ten minutes, is the same kind
 *   for the same task and adds nothing. The line says the two amounts the finding carries ("is at
 *   $51.25, over its $50.00 alert"), and drops them, keeping the name, when either is missing or
 *   not a positive number: it never writes $0 or NaN. A snoozed task's finding never reaches the attention queue, so it gets
 *   no line. The budget checker's memory, like this one, is lost on a server restart: a running task
 *   already over budget is reported once more on the first token scan after start (one line, or one
 *   grouped line for several), which is still true and is kept on purpose rather than hidden by a
 *   quiet period that would also hide a real first breach.
 * - A kind the operator muted ("Less like this", `lucySaysMutedKinds`) is never written, as a single
 *   line or inside a grouped one: it is dropped when noted, and again when its window closes or its
 *   review hold comes due, so a kind muted while an event waits is left out too. The briefing still
 *   covers it.
 * - Nothing is kept for later. A line is sent to the dashboards open at that moment; a dashboard
 *   that connects or reloads afterwards is sent nothing, and a line that reached nobody is dropped
 *   without opening a window (the briefing she writes when the panel opens covers that case).
 *   The one exception is the `offline` hand-off (issue #4393): when no dashboard is open, the line
 *   is offered to the operator's phone, which takes it or not by its own rules (the Telegram alert
 *   policy and a rate cap, in lucy-says-offline.ts). A line it takes counts as written.
 *
 * The sentences are fixed patterns. A task is named when its title may be said aloud (the rules of
 * the board's names), cut to its first words when it is only too long; a task whose title cannot be
 * said at all is named by its project and the first characters of its id, so no line names nothing.
 * State lives in process memory.
 */
import { randomUUID } from 'node:crypto';

import { boardText } from '../core/lucy-operator/board.js';
import { MAX_NAMED_TASKS, countWord, sayableTaskName } from '../core/lucy-operator/operator-briefing.js';
import {
  LUCY_SAYS_GROUP_WINDOW_MS,
  LUCY_SAYS_REPEAT_MS,
  LUCY_SAYS_REVIEW_HOLD_MS,
  type LucySaysKind,
  type LucySaysMessage,
  type LucySaysMutableKind,
} from '../shared/contracts/lucy-says.js';
import type { Actor } from './auth.js';

/** What the launch controller itself tells the conversation of a task Lucy launched; every other kind is still written here. */
export const LAUNCH_REPORTED_KINDS: ReadonlySet<LucyTaskEventKind> = new Set<LucyTaskEventKind>(['failed', 'stalled', 'lost_contact', 'wants_review']);

/** What happened to a task. */
export type LucyTaskEventKind =
  | 'failed'
  | 'repeated_error'
  | 'merge_conflict'
  | 'api_error'
  | 'lost_contact'
  | 'stalled'
  | 'over_budget'
  | 'wants_review';

/** What a budget finding says, as numbers: what the task had cost and the alert it passed. */
export interface LucyBudgetDetail {
  costUsd?: number;
  alertUsd?: number;
  /** The second firing, at twice the alert. */
  twice?: boolean;
}

export interface LucyTaskEvent {
  taskId: string;
  taskName?: string;
  /** The display name of the task's project, for a line about a task whose title cannot be said. */
  projectName?: string;
  kind: LucyTaskEventKind;
  /** Only for `over_budget`, from the finding. */
  budget?: LucyBudgetDetail;
  /** Only for `api_error`: the finding is critical (a billing or sign-in error), not a passing failure. */
  blocked?: boolean;
  /** Only for `wants_review`: the pull request the task opened, when one is known. Added when the line is written. */
  pullRequest?: LucyPullRequestFact;
  /** Only for `stalled`: what a quiet task is known to wait for, from structured state and never from its output. */
  waitingOn?: 'question';
}

/** What a "wants review" line says about the task's pull request. */
export interface LucyPullRequestFact {
  number: number;
  state: 'open' | 'draft' | 'merged' | 'closed';
  /** Only while open: how its checks stand. Absent when it has none. */
  checks?: 'passing' | 'failing' | 'running';
}

/**
 * The pull request a task opened, as the line about it states it: the newest of the given states that
 * `isOwn` accepts (the task's own `gh pr create`, not one it only read about). Undefined when none.
 */
export function pullRequestFact<T extends { ref: { owner: string; repo: string; number: number }; status: LucyPullRequestFact['state']; checks: ReadonlyArray<{ status: string; conclusion: string | null }> }>(
  states: ReadonlyArray<T>,
  isOwn: (pr: T) => boolean,
): LucyPullRequestFact | undefined {
  const own = states.filter((pr) => isOwn(pr));
  const pr = own.length === 0 ? undefined : own.reduce((best, next) => (next.ref.number > best.ref.number ? next : best));
  if (!pr) return undefined;
  const open = pr.status === 'open' || pr.status === 'draft';
  let checks: LucyPullRequestFact['checks'];
  if (open && pr.checks.length > 0) {
    if (pr.checks.some((c) => c.status !== 'completed')) checks = 'running';
    else if (pr.checks.some((c) => c.conclusion === 'failure' || c.conclusion === 'timed_out' || c.conclusion === 'cancelled')) checks = 'failing';
    else checks = 'passing';
  }
  return { number: pr.ref.number, state: pr.status, ...(checks ? { checks } : {}) };
}

function pullRequestClause(pr: LucyPullRequestFact): string {
  switch (pr.state) {
    case 'merged': return ` Its pull request #${pr.number} is already merged.`;
    case 'closed': return ` Its pull request #${pr.number} was closed without merging.`;
    case 'draft': return ` Its pull request #${pr.number} is still a draft.`;
    case 'open': return ` Its pull request #${pr.number} is open${pr.checks ? `, checks ${pr.checks}` : ''}.`;
  }
}

/** The budget figures of a finding, for the event about it; undefined for any other finding. */
export function budgetDetailOfFinding(anomaly: { type: string; severity?: string; costUsd?: number; alertUsd?: number }): LucyBudgetDetail | undefined {
  if (anomaly.type !== 'budget_exceeded') return undefined;
  return {
    ...(anomaly.costUsd !== undefined ? { costUsd: anomaly.costUsd } : {}),
    ...(anomaly.alertUsd !== undefined ? { alertUsd: anomaly.alertUsd } : {}),
    ...(anomaly.severity === 'critical' ? { twice: true } : {}),
  };
}

/** Whether an `api_error` finding is one that needs the operator (billing or sign-in); undefined for any other finding. */
export function blockedOfFinding(anomaly: { type: string; severity?: string }): true | undefined {
  return anomaly.type === 'api_error' && anomaly.severity === 'critical' ? true : undefined;
}

/**
 * The finding that makes a task "over budget", "gone quiet", "lost contact", "hitting the same
 * error", "in a merge conflict" or "getting API errors"; undefined for every other finding. Going over
 * budget, an error and a conflict count even for a task that has said it is finished: they are still
 * true of it. "Gone quiet" and "lost contact" do not count for such a task (`pendingSignalKind` is
 * `completion_ready`): it is quiet because it is waiting for its review, which she writes about.
 */
export function taskEventForFinding(anomalyType: string, pendingSignalKind?: string): LucyTaskEventKind | undefined {
  if (anomalyType === 'budget_exceeded') return 'over_budget';
  if (anomalyType === 'repeated_error') return 'repeated_error';
  if (anomalyType === 'merge_conflict') return 'merge_conflict';
  if (anomalyType === 'api_error') return 'api_error';
  if (pendingSignalKind === 'completion_ready') return undefined;
  if (anomalyType === 'stale_agent') return 'stalled';
  if (anomalyType === 'hook_disconnected') return 'lost_contact';
  return undefined;
}

/**
 * The event for a task outcome: it failed, or it says it is finished and wants a review. A task that
 * completed or was cancelled is not news here. Neither is a failure the operator caused (`manual`)
 * or one a server restart caused (`server-restart`: such a task is resumed, or was already known).
 */
export function taskEventForOutcome(outcomeKind: string, terminationReason?: string): LucyTaskEventKind | undefined {
  if (outcomeKind === 'completion_ready') return 'wants_review';
  if (outcomeKind === 'failed' && terminationReason !== 'manual' && terminationReason !== 'server-restart') return 'failed';
  return undefined;
}

/**
 * Whether the event is one the operator has to act on (a failure to retry or drop, a conflict to
 * settle, a review to take, a billing or sign-in error to fix), as opposed to news (gone quiet,
 * over budget, same error again). Only these go to the phone at Telegram's default alert level.
 */
export function eventNeedsOperator(event: Pick<LucyTaskEvent, 'kind' | 'blocked'>): boolean {
  return event.kind === 'failed' || event.kind === 'merge_conflict' || event.kind === 'wants_review' || (event.kind === 'api_error' && event.blocked === true);
}

/**
 * The event a finding on a task's session makes: the kind, the task and project it names, and the budget
 * figures or "needs the operator" flag the sentence is written from. Undefined when the finding is not news
 * here. This is what the server's finding observer hands the notifier, so a test can pin the call.
 */
export function eventOfFinding(
  anomaly: { type: string; severity?: string; costUsd?: number; alertUsd?: number },
  task: { id: string; name?: string; pendingSignal?: { kind: string } },
  projectName: string | undefined,
): LucyTaskEvent | undefined {
  const kind = taskEventForFinding(anomaly.type, task.pendingSignal?.kind);
  if (!kind) return undefined;
  const budget = budgetDetailOfFinding(anomaly);
  const blocked = blockedOfFinding(anomaly);
  return { taskId: task.id, taskName: task.name, projectName, kind, ...(budget ? { budget } : {}), ...(blocked ? { blocked } : {}) };
}

/** The event a task outcome makes, for the server's outcome hook; undefined when it is not news here. */
export function eventOfOutcome(
  outcomeKind: string,
  task: { id: string; name?: string; terminationReason?: string },
  projectName: string | undefined,
): LucyTaskEvent | undefined {
  const kind = taskEventForOutcome(outcomeKind, task.terminationReason);
  return kind ? { taskId: task.id, taskName: task.name, projectName, kind } : undefined;
}

/** The finding type that each finding-based event is about. */
const FINDING_OF_KIND: Partial<Record<LucyTaskEventKind, string>> = {
  stalled: 'stale_agent',
  lost_contact: 'hook_disconnected',
  repeated_error: 'repeated_error',
  merge_conflict: 'merge_conflict',
  api_error: 'api_error',
};

/** The task fields {@link taskEventStillTrue} reads; Kookr's task record satisfies it. */
export interface LucySaysTask {
  status: string;
  sessions: ReadonlyArray<{ tmuxSession: string }>;
  pendingSignal?: { kind: string };
}

/**
 * Whether an event that waited in a window is still true when the window closes: the task is still
 * failed (not resumed), still open after going over budget (the money stays spent; only a finished
 * task is no longer news), still waiting for its review, or still has the finding on one of its
 * sessions. `findingOf` gives the type of the finding raised on a session, if any.
 */
export function taskEventStillTrue(
  event: Pick<LucyTaskEvent, 'kind'>,
  task: LucySaysTask | undefined,
  findingOf: (sessionId: string) => string | undefined,
): boolean {
  if (!task) return false;
  if (event.kind === 'failed') return task.status === 'terminated';
  if (task.status === 'completed' || task.status === 'terminated' || task.status === 'cancelled') return false;
  if (event.kind === 'over_budget') return true;
  const wantsReview = task.pendingSignal?.kind === 'completion_ready';
  if (event.kind === 'wants_review') return wantsReview;
  // It said it is finished while the event waited: quiet is expected now.
  if ((event.kind === 'stalled' || event.kind === 'lost_contact') && wantsReview) return false;
  const wanted = FINDING_OF_KIND[event.kind];
  // The attention queue keeps one finding per session, so a later budget finding replaces this one without
  // saying the task recovered: it does not refute the event, which stays true until a finding of another kind
  // says otherwise. (The server's `findingOf` also falls back to the last removed finding, so a resolved
  // finding can still read as present; that gap is older than this rule.)
  return task.sessions.some((session) => {
    const found = findingOf(session.tmuxSession);
    return found === wanted || found === 'budget_exceeded';
  });
}

export interface LucySaysNotifierDeps {
  /** Send the line to the owner's open dashboards. Returns how many it reached. Must not throw. */
  push: (message: LucySaysMessage) => number;
  /**
   * Offered a line that no dashboard took (issue #4393), so it can go to the operator's phone.
   * `needsOperator` is true when something in the line is waiting on the operator (see
   * {@link eventNeedsOperator}). Returns true when the line was taken; then it counts as written.
   * Must not throw; a failure counts as not taken.
   */
  offline?: (line: { id: string; text: string; kind: LucySaysKind; taskIds: string[]; needsOperator: boolean }) => boolean;
  /**
   * True for a task Lucy launched herself that the launch controller reports, for an event of a kind the
   * controller reports ({@link LAUNCH_REPORTED_KINDS}); such an event is left to it.
   */
  isOwnLaunch?: (taskId: string, kind: LucyTaskEventKind) => boolean;
  /**
   * Asked when a line is about to be written: what is known of the task that the sentence can add (its
   * pull request, what a quiet task waits for). Absent or throwing means the plain sentence.
   */
  describe?: (event: LucyTaskEvent) => Pick<LucyTaskEvent, 'pullRequest' | 'waitingOn'> | undefined;
  /** Asked when a window closes, and when a held "wants review" comes due: is this still true of the task? Absent means yes. */
  stillTrue?: (event: LucyTaskEvent) => boolean;
  /**
   * True when the operator turned this kind off ("Less like this", issue #4183). Asked when an event
   * is noted, when a window closes and when a held "wants review" comes due, so a kind muted while an
   * event waits is still left out. Read live. Absent means nothing is muted.
   */
  isMuted?: (kind: LucySaysMutableKind) => boolean;
  /**
   * Called once for each line that reached a dashboard, with the tasks it is about, so her next turn
   * knows what she just wrote (issue #4143). Must not throw; a failure is ignored.
   */
  onWritten?: (written: { id: string; text: string; tasks: Array<{ id: string; name?: string }> }) => void;
  now?: () => number;
  newId?: () => string;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/** The order kinds are told in a grouped line: the worst news first. */
const KIND_ORDER: readonly LucyTaskEventKind[] = ['failed', 'merge_conflict', 'repeated_error', 'api_error', 'lost_contact', 'stalled', 'over_budget', 'wants_review'];
const WIRE_KIND: Record<LucyTaskEventKind, LucySaysMutableKind> = {
  failed: 'task_failed',
  repeated_error: 'task_repeated_error',
  merge_conflict: 'task_merge_conflict',
  api_error: 'task_api_error',
  lost_contact: 'task_lost_contact',
  stalled: 'task_stalled',
  over_budget: 'task_over_budget',
  wants_review: 'task_wants_review',
};
/** Remembered "said about this task" times; older ones are forgotten first. */
const MAX_REMEMBERED = 500;

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** US dollars as written in a sentence: "$51.25", "$1,234.50". */
function dollars(amount: number): string {
  return `$${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function isAmount(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && Number(value.toFixed(2)) > 0;
}

/**
 * Who the sentence is about: the task's title when it may be said, otherwise its project and the first
 * characters of its id, and only when the event carries neither, "a task".
 */
function subjectOf(event: Partial<Pick<LucyTaskEvent, 'taskName' | 'taskId' | 'projectName'>>): { text: string; title: boolean } {
  const name = sayableTaskName(event.taskName);
  if (name !== undefined) return { text: name, title: true };
  return { text: fallbackSubject(event), title: false };
}

function fallbackSubject(event: Partial<Pick<LucyTaskEvent, 'taskId' | 'projectName'>>): string {
  // A project name with markup characters is not used, like a title with them.
  const project = /[<>`]/.test(event.projectName ?? '') ? '' : boardText(event.projectName, 40);
  const shortId = (event.taskId ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 8);
  if (project && shortId) return `a task in ${project} (${shortId})`;
  if (project) return `a task in ${project}`;
  if (shortId) return `task ${shortId}`;
  return 'a task';
}

/** The sentence for one event. */
export function singleEventSentence(event: Pick<LucyTaskEvent, 'kind'> & Partial<Pick<LucyTaskEvent, 'taskName' | 'taskId' | 'projectName' | 'budget' | 'blocked' | 'pullRequest' | 'waitingOn'>>): string {
  const { text: subject, title } = subjectOf(event);
  // A real title is written as it is ("iOS build"); only the fallback phrase starts a sentence.
  const head = title ? subject : capital(subject);
  switch (event.kind) {
    case 'failed':
      return `${head} failed.`;
    case 'repeated_error':
      return `${head} keeps hitting the same error.`;
    case 'merge_conflict':
      return `${head} has hit a merge conflict.`;
    case 'api_error':
      return event.blocked ? `${head} is stopped by an API billing or sign-in error.` : `${head} is getting API errors.`;
    case 'stalled':
      if (event.waitingOn === 'question') return `${head} has gone quiet: it is waiting for an answer to its question.`;
      return `${head} has gone quiet.`;
    case 'lost_contact':
      return `Kookr lost contact with ${subject}.`;
    case 'over_budget': {
      const { costUsd, alertUsd, twice } = event.budget ?? {};
      if (!isAmount(costUsd) || !isAmount(alertUsd)) return `${head} has gone over its budget.`;
      return `${head} is at ${dollars(costUsd)}, ${twice ? 'at least twice' : 'over'} its ${dollars(alertUsd)} alert.`;
    }
    case 'wants_review':
      return `${head} says it is finished and wants your review.${event.pullRequest ? pullRequestClause(event.pullRequest) : ''}`;
  }
}

/**
 * The follow-up buttons under a line, for the first task it names: fixed requests that Lucy answers
 * from her own read tools. Only the task's sayable name goes into them, never anything from its
 * output, and only for the kinds where "what happened" is the natural next question. Empty otherwise.
 */
export function chipsForEvent(event: Pick<LucyTaskEvent, 'kind'> & Partial<Pick<LucyTaskEvent, 'taskName' | 'taskId' | 'projectName'>>): string[] {
  const { text: subject } = subjectOf(event);
  switch (event.kind) {
    case 'failed':
    case 'repeated_error':
    case 'merge_conflict':
    case 'api_error':
    case 'lost_contact':
      return [`What went wrong with ${subject}?`, `Read the terminal of ${subject}`];
    case 'stalled':
      return [`What is ${subject} doing?`, `Read the terminal of ${subject}`];
    case 'over_budget':
    case 'wants_review':
      return [];
  }
}

/** ": A, B and two others" for the tasks that can be named; empty when none can. */
function nameList(events: readonly LucyTaskEvent[]): string {
  const names = events.map((event) => sayableTaskName(event.taskName)).filter((name): name is string => name !== undefined);
  if (names.length === 0) return '';
  const shown = names.slice(0, MAX_NAMED_TASKS);
  const others = events.length - shown.length;
  const items = others > 0 ? [...shown, `${countWord(others)} ${others === 1 ? 'other' : 'others'}`] : shown;
  const listed = items.length === 1 ? items[0]! : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
  return `: ${listed}`;
}

/** The sentence for several events of one kind that followed an earlier line. */
export function groupedEventSentence(kind: LucyTaskEventKind, events: readonly LucyTaskEvent[]): string {
  const count = countWord(events.length);
  const names = nameList(events);
  switch (kind) {
    case 'failed':
      return `${capital(count)} more tasks failed${names}.`;
    case 'repeated_error':
      return `${capital(count)} more tasks keep hitting the same error${names}.`;
    case 'merge_conflict':
      return `${capital(count)} more tasks have hit a merge conflict${names}.`;
    case 'api_error':
      return `${capital(count)} more tasks are getting API errors${names}.`;
    case 'stalled':
      return `${capital(count)} more tasks have gone quiet${names}.`;
    case 'lost_contact':
      return `Kookr lost contact with ${count} more tasks${names}.`;
    case 'over_budget':
      return `${capital(count)} more tasks have gone over their budget${names}.`;
    case 'wants_review':
      return `${capital(count)} more tasks want your review${names}.`;
  }
}

/** The one line for everything that waited in a window: a sentence per kind, the worst news first. */
export function windowLine(events: readonly LucyTaskEvent[]): { text: string; kind: LucySaysKind; taskIds: string[]; kinds?: LucySaysMutableKind[] } {
  const sentences: string[] = [];
  const taskIds: string[] = [];
  const kinds: LucyTaskEventKind[] = [];
  for (const kind of KIND_ORDER) {
    const ofKind = events.filter((event) => event.kind === kind);
    if (ofKind.length === 0) continue;
    kinds.push(kind);
    sentences.push(ofKind.length === 1 ? singleEventSentence(ofKind[0]!) : groupedEventSentence(kind, ofKind));
    for (const event of ofKind) if (!taskIds.includes(event.taskId)) taskIds.push(event.taskId);
  }
  if (kinds.length === 1) return { text: sentences.join(' '), kind: WIRE_KIND[kinds[0]!], taskIds };
  return { text: sentences.join(' '), kind: 'several', taskIds, kinds: kinds.map((kind) => WIRE_KIND[kind]) };
}

export class LucySaysNotifier {
  private readonly deps: LucySaysNotifierDeps;
  /** `taskId:kind` -> when that was last written, or last seen again while still inside the repeat time. */
  private readonly lastSaid = new Map<string, number>();
  /** Events waiting for the open window to close, in arrival order. */
  private waiting: LucyTaskEvent[] = [];
  /** The timer of the open window; undefined when no window is open. */
  private windowTimer: unknown;
  private windowOpen = false;
  /** `taskId:kind` -> a "wants review" event waiting out {@link LUCY_SAYS_REVIEW_HOLD_MS}, with its timer. */
  private readonly heldReviews = new Map<string, { event: LucyTaskEvent; timer: unknown }>();

  constructor(deps: LucySaysNotifierDeps) {
    this.deps = deps;
  }

  /** Something happened to a task. Safe to call for every event: the rules in the file header decide. */
  note(event: LucyTaskEvent): void {
    if (this.isOwnLaunch(event) || this.muted(event)) return;
    const key = keyOf(event);
    const nowMs = this.now();
    const last = this.lastSaid.get(key);
    if (last !== undefined && nowMs - last < LUCY_SAYS_REPEAT_MS) {
      // Still the same trouble coming and going: the ten minutes start again.
      this.remember(key, nowMs);
      return;
    }
    if (event.kind === 'wants_review') this.holdReview(key, event);
    else this.admit(key, event);
  }

  /** Stop every timer (shutdown, tests). Events still waiting or held are dropped. */
  dispose(): void {
    if (this.windowTimer !== undefined) this.clearTimer(this.windowTimer);
    this.windowTimer = undefined;
    this.windowOpen = false;
    this.waiting = [];
    for (const held of this.heldReviews.values()) this.clearTimer(held.timer);
    this.heldReviews.clear();
  }

  /**
   * Keep a "wants review" event back for {@link LUCY_SAYS_REVIEW_HOLD_MS}. When the time is up it is
   * written like any other event, but only if it is still true: most tasks have been closed by then.
   * The same signal arriving again while it is held changes nothing; the wait runs from the first.
   */
  private holdReview(key: string, event: LucyTaskEvent): void {
    if (this.heldReviews.has(key)) return;
    const held: { event: LucyTaskEvent; timer: unknown } = { event, timer: undefined };
    held.timer = this.setTimer(() => {
      if (this.heldReviews.get(key) !== held) return;
      this.heldReviews.delete(key);
      if (!this.muted(event) && this.stillTrue(event)) this.admit(key, event);
    }, LUCY_SAYS_REVIEW_HOLD_MS);
    this.heldReviews.set(key, held);
  }

  /** Write the event at once, or let it wait for the open window to close. */
  private admit(key: string, event: LucyTaskEvent): void {
    if (this.windowOpen) {
      if (!this.waiting.some((other) => keyOf(other) === key)) this.waiting.push(event);
      return;
    }
    const described = this.described(event);
    this.write([described], { text: singleEventSentence(described), kind: WIRE_KIND[event.kind], taskIds: [event.taskId] });
  }

  private closeWindow(): void {
    this.windowTimer = undefined;
    this.windowOpen = false;
    const events = this.waiting.filter((event) => !this.muted(event) && this.stillTrue(event)).map((event) => this.described(event));
    this.waiting = [];
    if (events.length > 0) this.write(events, windowLine(events));
  }

  /** Send one line. Only a line that reached a dashboard (or the phone) counts as written and opens the next window. */
  private write(events: readonly LucyTaskEvent[], line: { text: string; kind: LucySaysKind; taskIds: string[]; kinds?: LucySaysMutableKind[] }): void {
    const nowMs = this.now();
    // The line tells its worst news first; the buttons follow that kind for the first task it names.
    const first = events.filter((event) => event.taskId === line.taskIds[0]).sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind))[0];
    const chips = first ? chipsForEvent(first) : [];
    const message: LucySaysMessage = { type: 'lucy_says', id: (this.deps.newId ?? randomUUID)(), kind: line.kind, ...(line.kinds ? { kinds: line.kinds } : {}), ...(chips.length > 0 ? { chips } : {}), text: line.text, taskIds: line.taskIds, at: nowMs };
    let reached = 0;
    try {
      reached = this.deps.push(message);
    } catch (err) {
      console.warn('[lucy-says] push threw (ignored):', err instanceof Error ? err.message : String(err));
    }
    if (reached === 0 && this.deps.offline) {
      try {
        const needsOperator = events.some(eventNeedsOperator);
        if (this.deps.offline({ id: message.id, text: line.text, kind: line.kind, taskIds: line.taskIds, needsOperator })) reached = 1;
      } catch (err) {
        console.warn('[lucy-says] offline hand-off threw (ignored):', err instanceof Error ? err.message : String(err));
      }
    }
    if (reached === 0) return;
    try {
      const tasks = line.taskIds.map((id) => {
        const name = events.find((event) => event.taskId === id)?.taskName;
        return { id, ...(name ? { name } : {}) };
      });
      this.deps.onWritten?.({ id: message.id, text: line.text, tasks });
    } catch (err) {
      console.warn('[lucy-says] onWritten threw (ignored):', err instanceof Error ? err.message : String(err));
    }
    for (const event of events) this.remember(keyOf(event), nowMs);
    this.windowOpen = true;
    this.windowTimer = this.setTimer(() => this.closeWindow(), LUCY_SAYS_GROUP_WINDOW_MS);
  }

  private remember(key: string, at: number): void {
    // Re-inserted so the map stays ordered by last use, and the oldest entry is the first to go.
    this.lastSaid.delete(key);
    this.lastSaid.set(key, at);
    while (this.lastSaid.size > MAX_REMEMBERED) {
      const oldest = this.lastSaid.keys().next().value;
      if (oldest === undefined) break;
      this.lastSaid.delete(oldest);
    }
  }

  private isOwnLaunch(event: LucyTaskEvent): boolean {
    try {
      return this.deps.isOwnLaunch?.(event.taskId, event.kind) === true;
    } catch {
      return false;
    }
  }

  /** Whether the operator muted this kind. A failing check never hides a line. */
  private muted(event: Pick<LucyTaskEvent, 'kind'>): boolean {
    try {
      return this.deps.isMuted?.(WIRE_KIND[event.kind]) === true;
    } catch {
      return false;
    }
  }

  private described(event: LucyTaskEvent): LucyTaskEvent {
    try {
      return { ...event, ...this.deps.describe?.(event) };
    } catch (err) {
      console.warn('[lucy-says] describe threw (ignored):', err instanceof Error ? err.message : String(err));
      return event;
    }
  }

  private stillTrue(event: LucyTaskEvent): boolean {
    try {
      return this.deps.stillTrue?.(event) !== false;
    } catch {
      return true;
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private setTimer(fn: () => void, ms: number): unknown {
    if (this.deps.setTimer) return this.deps.setTimer(fn, ms);
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  }

  private clearTimer(handle: unknown): void {
    if (this.deps.clearTimer) this.deps.clearTimer(handle);
    else clearTimeout(handle as NodeJS.Timeout);
  }
}

function keyOf(event: Pick<LucyTaskEvent, 'taskId' | 'kind'>): string {
  return `${event.taskId}:${event.kind}`;
}

const WS_OPEN = 1;

/** One dashboard socket and who holds it. */
export interface LucySaysConnection {
  ws: { readyState: number; send(data: string): void };
  actor: Actor;
}

/**
 * Send a line to every open owner connection, and to no viewer: it names tasks. Returns how many
 * connections were sent to.
 */
export function pushLucySays(connections: Iterable<LucySaysConnection>, message: LucySaysMessage): number {
  const data = JSON.stringify(message);
  let sent = 0;
  for (const { ws, actor } of connections) {
    if (actor.kind !== 'owner' || ws.readyState !== WS_OPEN) continue;
    try {
      ws.send(data);
      sent += 1;
    } catch (err) {
      console.warn('[lucy-says] could not push to a dashboard connection:', err);
    }
  }
  return sent;
}
