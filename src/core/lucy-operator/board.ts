/**
 * The board: the compact picture of the operator's work that Lucy reads before she
 * answers, and the way she points at one task when she looks something up.
 *
 * Two rules shape it:
 *
 * 1. She must be able to name a task aloud. Each task gets the short name that the
 *    spoken summaries already use; a long, cut-off or unpronounceable title becomes a
 *    description ("an unnamed task in kookr") instead.
 * 2. She must be able to point at a task without saying an id. Each task also gets a
 *    short code in square brackets, derived from its id, that only her tools read.
 *    The prompt tells her never to say it.
 *
 * Every string that came from a task goes through the same secret redaction as the
 * spoken summaries, because this text is sent to a model provider outside the machine.
 */

import type { OperatorAskView } from '../../shared/contracts/asks.js';
import type { TaskStatus } from '../../shared/contracts/task-status.js';
import { isTerminalStatus } from '../../shared/contracts/task-status.js';
import { isGenericTaskName, spokenTaskName } from '../spoken-task-name.js';
import { redactedTaskName, redactSpeechSecrets } from '../task-speech-summary.js';
import { cleanTaskText } from './task-text.js';
import { spendWords, type LucySpendReport } from './spend.js';

type TimeValue = Date | string | number;

/** The task fields the board reads. The server maps its full task record onto this. */
export interface LucyBoardTask {
  id: string;
  name?: string;
  status: TaskStatus;
  updatedAt: TimeValue;
  finishedAt?: TimeValue;
  terminatedAt?: TimeValue;
  terminationReason?: string;
  /** Display name of the project the task works in. */
  project?: string;
  /** What the task has cost so far, in US dollars. */
  costUsd?: number;
  /** Why the task is waiting on the operator, as a short phrase Kookr produced; absent when it is not. */
  attention?: string;
  /** Set for a task blocked on a permission prompt: what the prompt asks for, and its card on her panel. */
  permission?: LucyBoardPermission;
}

/**
 * A permission prompt as she is told about it. The tool name and the command come from the agent's
 * own request, so they are cleaned and cut like every other task text before they reach the board.
 */
export interface LucyBoardPermission {
  /** The tool the prompt asks to use (`Bash`), when Kookr knows a clean name for it. */
  tool?: string;
  /** The command, file path or URL the prompt shows, secrets already hidden by the server. */
  command?: string;
  /** The card for this prompt on her panel (issue #3932); absent when there is none. */
  card?: {
    /** The card can show "Approve once" (the menu key was read from the task's terminal). */
    approve: boolean;
    /** The card can show "Deny". */
    deny: boolean;
    /**
     * Until when the card's buttons answer the prompt, in epoch milliseconds: the same limit the
     * server applies to a press. Absent when no button could be bound to this prompt.
     */
    buttonsUntil?: number;
  };
}

/**
 * A pull request seen in a task's own work (never one merely cited in its request), with its state on GitHub.
 * Only compact enums and counts belong here — never PR titles, check names, or comment bodies (issue #4367).
 */
export interface LucyTaskPullRequest {
  number: number;
  status: 'open' | 'closed' | 'merged' | 'draft';
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  reviewDecision?: 'approved' | 'changes_requested' | 'review_required' | null;
  failingCheckCount?: number;
  pendingCheckCount?: number;
  unresolvedThreadCount?: number;
  deliveryStage?: 'pr-open' | 'in-staging' | 'on-main' | 'reverted';
}

export interface LucyQuotaWindow {
  /** Share of the quota used, 0 to 100. */
  utilization: number;
  resetsAt: string;
}

export interface LucyBoardInput {
  tasks: readonly LucyBoardTask[];
  /** All-time agent spend recorded by this Kookr server, in US dollars; null when unknown. */
  lifetimeSpendUsd: number | null;
  /** Spend of the last 24 hours (see `summarizeLucySpend`). Absent when the server cannot tell; the board then says so. */
  spend24h?: LucySpendReport | null;
  quota: { fiveHour: LucyQuotaWindow | null; sevenDay: LucyQuotaWindow | null } | null;
  /** Questions tasks asked the operator with `kookr ask`: all pending ones and the recently closed ones. Absent when there are none to show. */
  asks?: readonly OperatorAskView[];
  /**
   * The pull requests of a task's own work, read only for the task lines the board actually shows
   * (a look-up per listed task, not per task Kookr knows). Absent when the server has no GitHub state.
   */
  pullRequestsOf?: (taskId: string) => readonly LucyTaskPullRequest[];
}

/** How the board and the look-ups word things that depend on what she may do. */
export interface LucyBoardOptions {
  /** She can propose answering a question (`propose_answer`): questions then carry a code and numbered choices. */
  canAct?: boolean;
}

/** Longest board, in characters. The task lists are cut to fit; the totals, spend and quota never are. */
export const MAX_BOARD_CHARS = 10_000;
export const MAX_BOARD_NEEDS_YOU = 12;
export const MAX_BOARD_WORKING = 15;
export const MAX_BOARD_FINISHED = 6;
export const MAX_BOARD_ASKS_PENDING = 4;
export const MAX_BOARD_ASKS_CLOSED = 3;
/** Pull requests named on one task line. */
export const MAX_LISTED_PULL_REQUESTS = 6;
const MAX_BOARD_LINE_PULL_REQUESTS = 3;
const MAX_ASK_QUESTION_CHARS = 140;
const MAX_ASK_OPTION_CHARS = 30;
const MAX_ASK_ANSWER_CHARS = 60;
/** Longest command of a permission prompt quoted on the board, in characters. The card shows all of it. */
export const MAX_PERMISSION_COMMAND_CHARS = 160;
const MIN_HANDLE_CHARS = 4;

const STATUS_WORDS: Record<TaskStatus, string> = {
  open: 'open',
  pending: 'pending',
  inProgress: 'working',
  completed: 'completed',
  terminated: 'stopped',
  cancelled: 'cancelled',
};

function toMs(value: TimeValue | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : undefined;
}

export function agoWords(thenMs: number | undefined, nowMs: number): string {
  if (thenMs === undefined) return 'at an unknown time';
  const minutes = Math.max(0, Math.round((nowMs - thenMs) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes === 1) return '1 minute ago';
  if (minutes < 120) return `${minutes} minutes ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
}

function dollars(value: number): string {
  return `$${value.toFixed(2)}`;
}

/**
 * One line of text with terminal codes removed and secrets hidden, safe to place in a
 * prompt. The cleaning is the same as for a task's request (`cleanTaskText`), so a token
 * that a colour code stands next to in a task name is hidden here too.
 */
export function boardText(value: string | undefined, max = 80): string {
  const flat = cleanTaskText(value ?? '').replace(/\s+/g, ' ').trim();
  // A cut can put a word boundary right after a long run that had none (`…run_` becomes `…run…`),
  // so the ordinary redaction runs again on what is actually sent.
  return flat.length > max ? redactSpeechSecrets(`${flat.slice(0, max - 1).trimEnd()}…`) : flat;
}

/**
 * The short code that stands for each task in tool calls: the first few letters and
 * digits of its id, made longer only where two tasks would otherwise share one. It
 * depends on the id alone (plus collisions), so a task keeps its code from one turn to
 * the next.
 */
export function taskHandles(tasks: readonly { id: string }[]): Map<string, string> {
  const ids = [...new Set(tasks.map((task) => task.id))];
  const keys = ids.map((id) => id.toLowerCase().replace(/[^a-z0-9]/g, '') || 'task');
  const lengths = ids.map(() => MIN_HANDLE_CHARS);
  const current = (): string[] => keys.map((key, index) => key.slice(0, lengths[index]));
  const countOf = (handles: readonly string[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const handle of handles) counts.set(handle, (counts.get(handle) ?? 0) + 1);
    return counts;
  };
  // Lengthen only the codes that clash, one character at a time, until none clash or none can grow.
  for (;;) {
    const handles = current();
    const counts = countOf(handles);
    let grew = false;
    handles.forEach((handle, index) => {
      if ((counts.get(handle) ?? 0) > 1 && lengths[index]! < keys[index]!.length) {
        lengths[index]! += 1;
        grew = true;
      }
    });
    if (!grew) break;
  }
  // Ids that differ only in punctuation still clash at full length: number them.
  const handles = current();
  const counts = countOf(handles);
  const seen = new Map<string, number>();
  const result = new Map<string, string>();
  ids.forEach((id, index) => {
    const handle = handles[index]!;
    if ((counts.get(handle) ?? 0) > 1) {
      const n = (seen.get(handle) ?? 0) + 1;
      seen.set(handle, n);
      result.set(id, `${handle}x${n}`);
    } else {
      result.set(id, handle);
    }
  });
  return result;
}

/**
 * The code that stands for each waiting question in `propose_answer`: "q" and the first few
 * characters of the question's id, made longer only where two would clash. Like a task's code it
 * depends on the id alone, so a question keeps its code from one turn to the next.
 */
export function askCodes(asks: readonly { id: string }[]): Map<string, string> {
  const codes = new Map<string, string>();
  for (const [id, handle] of taskHandles(asks)) codes.set(id, `q${handle}`);
  return codes;
}

function positiveInt(value: number | undefined): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 0;
}

function pullRequestTags(pr: LucyTaskPullRequest): string[] {
  const tags: string[] = [];
  if (pr.status === 'open' || pr.status === 'draft') {
    const failing = positiveInt(pr.failingCheckCount);
    const pending = positiveInt(pr.pendingCheckCount);
    const threads = positiveInt(pr.unresolvedThreadCount);
    if (failing > 0) tags.push(`${failing} ${failing === 1 ? 'check' : 'checks'} failing`);
    if (pending > 0) tags.push(`${pending} ${pending === 1 ? 'check' : 'checks'} pending`);
    if (pr.mergeable === 'CONFLICTING') tags.push('conflicting');
    if (pr.reviewDecision === 'changes_requested') tags.push('changes requested');
    else if (pr.reviewDecision === 'review_required') tags.push('review required');
    else if (pr.reviewDecision === 'approved') tags.push('approved');
    if (threads > 0) tags.push(`${threads} ${threads === 1 ? 'thread' : 'threads'}`);
  }
  if (pr.deliveryStage === 'reverted') tags.push('reverted on train');
  else if (pr.deliveryStage === 'in-staging') tags.push('in staging');
  else if (pr.deliveryStage === 'on-main' && pr.status === 'merged') tags.push('on main');
  return tags;
}

/** "PR #12 open (2 checks failing, conflicting, 3 threads)": Kookr's own enum/count facts, never text a task wrote. */
export function pullRequestWords(pullRequests: readonly LucyTaskPullRequest[] | undefined, max = MAX_LISTED_PULL_REQUESTS): string {
  const valid = (pullRequests ?? []).filter((pr) => Number.isInteger(pr.number) && pr.number > 0 && ['open', 'closed', 'merged', 'draft'].includes(pr.status));
  const listed = valid.slice(0, max).map((pr) => {
    const tags = pullRequestTags(pr);
    return tags.length > 0 ? `PR #${pr.number} ${pr.status} (${tags.join(', ')})` : `PR #${pr.number} ${pr.status}`;
  });
  if (valid.length > max) listed.push(`and ${valid.length - max} more`);
  return listed.join(', ');
}

/** The choices of a question as she reads them: numbered when she can pass the number to `propose_answer`. */
export function askChoiceWords(options: readonly string[], maxChars: number, numbered: boolean): string {
  return options.map((o, index) => `${numbered ? `${index + 1}) ` : ''}${boardText(o, maxChars)}`).join('; ');
}

/** The task's title as it may be said aloud, or the generic name when it may not. Cleaned like everything else on the board. */
function spokenNameOf(name: string | undefined): string {
  return spokenTaskName(redactedTaskName(name === undefined ? undefined : cleanTaskText(name)));
}

/** How she may call the task aloud: its short name in quotes, or a description when it has none. */
export function spokenLabel(task: Pick<LucyBoardTask, 'name' | 'project'>): string {
  const spoken = spokenNameOf(task.name);
  if (!isGenericTaskName(spoken)) return `"${spoken}"`;
  const project = boardText(task.project, 40);
  return project ? `an unnamed task in ${project}` : 'an unnamed task';
}

/** The command of a permission prompt as a phrase: an agent's text, cleaned, secrets hidden and cut. */
export function permissionCommandWords(permission: LucyBoardPermission | undefined): string | undefined {
  const command = boardText(permission?.command, MAX_PERMISSION_COMMAND_CHARS);
  return command ? `it wants to run: ${command}` : undefined;
}

/**
 * What she is told about a permission prompt, as short phrases, without the command: the tool, and
 * whether its card is on her panel with buttons that still answer it. The buttons count as working
 * only while the server would still accept a press, so she never points the operator at a button that
 * is not there or no longer does anything.
 */
export function permissionStateWords(permission: LucyBoardPermission | undefined, nowMs: number): string[] {
  if (!permission) return [];
  const words: string[] = [];
  const tool = boardText(permission.tool, 40);
  if (tool) words.push(`the prompt asks to use ${tool}`);
  const card = permission.card;
  if (!card) {
    words.push('no card for it on your panel');
    return words;
  }
  const buttons = [...(card.approve ? ['Approve once'] : []), ...(card.deny ? ['Deny'] : [])];
  if (buttons.length === 0 || card.buttonsUntil === undefined) {
    words.push('its card is on your panel without answer buttons: it is answered in the task\'s terminal');
  } else if (nowMs > card.buttonsUntil) {
    words.push('its card is on your panel but the buttons have timed out: it is answered in the task\'s terminal');
  } else {
    const minutes = Math.floor((card.buttonsUntil - nowMs) / 60_000);
    const left = minutes >= 1 ? `about ${minutes} more ${minutes === 1 ? 'minute' : 'minutes'}` : 'less than a minute more';
    words.push(`its card is on your panel and ${buttons.join(' and ')} ${buttons.length === 1 ? 'works' : 'work'} for ${left}`);
  }
  return words;
}

/**
 * The state phrases and then the command, for a place where they are the last thing said (`read_task`
 * puts them on a line of their own). The board line puts the command after everything else instead.
 */
export function permissionWords(permission: LucyBoardPermission | undefined, nowMs: number): string[] {
  const command = permissionCommandWords(permission);
  return [...permissionStateWords(permission, nowMs), ...(command ? [command] : [])];
}

function taskLine(task: LucyBoardTask, handle: string, nowMs: number, when: 'updated' | 'ended', pullRequests?: readonly LucyTaskPullRequest[]): string {
  const parts: string[] = [`[${handle}] ${spokenLabel(task)}`];
  const project = boardText(task.project, 40);
  if (project) parts.push(`project ${project}`);
  if (when === 'ended') {
    const reason = task.status === 'terminated' && task.terminationReason ? ` (${boardText(task.terminationReason, 60)})` : '';
    const at = toMs(task.finishedAt) ?? toMs(task.terminatedAt) ?? toMs(task.updatedAt);
    parts.push(`${STATUS_WORDS[task.status]}${reason} ${agoWords(at, nowMs)}`);
  } else {
    parts.push(STATUS_WORDS[task.status], `last change ${agoWords(toMs(task.updatedAt), nowMs)}`);
  }
  if (task.attention) parts.push(`waiting on the operator: ${boardText(task.attention, 60)}`, ...permissionStateWords(task.permission, nowMs));
  if (typeof task.costUsd === 'number' && task.costUsd > 0) parts.push(`spent ${dollars(task.costUsd)}`);
  const delivery = pullRequestWords(pullRequests, MAX_BOARD_LINE_PULL_REQUESTS);
  if (delivery) parts.push(delivery);
  // Last on the line: the command is an agent's text, so nothing after it can be taken for Kookr's own words.
  const command = task.attention ? permissionCommandWords(task.permission) : undefined;
  if (command) parts.push(command);
  return `- ${parts.join(' · ')}`;
}

/**
 * Pending questions in the order she should weigh them: those whose task is still waiting come first
 * (a task that has ended, or is gone, makes its question only a request for the operator's opinion),
 * then the one that closes soonest. The sort is stable, so equal questions keep the order they came in.
 */
export function orderPendingAsks(asks: readonly OperatorAskView[]): OperatorAskView[] {
  return asks
    .filter((a) => a.state === 'pending')
    .sort((a, b) => Number(a.taskEnded === true) - Number(b.taskEnded === true) || a.expiresAt - b.expiresAt);
}

/** The task that asked, as she may name it aloud: its short name, or "a task" when it has none. The code lets her tools find it. */
export function askWho(ask: OperatorAskView, handles: ReadonlyMap<string, string>): string {
  const handle = handles.get(ask.taskId);
  if (ask.system !== undefined) return handle ? `[${handle}] Kookr` : 'Kookr';
  const name = ask.taskName ? `"${boardText(ask.taskName, 40)}"` : 'a task';
  return handle ? `[${handle}] ${name}` : name;
}

function askOutcome(ask: OperatorAskView, nowMs: number): string {
  const at = agoWords(toMs(ask.resolvedAt ?? ask.expiresAt), nowMs);
  if (ask.state === 'answered' && ask.answer) {
    const chosen = ask.answer.kind === 'option' ? ask.answer.label : ask.answer.text;
    const where = ask.answeredVia === 'dashboard' ? 'in Kookr' : 'on Telegram';
    return `the operator answered "${boardText(chosen, MAX_ASK_ANSWER_CHARS)}" ${where} ${at}`;
  }
  if (ask.state === 'expired') return `it expired with no answer ${at}${ask.expiryOutcome ? `; ${boardText(ask.expiryOutcome, 200)}` : ''}`;
  if (ask.resolution === 'task_gone') return `the session that asked ended before an answer was given ${at}`;
  if (ask.resolution === 'dismissed') return `the operator chose not to answer it ${at}`;
  return `the task withdrew it ${at}`;
}

/**
 * The questions tasks asked the operator. The text is written by a task, so it is cleaned
 * and cut like the rest of the board; she reads it as information. Without `canAct` the answer
 * is always given with the buttons on the card or on Telegram. With it, each question carries its
 * code and numbered choices, so she can propose the operator's answer (`propose_answer`).
 */
function askLines(asks: readonly OperatorAskView[], handles: ReadonlyMap<string, string>, nowMs: number, canAct: boolean): string[] {
  const pending = orderPendingAsks(asks);
  const closed = asks
    .filter((a) => a.state !== 'pending')
    .sort((a, b) => (b.resolvedAt ?? b.expiresAt) - (a.resolvedAt ?? a.expiresAt));
  if (pending.length === 0 && closed.length === 0) return [];
  const lines: string[] = [''];
  if (pending.length === 0) {
    lines.push('Questions from tasks waiting for the operator: none.');
  } else {
    const codes = askCodes(pending);
    lines.push(canAct
      ? `Questions from tasks waiting for the operator (${pending.length}; the operator answers with the buttons on the card in the panel or on Telegram, or tells you the answer and you call propose_answer with the question's code):`
      : `Questions from tasks waiting for the operator (${pending.length}; they are answered with the buttons on the card in the panel or on Telegram, never by voice, and you cannot answer them):`);
    for (const ask of pending.slice(0, MAX_BOARD_ASKS_PENDING)) {
      const choices = askChoiceWords(ask.options, MAX_ASK_OPTION_CHARS, canAct);
      const code = canAct ? `question ${codes.get(ask.id)} from ` : '';
      const freeText = canAct && ask.allowText ? ' It also takes an answer in the operator\'s own words.' : '';
      lines.push(`- ${code}${askWho(ask, handles)} asked ${agoWords(toMs(ask.createdAt), nowMs)}: ${boardText(ask.question, MAX_ASK_QUESTION_CHARS)} Choices: ${choices}.${freeText}${ask.taskEnded === true ? ' Its task has finished, so nothing is waiting on it.' : ''}`);
    }
    if (pending.length > MAX_BOARD_ASKS_PENDING) lines.push(`- and ${pending.length - MAX_BOARD_ASKS_PENDING} more questions not listed here; read_questions lists them all`);
  }
  if (closed.length > 0) {
    lines.push(`Questions closed recently (${closed.length}):`);
    for (const ask of closed.slice(0, MAX_BOARD_ASKS_CLOSED)) {
      lines.push(`- ${askWho(ask, handles)} asked: ${boardText(ask.question, MAX_ASK_QUESTION_CHARS)} Outcome: ${askOutcome(ask, nowMs)}.`);
    }
    if (closed.length > MAX_BOARD_ASKS_CLOSED) lines.push(`- and ${closed.length - MAX_BOARD_ASKS_CLOSED} more closed questions not listed`);
  }
  return lines;
}

function quotaLine(label: string, window: LucyQuotaWindow | null): string | null {
  if (!window || !Number.isFinite(window.utilization)) return null;
  return `${label} quota: ${Math.round(window.utilization)} percent used`;
}

/**
 * The board as plain text: the totals, spend and quota, then what needs the operator,
 * what is working and what just finished. Lists are capped; a cap is always stated, so
 * she never takes a cut list for the whole picture.
 *
 * Spend and quota come first and are never cut: when the board is too long it is the
 * task lists, from the end, that give way.
 */
export function buildLucyBoard(input: LucyBoardInput, nowMs: number, maxChars: number = MAX_BOARD_CHARS, options: LucyBoardOptions = {}): string {
  const handles = taskHandles(input.tasks);
  const handleOf = (task: LucyBoardTask): string => handles.get(task.id) ?? task.id;
  const byRecency = (a: LucyBoardTask, b: LucyBoardTask): number => (toMs(b.updatedAt) ?? 0) - (toMs(a.updatedAt) ?? 0);

  const needsYou = input.tasks.filter((t) => t.attention && !isTerminalStatus(t.status)).sort(byRecency);
  const working = input.tasks.filter((t) => !t.attention && !isTerminalStatus(t.status)).sort(byRecency);
  const finished = input.tasks
    .filter((t) => isTerminalStatus(t.status))
    .sort((a, b) => (toMs(b.finishedAt) ?? toMs(b.terminatedAt) ?? toMs(b.updatedAt) ?? 0) - (toMs(a.finishedAt) ?? toMs(a.terminatedAt) ?? toMs(a.updatedAt) ?? 0));

  const head: string[] = [input.tasks.length === 0 ? 'There are no tasks at all.' : `Tasks in total: ${input.tasks.length}.`];
  head.push('', 'Spend and quota:');
  head.push(
    input.lifetimeSpendUsd !== null && Number.isFinite(input.lifetimeSpendUsd)
      ? `- All-time agent spend recorded by Kookr: ${dollars(input.lifetimeSpendUsd)}`
      : '- All-time agent spend: not available',
  );
  const rolling = spendWords(input.spend24h, '24 hours');
  head.push(rolling ? `- Spend over the last 24 hours: ${rolling}` : '- Spend over the last 24 hours: not available here');
  const quotaLines = [quotaLine('5-hour', input.quota?.fiveHour ?? null), quotaLine('7-day', input.quota?.sevenDay ?? null)].filter(
    (line): line is string => line !== null,
  );
  head.push(...(quotaLines.length > 0 ? quotaLines.map((line) => `- ${line}`) : ['- Quota: not available']));

  const lines: string[] = [...askLines(input.asks ?? [], handles, nowMs, options.canAct === true)];
  // Read per listed line only: a failure to read GitHub state must not cost her the board.
  const pullRequestsOf = (task: LucyBoardTask): readonly LucyTaskPullRequest[] | undefined => {
    try {
      return input.pullRequestsOf?.(task.id);
    } catch {
      return undefined;
    }
  };
  const section = (title: string, tasks: readonly LucyBoardTask[], max: number, when: 'updated' | 'ended', total = tasks.length): void => {
    lines.push('', tasks.length === 0 ? `${title}: none.` : `${title} (${total}):`);
    for (const task of tasks.slice(0, max)) lines.push(taskLine(task, handleOf(task), nowMs, when, pullRequestsOf(task)));
    if (total > max) lines.push(`- and ${total - Math.min(max, tasks.length)} more not listed`);
  };

  section('Needs the operator', needsYou, MAX_BOARD_NEEDS_YOU, 'updated');
  section('Working', working, MAX_BOARD_WORKING, 'updated');
  section('Most recently finished', finished, MAX_BOARD_FINISHED, 'ended');

  const headText = head.join('\n');
  return `${headText}\n${capLines(lines, Math.max(0, maxChars - headText.length - 1))}`.trim();
}

/** Join lines, dropping whole trailing lines rather than cutting one in half. */
function capLines(lines: readonly string[], max: number): string {
  const joined = lines.join('\n');
  if (joined.length <= max) return joined;
  // Too long: keep whole lines from the top, leaving room for the line that says so.
  const cutLine = '(task lists cut short: the board was too long)';
  const kept: string[] = [];
  let length = cutLine.length;
  for (const line of lines) {
    if (length + line.length + 1 > max) break;
    kept.push(line);
    length += line.length + 1;
  }
  kept.push(cutLine);
  return kept.join('\n');
}

export type TaskRefResult<T> = { ok: true; task: T } | { ok: false; message: string };

/**
 * Find the task a tool call points at. The model is told to pass the bracket code, but
 * it may pass the name it read on the board instead, so both are accepted:
 * the code (with or without brackets), the full id, or a spoken name that exactly one
 * task has. Anything else comes back as a sentence the model can act on.
 */
export function resolveTaskRef<T extends LucyBoardTask>(ref: unknown, tasks: readonly T[]): TaskRefResult<T> {
  if (typeof ref !== 'string' || !ref.trim()) return { ok: false, message: 'No task was given. Pass the code shown in square brackets on the board.' };
  const wanted = ref.trim().replace(/^\[|\]$/g, '').replace(/^"|"$/g, '').trim().toLowerCase();
  if (!wanted) return { ok: false, message: 'No task was given. Pass the code shown in square brackets on the board.' };

  const handles = taskHandles(tasks);
  const byCode = tasks.filter((t) => handles.get(t.id) === wanted || t.id.toLowerCase() === wanted);
  if (byCode.length === 1) return { ok: true, task: byCode[0]! };

  const byName = tasks.filter((t) => {
    const spoken = spokenNameOf(t.name);
    return !isGenericTaskName(spoken) && spoken.toLowerCase() === wanted;
  });
  if (byName.length === 1) return { ok: true, task: byName[0]! };
  if (byName.length > 1) {
    const codes = byName.slice(0, 5).map((t) => `[${handles.get(t.id)}]`).join(', ');
    return { ok: false, message: `${byName.length} tasks have that name (${codes}). Ask the operator which one they mean.` };
  }
  return { ok: false, message: 'No task matches that. Read the board again and pass the code shown in square brackets.' };
}
