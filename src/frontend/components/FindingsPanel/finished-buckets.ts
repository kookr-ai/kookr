// Pure helpers for I-03 Finished View & Signal Cards:
// age-bucket grouping, freshness cues, merged-task detection, safe multi-select,
// and keyboard target guards. No JSX or store access so everything is trivial to unit-test.

import type { AgentState } from '../../../shared/protocol.js';
import type { TaskGitHub } from '../../store/store-types.js';

export type AgeBucketId = 'recent-15m' | 'recent-1h' | 'today' | 'older';

export type TaskGithubState = Partial<Pick<TaskGitHub, 'prs'>>;

export interface AgeBucketGroup<T> {
  id: AgeBucketId;
  heading: string;
  items: T[];
}

export interface FreshnessCue {
  label: string;
  srLabel: string;
  stale: boolean;
}

export const AGE_BUCKET_ORDER: readonly AgeBucketId[] = [
  'recent-15m',
  'recent-1h',
  'today',
  'older',
];

export const AGE_BUCKET_HEADINGS: Record<AgeBucketId, string> = {
  'recent-15m': '< 15 MINUTES',
  'recent-1h': 'LAST HOUR',
  today: 'TODAY',
  older: 'OLDER',
};

const FIFTEEN_MINUTES_MS = 15 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;
const ONE_DAY_MS = 24 * 60 * 60_000;
const STALE_FRESHNESS_MS = 2 * 60_000;

function parseIsoMs(iso: string | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function formatCompactDuration(ms: number): string {
  const mins = Math.floor(ms / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  const days = Math.floor(hrs / 24);
  return `${days}d`;
}

function formatHumanDuration(ms: number): string {
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'less than 1 minute';
  if (mins === 1) return '1 minute';
  if (mins < 60) return `${mins} minutes`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) {
    const hrWord = hrs === 1 ? '1 hour' : `${hrs} hours`;
    if (remMins === 0) return hrWord;
    return `${hrWord} ${remMins === 1 ? '1 minute' : `${remMins} minutes`}`;
  }
  const days = Math.floor(hrs / 24);
  return days === 1 ? '1 day' : `${days} days`;
}

/**
 * Classify a finished task timestamp into one of four age buckets.
 * Uses rolling 24 hours for `today` so grouping is timezone-stable and matches
 * late-night finishes (e.g., 23:40 viewed at 01:43). Missing or invalid
 * timestamps fall into `older`.
 */
export function classifyAgeBucket(
  finishedAtIso: string | undefined,
  nowMs: number = Date.now(),
): AgeBucketId {
  const finishedMs = parseIsoMs(finishedAtIso);
  if (finishedMs === null) return 'older';
  const ageMs = nowMs - finishedMs;
  if (ageMs < FIFTEEN_MINUTES_MS) return 'recent-15m';
  if (ageMs < ONE_HOUR_MS) return 'recent-1h';
  if (ageMs < ONE_DAY_MS) return 'today';
  return 'older';
}

/**
 * Partition items into age buckets in canonical order (`< 15 MINUTES`,
 * `LAST HOUR`, `TODAY`, `OLDER`), omitting empty buckets and preserving the
 * caller's relative order within each bucket.
 */
export function groupByAgeBucket<T extends { finishedAt?: string }>(
  items: readonly T[],
  nowMs: number = Date.now(),
): AgeBucketGroup<T>[] {
  const buckets = new Map<AgeBucketId, T[]>();
  for (const id of AGE_BUCKET_ORDER) {
    buckets.set(id, []);
  }
  for (const item of items) {
    const bucketId = classifyAgeBucket(item.finishedAt, nowMs);
    buckets.get(bucketId)!.push(item);
  }
  const groups: AgeBucketGroup<T>[] = [];
  for (const id of AGE_BUCKET_ORDER) {
    const bucketItems = buckets.get(id)!;
    if (bucketItems.length > 0) {
      groups.push({
        id,
        heading: AGE_BUCKET_HEADINGS[id],
        items: bucketItems,
      });
    }
  }
  return groups;
}

/**
 * Produce a freshness clock cue (`stale · Nm`) with a screen-reader label so
 * staleness is conveyed by shape and text, never by color alone.
 */
export function computeFreshnessCue(
  iso: string | undefined,
  nowMs: number = Date.now(),
): FreshnessCue | null {
  const parsedMs = parseIsoMs(iso);
  if (parsedMs === null) return null;
  const ageMs = Math.max(0, nowMs - parsedMs);
  if (ageMs < STALE_FRESHNESS_MS) {
    const label = ageMs < 60_000 ? 'fresh · <1m' : 'fresh · 1m';
    const srLabel = `Updated ${formatHumanDuration(ageMs)} ago`;
    return { label, srLabel, stale: false };
  }
  return {
    label: `stale · ${formatCompactDuration(ageMs)}`,
    srLabel: `Stale: last updated ${formatHumanDuration(ageMs)} ago`,
    stale: true,
  };
}

/**
 * Return true when a task represents a merged delivery — used by `Select merged`.
 * Checks linked PR merged/landed state, `reapOutcome === 'delivered_then_hung'`,
 * and non-empty `completionDigest.mergeCommit`.
 */
export function isMergedTask(
  agent: AgentState,
  githubState?: TaskGithubState,
): boolean {
  if (agent.reapOutcome === 'delivered_then_hung') return true;
  if (typeof agent.completionDigest?.mergeCommit === 'string' && agent.completionDigest.mergeCommit.trim().length > 0) {
    return true;
  }
  const prs = githubState?.prs;
  if (!prs || prs.length === 0) return false;
  return prs.some(
    (pr) =>
      pr.status === 'merged'
      || pr.delivery?.stage === 'in-staging'
      || pr.delivery?.stage === 'on-main',
  );
}

/**
 * Immutably toggle a task ID in a multi-select set (always returns a new Set).
 */
export function toggleMultiSelectId(
  current: ReadonlySet<string>,
  taskId: string,
): Set<string> {
  const next = new Set(current);
  if (next.has(taskId)) {
    next.delete(taskId);
  } else {
    next.add(taskId);
  }
  return next;
}

/**
 * Return true when a keyboard event originated inside an editable control or
 * xterm surface where single-key shortcuts must be suppressed.
 */
export function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  const ce = target.getAttribute('contenteditable');
  if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  if (target.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], .xterm, .terminal-xterm, [role="textbox"]')) {
    return true;
  }
  return false;
}

/**
 * Stable row identifier for finished tasks, preferring `taskId` when present.
 */
export function finishedTaskKey(agent: Pick<AgentState, 'agentId' | 'taskId'>): string {
  return agent.taskId ?? agent.agentId;
}

/**
 * Extract a concise HH:MM local time string for right-aligned card meta.
 */
export function formatShortClockTime(iso: string | undefined): string {
  const ms = parseIsoMs(iso);
  if (ms === null) return '';
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}
