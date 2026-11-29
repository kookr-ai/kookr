/**
 * Which store entries go into a monthly review (issue #4316, slice M4).
 *
 * Only active and candidate entries of the `values` and `techniques` layers
 * are eligible. Core entries are never shown: they are locked and not up for
 * a rating. Precedents are rulings between entries, not claims, so they are
 * left out too. Queued values (Contract A's `values` list) are not entries yet;
 * they appear in the weekly digest instead.
 *
 * Order of preference, then by id inside each group so a run is reproducible:
 *  1. entries never rated in a review;
 *  2. entries a distillation applied after their last rating (they changed);
 *  3. the rest, the longest since their last rating first.
 */

export const ENTRIES_PER_REVIEW = 10;

const ELIGIBLE_LAYERS = new Set(['values', 'techniques']);
const ELIGIBLE_STATUSES = new Set(['active', 'candidate']);

/** One line of `wisdom list --json`. */
export interface WisdomListEntry {
  id: string;
  layer: string;
  kind: string | null;
  status: string | null;
}

export type SelectionBucket = 'never_reviewed' | 'applied_since_review' | 'oldest_reviewed';

export interface SelectedEntry {
  id: string;
  bucket: SelectionBucket;
}

/** True for an entry a review may show. */
export function isEligibleEntry(e: WisdomListEntry): boolean {
  return ELIGIBLE_LAYERS.has(e.layer) && e.kind !== 'core' && e.status !== null && ELIGIBLE_STATUSES.has(e.status);
}

/**
 * Rank every eligible entry. The caller takes as many as it needs from the
 * front, skipping any it then fails to read.
 *
 * @param lastRated entry id → when (ms) it was last rated in a review
 * @param applied entry id → when (ms) a distillation last applied it
 */
export function rankEntries(
  entries: readonly WisdomListEntry[],
  lastRated: ReadonlyMap<string, number>,
  applied: ReadonlyMap<string, number>,
): SelectedEntry[] {
  const eligible = entries.filter(isEligibleEntry);
  const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const never: SelectedEntry[] = [];
  const changed: Array<SelectedEntry & { at: number }> = [];
  const old: Array<SelectedEntry & { at: number }> = [];
  for (const e of eligible) {
    const rated = lastRated.get(e.id);
    if (rated === undefined) never.push({ id: e.id, bucket: 'never_reviewed' });
    else if ((applied.get(e.id) ?? 0) > rated) changed.push({ id: e.id, bucket: 'applied_since_review', at: rated });
    else old.push({ id: e.id, bucket: 'oldest_reviewed', at: rated });
  }
  const byAge = (a: { id: string; at: number }, b: { id: string; at: number }) => a.at - b.at || byId(a, b);
  return [
    ...never.sort(byId),
    ...changed.sort(byAge).map(({ id, bucket }) => ({ id, bucket })),
    ...old.sort(byAge).map(({ id, bucket }) => ({ id, bucket })),
  ];
}
