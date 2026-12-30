/**
 * Playbook hygiene, expiration archiving, canonical sorting, and branch-drift
 * formatting helpers (I-02).
 *
 * Reuses `matchesUsageKey` from `playbook-usage.ts` so composite
 * (`sourceCwd::id`) and legacy bare IDs behave consistently with the launcher.
 */
import type { CheckoutMissingPlaybooks, Playbook } from '../../../shared/protocol.js';
import { matchesUsageKey } from '../../store/playbook-usage.js';

export interface ArchivedPlaybookEntry {
  playbook: Playbook;
  expiredAt: Date;
}

export interface PlaybookHygienePartition {
  active: Playbook[];
  archived: ArchivedPlaybookEntry[];
}

export interface BranchDriftChipModel {
  ref: string;
  count: number;
  checkoutBranch: string | null;
  label: string;
  files: string[];
}

const MONTH_INDEX: Readonly<Record<string, number>> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

// Marker required on the same field/line so historical dates (e.g. "added 2024-01-01")
// never accidentally archive an evergreen playbook.
const EXPIRY_MARKER_RE = /\b(expires?|expiry|one[- ]time|valid\s+until|until|retire\s+after|deadline)\b/i;
const ISO_DATE_RE = /\b(\d{4})-(\d{2})-(\d{2})\b/;
const DMY_TEXT_DATE_RE = /\b(\d{1,2})\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{4})\b/i;

function buildValidUtcDate(year: number, monthIndex: number, day: number): Date | null {
  if (monthIndex < 0 || monthIndex > 11 || day < 1 || day > 31) return null;
  const candidate = new Date(Date.UTC(year, monthIndex, day, 23, 59, 59, 999));
  if (
    candidate.getUTCFullYear() !== year
    || candidate.getUTCMonth() !== monthIndex
    || candidate.getUTCDate() !== day
  ) {
    return null;
  }
  return candidate;
}

function parseDateFromMarkedLine(line: string): Date | null {
  const markerMatch = line.match(EXPIRY_MARKER_RE);
  if (!markerMatch || markerMatch.index === undefined) return null;
  // Inspect only text after the expiry marker so unrelated earlier dates
  // (e.g. "Created 2025-01-01 (expires: 2027-01-01)") cannot trigger early archival.
  const tail = line.slice(markerMatch.index + markerMatch[0].length);

  const isoMatch = tail.match(ISO_DATE_RE);
  if (isoMatch) {
    const date = buildValidUtcDate(Number(isoMatch[1]), Number(isoMatch[2]) - 1, Number(isoMatch[3]));
    if (date) return date;
  }

  const dmyMatch = tail.match(DMY_TEXT_DATE_RE);
  if (dmyMatch) {
    const monthIndex = MONTH_INDEX[dmyMatch[2]!.toLowerCase()];
    if (monthIndex !== undefined) {
      const date = buildValidUtcDate(Number(dmyMatch[3]), monthIndex, Number(dmyMatch[1]));
      if (date) return date;
    }
  }

  return null;
}

/**
 * Extract an explicit expiration or one-time date from frontmatter-derived
 * playbook fields (`name`, `description`, `tags`, or marked `body` lines).
 * Supports ISO (`YYYY-MM-DD`) and text (`24 Nov 2026`) formats.
 */
export function parseExpiredOneTimeDate(
  playbook: Pick<Playbook, 'name' | 'description' | 'tags' | 'body'>,
): Date | null {
  const candidates: string[] = [
    playbook.name,
    playbook.description,
    ...playbook.tags,
    ...playbook.body.split(/\r?\n/),
  ];

  for (const line of candidates) {
    const parsed = parseDateFromMarkedLine(line);
    if (parsed) return parsed;
  }
  return null;
}

/**
 * Split playbooks into active items and expired one-time entries so obsolete
 * follow-ups move out of the primary list while staying inspectable.
 */
export function partitionPlaybooksByHygiene(
  playbooks: readonly Playbook[],
  nowMs: number,
): PlaybookHygienePartition {
  const active: Playbook[] = [];
  const archived: ArchivedPlaybookEntry[] = [];

  for (const playbook of playbooks) {
    const expiredAt = parseExpiredOneTimeDate(playbook);
    if (expiredAt && expiredAt.getTime() < nowMs) {
      archived.push({ playbook, expiredAt });
    } else {
      active.push(playbook);
    }
  }

  archived.sort((a, b) => a.expiredAt.getTime() - b.expiredAt.getTime());
  return { active, archived };
}

/**
 * Cap visible playbook tags (default 2) to keep scan density low, returning
 * the exact hidden overflow count for a `+N` badge.
 */
export function visiblePlaybookTags(
  tags: readonly string[],
  max = 2,
): { visible: string[]; hiddenCount: number } {
  const limit = Math.max(0, Math.floor(max));
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(trimmed);
  }
  const visible = cleaned.slice(0, limit);
  const hiddenCount = Math.max(0, cleaned.length - visible.length);
  return { visible, hiddenCount };
}

function isPlaybookInList(playbook: Pick<Playbook, 'id' | 'sourceCwd'>, list: readonly string[]): number {
  return list.findIndex((stored) => matchesUsageKey(stored, playbook.id, playbook.sourceCwd));
}

function isPlaybookPinned(
  playbook: Pick<Playbook, 'id' | 'sourceCwd'>,
  pinnedIds: ReadonlySet<string> | readonly string[],
): boolean {
  if (Array.isArray(pinnedIds)) {
    return pinnedIds.some((stored) => matchesUsageKey(stored, playbook.id, playbook.sourceCwd));
  }
  for (const stored of pinnedIds) {
    if (matchesUsageKey(stored, playbook.id, playbook.sourceCwd)) return true;
  }
  return false;
}

/**
 * Canonical playbook order: strictly `Pinned -> Recent -> Alpha`.
 */
export function sortPlaybooksCanonical(
  playbooks: readonly Playbook[],
  pinnedIds: ReadonlySet<string> | readonly string[],
  recentIds: readonly string[],
): Playbook[] {
  return [...playbooks].sort((a, b) => {
    const aPinned = isPlaybookPinned(a, pinnedIds);
    const bPinned = isPlaybookPinned(b, pinnedIds);
    if (aPinned !== bPinned) return aPinned ? -1 : 1;

    const aRecent = isPlaybookInList(a, recentIds);
    const bRecent = isPlaybookInList(b, recentIds);
    const aHasRecent = aRecent !== -1;
    const bHasRecent = bRecent !== -1;
    if (aHasRecent !== bHasRecent) return aHasRecent ? -1 : 1;
    if (aHasRecent && bHasRecent && aRecent !== bRecent) return aRecent - bRecent;

    const aLabel = a.name || a.id;
    const bLabel = b.name || b.id;
    const byName = aLabel.localeCompare(bLabel, 'en', { sensitivity: 'base' });
    if (byName !== 0) return byName;
    const byId = a.id.localeCompare(b.id, 'en');
    if (byId !== 0) return byId;
    return a.sourceCwd.localeCompare(b.sourceCwd, 'en');
  });
}

/**
 * Collapse `CheckoutMissingPlaybooks` into a single-line branch-drift chip model.
 * Returns `null` when the checkout has no missing remote playbooks.
 */
export function formatBranchDriftChip(
  missing: CheckoutMissingPlaybooks | null,
): BranchDriftChipModel | null {
  if (!missing || missing.missing.length === 0) return null;
  const files = [...missing.missing].sort((a, b) => a.localeCompare(b, 'en'));
  const ref = missing.defaultBranchRef || 'origin/main';
  return {
    ref,
    count: files.length,
    checkoutBranch: missing.checkoutBranch ?? null,
    label: `${ref} +${files.length}`,
    files,
  };
}
