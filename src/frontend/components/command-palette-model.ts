/**
 * Pure matching, ranking, scoping, and repository normalization helpers for the
 * 2-pane Raycast-grade Command Bus (I-04).
 *
 * Supports explicit scope prefixes:
 * - `@` Repositories (owner prefix stripped, local+remote entries deduplicated,
 *       collision-free 2-letter monogram + deterministic hue)
 * - `#` Tasks
 * - `:` PRs
 * - `/` Playbooks
 * - `>` Verbs / Actions
 *
 * Empty unprefixed queries preserve browse mode (categorized actions only).
 * Unprefixed typed queries search across every category simultaneously.
 */

/** A section bucket for browse mode. `task` actions float to the top. */
export type CommandSection = 'task' | 'lucy' | 'view' | 'tools' | 'session';

/** Explicit Command Bus scope activated by a leading prefix character. */
export type CommandScope = 'all' | 'repos' | 'tasks' | 'prs' | 'playbooks' | 'verbs';

export interface CommandScopeMeta {
  scope: Exclude<CommandScope, 'all'>;
  prefix: '@' | '#' | ':' | '/' | '>';
  label: string;
  header: string;
}

export const COMMAND_SCOPES: readonly CommandScopeMeta[] = [
  { scope: 'repos', prefix: '@', label: 'Repos', header: 'Active repositories · owner prefix stripped' },
  { scope: 'tasks', prefix: '#', label: 'Tasks', header: 'Tasks' },
  { scope: 'prs', prefix: ':', label: 'PRs', header: 'Pull requests' },
  { scope: 'playbooks', prefix: '/', label: 'Playbooks', header: 'Playbooks' },
  { scope: 'verbs', prefix: '>', label: 'Verbs', header: 'Actions & verbs' },
] as const;

const PREFIX_TO_SCOPE: Record<string, Exclude<CommandScope, 'all'>> = {
  '@': 'repos',
  '#': 'tasks',
  ':': 'prs',
  '/': 'playbooks',
  '>': 'verbs',
};

export interface ParsedCommandQuery {
  scope: CommandScope;
  prefix: '@' | '#' | ':' | '/' | '>' | null;
  term: string;
  raw: string;
}

/**
 * Parse a raw Command Bus input string into its active scope prefix and search term.
 */
export function parseCommandQuery(raw: string): ParsedCommandQuery {
  const leadingTrimmed = raw.trimStart();
  const first = leadingTrimmed[0];
  const scope = first ? PREFIX_TO_SCOPE[first] : undefined;
  if (scope) {
    const rest = leadingTrimmed.slice(1);
    if (first === '/') {
      const trimmedRest = rest.trim();
      const withoutTrailingSlashes = trimmedRest.replace(/\/+$/, '');
      // Treat multi-segment paths like "/work/kookr" (or "/home/user/repo/") and
      // slash-only runs ("/", "//", "///") as unprefixed search terms, while
      // keeping trailing-slash playbook queries like "/foo/" in Playbooks scope.
      if (withoutTrailingSlashes.includes('/') || (trimmedRest.length > 0 && withoutTrailingSlashes === '')) {
        return {
          scope: 'all',
          prefix: null,
          term: raw.trim(),
          raw,
        };
      }
      return {
        scope,
        prefix: '/',
        term: withoutTrailingSlashes,
        raw,
      };
    }
    return {
      scope,
      prefix: first as '@' | '#' | ':' | '/' | '>',
      term: rest.trim(),
      raw,
    };
  }
  return {
    scope: 'all',
    prefix: null,
    term: raw.trim(),
    raw,
  };
}

export interface CommandAction {
  id: string;
  label: string;
  section: CommandSection;
  /** Optional plain-language description shown in the Quick-Peek pane. */
  description?: string;
  /** Extra terms that should match this action even if absent from the label. */
  keywords?: string[];
  /** Display-only shortcut hint (e.g. "Alt+T", "?"). Not bound here. */
  shortcut?: string;
  /** Small trailing badge — e.g. an attention dot or a finding count. */
  badge?: { text: string; tone: 'attention' | 'teal' };
  run: () => void;
}

export interface CommandTaskItem {
  taskId: string;
  /** Agent to select when chosen. */
  agentId: string;
  label: string;
  status?: string;
  /** Project label, shown as a dim suffix. */
  projectLabel?: string;
  /** Optional elapsed duration label (e.g. "32m"). */
  elapsedLabel?: string;
  /** Optional preview fields for the Quick-Peek pane. */
  cwd?: string;
  branch?: string;
  costUsd?: number;
  tokenSummary?: string;
  anomalySummary?: string;
}

export interface CommandFindingItem {
  /** Agent/finding to select when chosen. */
  agentId: string;
  taskId?: string | null;
  label: string;
  severity: string;
  type: string;
  projectLabel?: string;
  explanation?: string;
}

export interface CommandProjectItem {
  /** Project id to select when chosen. */
  projectId: string;
  label: string;
  activeAgents: number;
  findingCount: number;
  keywords?: string[];
  /** Optional live metrics for the Quick-Peek pane (omitted metrics stay blank, never fabricated). */
  openPrCount?: number;
  spend7dUsd?: number;
  verifiedCount?: number;
  totalCompletedCount?: number;
  activeScheduleCount?: number;
  tokenSummary?: string;
}

export interface NormalizedCommandProject extends CommandProjectItem {
  /** Repository name with owner prefix / path stripped (e.g. "tactiswarm-jepa"). */
  displayName: string;
  /** Owner slug when parsed from a remote id (e.g. "jeanibarz"), or null for local paths. */
  owner: string | null;
  /** Number of source entries merged into this single row (1 when unique, >=2 when deduped). */
  mergedCount: number;
  /** Every original projectId collapsed into this row. */
  mergedProjectIds: string[];
  /** Muted secondary caption shown beside the repo name. */
  subLabel: string;
  /** Collision-free 2-character uppercase monogram badge. */
  monogram: string;
  /** Deterministic palette bucket index (0..7) for the monogram badge. */
  hueIndex: number;
}

export interface CommandPrItem {
  id: string;
  number: number;
  title: string;
  repoLabel: string;
  state: 'failing' | 'conflict' | 'reviewing' | 'billing-ci' | 'open' | 'merged' | 'closed';
  url?: string;
  branch?: string;
  detail?: string;
  mergeable?: string;
  reviewDecision?: string;
  checksSummary?: string;
}

export interface CommandPlaybookItem {
  id: string;
  sourceCwd?: string;
  label: string;
  description?: string;
  tags?: string[];
  keywords?: string[];
  scope?: 'project' | 'user' | 'plugin';
  model?: string;
  checklistCount?: number;
  parameterCount?: number;
  cwd?: string;
}

export const COMMAND_SECTION_LABELS: Record<CommandSection, string> = {
  task: 'This task',
  lucy: 'Lucy',
  view: 'View',
  tools: 'Tools',
  session: 'Session',
};

/** Stable browse-mode order: task-scoped actions first. */
export const COMMAND_SECTION_ORDER: CommandSection[] = ['task', 'lucy', 'view', 'tools', 'session'];

/** A typed question is offered to Lucy as a last row from this many characters on (issue #4363). */
export const ASK_LUCY_MIN_CHARS = 3;

export interface ParsedRepoIdentity {
  name: string;
  owner: string | null;
  isRemote: boolean;
}

/**
 * Strip host, owner prefix, `.git` suffix, and leading directory paths from a
 * repository identifier or label while keeping the owner slug for sub-labels.
 */
export function stripRepoOwner(label: string, projectId?: string): ParsedRepoIdentity {
  const candidates = [projectId, label].filter((value): value is string => Boolean(value && value.trim()));

  for (const raw of candidates) {
    const cleaned = raw.trim().replace(/\.git$/i, '').replace(/\/+$/, '');
    // SSH remote: git@github.com:owner/repo
    const sshMatch = cleaned.match(/^[^@\s]+@[^:\s]+:([^/]+)\/([^/]+)$/);
    if (sshMatch) {
      return { owner: sshMatch[1], name: sshMatch[2], isRemote: true };
    }
    // Host-qualified remote: https://github.com/owner/repo or github.com/owner/repo
    const remoteMatch = cleaned.match(/^(?:https?:\/\/)?(?:github\.com|gitlab\.com|bitbucket\.org)\/([^/]+)\/([^/]+)$/i);
    if (remoteMatch) {
      return { owner: remoteMatch[1], name: remoteMatch[2], isRemote: true };
    }
    // Bare owner/repo slug (not starting with "/" or drive path)
    if (!cleaned.startsWith('/') && !cleaned.startsWith('~') && !/^[a-zA-Z]:/.test(cleaned)) {
      const bareMatch = cleaned.match(/^([^/\s]+)\/([^/\s]+)$/);
      if (bareMatch) {
        return { owner: bareMatch[1], name: bareMatch[2], isRemote: true };
      }
    }
  }

  // Fallback: local path or plain name — take basename of label (preferring non-path label).
  const source = (label || projectId || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const slashIdx = source.lastIndexOf('/');
  const basename = slashIdx >= 0 ? source.slice(slashIdx + 1) : source;
  return { owner: null, name: basename || source, isRemote: false };
}

function stableHash(value: string): number {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function monogramCandidates(name: string): string[] {
  const clean = name.toUpperCase();
  const lettersOnly = clean.replace(/[^A-Z0-9]/g, '');
  const parts = clean.split(/[^A-Z0-9]+/).filter(Boolean);
  const candidates: string[] = [];
  const push = (candidate: string) => {
    if (candidate.length === 2 && !candidates.includes(candidate)) candidates.push(candidate);
  };

  if (lettersOnly.length >= 2) push(lettersOnly.slice(0, 2));
  if (parts.length >= 2) push(parts[0][0] + parts[1][0]);
  if (lettersOnly.length >= 3) {
    for (let i = 2; i < lettersOnly.length; i++) {
      push(lettersOnly[0] + lettersOnly[i]);
    }
  }
  const first = lettersOnly[0] ?? 'R';
  for (const ch of '123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    push(first + ch);
  }
  return candidates;
}

export function assignMonogram(name: string, used: Set<string>): string {
  for (const candidate of monogramCandidates(name)) {
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  // Exhaust all remaining 2-character alphanumeric pairs (36*36 = 1,296)
  // before ever falling back beyond two characters.
  const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const seed = stableHash(name.toUpperCase());
  const total = alphabet.length * alphabet.length;
  for (let offset = 0; offset < total; offset++) {
    const idx = (seed + offset) % total;
    const candidate = alphabet[Math.floor(idx / alphabet.length)] + alphabet[idx % alphabet.length];
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  let suffix = 0;
  while (used.has(`R${suffix}`)) suffix += 1;
  const fallback = `R${suffix}`;
  used.add(fallback);
  return fallback;
}

interface RepoBucket {
  primary: CommandProjectItem;
  identity: ParsedRepoIdentity;
  mergedProjectIds: string[];
  keywords: Set<string>;
  activeAgents: number;
  findingCount: number;
  openPrCount?: number;
  spend7dUsd?: number;
  verifiedCount?: number;
  totalCompletedCount?: number;
  activeScheduleCount?: number;
  tokenSummary?: string;
}

/**
 * Strip owner prefixes, merge duplicate local + remote entries for the same
 * repository (e.g. `olympus-challenges` local path + GitHub remote → 1 row),
 * and assign deterministic collision-free 2-letter monograms.
 *
 * Two remote entries with different explicit owners and the same basename are
 * kept distinct so forks never collapse into each other.
 */
export function normalizeCommandProjects(projects: readonly CommandProjectItem[]): NormalizedCommandProject[] {
  const buckets: RepoBucket[] = [];

  for (const project of projects) {
    const identity = stripRepoOwner(project.label, project.projectId);
    const nameKey = identity.name.toLowerCase();

    const existing = buckets.find((bucket) => {
      if (bucket.identity.name.toLowerCase() !== nameKey) return false;
      // Merge identical owner+name remotes, or pair a local entry with a remote/local entry.
      if (!bucket.identity.owner || !identity.owner) return true;
      return bucket.identity.owner.toLowerCase() === identity.owner.toLowerCase();
    });

    if (!existing) {
      buckets.push({
        primary: project,
        identity,
        mergedProjectIds: [project.projectId],
        keywords: new Set([project.projectId, project.label, ...(project.keywords ?? [])]),
        activeAgents: project.activeAgents,
        findingCount: project.findingCount,
        openPrCount: project.openPrCount,
        spend7dUsd: project.spend7dUsd,
        verifiedCount: project.verifiedCount,
        totalCompletedCount: project.totalCompletedCount,
        activeScheduleCount: project.activeScheduleCount,
        tokenSummary: project.tokenSummary,
      });
      continue;
    }

    // Prefer remote entry as the canonical primary id/identity when merging local + remote.
    if (!existing.identity.isRemote && identity.isRemote) {
      existing.primary = project;
      existing.identity = identity;
    } else if (!existing.identity.owner && identity.owner) {
      existing.identity = identity;
    }
    if (!existing.mergedProjectIds.includes(project.projectId)) {
      existing.mergedProjectIds.push(project.projectId);
    }
    existing.keywords.add(project.projectId);
    existing.keywords.add(project.label);
    for (const kw of project.keywords ?? []) existing.keywords.add(kw);
    existing.activeAgents = Math.max(existing.activeAgents, project.activeAgents);
    existing.findingCount = Math.max(existing.findingCount, project.findingCount);
    existing.openPrCount = existing.openPrCount ?? project.openPrCount;
    existing.spend7dUsd = existing.spend7dUsd ?? project.spend7dUsd;
    existing.verifiedCount = existing.verifiedCount ?? project.verifiedCount;
    existing.totalCompletedCount = existing.totalCompletedCount ?? project.totalCompletedCount;
    existing.activeScheduleCount = existing.activeScheduleCount ?? project.activeScheduleCount;
    existing.tokenSummary = existing.tokenSummary ?? project.tokenSummary;
  }

  // Assign monograms in stable alphabetical order of display name so adding an
  // unrelated repo rarely reshuffles existing badges.
  const ordered = buckets
    .map((bucket, sourceIndex) => ({ bucket, sourceIndex }))
    .sort((a, b) => a.bucket.identity.name.localeCompare(b.bucket.identity.name));

  const usedMonograms = new Set<string>();
  const monogramsBySource = new Map<number, string>();
  for (const { bucket, sourceIndex } of ordered) {
    monogramsBySource.set(sourceIndex, assignMonogram(bucket.identity.name, usedMonograms));
  }

  return buckets.map((bucket, sourceIndex) => {
    const mergedCount = bucket.mergedProjectIds.length;
    const subLabel = mergedCount > 1
      ? `deduped (${mergedCount} \u2192 1)`
      : bucket.identity.owner ?? '';
    return {
      ...bucket.primary,
      activeAgents: bucket.activeAgents,
      findingCount: bucket.findingCount,
      openPrCount: bucket.openPrCount,
      spend7dUsd: bucket.spend7dUsd,
      verifiedCount: bucket.verifiedCount,
      totalCompletedCount: bucket.totalCompletedCount,
      activeScheduleCount: bucket.activeScheduleCount,
      tokenSummary: bucket.tokenSummary,
      keywords: [...bucket.keywords],
      displayName: bucket.identity.name,
      owner: bucket.identity.owner,
      mergedCount,
      mergedProjectIds: bucket.mergedProjectIds,
      subLabel,
      monogram: monogramsBySource.get(sourceIndex) ?? 'RE',
      hueIndex: stableHash(bucket.identity.name.toLowerCase()) % 8,
    };
  });
}

/**
 * Score a query against a set of candidate strings. Lower is better; `null`
 * means "no match". An exact match beats a prefix match beats an interior
 * substring, and earlier matches beat later ones. Whitespace-only / empty
 * queries score 0 (everything matches, order preserved by the caller).
 */
export function scoreMatch(candidates: readonly string[], query: string): number | null {
  const q = query.trim().toLowerCase();
  if (q.length === 0) return 0;
  let best: number | null = null;
  for (const candidate of candidates) {
    const c = candidate.toLowerCase();
    const idx = c.indexOf(q);
    if (idx === -1) continue;
    let score = idx;
    if (c === q) score -= 1000;
    else if (idx === 0) score -= 100;
    if (best === null || score < best) best = score;
  }
  return best;
}

function rank<T>(items: readonly T[], query: string, candidates: (item: T) => string[]): T[] {
  const scored: { item: T; score: number; order: number }[] = [];
  items.forEach((item, order) => {
    const score = scoreMatch(candidates(item), query);
    if (score === null) return;
    scored.push({ item, score, order });
  });
  scored.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.order - b.order));
  return scored.map((entry) => entry.item);
}

/** Filter + rank actions for the current query. Empty query keeps source order. */
export function filterActions(actions: readonly CommandAction[], query: string): CommandAction[] {
  return rank(actions, query, (action) => [action.label, ...(action.keywords ?? [])]);
}

/**
 * Filter + rank tasks for the current query.
 * When `includeEmpty` is false (default unprefixed mode), empty query yields `[]`.
 * When `includeEmpty` is true (`#` scoped mode), returns all tasks.
 */
export function filterTasks(
  tasks: readonly CommandTaskItem[],
  query: string,
  includeEmpty = false,
): CommandTaskItem[] {
  if (!includeEmpty && query.trim().length === 0) return [];
  return rank(tasks, query, (task) => [task.label, task.projectLabel ?? '', task.status ?? '']);
}

/** Filter + rank active findings for the current query. Empty query yields []: findings only show while searching. */
export function filterFindings(findings: readonly CommandFindingItem[], query: string): CommandFindingItem[] {
  if (query.trim().length === 0) return [];
  return rank(findings, query, (finding) => [
    finding.label,
    finding.projectLabel ?? '',
    finding.type,
    finding.severity,
    finding.explanation ?? '',
  ]);
}

/**
 * Filter + rank projects for the current query.
 * When `includeEmpty` is false (default unprefixed mode), empty query yields `[]`.
 * When `includeEmpty` is true (`@` scoped mode), returns all projects.
 */
export function filterProjects<T extends CommandProjectItem>(
  projects: readonly T[],
  query: string,
  includeEmpty = false,
): T[] {
  if (!includeEmpty && query.trim().length === 0) return [];
  return rank(projects, query, (project) => {
    const extra = 'displayName' in project
      ? [(project as unknown as NormalizedCommandProject).displayName, (project as unknown as NormalizedCommandProject).owner ?? '']
      : [];
    return [
      ...extra,
      project.label,
      project.projectId,
      ...(project.keywords ?? []),
    ];
  });
}

/** Filter + rank PR items. Empty query yields `[]` unless `includeEmpty` is true (`:` scope). */
export function filterPrs(
  prs: readonly CommandPrItem[],
  query: string,
  includeEmpty = false,
): CommandPrItem[] {
  if (!includeEmpty && query.trim().length === 0) return [];
  return rank(prs, query, (pr) => [
    `#${pr.number}`,
    String(pr.number),
    pr.title,
    pr.repoLabel,
    pr.state,
    pr.branch ?? '',
    pr.detail ?? '',
  ]);
}

/** Filter + rank playbooks. Empty query yields `[]` unless `includeEmpty` is true (`/` scope). */
export function filterPlaybooks(
  playbooks: readonly CommandPlaybookItem[],
  query: string,
  includeEmpty = false,
): CommandPlaybookItem[] {
  if (!includeEmpty && query.trim().length === 0) return [];
  return rank(playbooks, query, (playbook) => [
    playbook.label,
    playbook.id,
    playbook.description ?? '',
    ...(playbook.tags ?? []),
    ...(playbook.keywords ?? []),
  ]);
}

/** Group ranked actions into browse-mode sections, preserving rank order within each. */
export function groupActionsBySection(
  actions: readonly CommandAction[],
): { section: CommandSection; label: string; actions: CommandAction[] }[] {
  return COMMAND_SECTION_ORDER.map((section) => ({
    section,
    label: COMMAND_SECTION_LABELS[section],
    actions: actions.filter((action) => action.section === section),
  })).filter((group) => group.actions.length > 0);
}
