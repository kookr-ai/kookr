/**
 * A defensive reader for Contract A: the weekly distillation reports that
 * slice M3 writes as `$KOOKR_WISDOM_REPORTS_DIR/distill-<YYYY>-W<ww>.json`
 * (issue #4316). The directory or a file may be missing, a file may be cut
 * short, and a later M3 may write a schema this code does not know. None of
 * that throws: each file comes back either parsed or with the reason it could
 * not be read, so the digest can say so.
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DISTILL_REPORT_SCHEMA = 1;
const REPORT_FILE = /^distill-\d{4}-W\d{2}\.json$/;

export interface DistillApplied { id: string; kind: string; status: string; claim: string }
export interface DistillNote { claim: string; reason: string }
export interface DistillGuard { title: string; issue_url: string | null }

/** A schema-1 report, with every list present (empty when the file left it out). */
export interface DistillReport {
  schema: 1;
  week: string;
  started: string | null;
  finished: string | null;
  dry_run: boolean;
  paused: boolean;
  sources: Record<string, number>;
  applied: DistillApplied[];
  values: DistillNote[];
  rejected: DistillNote[];
  /** A dry run's candidates that passed the gate (absent from older reports: empty). */
  would_apply: Array<{ claim: string; kind: string }>;
  guards: DistillGuard[];
  errors: string[];
}

export type DistillReportFile =
  | { file: string; ok: true; report: DistillReport }
  | { file: string; ok: false; problem: 'unreadable' | 'invalid_json' | 'unknown_schema'; detail: string };

export interface DistillReportListing {
  /** False when the reports directory does not exist (or is not a directory). */
  dirExists: boolean;
  /** Every `distill-*.json` file, `*.dry-run.json` left out, sorted by file name. */
  files: DistillReportFile[];
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});

/** Parse one report's text. Exported for tests and for callers that already hold the text. */
export function parseDistillReport(file: string, text: string): DistillReportFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { file, ok: false, problem: 'invalid_json', detail: err instanceof Error ? err.message : String(err) };
  }
  const o = obj(raw);
  if (o.schema !== DISTILL_REPORT_SCHEMA) {
    return { file, ok: false, problem: 'unknown_schema', detail: `schema ${JSON.stringify(o.schema ?? null)}` };
  }
  const sources: Record<string, number> = {};
  for (const [name, count] of Object.entries(obj(o.sources))) {
    if (typeof count === 'number' && Number.isFinite(count)) sources[name] = count;
  }
  return {
    file,
    ok: true,
    report: {
      schema: 1,
      week: str(o.week),
      started: strOrNull(o.started),
      finished: strOrNull(o.finished),
      dry_run: o.dry_run === true,
      paused: o.paused === true,
      sources,
      applied: list(o.applied).map(obj).filter((a) => typeof a.id === 'string')
        .map((a) => ({ id: str(a.id), kind: str(a.kind), status: str(a.status), claim: str(a.claim) })),
      values: list(o.values).map(obj).map((v) => ({ claim: str(v.claim), reason: str(v.reason) })).filter((v) => v.claim !== ''),
      rejected: list(o.rejected).map(obj).map((v) => ({ claim: str(v.claim), reason: str(v.reason) })).filter((v) => v.claim !== ''),
      would_apply: list(o.would_apply).map(obj).map((v) => ({ claim: str(v.claim), kind: str(v.kind) })).filter((v) => v.claim !== ''),
      guards: list(o.guards).map(obj).map((g) => ({ title: str(g.title), issue_url: strOrNull(g.issue_url) })).filter((g) => g.title !== ''),
      errors: list(o.errors).filter((e): e is string => typeof e === 'string' && e !== ''),
    },
  };
}

/** Read every report in `reportsDir`. Never throws. */
export async function readDistillReports(reportsDir: string): Promise<DistillReportListing> {
  let names: string[];
  try {
    names = await readdir(reportsDir);
  } catch {
    return { dirExists: false, files: [] };
  }
  const files: DistillReportFile[] = [];
  for (const name of names.filter((n) => REPORT_FILE.test(n)).sort()) {
    let text: string;
    try {
      text = await readFile(join(reportsDir, name), 'utf8');
    } catch (err) {
      files.push({ file: name, ok: false, problem: 'unreadable', detail: (err as NodeJS.ErrnoException).code ?? String(err) });
      continue;
    }
    files.push(parseDistillReport(name, text));
  }
  return { dirExists: true, files };
}

/** When a report finished, in ms; reports without a parseable `finished` fall back to `started`, else 0. */
export function reportTime(report: DistillReport): number {
  const t = Date.parse(report.finished ?? report.started ?? '');
  return Number.isFinite(t) ? t : 0;
}

/**
 * The newest file, by the report's own `finished` time (not by recomputing the
 * week number from the name). Files that could not be read sort by name, after
 * every readable one of an earlier name, so a damaged newest file is still the
 * one reported.
 */
export function latestReportFile(listing: DistillReportListing): DistillReportFile | undefined {
  const readable = listing.files.filter((f): f is Extract<DistillReportFile, { ok: true }> => f.ok);
  const newestReadable = readable.reduce<typeof readable[number] | undefined>(
    (best, f) => (!best || reportTime(f.report) > reportTime(best.report) ? f : best),
    undefined,
  );
  const lastByName = listing.files[listing.files.length - 1];
  if (lastByName && !lastByName.ok && (!newestReadable || lastByName.file > newestReadable.file)) return lastByName;
  return newestReadable ?? lastByName;
}

/** Entry id → the latest time (ms) a non-dry-run report applied it. */
export function appliedTimes(listing: DistillReportListing): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of listing.files) {
    if (!f.ok || f.report.dry_run) continue;
    const t = reportTime(f.report);
    for (const a of f.report.applied) out.set(a.id, Math.max(out.get(a.id) ?? 0, t));
  }
  return out;
}
