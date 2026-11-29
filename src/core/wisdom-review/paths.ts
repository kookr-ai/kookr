/**
 * Where the wisdom reports, the review records and the pause flag live
 * (issue #4316, slices M3 and M4).
 *
 * `$KOOKR_WISDOM_REPORTS_DIR`, default `~/.kookr/wisdom-reports/`, is shared by
 * two slices through two file contracts:
 *  - Contract A, written by the weekly distillation (M3):
 *    `distill-<YYYY>-W<ww>.json`, one per run (`*.dry-run.json` are ignored).
 *  - Contract B, written here (M4): `pause.json`, present while new entries are
 *    paused because two monthly reviews in a row were skipped.
 * M4's own ratings go under `reviews/<YYYY-MM>.json`. None of it is inside the
 * wisdom store: the store is written only by `wisdom apply`.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

export const WISDOM_REPORTS_DIR_ENV = 'KOOKR_WISDOM_REPORTS_DIR';
export const WISDOM_PAUSE_FILE = 'pause.json';
export const WISDOM_REVIEWS_SUBDIR = 'reviews';

/** The reports directory: `KOOKR_WISDOM_REPORTS_DIR` (a leading `~` expanded), else `~/.kookr/wisdom-reports`. */
export function resolveWisdomReportsDir(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  const raw = env[WISDOM_REPORTS_DIR_ENV]?.trim();
  if (!raw) return join(home, '.kookr', 'wisdom-reports');
  if (raw === '~') return home;
  if (raw.startsWith('~/')) return join(home, raw.slice(2));
  return raw;
}

export function wisdomReviewsDir(reportsDir: string): string {
  return join(reportsDir, WISDOM_REVIEWS_SUBDIR);
}

export function wisdomPauseFile(reportsDir: string): string {
  return join(reportsDir, WISDOM_PAUSE_FILE);
}
