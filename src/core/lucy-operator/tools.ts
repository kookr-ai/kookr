/**
 * The tools Lucy may call in this step, and the one place where a tool call from the
 * model is turned into something the server does.
 *
 * Every tool here only looks. No tool in this file launches, replies to, closes or
 * aborts a task, so nothing a task wrote can make her act through one of them: an
 * instruction hidden in task output can at most make her read something else. The tools
 * that lead to a change only make a proposal the operator must confirm, and live in
 * `launch-tool.ts` and `action-tool.ts`.
 *
 * {@link dispatchLucyTool} is the safety boundary. The model's output is untrusted too,
 * so the dispatcher, not the prompt, decides what runs:
 * - a tool name that is not in {@link LUCY_LOOK_TOOLS} is refused and nothing is called;
 * - arguments that are not a JSON object, or that fail validation, are refused;
 * - whatever a look-up returns has its secrets hidden and its length capped before the
 *   model sees it, because that text is sent to a provider outside this machine.
 */

import type { LlmFunctionTool } from '../llm-types.js';
import { LUCY_LOOK_TOOL_NAMES, type LucyLookToolName } from '../../shared/contracts/lucy-turn.js';
import { redactSpeechSecrets } from '../task-speech-summary.js';
import { cleanTaskText } from './task-text.js';
import { LUCY_SPEND_WINDOWS, spendWords, type LucySpendReport, type LucySpendWindow } from './spend.js';
import {
  agoWords,
  askChoiceWords,
  askCodes,
  askWho,
  boardText,
  buildLucyBoard,
  MAX_BOARD_CHARS,
  orderPendingAsks,
  permissionWords,
  pullRequestWords,
  resolveTaskRef,
  spokenLabel,
  taskHandles,
  type LucyBoardInput,
  type LucyBoardOptions,
  type LucyBoardTask,
  type LucyTaskPullRequest,
} from './board.js';

/** More about one task than the board shows. Every string here was written by an agent or pasted by the operator. */
export interface LucyTaskDetail {
  /** The request the task was launched with. */
  prompt?: string;
  agentType?: string;
  /** Folder the task works in. */
  cwd?: string;
  createdAt?: Date | string | number;
  /** A signal the task raised for the operator and that is still waiting, in Kookr's words. */
  pendingSignal?: string;
  /** The task's own closing summary, when it wrote one. */
  completionSummary?: string;
  /** Pull requests or issues the task is linked to, as short references such as "PR #12". */
  references?: readonly string[];
  /**
   * The pull requests of the task's own work with their state on GitHub. One that is only cited
   * in the task's request is never listed here: it is not the task's delivery.
   */
  pullRequests?: readonly LucyTaskPullRequest[];
}

/**
 * What a task's terminal shows, already rendered to plain lines by a terminal emulator
 * (issue #3683). The source never hands back the raw stream: when it cannot render in time
 * it returns `null`.
 */
export interface LucyTaskOutput {
  /** The last lines of the screen, joined with newlines. No terminal codes. */
  text: string;
  /** True for a running task's live terminal; false for the tail saved when it ended. */
  live: boolean;
}

/** Where a task's change summary or patch came from: its local worktree or GitHub pull request fallback. */
export type LucyTaskChangesSource = 'worktree' | 'pull_request';

export interface LucyTaskChangedFile {
  path: string;
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  added: number | null;
  removed: number | null;
}

export interface LucyTaskChangeHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: readonly string[];
}

export type LucyTaskChangesUnavailableReason =
  | 'no_cwd'
  | 'worktree_gone'
  | 'not_git'
  | 'no_base'
  | 'pull_request_unreachable';

/** Summary or single-file patch for `read_task_changes` (issue #4366). */
export type LucyTaskChangesResult =
  | {
      kind: 'summary';
      source: LucyTaskChangesSource;
      baseRef: string;
      branch: string | null;
      pullRequestNumber?: number;
      commitsAhead?: number;
      hasUncommitted?: boolean;
      lastCommitSubject?: string;
      truncated: boolean;
      files: readonly LucyTaskChangedFile[];
    }
  | {
      kind: 'patch';
      source: LucyTaskChangesSource;
      path: string;
      hunks: readonly LucyTaskChangeHunk[];
    }
  | { kind: 'binary'; path: string; source: LucyTaskChangesSource }
  | { kind: 'too_large'; path: string; source: LucyTaskChangesSource }
  | { kind: 'no_patch'; path: string; source: LucyTaskChangesSource }
  | { kind: 'not_in_change_list'; path: string }
  | { kind: 'unavailable'; reason: LucyTaskChangesUnavailableReason };

/** One unresolved PR review thread for `read_pr` (issue #4367). */
export interface LucyTaskPullRequestThread {
  author: string;
  body: string;
  path?: string;
  line?: number;
}

/** In-memory GitHub PR diagnostics for one of a task's own pull requests (issue #4367). */
export interface LucyTaskPullRequestDetail {
  number: number;
  status: 'open' | 'closed' | 'merged' | 'draft';
  title: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  reviewDecision: 'approved' | 'changes_requested' | 'review_required' | null;
  failingChecks: readonly string[];
  pendingChecks: readonly string[];
  unresolvedThreads: readonly LucyTaskPullRequestThread[];
  delivery?: {
    stage: 'pr-open' | 'in-staging' | 'on-main' | 'reverted';
    integrationBranch: string;
    attempt?: number;
    maxAttempts?: number;
    needsHuman?: boolean;
    failingTests?: readonly string[];
  };
}

export interface LucyProjectLine {
  name: string;
  activeTasks: number;
  findings: number;
  /** Whether she may launch a task in this project. Absent when launching is off for this install. */
  launchable?: boolean;
  /** What the project's agents have cost so far, in US dollars. Absent when Kookr has no figure. */
  costUsd?: number;
  /** True when some of the project's agents have no cost recorded, so `costUsd` under-states it. */
  costPartial?: boolean;
}

/** Where the look tools get their facts. The server implements this over its stores; tests use a fake. */
export interface LucyLookSource {
  /** Fresh snapshot for the board; called at the start of a turn and again by `read_board`. */
  board(): LucyBoardInput;
  taskDetail(taskId: string): LucyTaskDetail | null;
  /** The rendered terminal of a task, or null when there is none or it could not be rendered in time. */
  taskOutput(taskId: string): Promise<LucyTaskOutput | null>;
  /** Changed-file summary or single-file diff hunks for a task; absent or null when unavailable. */
  taskChanges?(taskId: string, filePath?: string): Promise<LucyTaskChangesResult | null>;
  /** Detailed cached GitHub state for a task's own pull requests (excluding prompt-cited PRs). */
  taskPullRequests?(taskId: string): readonly LucyTaskPullRequestDetail[];
  projects(): Promise<readonly LucyProjectLine[]>;
  /** Spend of one window; absent or null when this install cannot tell. */
  spend?(window: LucySpendWindow): LucySpendReport | null;
}

/** Caps on what one look-up may send to the model, in characters. */
export const MAX_TASK_DETAIL_CHARS = 3000;
/** Caps on each part of a task's detail, so a long request cannot push the closing summary out. */
export const MAX_TASK_REQUEST_CHARS = 1400;
export const MAX_TASK_SUMMARY_CHARS = 800;
export const MAX_TASK_SIGNAL_CHARS = 300;
export const MAX_TASK_FOLDER_CHARS = 200;
export const MAX_PROJECT_LINES = 30;
/** What `read_spend` sends: at most this many projects, and at most this many characters of project and task names. */
export const MAX_SPEND_PROJECTS = 10;
export const MAX_SPEND_NAMES_CHARS = 1200;
/** What `read_questions` sends: at most this many questions, and at most this many characters in all. */
export const MAX_QUESTION_LINES = 40;
export const MAX_QUESTIONS_CHARS = 8000;
const MAX_QUESTION_TEXT_CHARS = 300;
const MAX_QUESTION_OPTION_CHARS = 40;
/** What `read_task_output` sends: the last lines of the screen, capped in lines and then in characters (keeping the end). */
export const TASK_OUTPUT_LINES = 40;
export const MAX_TASK_OUTPUT_CHARS = 3000;
/** What `read_task_changes` sends: up to 40 files sorted by churn, capped at 3000 characters inside the untrusted block. */
export const MAX_TASK_CHANGES_FILES = 40;
export const MAX_TASK_CHANGES_CHARS = 3000;
const MAX_TASK_CHANGE_SUBJECT_CHARS = 200;
const MAX_TASK_CHANGE_PATH_CHARS = 4096;
/** What `read_pr` sends: untrusted PR titles, integration branch, check names, unresolved threads, and revert failing test lines capped at 3500 chars. */
export const MAX_TASK_PR_CHARS = 3500;
const MAX_PR_CHECK_NAMES = 20;
const MAX_PR_THREADS = 20;
const MAX_PR_THREAD_BODY_CHARS = 300;
const MAX_PR_TITLE_CHARS = 180;
const MAX_PR_FAILING_TESTS = 10;

const TASK_PARAM = {
  type: 'string',
  description: 'The code shown in square brackets before the task on the board, for example "3f2a".',
} as const;

function tool(name: LucyLookToolName, description: string, properties: Record<string, unknown>, required: string[]): LlmFunctionTool {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } } };
}

/** The complete tool list sent to the model. Adding a tool that changes something does not belong in this file. */
export const LUCY_LOOK_TOOLS: readonly LlmFunctionTool[] = [
  tool('read_board', 'Read the current board again: what needs the operator, what is working, what just finished, spend and quota.', {}, []),
  tool('read_task', 'Read more about one task: what it was asked to do, where it runs, what it is waiting for, and its closing summary if it ended.', { task: TASK_PARAM }, ['task']),
  tool('read_task_output', 'Read what a task\'s terminal shows right now (or showed when it ended): the last lines of its screen. Use it when asked what a task is doing at this moment.', { task: TASK_PARAM }, ['task']),
  tool('read_task_changes', 'Read what files a task changed (churn counts, commit status, and last commit subject), or pass "file" to inspect unified diff hunks for one file in its change list. Use it when asked what a task actually changed or whether it is safe to close.', { task: TASK_PARAM, file: { type: 'string', description: 'Optional relative path from the task\'s change list to read its diff hunks.' } }, ['task']),
  tool('read_pr', 'Read detailed GitHub state for a task\'s own pull requests: mergeability, review decision, failing and pending CI checks, unresolved review threads, and integration-train delivery or revert details. Use it when asked why a PR is blocked, what reviewers asked for, or why the train reverted it.', { task: TASK_PARAM }, ['task']),
  tool('read_questions', 'List every question that tasks asked the operator and that is still waiting, soonest to close first, with whether its task has finished. The board shows only a few of them.', {}, []),
  tool('show_task', 'Open one task on the operator\'s screen. It changes nothing in the task.', { task: TASK_PARAM }, ['task']),
  tool('list_projects', 'List the projects Kookr knows, with how many tasks are active in each.', {}, []),
  tool('read_spend', 'Read what the agents cost in the last 24 hours or 7 days: the total, the change against the span before, the spend of each project and the costliest tasks. Use it when asked why spend jumped or which project is burning the most.', { window: { type: 'string', enum: ['24h', '7d'], description: 'The span to read. Default 24h.' } }, []),
];

export interface LucyToolOutcome {
  ok: boolean;
  /** What the model reads as the tool's answer. Already redacted, capped and marked as untrusted where it is task text. */
  content: string;
  /** One short line for the dashboard and the log. Never contains task text. */
  summary: string;
  /** Set by `show_task`: the dashboard should open this task. */
  screen?: { command: 'show_task'; taskId: string };
}

const UNTRUSTED_OPEN = '<untrusted_task_text>';
const UNTRUSTED_CLOSE = '</untrusted_task_text>';

/**
 * Wrap text that agents wrote so the model can tell it from Kookr's own words. Terminal
 * codes are removed and secrets hidden (`cleanTaskText`), the length is capped (keeping the start),
 * and any copy of the markers inside the text is broken, so task text cannot close the
 * block early and pose as Kookr.
 */
export function untrusted(text: string, maxChars: number): string {
  // One character class between "<" and the name, not two adjacent `\s*`: with those, a "<" followed
  // by a long run of spaces made the match quadratic, and one long line could stall the server.
  const safe = cleanTaskText(text).replace(/<[\s/]*untrusted_task_text\s*>/gi, '[marker removed]');
  const cut = safe.length > maxChars;
  // After a cut the ordinary redaction runs again: the cut can give a long run the word boundary it lacked.
  const body = cut ? redactSpeechSecrets(safe.slice(0, maxChars)).trim() : safe.trim();
  return `${UNTRUSTED_OPEN}\n${body}${cut ? '\n(the rest was cut)' : ''}\n${UNTRUSTED_CLOSE}`;
}

/** The end of `text`, starting at a line boundary when the cut falls inside a line that is not the only one. */
// Callers clean (hide secrets) BEFORE cutting: a cut from the start can remove a token's prefix and leave a tail no rule recognises.
function lastChars(text: string, max: number): string {
  if (text.length <= max) return text;
  const tail = text.slice(text.length - max);
  const newline = tail.indexOf('\n');
  return newline >= 0 && newline < tail.length - 1 ? tail.slice(newline + 1) : tail;
}

function refuse(summary: string, content: string): LucyToolOutcome {
  return { ok: false, content, summary };
}

/**
 * The arguments of a tool call as they may be shown and logged before the look-up runs:
 * only plain values, strings cleaned and shortened. Empty when they could not be read.
 * The dispatcher validates the real arguments itself; this is for display only.
 */
export function displayToolArgs(rawArguments: string): Record<string, unknown> {
  const parsed = parseArgs(rawArguments);
  if (!parsed) return {};
  const shown: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed).slice(0, 6)) {
    const name = boardText(key, 40);
    if (!name) continue;
    if (typeof value === 'string') shown[name] = boardText(value, 80);
    else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') shown[name] = value;
  }
  return shown;
}

/** The arguments of a tool call as a JSON object; null when they are anything else. An empty string is an empty object. */
export function parseToolArgs(raw: string): Record<string, unknown> | null {
  return parseArgs(raw);
}

function parseArgs(raw: string): Record<string, unknown> | null {
  const text = raw.trim();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isLookTool(name: string): name is LucyLookToolName {
  return (LUCY_LOOK_TOOL_NAMES as readonly string[]).includes(name);
}

/** "in 20 minutes": how long until `thenMs`, the mirror of {@link agoWords}. */
function inWords(thenMs: number, nowMs: number): string {
  const minutes = Math.round((thenMs - nowMs) / 60_000);
  if (minutes < 1) return 'any moment now';
  if (minutes === 1) return 'in 1 minute';
  if (minutes < 120) return `in ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours} hours`;
  return `in ${Math.round(hours / 24)} days`;
}

/**
 * Every waiting question, one numbered line of Kookr's own facts each, then the text the tasks wrote
 * for them in a single untrusted block. When the lists do not fit, the last questions are left out and
 * the count of those is stated, so she never takes a cut list for all of it.
 */
function describeQuestions(board: LucyBoardInput, nowMs: number, canAct: boolean): string {
  const pending = orderPendingAsks(board.asks ?? []);
  if (pending.length === 0) return 'No question from a task is waiting for the operator.';
  const handles = taskHandles(board.tasks);
  const codes = askCodes(pending);
  const facts: string[] = [];
  const written: string[] = [];
  let size = 0;
  for (const ask of pending.slice(0, MAX_QUESTION_LINES)) {
    const n = facts.length + 1;
    const state = ask.taskEnded === true ? 'its task has finished, so nothing is waiting on it' : 'its task is still running and may be waiting on it';
    // With `canAct` each question carries the code `propose_answer` takes, and whether it takes free text.
    const code = canAct ? `question ${codes.get(ask.id)}, from ` : '';
    const takes = canAct ? (ask.allowText ? '; it takes one of its choices or the operator\'s own words' : '; it takes one of its choices only') : '';
    const fact = `${n}. ${code}${askWho(ask, handles)} asked ${agoWords(ask.createdAt, nowMs)}, closes ${inWords(ask.expiresAt, nowMs)}; ${state}${takes}.`;
    const choices = askChoiceWords(ask.options, MAX_QUESTION_OPTION_CHARS, canAct);
    const text = `${n}. ${boardText(ask.question, MAX_QUESTION_TEXT_CHARS)} Choices: ${choices}.`;
    if (facts.length > 0 && size + fact.length + text.length + 2 > MAX_QUESTIONS_CHARS) break;
    facts.push(fact);
    written.push(text);
    size += fact.length + text.length + 2;
  }
  const rest = pending.length - facts.length;
  const header = canAct
    ? `Questions waiting for the operator (${pending.length}; the operator answers them with the buttons on the card or on Telegram, or tells you the answer: then call propose_answer with the question's code and the number of the choice they named. Questions have no snooze):`
    : `Questions waiting for the operator (${pending.length}; the operator answers them with the buttons on the card or on Telegram, never by voice, and you cannot answer them):`;
  const more = rest > 0 ? `\n- and ${rest} more questions not listed` : '';
  return `${header}\n${facts.join('\n')}${more}\nWhat each question says, written by the tasks:\n${untrusted(written.join('\n'), MAX_QUESTIONS_CHARS)}`;
}

function cleanSingleLine(text: string, maxChars: number): string {
  const clean = redactSpeechSecrets(cleanTaskText(text))
    .replace(/<[\s/]*untrusted_task_text\s*>/gi, '[marker removed]')
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxChars) return clean;
  return `${redactSpeechSecrets(clean.slice(0, maxChars)).trimEnd()} (cut)`;
}

function formatCheckNames(label: string, checks: readonly string[]): string | null {
  if (checks.length === 0) return null;
  const shown = checks.slice(0, MAX_PR_CHECK_NAMES).map((check) => cleanSingleLine(check, 80)).filter(Boolean);
  if (shown.length === 0) return null;
  const rest = checks.length - Math.min(checks.length, MAX_PR_CHECK_NAMES);
  return `${label}: ${shown.join(', ')}${rest > 0 ? ` (and ${rest} more)` : ''}`;
}

function describeTaskPullRequests(task: LucyBoardTask, prs: readonly LucyTaskPullRequestDetail[]): LucyToolOutcome {
  if (prs.length === 0) {
    return { ok: true, content: `${spokenLabel(task)} has no pull requests from its own work recorded in Kookr.`, summary: 'No task pull requests' };
  }
  const headerLines: string[] = [`Pull requests from ${spokenLabel(task)}:`];
  const untrustedBlocks: string[] = [];

  for (const pr of prs) {
    const review = pr.reviewDecision === 'changes_requested'
      ? 'changes requested'
      : pr.reviewDecision === 'review_required'
        ? 'review required'
        : pr.reviewDecision === 'approved'
          ? 'approved'
          : 'none';
    const parts = [
      `PR #${pr.number}`,
      `status: ${pr.status}`,
      `mergeable: ${pr.mergeable.toLowerCase()}`,
      `review: ${review}`,
    ];
    if (pr.delivery) {
      let delivery = pr.delivery.stage;
      if (pr.delivery.attempt !== undefined) {
        delivery += pr.delivery.maxAttempts !== undefined
          ? `, revert attempt ${pr.delivery.attempt}/${pr.delivery.maxAttempts}`
          : `, revert attempt ${pr.delivery.attempt}`;
      }
      if (pr.delivery.needsHuman) delivery += ', needs human';
      parts.push(`delivery: ${delivery}`);
    }
    headerLines.push(`- ${parts.join(' · ')}`);
    if (pr.failingChecks.length > 0) headerLines.push(`  Failing checks: ${pr.failingChecks.length}`);
    if (pr.pendingChecks.length > 0) headerLines.push(`  Pending checks: ${pr.pendingChecks.length}`);
    headerLines.push(`  Unresolved threads: ${pr.unresolvedThreads.length}`);

    const block: string[] = [`PR #${pr.number} title: ${cleanSingleLine(pr.title, MAX_PR_TITLE_CHARS)}`];
    if (pr.delivery?.integrationBranch) {
      const branch = cleanSingleLine(pr.delivery.integrationBranch, 60);
      if (branch) block.push(`Integration branch: ${branch}`);
    }
    const failing = formatCheckNames('Failing checks', pr.failingChecks);
    if (failing) block.push(failing);
    const pending = formatCheckNames('Pending checks', pr.pendingChecks);
    if (pending) block.push(pending);
    for (const thread of pr.unresolvedThreads.slice(0, MAX_PR_THREADS)) {
      const hasLine = typeof thread.line === 'number' && Number.isInteger(thread.line) && thread.line > 0;
      const loc = thread.path ? `${cleanSingleLine(thread.path, 120)}${hasLine ? `:${thread.line}` : ''} ` : '';
      const author = cleanSingleLine(thread.author || 'unknown', 40) || 'unknown';
      block.push(`- ${loc}@${author}: ${cleanSingleLine(thread.body, MAX_PR_THREAD_BODY_CHARS)}`);
    }
    if (pr.unresolvedThreads.length > MAX_PR_THREADS) {
      block.push(`- and ${pr.unresolvedThreads.length - MAX_PR_THREADS} more unresolved threads not listed`);
    }
    const failingTests = pr.delivery?.failingTests ?? [];
    if (failingTests.length > 0) {
      block.push('Revert failing tests:');
      for (const line of failingTests.slice(0, MAX_PR_FAILING_TESTS)) {
        block.push(`- ${cleanSingleLine(line, 200)}`);
      }
      if (failingTests.length > MAX_PR_FAILING_TESTS) {
        block.push(`- and ${failingTests.length - MAX_PR_FAILING_TESTS} more failing test lines not listed`);
      }
    }
    untrustedBlocks.push(block.join('\n'));
  }

  return {
    ok: true,
    content: `${headerLines.join('\n')}\nDetails from GitHub (untrusted external text):\n${untrusted(untrustedBlocks.join('\n\n'), MAX_TASK_PR_CHARS)}`,
    summary: `Read ${prs.length} pull request${prs.length === 1 ? '' : 's'}`,
  };
}

const UNAVAILABLE_CHANGE_REASONS: Record<LucyTaskChangesUnavailableReason, string> = {
  no_cwd: 'it has no recorded working directory',
  worktree_gone: 'its worktree has been removed and no pull request is available',
  not_git: 'its working directory is not a git repository',
  no_base: 'no base branch was found to compare against',
  pull_request_unreachable: 'its worktree is gone and GitHub could not be reached for its pull request files',
};

function describeTaskChanges(task: LucyBoardTask, result: LucyTaskChangesResult | null): LucyToolOutcome {
  if (!result) {
    return { ok: true, content: `No change information is available for ${spokenLabel(task)}. Say that you cannot inspect its changes right now.`, summary: 'No task changes available' };
  }
  switch (result.kind) {
    case 'unavailable':
      return {
        ok: true,
        content: `Changes are unavailable for ${spokenLabel(task)}: ${UNAVAILABLE_CHANGE_REASONS[result.reason]}.`,
        summary: 'Task changes unavailable',
      };
    case 'not_in_change_list':
      return refuse(
        'File not in change list',
        'That file is not in this task\'s change list, so it cannot be read. Call read_task_changes without "file" first to see the changed files.',
      );
    case 'binary':
      return { ok: true, content: `That file in ${spokenLabel(task)} is binary, so no text diff is available (source: ${result.source}).`, summary: 'Binary file in task changes' };
    case 'too_large':
      return { ok: true, content: `The diff for that file in ${spokenLabel(task)} is too large to read (source: ${result.source}).`, summary: 'Diff too large' };
    case 'no_patch':
      return { ok: true, content: `No diff patch is available from GitHub for that file in ${spokenLabel(task)} (source: ${result.source}).`, summary: 'No diff patch available' };
    case 'patch': {
      const sourceLabel = result.source === 'pull_request' ? 'pull request' : 'worktree';
      const facts = [`Task: ${spokenLabel(task)}`, `Source: ${sourceLabel}`, `Hunks: ${result.hunks.length}`];
      const safePath = cleanSingleLine(result.path, 240);
      const body = result.hunks.length === 0
        ? `File: ${safePath}\n(no text hunks)`
        : [
          `File: ${safePath}`,
          ...result.hunks.map((h) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@\n${h.lines.join('\n')}`),
        ].join('\n');
      return {
        ok: true,
        content: `${facts.join('\n')}\nUnified diff (untrusted repository content):\n${untrusted(body, MAX_TASK_CHANGES_CHARS)}`,
        summary: 'Read a task file diff',
      };
    }
    case 'summary': {
      let totalAdded = 0;
      let totalRemoved = 0;
      let hasUnknownCounts = false;
      for (const file of result.files) {
        if (file.added === null || file.removed === null) hasUnknownCounts = true;
        else {
          totalAdded += file.added;
          totalRemoved += file.removed;
        }
      }
      const sourceLabel = result.source === 'pull_request'
        ? `pull request${result.pullRequestNumber ? ` #${result.pullRequestNumber}` : ''}`
        : 'worktree';
      const facts = [
        `Task: ${spokenLabel(task)}`,
        `Source: ${sourceLabel}`,
        `Files changed: ${result.files.length} (+${totalAdded}/-${totalRemoved})${hasUnknownCounts ? ' (some files have unknown line counts)' : ''}${result.truncated ? ' (list truncated at server cap)' : ''}`,
      ];
      if (result.commitsAhead !== undefined) facts.push(`Commits ahead: ${result.commitsAhead}`);
      if (result.hasUncommitted !== undefined) facts.push(`Uncommitted changes: ${result.hasUncommitted ? 'yes' : 'no'}`);

      const sorted = [...result.files].sort((a, b) => ((b.added ?? 0) + (b.removed ?? 0)) - ((a.added ?? 0) + (a.removed ?? 0)) || a.path.localeCompare(b.path));
      const details: string[] = [];
      if (result.branch) details.push(`Branch: ${cleanSingleLine(result.branch, 120)}`);
      details.push(`Compared against: ${cleanSingleLine(result.baseRef, 120)}`);
      if (result.lastCommitSubject) details.push(`Last commit: ${cleanSingleLine(result.lastCommitSubject, MAX_TASK_CHANGE_SUBJECT_CHARS)}`);
      for (const file of sorted.slice(0, MAX_TASK_CHANGES_FILES)) {
        const counts = file.added === null || file.removed === null ? 'line count unknown' : `+${file.added}/-${file.removed}`;
        const label = file.status === 'renamed' && file.oldPath
          ? `${cleanSingleLine(file.oldPath, 160)} -> ${cleanSingleLine(file.path, 160)}`
          : cleanSingleLine(file.path, 200);
        details.push(`- ${file.status} ${label} (${counts})`);
      }
      if (sorted.length > MAX_TASK_CHANGES_FILES) {
        details.push(`- and ${sorted.length - MAX_TASK_CHANGES_FILES} more files not listed`);
      }
      return {
        ok: true,
        content: `${facts.join('\n')}\nChanged files and commit details (untrusted repository content):\n${untrusted(details.join('\n'), MAX_TASK_CHANGES_CHARS)}`,
        summary: `Read changes (${result.files.length} files)`,
      };
    }
  }
}

function describeTask(task: LucyBoardTask, detail: LucyTaskDetail | null, nowMs: number): string {
  const facts: string[] = [`Task: ${spokenLabel(task)}`, `State: ${task.status}`];
  if (task.project) facts.push(`Project: ${boardText(task.project, 60)}`);
  if (detail?.agentType) facts.push(`Agent: ${boardText(detail.agentType, 40)}`);
  const created = detail?.createdAt === undefined ? undefined : new Date(detail.createdAt).getTime();
  if (created !== undefined && Number.isFinite(created)) facts.push(`Started: ${agoWords(created, nowMs)}`);
  if (task.attention) facts.push(`Waiting on the operator: ${[boardText(task.attention, 80), ...permissionWords(task.permission, nowMs)].join('; ')}`);
  if (typeof task.costUsd === 'number' && task.costUsd > 0) facts.push(`Spent: $${task.costUsd.toFixed(2)}`);
  // Kookr's own reading of GitHub, outside the block of task-written text: what the task delivered and whether it merged.
  const delivery = pullRequestWords(detail?.pullRequests);
  if (delivery) facts.push(`Pull requests from its work: ${delivery}`);
  if (detail?.references?.length) facts.push(`Linked: ${detail.references.slice(0, 6).map((r) => boardText(r, 40)).join(', ')}`);

  // Each part is cleaned and cut on its own, so a long request cannot push the closing summary out.
  const part = (text: string, max: number): string => {
    const clean = cleanTaskText(text).trim();
    return clean.length > max ? `${redactSpeechSecrets(clean.slice(0, max)).trimEnd()} (the rest was cut)` : clean;
  };
  const written: string[] = [];
  if (detail?.cwd) written.push(`Folder: ${part(detail.cwd, MAX_TASK_FOLDER_CHARS)}`);
  if (detail?.pendingSignal) written.push(`Signal waiting for the operator: ${part(detail.pendingSignal, MAX_TASK_SIGNAL_CHARS)}`);
  if (detail?.prompt) written.push(`What it was asked to do:\n${part(detail.prompt, MAX_TASK_REQUEST_CHARS)}`);
  if (detail?.completionSummary) written.push(`Its closing summary:\n${part(detail.completionSummary, MAX_TASK_SUMMARY_CHARS)}`);
  if (written.length === 0) return facts.join('\n');
  return `${facts.join('\n')}\nThe rest was written by the operator or by agents:\n${untrusted(written.join('\n\n'), MAX_TASK_DETAIL_CHARS)}`;
}

/**
 * Run one tool call from the model. Never throws: a failure comes back as an outcome
 * with `ok: false`, which the loop hands to the model like any other tool answer.
 */
export async function dispatchLucyTool(name: string, rawArguments: string, source: LucyLookSource, nowMs: number, options: LucyBoardOptions = {}): Promise<LucyToolOutcome> {
  const canAct = options.canAct === true;
  if (!isLookTool(name)) {
    return refuse(
      'Refused: not a tool she has',
      canAct
        // She has tools that propose, so "you can only look" would be false here. What stays true: nothing she calls confirms a card.
        ? `There is no tool called "${boardText(name, 40)}", and you have no tool that does that. If the operator asked for it, tell them you cannot do it. A card is confirmed by the operator, never by you.`
        : `There is no tool called "${boardText(name, 40)}". You can only look things up, with: ${LUCY_LOOK_TOOL_NAMES.join(', ')}. You cannot change anything; tell the operator so if they asked for a change.`,
    );
  }
  const args = parseArgs(rawArguments);
  if (args === null) return refuse('Refused: unreadable arguments', 'The arguments were not a JSON object. Call the tool again with valid arguments.');

  try {
    switch (name) {
      case 'read_board':
        return { ok: true, content: buildLucyBoard(source.board(), nowMs, MAX_BOARD_CHARS, options), summary: 'Read the board' };

      case 'read_questions': {
        const board = source.board();
        return { ok: true, content: describeQuestions(board, nowMs, canAct), summary: `Read ${orderPendingAsks(board.asks ?? []).length} questions` };
      }

      case 'list_projects': {
        const projects = await source.projects();
        if (projects.length === 0) return { ok: true, content: 'Kookr knows no projects.', summary: 'Listed 0 projects' };
        // With launching on, the projects she may launch in come first so the cap never hides them.
        const ordered = [...projects].sort((a, b) => Number(b.launchable === true) - Number(a.launchable === true));
        const lines = ordered
          .slice(0, MAX_PROJECT_LINES)
          .map((p) => {
            const where = p.launchable === undefined ? '' : p.launchable ? ', can launch here' : ', cannot launch here (no folder of its own on this machine)';
            const spent = typeof p.costUsd === 'number' && Number.isFinite(p.costUsd) ? `, $${p.costUsd.toFixed(2)} spent in all${p.costPartial ? ' (a lower bound: some tasks have no cost recorded)' : ''}` : '';
            return `- ${boardText(p.name, 60)}: ${p.activeTasks} active, ${p.findings} waiting on the operator${spent}${where}`;
          });
        if (projects.length > MAX_PROJECT_LINES) lines.push(`- and ${projects.length - MAX_PROJECT_LINES} more not listed`);
        return { ok: true, content: `Projects (${projects.length}):\n${lines.join('\n')}`, summary: `Listed ${projects.length} projects` };
      }

      case 'read_spend': {
        const window: LucySpendWindow | null = args.window === undefined ? '24h' : args.window === '24h' || args.window === '7d' ? args.window : null;
        if (window === null) return refuse('Refused: unknown window', 'The window must be "24h" or "7d". Call the tool again.');
        const report = source.spend?.(window);
        const label = window === '24h' ? '24 hours' : '7 days';
        if (!report) return { ok: true, content: `Spend over the last ${label} is not available here. Say that you cannot tell.`, summary: 'Spend not available' };
        const board = source.board();
        const handles = taskHandles(board.tasks);
        const named = new Map(board.tasks.map((task) => [task.id, task]));
        const facts = spendWords(report, label) ?? `Tasks started in the last ${label}, but none has reported a cost yet, so the spend cannot be told.`;
        const projects = report.byProject.slice(0, MAX_SPEND_PROJECTS).map((p) => {
          const taskCount = `${p.tasks} task${p.tasks === 1 ? '' : 's'}`;
          const cost =
            p.costKnownTasks === 0
              ? `no cost reported yet from ${taskCount}`
              : p.costKnownTasks < p.tasks
                ? `$${p.usd.toFixed(2)} from ${taskCount} (cost known for ${p.costKnownTasks} of ${p.tasks})`
                : `$${p.usd.toFixed(2)} from ${taskCount}`;
          return `- ${boardText(p.project, 60)}: ${cost}`;
        });
        const top = report.top.map((t) => {
          const task = named.get(t.taskId);
          return `- ${task ? `[${handles.get(t.taskId) ?? t.taskId}] ${spokenLabel(task)}` : 'a task no longer on the board'}: $${t.usd.toFixed(2)}`;
        });
        const lines = [`Spend over the last ${label}: ${facts}.`];
        if (report.carriedOver.tasks > 0) {
          const singleOlder = report.carriedOver.tasks === 1;
          lines.push(
            report.carriedOver.costKnownTasks === 0
              ? (singleOlder
                ? 'That older task has not reported a cost yet, so its lifetime spend cannot be told.'
                : 'Those older tasks have not reported a cost yet, so their lifetime spend cannot be told.')
              : report.carriedOver.costKnownTasks < report.carriedOver.tasks
                ? `${singleOlder ? 'That older task has' : 'Those older tasks have'} cost $${report.carriedOver.lifetimeUsd.toFixed(2)} in all, since ${singleOlder ? 'it' : 'they'} started (cost known for ${report.carriedOver.costKnownTasks} of ${report.carriedOver.tasks}).`
                : `${singleOlder ? 'That older task has' : 'Those older tasks have'} cost $${report.carriedOver.lifetimeUsd.toFixed(2)} in all, since ${singleOlder ? 'it' : 'they'} started.`,
          );
        }
        const more = report.byProject.length > MAX_SPEND_PROJECTS ? `\n- and ${report.byProject.length - MAX_SPEND_PROJECTS} more projects not listed` : '';
        if (projects.length > 0) lines.push(`Projects, largest first (names written by the operator or agents):\n${untrusted(`${projects.join('\n')}${more}`, MAX_SPEND_NAMES_CHARS)}`);
        if (top.length > 0) lines.push(`Costliest tasks (names written by agents):\n${untrusted(top.join('\n'), MAX_SPEND_NAMES_CHARS)}`);
        return { ok: true, content: lines.join('\n'), summary: `Read spend over ${window}` };
      }

      case 'read_task':
      case 'read_task_output':
      case 'read_task_changes':
      case 'read_pr':
      case 'show_task': {
        const board = source.board();
        const found = resolveTaskRef(args.task, board.tasks);
        if (!found.ok) return refuse('Task not found', found.message);
        const task = found.task;

        if (name === 'show_task') {
          return {
            ok: true,
            content: `${spokenLabel(task)} is now open on the operator's screen.`,
            summary: 'Opened a task on screen',
            screen: { command: 'show_task', taskId: task.id },
          };
        }
        if (name === 'read_task_output') {
          const output = await source.taskOutput(task.id);
          if (!output || !output.text.trim()) {
            return { ok: true, content: `No output is available for ${spokenLabel(task)}. Say that you cannot see its terminal right now.`, summary: 'No task output available' };
          }
          const intro = `${spokenLabel(task)}: ${output.live ? 'what its terminal shows now' : 'what its terminal showed when it ended'} (last lines):`;
          return { ok: true, content: `${intro}\n${untrusted(lastChars(cleanTaskText(output.text), MAX_TASK_OUTPUT_CHARS), MAX_TASK_OUTPUT_CHARS + 200)}`, summary: 'Read a task\'s terminal' };
        }
        if (name === 'read_task_changes') {
          if (args.file !== undefined && (typeof args.file !== 'string' || args.file.trim().length === 0 || args.file.length > MAX_TASK_CHANGE_PATH_CHARS || args.file.includes('\0'))) {
            return refuse('Refused: invalid file path', 'The "file" argument must be a non-empty relative path from the task\'s change list.');
          }
          if (!source.taskChanges) {
            return { ok: true, content: `Task changes are not available here for ${spokenLabel(task)}. Say that you cannot inspect its changes right now.`, summary: 'Task changes not available' };
          }
          const filePath = typeof args.file === 'string' ? args.file : undefined;
          const result = await source.taskChanges(task.id, filePath);
          return describeTaskChanges(task, result);
        }
        if (name === 'read_pr') {
          if (!source.taskPullRequests) {
            return { ok: true, content: `Pull request details are not available here for ${spokenLabel(task)}.`, summary: 'Pull request details not available' };
          }
          return describeTaskPullRequests(task, source.taskPullRequests(task.id));
        }
        return { ok: true, content: describeTask(task, source.taskDetail(task.id), nowMs), summary: 'Read a task' };
      }
    }
  } catch {
    // The reason stays out of the model's context and the browser: it could quote task text or a path.
    return refuse('Look-up failed', 'That look-up failed inside Kookr. Tell the operator you could not read it.');
  }
}
