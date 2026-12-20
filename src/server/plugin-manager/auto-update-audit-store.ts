/**
 * AutoUpdateAuditStore — the durable auto-update decision log (RFC Layer 4 / R6
 * "Audit state machine: every evaluation writes a durable decision record —
 * INCLUDING skips"). One versioned JSON file under the Kookr data dir, a bounded
 * ring (oldest records pruned past the cap) so the log cannot grow without
 * limit. Reads warn and return empty on unreadable or corrupt files without
 * touching disk. Appends serialize through an internal promise chain, treat
 * only `ENOENT` as empty, rethrow non-`ENOENT` read errors without writing, and
 * quarantine unparseable or malformed JSON before replacing it.
 *
 * Decisions are stored oldest-first on disk; {@link recent} returns them
 * newest-first for display.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile, quarantineCorruptJsonFile } from '../../core/persistence-utils.js';
import type { AutoUpdateDecision, AutoUpdateEvalState } from '../../shared/contracts/plugins.js';

export const AUTO_UPDATE_AUDIT_FILENAME = 'plugin-auto-update-audit.json';
export const AUTO_UPDATE_AUDIT_VERSION = 1;
export const AUTO_UPDATE_AUDIT_MAX = 200;

interface AuditData {
  version: number;
  decisions: AutoUpdateDecision[];
}

const EVAL_STATES: ReadonlySet<string> = new Set<AutoUpdateEvalState>([
  'skipped',
  'applied',
  'failed',
  'verify-failed',
  'rolled-back',
  'rollback-failed',
]);

function coerceDecision(value: unknown): AutoUpdateDecision | null {
  if (typeof value !== 'object' || value === null) return null;
  const d = value as Record<string, unknown>;
  if (typeof d.pluginId !== 'string' || typeof d.evaluatedAt !== 'string') return null;
  if (typeof d.state !== 'string' || !EVAL_STATES.has(d.state)) return null;
  if (typeof d.policy !== 'string') return null;
  const out: AutoUpdateDecision = {
    pluginId: d.pluginId,
    evaluatedAt: d.evaluatedAt,
    policy: d.policy as AutoUpdateDecision['policy'],
    state: d.state as AutoUpdateEvalState,
  };
  if (typeof d.reason === 'string') out.reason = d.reason as AutoUpdateDecision['reason'];
  if (Array.isArray(d.busyTaskIds)) out.busyTaskIds = d.busyTaskIds.filter((x): x is string => typeof x === 'string');
  if (typeof d.fromVersion === 'string' || d.fromVersion === null) out.fromVersion = d.fromVersion as string | null;
  if (typeof d.toVersion === 'string' || d.toVersion === null) out.toVersion = d.toVersion as string | null;
  if (typeof d.detail === 'string') out.detail = d.detail;
  return out;
}

type ReadState =
  | { status: 'missing' | 'ok'; decisions: AutoUpdateDecision[] }
  | { status: 'malformed' | 'unreadable'; decisions: AutoUpdateDecision[]; error: unknown };

function isEnoentError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

export class AutoUpdateAuditStore {
  private readonly path: string;
  private appendChain: Promise<void> = Promise.resolve();

  constructor(
    dataDir: string,
    private readonly max: number = AUTO_UPDATE_AUDIT_MAX,
    filename: string = AUTO_UPDATE_AUDIT_FILENAME,
  ) {
    this.path = join(dataDir, filename);
  }

  get filePath(): string {
    return this.path;
  }

  private async readState(): Promise<ReadState> {
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (err) {
      if (isEnoentError(err)) return { status: 'missing', decisions: [] };
      return { status: 'unreadable', decisions: [], error: err };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return { status: 'malformed', decisions: [], error: err };
    }
    const decisions =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Partial<AuditData>).decisions
        : undefined;
    if (!Array.isArray(decisions)) {
      return {
        status: 'malformed',
        decisions: [],
        error: new Error(`Expected JSON object with a decisions array in ${this.path}`),
      };
    }
    return {
      status: 'ok',
      decisions: decisions.map(coerceDecision).filter((d): d is AutoUpdateDecision => d !== null),
    };
  }

  /** Read the raw oldest-first log (missing → empty; unreadable/corrupt → warn and return empty). */
  async readAll(): Promise<AutoUpdateDecision[]> {
    const state = await this.readState();
    if (state.status === 'unreadable') {
      console.warn(`[auto-update-audit-store] failed to read ${this.path}; returning empty audit log`, state.error);
    } else if (state.status === 'malformed') {
      console.warn(`[auto-update-audit-store] corrupt JSON in ${this.path}; returning empty audit log`, state.error);
    }
    return state.decisions;
  }

  /**
   * Append a decision through a serialized read-modify-write, pruning oldest
   * past the cap. Non-`ENOENT` read errors rethrow without writing; corrupt JSON
   * is quarantined before replacement.
   */
  async append(decision: AutoUpdateDecision): Promise<void> {
    const run = this.appendChain.then(async () => {
      const state = await this.readState();
      if (state.status === 'unreadable') throw state.error;
      state.decisions.push(decision);
      const trimmed =
        state.decisions.length > this.max
          ? state.decisions.slice(state.decisions.length - this.max)
          : state.decisions;
      const data: AuditData = { version: AUTO_UPDATE_AUDIT_VERSION, decisions: trimmed };
      if (state.status === 'malformed') {
        const quarantinedPath = await quarantineCorruptJsonFile(this.path);
        console.warn(
          `[auto-update-audit-store] corrupt JSON in ${this.path}; quarantined at ${quarantinedPath} before writing`,
          state.error,
        );
      }
      await atomicWriteFile(this.path, `${JSON.stringify(data, null, 2)}\n`);
    });
    // Keep the chain alive after a rejection so subsequent appends still run.
    this.appendChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The most recent decisions, newest first, capped at `limit`. */
  async recent(limit: number = this.max): Promise<AutoUpdateDecision[]> {
    const all = await this.readAll();
    return all.slice(Math.max(0, all.length - limit)).reverse();
  }

  /** The most recent decision for one plugin, or null. */
  async lastFor(pluginId: string): Promise<AutoUpdateDecision | null> {
    const all = await this.readAll();
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].pluginId === pluginId) return all[i];
    }
    return null;
  }
}
