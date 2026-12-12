/**
 * The briefing Lucy writes to the operator when they open her panel or come back to the dashboard:
 * a few sentences, addressed to them, saying what is waiting on them.
 *
 * It is built from Kookr's own records with fixed sentence patterns. No model is called, so it costs
 * nothing, cannot be shaped by what an agent wrote, and is ready the moment the panel opens. (The
 * board and the hands-free status, `board.ts` and `lucy-live/briefing.ts`, describe the same tasks,
 * but in the third person and with task codes, for a model to read.)
 *
 * The order is the order in which the operator should care:
 *  1. what is stopped until they act: questions, permission prompts, tasks that need input, tasks
 *     that stalled or lost contact, tasks that say they are finished and want a review;
 *  2. questions left by tasks that have already ended (an opinion is wanted, nothing waits on it);
 *  3. how many tasks are working.
 * When nothing needs them she writes nothing: the text is empty, and the panel adds no entry.
 *
 * Every sentence names its task when it can: a question reads "<task> is stopped on a question, 117
 * minutes left." (the one that closes soonest is named, the others counted), several tasks in trouble
 * read "Two tasks have stalled or hit a problem: A and B." (up to {@link MAX_NAMED_TASKS} named, the
 * others counted), and a question Kookr asks itself reads "Kookr is waiting for your answer about the
 * interrupted tasks." A task is named only
 * when its title may be said aloud (no path, id or secret: the rules of `spokenLabel`), cut to its
 * first words when it is only too long ({@link sayableTaskName}); otherwise it is counted. Ids, paths,
 * prompts and the text of a question never appear: an agent cannot shape her sentence, and the card
 * has the question. The text is at most {@link MAX_OPERATOR_BRIEFING_WORDS} words: when
 * there is more to say than fits, the least urgent needs are counted in one closing sentence.
 */

import type { OperatorAskView } from '../../shared/contracts/asks.js';
import type { TaskStatus } from '../../shared/contracts/task-status.js';
import { isTerminalStatus } from '../../shared/contracts/task-status.js';
import type { OperatorAttentionKind } from './attention.js';
import { isGenericTaskName, spokenTaskName } from '../spoken-task-name.js';
import { redactedTaskName, redactSpeechSecrets } from '../task-speech-summary.js';
import { orderPendingAsks, spokenLabel } from './board.js';
import { cleanTaskText } from './task-text.js';

/** The task fields the briefing reads. The server maps its task record and the findings onto this. */
export interface OperatorBriefingTask {
  id: string;
  name?: string;
  status: TaskStatus;
  /** Why the task waits on the operator (`operatorAttention`); absent when it does not. */
  attention?: OperatorAttentionKind;
  /** When the task ended, in epoch milliseconds, for a task that has. */
  endedAt?: number;
  /** Why a terminated task ended (`manual` for one the operator stopped); only read to tell a failure from a stop. */
  terminationReason?: string;
  /** What the task cost in US dollars, for the "while you were away" spend. */
  costUsd?: number;
  /** When the playbook chain this task ended was stopped, in epoch milliseconds (only on the chain's last task). */
  chainEndedAt?: number;
}

/**
 * The time the operator was away, for the handoff at the start of the briefing ("While you were
 * away"). The server fills the counts from its own records of that time.
 */
export interface OperatorAwayWindow {
  /** The start of the time away, in epoch milliseconds. */
  sinceMs: number;
  /** How long the operator was away. */
  awayMs: number;
  /** The pull requests that merged in the time away, each once, as `owner/repo#number`. */
  mergedPrs: readonly string[];
}

export interface OperatorBriefingInput {
  tasks: readonly OperatorBriefingTask[];
  /** The questions tasks asked with `kookr ask`; only the pending ones are read. */
  asks?: readonly OperatorAskView[];
  /** Set when the operator is coming back after a while: the briefing then starts with what happened meanwhile. */
  away?: OperatorAwayWindow;
}

export interface OperatorBriefing {
  /** What she writes, addressed to the operator. */
  text: string;
  /** Up to {@link MAX_OPERATOR_BRIEFING_CHIPS} follow-up requests the operator can press, most useful first. */
  chips: string[];
  /**
   * Changes only when what waits on the operator changes: which tasks, and why. The number of tasks
   * that are simply working, and which tasks ended, are not part of it, so a briefing is not repeated
   * because one more task started.
   */
  signature: string;
}

export const MAX_OPERATOR_BRIEFING_WORDS = 45;
export const MAX_OPERATOR_BRIEFING_CHIPS = 3;
/**
 * At most this many tasks are named in a sentence about several tasks; the others are counted. Her
 * event lines (`src/server/lucy-says.ts`) use the same limit.
 */
export const MAX_NAMED_TASKS = 3;
/** A task that ended within this time makes "What finished while I was away?" worth offering. */
export const RECENTLY_ENDED_MS = 8 * 60 * 60 * 1000;

/** The handoff is written only after this long away; a shorter break is not worth a summary. */
export const AWAY_HANDOFF_MIN_MS = 30 * 60_000;

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

/** A small count in words ("three"), a larger one in digits. */
export function countWord(n: number): string {
  return NUMBER_WORDS[n] ?? String(n);
}

function capital(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

/** A title too long to be said whole is shortened to at most this many of its first words. */
export const SHORTENED_NAME_WORDS = 4;
/**
 * Only a title up to this long is shortened. Beyond it the title is a request pasted in as a name
 * ("can you check which of the tasks is terminated unexpectedly..."), and its first words would read
 * as a broken sentence, so the task is counted instead.
 */
const MAX_SHORTENABLE_WORDS = 9;
const MAX_SHORTENABLE_CHARS = 64;
/** A cut shorter than this names too little to be worth writing. */
const MIN_CUT_CHARS = 10;
/** Words dropped from the end of a shortened title, unless too little would be left: they begin a phrase that the cut removed. */
const DANGLING_WORDS: ReadonlySet<string> = new Set(['a', 'an', 'the', 'of', 'for', 'to', 'in', 'on', 'with', 'and', 'or']);

/**
 * The task's title as she may write it, otherwise undefined. A title that may be said whole (the rules
 * of `spokenLabel`) is returned as it is. A title that is only too long ("Test Inkling 2 Mini Unsloth
 * Context Throughput") is cut to at most its first {@link SHORTENED_NAME_WORDS} words (a request pasted
 * in as a title is not: see {@link MAX_SHORTENABLE_WORDS}), because a line that names nothing is worse
 * than one that names the start of the title. The cut drops trailing words such as "for" and "the"
 * ({@link DANGLING_WORDS}), unless that would leave fewer than two other words or fewer than
 * {@link MIN_CUT_CHARS} characters ("Port it to an ARM build box" would become "Port it"); then the
 * first four words are kept as they are. Four words that are all such words name nothing: undefined. The cut text goes through the same
 * cleaning and the same checks again, since a cut can leave a half-token or a cut-off phrase; a title
 * that still fails (an identifier, a path, a secret, a word of 40 letters) gives undefined.
 */
export function sayableTaskName(name: string | undefined): string | undefined {
  const label = spokenLabel({ name });
  if (label.startsWith('"') && label.length > 2) return label.slice(1, -1);
  const cleaned = redactedTaskName(name === undefined ? undefined : cleanTaskText(name));
  if (!cleaned) return undefined;
  // Markup characters are not words: a title made of them is not shortened into a name.
  if (/[<>`]/.test(cleaned)) return undefined;
  const words = cleaned.split(' ');
  // A title already this short that still failed is cut off, unpronounceable or too long in letters: not shortened.
  if (words.length <= SHORTENED_NAME_WORDS || words.length > MAX_SHORTENABLE_WORDS || cleaned.length > MAX_SHORTENABLE_CHARS) return undefined;
  // Trailing words that lead into the next one are dropped ("Add support for"), unless too little would be left.
  const dangling = (word: string): boolean => DANGLING_WORDS.has(word.replace(/[,;:.…]+$/u, '').toLowerCase());
  const firstWords = words.slice(0, SHORTENED_NAME_WORDS);
  if (firstWords.every(dangling)) return undefined;
  const kept = [...firstWords];
  while (kept.length > 0 && dangling(kept[kept.length - 1]!)) kept.pop();
  const tooLittle = kept.filter((word) => !dangling(word)).length < 2 || kept.join(' ').length < MIN_CUT_CHARS;
  const cut = redactSpeechSecrets((tooLittle ? firstWords : kept).join(' ').replace(/[\s,;:\-–—.…]+$/u, ''));
  if (!cut) return undefined;
  const spoken = spokenTaskName(cut);
  return isGenericTaskName(spoken) ? undefined : spoken;
}

/** The groups of tasks that wait on the operator, in the order they are told. */
type NeedGroup = 'question' | 'permission' | 'input' | 'trouble' | 'review';
const NEED_ORDER: readonly NeedGroup[] = ['question', 'permission', 'input', 'trouble', 'review'];

const GROUP_OF: Record<OperatorAttentionKind, NeedGroup> = {
  asked_question: 'question',
  permission_blocked: 'permission',
  needs_input: 'input',
  wants_review: 'review',
  stale_agent: 'trouble',
  hook_disconnected: 'trouble',
  hook_missing: 'trouble',
  hook_parse_degraded: 'trouble',
  backend_unreachable: 'trouble',
  repeated_error: 'trouble',
  merge_conflict: 'trouble',
  api_error: 'trouble',
  budget_exceeded: 'trouble',
};

/** What is said of one named task in trouble. Kookr's own words, never the finding's text. */
const TROUBLE_WORDS: Partial<Record<OperatorAttentionKind, string>> = {
  stale_agent: 'has gone quiet',
  hook_disconnected: 'has lost contact with Kookr',
  repeated_error: 'keeps hitting the same error',
  merge_conflict: 'has a merge conflict',
  api_error: 'hit an error from its model provider',
  budget_exceeded: 'went over its budget',
  backend_unreachable: 'cannot be reached',
  hook_missing: 'cannot be seen by Kookr',
  hook_parse_degraded: 'can only partly be seen by Kookr',
};

/** What a group's tasks are doing, for one task and for several. */
const GROUP_WORDS: Record<NeedGroup, { one: string; many: string }> = {
  question: { one: 'is stopped on a question', many: 'are stopped on a question' },
  permission: { one: 'is waiting for a permission', many: 'are waiting for a permission' },
  input: { one: 'stopped and needs your input', many: 'stopped and need your input' },
  trouble: { one: 'has stalled or hit a problem', many: 'have stalled or hit a problem' },
  review: { one: 'says it is finished and wants your review', many: 'say they are finished and want your review' },
};

interface Need {
  taskId: string;
  name?: string;
  kind: OperatorAttentionKind;
  /** For a question: when it closes, and the Kookr component that asks it when no task does. */
  expiresAt?: number;
  system?: string;
}

interface BriefingState {
  needs: Record<NeedGroup, Need[]>;
  /** The time the briefing is for, for the time left on a question. */
  nowMs: number;
  /** The pending questions a task is still waiting on. */
  blockingAskIds: string[];
  /** Pending questions whose task has ended. */
  opinions: OperatorAskView[];
  working: number;
  recentlyEnded: number;
}

function readState(input: OperatorBriefingInput, nowMs: number): BriefingState {
  const needs: Record<NeedGroup, Need[]> = { question: [], permission: [], input: [], trouble: [], review: [] };
  const pending = orderPendingAsks(input.asks ?? []);
  const blocking = pending.filter((ask) => ask.taskEnded !== true);
  const opinions = pending.filter((ask) => ask.taskEnded === true);
  const taskById = new Map(input.tasks.map((task) => [task.id, task]));

  // A task with a question on a card is told once, as "stopped on a question", whatever else is known about it.
  const asking = new Set<string>();
  for (const ask of blocking) {
    if (asking.has(ask.taskId)) continue;
    asking.add(ask.taskId);
    needs.question.push({
      taskId: ask.taskId,
      // The text of the question is never read here, only who asks it and when it closes.
      ...(ask.system === undefined ? { name: sayableTaskName(ask.taskName ?? taskById.get(ask.taskId)?.name) } : { system: ask.system }),
      kind: 'asked_question',
      expiresAt: ask.expiresAt,
    });
  }

  let working = 0;
  let recentlyEnded = 0;
  for (const task of input.tasks) {
    if (isTerminalStatus(task.status)) {
      if (task.endedAt !== undefined && nowMs - task.endedAt >= 0 && nowMs - task.endedAt <= RECENTLY_ENDED_MS) recentlyEnded += 1;
      continue;
    }
    if (asking.has(task.id)) continue;
    if (task.attention) {
      needs[GROUP_OF[task.attention] ?? 'trouble'].push({ taskId: task.id, name: sayableTaskName(task.name), kind: task.attention });
    } else if (task.status === 'inProgress') {
      working += 1;
    }
  }
  return { needs, nowMs, blockingAskIds: blocking.map((ask) => ask.id), opinions, working, recentlyEnded };
}

/** What Kookr is asking about, for each component that asks. A component not listed is asked about without a subject. */
const SYSTEM_SUBJECTS: Readonly<Record<string, string>> = { 'interrupted-tasks': 'the interrupted tasks' };

/** "117 minutes left": the time a question has before it closes, in the unit that reads naturally. */
export function timeLeftWords(msLeft: number): string {
  const minutes = Math.ceil(msLeft / 60_000);
  if (minutes < 1) return 'less than a minute left';
  if (minutes === 1) return '1 minute left';
  if (minutes <= 180) return `${minutes} minutes left`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `about ${hours} hours left`;
  return `about ${Math.round(hours / 24)} days left`;
}

/** The questions: the one that closes soonest is named with its time left, the others are counted. */
function questionSentence(questions: readonly Need[], nowMs: number): string {
  const [soonest, ...others] = questions;
  const left = soonest!.expiresAt !== undefined ? `, ${timeLeftWords(soonest!.expiresAt - nowMs)}` : '';
  let head: string;
  if (soonest!.system !== undefined) {
    const subject = SYSTEM_SUBJECTS[soonest!.system];
    head = `Kookr is waiting for your answer${subject ? ` about ${subject}` : ''}${left}.`;
  } else if (soonest!.name) {
    head = `${soonest!.name} is stopped on a question${left}.`;
  } else {
    head = `One task is stopped on a question${left}.`;
  }
  if (others.length === 0) return head;
  const what = others.some((need) => need.system !== undefined) ? 'waiting for your answer' : 'stopped on a question';
  return `${head} ${others.length === 1 ? 'One more is' : `${capital(countWord(others.length))} more are`} ${what}.`;
}

/** One sentence for a group. `first` is false once an earlier sentence has already spoken of tasks. */
function groupSentence(group: NeedGroup, tasks: readonly Need[], first: boolean, nowMs: number): string {
  if (group === 'question') return questionSentence(tasks, nowMs);
  const words = GROUP_WORDS[group];
  if (tasks.length === 1) {
    const only = tasks[0]!;
    const does = group === 'trouble' ? TROUBLE_WORDS[only.kind] ?? words.one : words.one;
    if (only.name) return `${only.name} ${does}.`;
    return `${first ? 'One task' : 'Another'} ${does}.`;
  }
  const subject = first ? `${capital(countWord(tasks.length))} tasks` : `${capital(countWord(tasks.length))} others`;
  return `${subject} ${words.many}.`;
}

/**
 * ": A, B and C" for the first {@link MAX_NAMED_TASKS} tasks that can be named, the rest counted
 * (": A, B, C and two more"); empty when none can be named.
 */
function namedList(tasks: readonly Need[]): string {
  const names = tasks.map((need) => need.name).filter((name): name is string => name !== undefined);
  if (names.length === 0) return '';
  const shown = names.slice(0, MAX_NAMED_TASKS);
  const others = tasks.length - shown.length;
  const items = others > 0 ? [...shown, `${countWord(others)} more`] : shown;
  return `: ${items.length === 1 ? items[0]! : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`}`;
}

/**
 * The sentences that may be written for a group, the preferred first. Several tasks in trouble are
 * also named ("Two tasks have stalled or hit a problem: A and B."); when that does not fit, the
 * sentence that only counts them is used.
 */
function groupSentences(group: NeedGroup, tasks: readonly Need[], first: boolean, nowMs: number): string[] {
  const plain = groupSentence(group, tasks, first, nowMs);
  if (group !== 'trouble' || tasks.length < 2) return [plain];
  const names = namedList(tasks);
  return names ? [`${plain.slice(0, -1)}${names}.`, plain] : [plain];
}

function opinionSentence(count: number): string {
  return count === 1
    ? 'One finished task would like your opinion.'
    : `${capital(countWord(count))} finished tasks would like your opinion.`;
}

function workingSentence(count: number, afterOthers: boolean): string {
  if (count === 0) return afterOthers ? 'Nothing else is running.' : 'Nothing is running.';
  if (afterOthers) return count === 1 ? 'One more is working.' : `${capital(countWord(count))} more are working.`;
  return count === 1 ? 'One task is working.' : `${capital(countWord(count))} tasks are working.`;
}

/** What happened while the operator was away, as counts. */
export interface AwayDigest {
  finished: number;
  failed: number;
  mergedPrs: number;
  chainsEnded: number;
  /** Who was counted (tasks, chain ends, pull requests), so two returns with different outcomes of the same sizes are told apart. */
  ids: string[];
  /** What the tasks that ended in that time cost; says nothing of tasks still running (they have no snapshot of their spend by time). */
  endedSpendUsd: number;
}

/** The counts for the time away, or undefined when the operator was not away long enough or nothing happened. */
export function awayDigest(input: OperatorBriefingInput, nowMs: number): AwayDigest | undefined {
  const away = input.away;
  if (!away || !(away.awayMs >= AWAY_HANDOFF_MIN_MS)) return undefined;
  const digest: AwayDigest = { finished: 0, failed: 0, mergedPrs: away.mergedPrs.length, chainsEnded: 0, ids: away.mergedPrs.map((pr) => `p:${pr}`), endedSpendUsd: 0 };
  for (const task of input.tasks) {
    if (task.chainEndedAt !== undefined && task.chainEndedAt >= away.sinceMs && task.chainEndedAt <= nowMs) {
      digest.chainsEnded += 1;
      digest.ids.push(`c:${task.id}`);
    }
    if (!isTerminalStatus(task.status) || task.endedAt === undefined || task.endedAt < away.sinceMs || task.endedAt > nowMs) continue;
    if (task.status === 'completed') {
      digest.finished += 1;
      digest.ids.push(`t:${task.id}`);
    }
    // A task the operator stopped, or a server restart cut off, did not fail: neither is news to them.
    else if (task.status === 'terminated' && task.terminationReason !== 'manual' && task.terminationReason !== 'server-restart') {
      digest.failed += 1;
      digest.ids.push(`t:${task.id}`);
    }
    if (typeof task.costUsd === 'number' && Number.isFinite(task.costUsd) && task.costUsd > 0) digest.endedSpendUsd += task.costUsd;
  }
  return digest.finished + digest.failed + digest.mergedPrs + digest.chainsEnded > 0 ? digest : undefined;
}

/** "45 minutes", "about 8 hours", "about 2 days". */
function awayWords(awayMs: number): string {
  const minutes = Math.round(awayMs / 60_000);
  if (minutes < 90) return `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `about ${hours} hours`;
  return `about ${Math.round(hours / 24)} days`;
}

function plural(count: number, one: string, many: string): string {
  return `${countWord(count)} ${count === 1 ? one : many}`;
}

/**
 * The handoff, in Kookr's own words and numbers only: no task title, no text from a pull request or
 * a task's output. Names no task and so needs no cleaning.
 */
function awaySentences(digest: AwayDigest, awayMs: number): string {
  const parts: string[] = [];
  if (digest.finished > 0) parts.push(`${plural(digest.finished, 'task', 'tasks')} finished`);
  if (digest.failed > 0) parts.push(`${plural(digest.failed, 'task', 'tasks')} failed`);
  if (digest.mergedPrs > 0) parts.push(`${plural(digest.mergedPrs, 'pull request', 'pull requests')} merged`);
  if (digest.chainsEnded > 0) parts.push(`${plural(digest.chainsEnded, 'chain', 'chains')} ended`);
  const head = `While you were away, ${awayWords(awayMs)}: ${parts.join(', ')}.`;
  const cents = Math.round(digest.endedSpendUsd * 100);
  if (cents < 1) return head;
  // Honest about what it counts: tasks still running have no spend-by-time record.
  const money = `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return `${head} The tasks that ended cost ${money}.`;
}

function buildText(state: BriefingState): string {
  const groups = NEED_ORDER.filter((group) => state.needs[group].length > 0);
  const needCount = groups.reduce((n, group) => n + state.needs[group].length, 0);
  const opinions = state.opinions.length;

  if (needCount === 0) {
    // Nothing waits and nothing is in trouble: she has nothing to say, and writes nothing.
    if (opinions === 0) return '';
    return ['Nothing is stopped waiting for you.', opinionSentence(opinions), workingSentence(state.working, false)].join(' ');
  }

  const sentences: string[] = [];
  let used = 0;
  let untold = 0;
  for (const [index, group] of groups.entries()) {
    // Room is kept for the sentence that counts what did not fit, unless this is the last group.
    const reserve = index < groups.length - 1 ? 5 : 0;
    const sentence = untold === 0
      ? groupSentences(group, state.needs[group], index === 0, state.nowMs)
        .find((candidate) => used + wordCount(candidate) + reserve <= MAX_OPERATOR_BRIEFING_WORDS)
      : undefined;
    if (sentence !== undefined) {
      sentences.push(sentence);
      used += wordCount(sentence);
    } else {
      untold += state.needs[group].length;
    }
  }
  if (untold > 0) {
    const more = untold === 1 ? 'One more needs you.' : `${capital(countWord(untold))} more need you.`;
    sentences.push(more);
    used += wordCount(more);
  }
  for (const extra of [...(opinions > 0 ? [opinionSentence(opinions)] : []), workingSentence(state.working, true)]) {
    if (used + wordCount(extra) > MAX_OPERATOR_BRIEFING_WORDS) break;
    sentences.push(extra);
    used += wordCount(extra);
  }
  return sentences.join(' ');
}

/** The chips are next moves, never a restatement of the briefing, and at most {@link MAX_OPERATOR_BRIEFING_CHIPS}. */
function buildChips(state: BriefingState, handoff = false): string[] {
  const { needs } = state;
  const needCount = NEED_ORDER.reduce((n, group) => n + needs[group].length, 0);
  const chips: string[] = [];
  if (needs.question.length > 1) chips.push('Walk me through the questions');
  else if (needs.question.length === 1) chips.push('Walk me through the question');
  if (needCount > 1) chips.push('What should I do first?');
  // One named task is already told in the sentence, so only the unnamed or several are worth asking about.
  const oneReview = needs.review.length === 1 && needs.review[0]!.name !== undefined;
  if (needs.review.length > 0 && !oneReview) chips.push('What wants my review?');
  else if (needs.review.length === 0 && state.opinions.length > 0) chips.push('Which opinions are wanted?');
  const trouble = needs.trouble.length === 1 ? needs.trouble[0]!.name : undefined;
  if (needs.trouble.length > 0) chips.push(trouble ? `What went wrong with ${trouble}?` : 'What went wrong?');
  if (state.recentlyEnded > 0 || handoff) chips.push('What finished while I was away?');
  return chips.slice(0, MAX_OPERATOR_BRIEFING_CHIPS);
}

/** A short, stable fingerprint of a string (two FNV-1a passes); not for security. */
function fingerprint(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    a = Math.imul(a ^ code, 0x01000193);
    b = Math.imul(b ^ code, 0x811c9dc5) + 0x9e3779b9;
  }
  return `${(a >>> 0).toString(16).padStart(8, '0')}${(b >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * What waits on the operator, as a signature. With a handoff, `~` and a fingerprint of what happened
 * while away follow it, so the dashboard can tell "the same things wait, nothing else to report" from
 * "something new happened" and still treat a briefing with and without the handoff as the same needs.
 */
function buildSignature(state: BriefingState, digest?: AwayDigest): string {
  const parts = NEED_ORDER.map((group) => `${group}:${state.needs[group].map((need) => `${need.taskId}/${need.kind}`).sort().join(',')}`);
  // A task that asks a second question after its first was answered is news, so the questions themselves count too.
  parts.push(`asks:${[...state.blockingAskIds].sort().join(',')}`);
  parts.push(`opinion:${state.opinions.map((ask) => ask.id).sort().join(',')}`);
  const needs = fingerprint(parts.join('|'));
  // What happened while away is news too: a second return with other outcomes is written again, the same one is not.
  return digest ? `${needs}~${fingerprint([...digest.ids].sort().join(',') + `|${Math.round(digest.endedSpendUsd * 100)}`)}` : needs;
}

/** The briefing for the state of the work at `nowMs`. Pure: the same input gives the same result. */
export function buildOperatorBriefing(input: OperatorBriefingInput, nowMs: number): OperatorBriefing {
  const state = readState(input, nowMs);
  const digest = awayDigest(input, nowMs);
  // The handoff comes first and is on top of the word limit, which is for what waits on the operator.
  const text = [digest ? awaySentences(digest, input.away!.awayMs) : '', buildText(state)].filter(Boolean).join(' ');
  const chips = text ? buildChips(state, digest !== undefined) : [];
  return { text, chips, signature: buildSignature(state, digest) };
}
