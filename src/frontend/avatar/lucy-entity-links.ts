/**
 * Tasks and pull requests named in one of Lucy's replies, found so the thread can show them as buttons.
 *
 *  - A task is found by its exact name (any case, whole words, at least {@link MIN_TASK_NAME_CHARS} characters).
 *    A name that more than one task carries is left as plain text: a link to the wrong task is worse than none.
 *  - A pull request is found by "PR #123", and only when exactly one pull request on the board has that number.
 *
 * Everything here is pure: the caller renders each segment as a React element, never as markup from the text.
 */
import type { AgentState } from '../../shared/contracts/agent-state.js';
import type { TaskGitHub } from '../store/store-types.js';
import { isOpenableUrl } from './ask-links.js';

/** Shorter names ("fix", "api") match too many ordinary words. */
export const MIN_TASK_NAME_CHARS = 4;

export type EntitySegment =
  | { kind: 'text'; text: string }
  | { kind: 'task'; text: string; taskId: string }
  | { kind: 'pr'; text: string; url: string };

export interface EntityIndex {
  /** Lower-cased task name to the one task that has it. Names shared by two tasks are absent. */
  tasks: ReadonlyMap<string, string>;
  /** Pull request number to the URL of the one pull request that has it. Numbers used twice are absent. */
  prs: ReadonlyMap<number, string>;
  /** Matches any indexed task name or "PR #n", longest name first; null when nothing is indexed. */
  pattern: RegExp | null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Index the board's task names and pull requests for {@link splitEntities}. */
export function buildEntityIndex(
  agents: readonly Pick<AgentState, 'taskId' | 'taskName'>[],
  githubState: Readonly<Record<string, Pick<TaskGitHub, 'prs'>>>,
): EntityIndex {
  const idsByName = new Map<string, Set<string>>();
  for (const agent of agents) {
    const name = agent.taskName?.trim().toLowerCase();
    if (!agent.taskId || !name || name.length < MIN_TASK_NAME_CHARS) continue;
    const ids = idsByName.get(name) ?? new Set<string>();
    ids.add(agent.taskId);
    idsByName.set(name, ids);
  }
  const tasks = new Map<string, string>();
  for (const [name, ids] of idsByName) if (ids.size === 1) tasks.set(name, [...ids][0]);

  const urlsByNumber = new Map<number, Set<string>>();
  for (const github of Object.values(githubState)) {
    for (const pr of github.prs) {
      const urls = urlsByNumber.get(pr.ref.number) ?? new Set<string>();
      urls.add(pr.ref.url);
      urlsByNumber.set(pr.ref.number, urls);
    }
  }
  const prs = new Map<number, string>();
  for (const [number, urls] of urlsByNumber) {
    const url = urls.size === 1 ? [...urls][0] : '';
    if (isOpenableUrl(url)) prs.set(number, url);
  }

  const alternatives = [...tasks.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  if (prs.size > 0) alternatives.push('PR #\\d+');
  const pattern = alternatives.length === 0
    ? null
    : new RegExp(`(?<![\\w])(?:${alternatives.join('|')})(?![\\w])`, 'gi');
  return { tasks, prs, pattern };
}

/** Cut `text` into plain text, task names and pull request mentions, in order. */
export function splitEntities(text: string, index: EntityIndex): EntitySegment[] {
  if (!index.pattern) return [{ kind: 'text', text }];
  const out: EntitySegment[] = [];
  let last = 0;
  for (const match of text.matchAll(index.pattern)) {
    const start = match.index ?? 0;
    const found = match[0];
    let segment: EntitySegment | null = null;
    const prNumber = /^PR #(\d+)$/i.exec(found)?.[1];
    if (prNumber !== undefined) {
      const url = index.prs.get(Number(prNumber));
      if (url) segment = { kind: 'pr', text: found, url };
    } else {
      const taskId = index.tasks.get(found.toLowerCase());
      if (taskId) segment = { kind: 'task', text: found, taskId };
    }
    if (!segment) continue;
    if (start > last) out.push({ kind: 'text', text: text.slice(last, start) });
    out.push(segment);
    last = start + found.length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out.length === 0 ? [{ kind: 'text', text }] : out;
}
