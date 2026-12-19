/**
 * Weekly wisdom distillation (issue #4316, slice M3): the source pool.
 *
 * The run reads three already-recorded sources, in this order, with bounded
 * counts, and turns them into one pool of short items that the drafting model
 * reads. Each item keeps a pointer a human can follow (`ref`), the unit of work
 * it came from when that is recorded (`task`), and a hash of its text, so the
 * later `run` step can check that a draft cites only real, unchanged items.
 *
 *  1. `agent-task-lessons`, the KB shelf of post-task lessons. Listed with
 *     `kb ls` (which applies the KB's quarantine), read from the KB root.
 *  2. Agent Notebook domain shelves. Project shelves (`<situation>@<slug>`)
 *     are skipped because they hold repo-specific notes, and `fleet-global`
 *     because it is written only by promotion from the other shelves.
 *  3. The KB `_wisdom` tier, read-only and low priority. All of its documents
 *     together count as one source (the package's DP-9 rule).
 *
 * Operator corrections are not a source: the only structured record Kookr
 * keeps is the task completion thumbs-down with a note, and the feedback
 * bundles also carry raw transcript slices. See docs/reference/wisdom-store.md.
 *
 * Task provenance. The package counts "different tasks" only from real `task`
 * labels, so nothing here invents one. A notebook entry gets the Kookr task id
 * that added it, from the `add` rows of the notebook usage log (Kookr sets
 * `NB_SESSION` to the task id). A KB lesson or a `_wisdom` document records no
 * task, so it gets none: it still counts as a source, but never as a task.
 */
import { createHash } from 'node:crypto';
import { redactPrefixedSecretsAndPem } from '../../shared/redact-secrets.js';

export type PoolSource = 'agent-task-lessons' | 'notebooks' | '_wisdom';
/** The package's source kinds that this run produces. */
export type PoolKind = 'lesson' | 'notebook' | 'wisdom-kb';

export interface PoolItem {
  /** Short id the drafter cites: L001 (lesson), N001 (notebook), W001 (_wisdom). */
  id: string;
  source: PoolSource;
  kind: PoolKind;
  /** Pointer a human can follow, e.g. `kb:agent-task-lessons/<file>` or `nb:<shelf>#<entry>`. */
  ref: string;
  /** Kookr task id that produced the item, when recorded. Never invented. */
  task?: string;
  text: string;
  /** sha256 of `text` after filtering, checked again by `run`. */
  sha256: string;
}

/** One document of a KB folder. */
export interface KbDoc {
  /** KB-relative path, e.g. `some-lesson.md`. */
  path: string;
  text: string;
  /** ISO time of the last change; newest documents are read first. */
  mtime: string;
}

export interface NotebookEntry {
  id: string;
  score: number;
  text: string;
}

export interface NotebookShelf {
  shelf: string;
  entries: NotebookEntry[];
}

/** Read access to the sources. Production reads the real ones; tests pass fixtures. */
export interface SourceReaders {
  lessons(): KbDoc[];
  notebooks(): NotebookShelf[];
  /** `<shelf>#<entry id>` → the task id that added the entry. */
  notebookTasks(): Map<string, string>;
  wisdomKb(): KbDoc[];
}

/** Collection bounds. The pool is read by a model, so it stays small. */
export const POOL_BOUNDS = {
  lessons: 120,
  notebookPerShelf: 10,
  notebooks: 250,
  wisdomKb: 30,
  /** Characters kept per item. */
  textChars: 700,
} as const;

/** Shelves that are not domain shelves although their name has no `@`. */
const NON_DOMAIN_SHELVES = new Set(['fleet-global']);

export function isDomainShelf(shelf: string): boolean {
  return !shelf.includes('@') && !NON_DOMAIN_SHELVES.has(shelf);
}

// ---------------------------------------------------------------------------
// Exclusion filters
// ---------------------------------------------------------------------------

/** Credentials and tokens. Matching text is dropped, never redacted and kept. */
const SECRET_PATTERNS: RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i,
  /\b(?:api[_-]?key|access[_-]?token|secret|password|passwd)\s*[:=]\s*['"]?[^\s'"]{8,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./,
];

/** Personal data: e-mail addresses and phone numbers. */
const PERSONAL_PATTERNS: RegExp[] = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/,
  /\+\d{1,3}[\s.-]?\(?\d{1,4}\)?(?:[\s.-]?\d{2,4}){2,}/,
];

/** Envelopes of messages between agents (teammate messages, task notifications). */
const AGENT_MESSAGE_PATTERNS: RegExp[] = [
  /<teammate-message\b/i,
  /<task-notification\b/i,
  /<agent-message\b/i,
  /\bSendMessage\s*\(/,
];

export type ExclusionReason = 'secret' | 'personal-data' | 'agent-message';

/** Why `text` must not enter the pool or the store, or null when it may. */
export function exclusionReason(text: string): ExclusionReason | null {
  if (SECRET_PATTERNS.some((re) => re.test(text))) return 'secret';
  // The shared vendor-token list knows prefixes the list above does not
  // (Stripe, GitLab, Hugging Face, npm, PyPI, Docker, Google, Telegram).
  if (redactPrefixedSecretsAndPem(text) !== text) return 'secret';
  if (PERSONAL_PATTERNS.some((re) => re.test(text))) return 'personal-data';
  if (AGENT_MESSAGE_PATTERNS.some((re) => re.test(text))) return 'agent-message';
  return null;
}

/** Home directories name a person: `/home/<user>/x` becomes `~/x`. */
export function redactHomePaths(text: string): string {
  return text.replace(/(?:\/home|\/Users)\/[A-Za-z0-9._-]+(?=\/|\b)/g, '~');
}

/**
 * Text that names one repository, issue or file is repo-specific, not general
 * judgment: an `owner/repo` slug, an issue or PR number, or a source path.
 */
const REPO_SPECIFIC_PATTERNS: RegExp[] = [
  /\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+/,
  /(?:^|\s)#\d{2,}\b/,
  /\bgithub\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/,
  /\b(?:src|lib|bin|scripts|test|tests|docs|plugin)\/[A-Za-z0-9_./-]+\.[a-z]{1,5}\b/,
];

export function looksRepoSpecific(text: string): boolean {
  return REPO_SPECIFIC_PATTERNS.some((re) => re.test(text));
}

// ---------------------------------------------------------------------------
// Pool
// ---------------------------------------------------------------------------

export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Item text as stored in the pool: home paths redacted, whitespace folded, bounded. */
export function poolText(raw: string): string {
  const folded = redactHomePaths(raw).replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return folded.length > POOL_BOUNDS.textChars ? `${folded.slice(0, POOL_BOUNDS.textChars - 1)}…` : folded;
}

/** Strip a leading YAML frontmatter block. */
function stripFrontmatter(text: string): string {
  const m = /^﻿?---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return m ? text.slice(m[0].length) : text;
}

/** `status:` from a document's frontmatter, if any. */
function frontmatterStatus(text: string): string | null {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return null;
  const s = /^status:\s*["']?([A-Za-z_-]+)/m.exec(m[1] ?? '');
  return s ? (s[1] ?? null) : null;
}

export interface PoolResult {
  items: PoolItem[];
  /** Items read from each source, before the exclusion filters. */
  scanned: Record<PoolSource, number>;
  /** Items dropped by the exclusion filters, per reason. */
  excluded: Record<ExclusionReason, number>;
  errors: string[];
}

const byNewest = (a: KbDoc, b: KbDoc) => (a.mtime < b.mtime ? 1 : a.mtime > b.mtime ? -1 : a.path.localeCompare(b.path));

/** Item text for a KB document, or null when it is not a candidate. */
function lessonText(doc: KbDoc): string {
  return stripFrontmatter(doc.text);
}

function wisdomKbText(doc: KbDoc): string | null {
  // Only active _wisdom documents; the rest are superseded or quarantined.
  const status = frontmatterStatus(doc.text);
  if (status !== null && status !== 'active') return null;
  return stripFrontmatter(doc.text);
}

/**
 * Build the pool from the readers. A reader that throws is recorded in
 * `errors` and its source contributes nothing, so one broken source never
 * stops the run.
 */
export function buildPool(readers: SourceReaders): PoolResult {
  const scanned: Record<PoolSource, number> = { 'agent-task-lessons': 0, notebooks: 0, _wisdom: 0 };
  const excluded: Record<ExclusionReason, number> = { secret: 0, 'personal-data': 0, 'agent-message': 0 };
  const errors: string[] = [];
  const items: PoolItem[] = [];

  const add = (prefix: string, n: number, source: PoolSource, kind: PoolKind, ref: string, raw: string, task?: string) => {
    scanned[source] += 1;
    const reason = exclusionReason(raw);
    if (reason) {
      excluded[reason] += 1;
      return false;
    }
    const text = poolText(raw);
    if (text === '') return false;
    items.push({ id: `${prefix}${String(n).padStart(3, '0')}`, source, kind, ref, ...(task ? { task } : {}), text, sha256: sha256(text) });
    return true;
  };

  const attempt = <T>(label: string, fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch (err) {
      errors.push(`${label}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`);
      return fallback;
    }
  };

  // 1. agent-task-lessons, newest first.
  const lessons = attempt('agent-task-lessons', () => readers.lessons(), [] as KbDoc[])
    .filter((d) => d.path.toLowerCase() !== 'readme.md')
    .sort(byNewest)
    .slice(0, POOL_BOUNDS.lessons);
  let n = 0;
  for (const doc of lessons) if (add('L', n + 1, 'agent-task-lessons', 'lesson', `kb:agent-task-lessons/${doc.path}`, lessonText(doc))) n += 1;

  // 2. Notebook domain shelves: per shelf, entries with a recorded task first, then by score.
  const tasks = attempt('notebook usage log', () => readers.notebookTasks(), new Map<string, string>());
  const shelves = attempt('notebooks', () => readers.notebooks(), [] as NotebookShelf[])
    .filter((s) => isDomainShelf(s.shelf))
    .sort((a, b) => a.shelf.localeCompare(b.shelf));
  n = 0;
  let notebookCount = 0;
  for (const shelf of shelves) {
    const ranked = [...shelf.entries].sort((a, b) => {
      const ta = tasks.has(`${shelf.shelf}#${a.id}`) ? 1 : 0;
      const tb = tasks.has(`${shelf.shelf}#${b.id}`) ? 1 : 0;
      return tb - ta || b.score - a.score || a.id.localeCompare(b.id);
    });
    for (const entry of ranked.slice(0, POOL_BOUNDS.notebookPerShelf)) {
      if (notebookCount >= POOL_BOUNDS.notebooks) break;
      const key = `${shelf.shelf}#${entry.id}`;
      if (add('N', n + 1, 'notebooks', 'notebook', `nb:${key}`, entry.text, tasks.get(key))) n += 1;
      notebookCount += 1;
    }
  }

  // 3. _wisdom, newest first, low priority.
  const wisdom = attempt('_wisdom', () => readers.wisdomKb(), [] as KbDoc[]).sort(byNewest);
  n = 0;
  let wisdomCount = 0;
  for (const doc of wisdom) {
    if (wisdomCount >= POOL_BOUNDS.wisdomKb) break;
    const text = wisdomKbText(doc);
    if (text === null) continue;
    wisdomCount += 1;
    if (add('W', n + 1, '_wisdom', 'wisdom-kb', `kb:_wisdom/${doc.path}`, text)) n += 1;
  }

  return { items, scanned, excluded, errors };
}

/**
 * Re-read the items a draft cites and check each one still exists with the
 * same text. Returns the refs that are gone or changed.
 */
export function staleItems(cited: PoolItem[], readers: SourceReaders): string[] {
  if (cited.length === 0) return [];
  const current = new Map<string, string>();
  const need = new Set(cited.map((i) => i.source));
  const safe = <T>(fn: () => T, fallback: T): T => {
    try {
      return fn();
    } catch {
      return fallback;
    }
  };
  if (need.has('agent-task-lessons')) {
    for (const d of safe(() => readers.lessons(), [])) current.set(`kb:agent-task-lessons/${d.path}`, sha256(poolText(lessonText(d))));
  }
  if (need.has('notebooks')) {
    for (const s of safe(() => readers.notebooks(), [])) for (const e of s.entries) current.set(`nb:${s.shelf}#${e.id}`, sha256(poolText(e.text)));
  }
  if (need.has('_wisdom')) {
    for (const d of safe(() => readers.wisdomKb(), [])) {
      const t = wisdomKbText(d);
      if (t !== null) current.set(`kb:_wisdom/${d.path}`, sha256(poolText(t)));
    }
  }
  return cited.filter((i) => current.get(i.ref) !== i.sha256).map((i) => i.ref);
}

/**
 * Parse the notebook usage log (tab-separated: time, shelf, op, status, ms,
 * session, entry id, ...) into `<shelf>#<entry id>` → task. Only accepted
 * `add` rows count; `-` or a blank session means no task.
 */
export function parseNotebookUsageLog(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split('\n')) {
    const cols = line.split('\t');
    if (cols.length < 7 || cols[2] !== 'add' || cols[3] !== 'ok') continue;
    const shelf = cols[1]?.trim() ?? '';
    const session = cols[5]?.trim() ?? '';
    const id = cols[6]?.trim() ?? '';
    if (!shelf || !id || !session || session === '-') continue;
    // The first add of an entry is the task that wrote it.
    const key = `${shelf}#${id}`;
    if (!out.has(key)) out.set(key, session);
  }
  return out;
}
