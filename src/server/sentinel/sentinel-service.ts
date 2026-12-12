/**
 * `SentinelService`: the supervisor sentinel's guard, in dry run (RFC
 * `docs/rfc/rfc-supervisor-sentinel.md`, issue #4239, phase P0).
 *
 * Every 60 s `tick()` reads each active sentinel under `<dataDir>/sentinels/<id>/`, gathers the
 * lead's facts, runs the pure duties (`core/sentinel`), persists `state.json` and appends one
 * `guard-log.jsonl` line per decision.
 *
 * **P0 never acts.** It does not type into a task, reopen, ask, alert or change reaping. Every
 * effect a duty returns is written to the log as "would have done". The only thing a decision
 * changes outside the sentinel's own directory is nothing: even `end-sentinel` only ends the
 * sentinel's own record. The service holds no input sender, task lifecycle, ask or alert port.
 * `SentinelActuationPorts` is where the live duties of P1 to P3 will plug in. P0 accepts them so
 * the no-actuation test can hand it spies, and never calls them. `liveDuties` is forced to empty
 * on every tick, so even a hand-edited `state.json` cannot turn a duty on.
 *
 * State lives in the sentinel's own directory, which supervision code never scans. Nothing is
 * kept in memory between ticks, so a restarted server resumes from the files.
 * `guard-log.jsonl` is not rotated: a sentinel lives at most 7 days, about 6 lines a minute.
 */
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { runGuardTick } from '../../core/sentinel/guard-tick.js';
import {
  HOUR_MS,
  MINUTE_MS,
  SENTINEL_DUTIES,
  initialSentinelState,
  type Known,
  type SentinelDuty,
  type SentinelState,
} from '../../core/sentinel/types.js';
import type { GuardLogLine } from '../../core/sentinel/escalation-router.js';
import { writeFileAtomic } from '../../core/supervision/supervision-files.js';
import type { SentinelFactsPort } from './sentinel-facts.js';

export const SENTINEL_TICK_INTERVAL_MS = MINUTE_MS;
export const SENTINEL_MIN_FOR_MS = HOUR_MS;
export const SENTINEL_MAX_FOR_MS = 7 * 24 * HOUR_MS;
export const SENTINEL_DEFAULT_FOR_MS = 24 * HOUR_MS;
export const SENTINEL_RECORD_SCHEMA_VERSION = 1;

/** The ports the live duties of P1 to P3 will use. P0 never calls any of them. */
export interface SentinelActuationPorts {
  /** Type a line into the lead through `GuardedInputSender`. */
  typeLine(taskId: string, text: string): Promise<unknown>;
  reopen(taskId: string, idempotencyKey: string, reason: string): Promise<unknown>;
  ask(sentinelId: string, question: string): Promise<unknown>;
  alert(summary: string, severity: 'info' | 'warning' | 'critical'): void;
}

export interface SentinelLead {
  id: string;
  name: string;
  /** Running now (not pending, not terminal). */
  live: boolean;
}

export interface SentinelServiceDeps {
  /** The Kookr data directory. Sentinels live under `<dataDir>/sentinels/<id>/`. */
  dataDir: string;
  facts: SentinelFactsPort;
  findLead: (taskId: string) => SentinelLead | undefined;
  now?: () => number;
  /** The global off switch (`KOOKR_SENTINEL_DISABLED`). Read on every tick and every start. */
  isDisabled?: () => boolean;
  /** Reserved for the live duties; P0 never calls it. */
  actuation?: SentinelActuationPorts;
}

/**
 * `KOOKR_SENTINEL_DISABLED`: the global off switch. Same spelling as the other kill switches: set, and not one
 * of `0`, `false`, `no`, `off`. While it is on, no sentinel ticks and none can be started; status still reads.
 */
export function isSentinelDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.KOOKR_SENTINEL_DISABLED?.trim().toLowerCase();
  return value !== undefined && value !== '' && !['0', 'false', 'no', 'off'].includes(value);
}

export type SentinelRecordStatus = 'active' | 'stopped' | 'expired' | 'ended';

interface DutySnapshot {
  decision: string;
  reason: string;
  atMs: number;
}

/** What `state.json` holds: the pure duties' state plus what `status` shows. */
export interface SentinelRecord {
  schemaVersion: typeof SENTINEL_RECORD_SCHEMA_VERSION;
  state: SentinelState;
  leadName: string;
  status: SentinelRecordStatus;
  endedAtMs?: number;
  endReason?: string;
  /** `--no-telegram`. P0 sends nothing either way. */
  noTelegram: boolean;
  lastTickAtMs?: number;
  /** The error of the latest tick, cleared by the next tick that succeeds. */
  lastTickError?: { atMs: number; message: string };
  duties: Partial<Record<SentinelDuty, DutySnapshot>>;
  contextTokens: Known<number>;
  /** How many routed actions were logged as "would have done". */
  wouldHaveDone: number;
}

/** A line of `guard-log.jsonl` that is not a duty decision. */
export interface SentinelEventLogLine {
  schemaVersion: 1;
  at: string;
  sentinelId: string;
  leadTaskId: string;
  event: 'started' | 'stopped' | 'ended';
  reason: string;
}

export interface SentinelStatus {
  sentinelId: string;
  leadTaskId: string;
  leadName: string;
  status: SentinelRecordStatus;
  /** P0: always true, whatever the flags. */
  dryRun: true;
  liveDuties: SentinelDuty[];
  dryRunDuties: SentinelDuty[];
  startedAt: string;
  expiresAt: string;
  endedAt?: string;
  endReason?: string;
  tick: { lastAt?: string; ageMs?: number; lastError?: { at: string; message: string } };
  duties: Array<{ duty: SentinelDuty; decision: string; reason: string; at: string }>;
  contextTokens: Known<number>;
  compaction: { step: 'idle' | 'requested' | 'sent' | 'deferred'; failures: number };
  dedup: Array<{ key: string; expiresAt: string }>;
  wouldHaveDone: number;
  stateDir: string;
}

export type SentinelStartErrorCode = 'disabled' | 'invalid_duration' | 'target_not_found' | 'target_not_live' | 'already_covered';

export class SentinelStartError extends Error {
  constructor(
    readonly code: SentinelStartErrorCode,
    message: string,
    /** For `already_covered`: the sentinel that covers the target. */
    readonly sentinelId?: string,
  ) {
    super(message);
    this.name = 'SentinelStartError';
  }
}

export interface SentinelStartInput {
  targetTaskId: string;
  forMs?: number;
  noTelegram?: boolean;
}

const ID_PATTERN = /^[a-z0-9]{1,40}$/;

export class SentinelService {
  private ticking = false;

  constructor(private readonly deps: SentinelServiceDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private dir(id: string): string {
    return join(this.deps.dataDir, 'sentinels', id);
  }

  private read(id: string): SentinelRecord | undefined {
    if (!ID_PATTERN.test(id)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(join(this.dir(id), 'state.json'), 'utf8')) as Partial<SentinelRecord>;
      if (parsed.schemaVersion !== SENTINEL_RECORD_SCHEMA_VERSION || typeof parsed.state?.sentinelId !== 'string') return undefined;
      return parsed as SentinelRecord;
    } catch {
      return undefined;
    }
  }

  private write(record: SentinelRecord): void {
    writeFileAtomic(join(this.dir(record.state.sentinelId), 'state.json'), `${JSON.stringify(record, null, 2)}\n`);
  }

  private log(id: string, lines: Array<GuardLogLine | SentinelEventLogLine>): void {
    if (lines.length === 0) return;
    appendFileSync(join(this.dir(id), 'guard-log.jsonl'), lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
  }

  private records(): SentinelRecord[] {
    let names: string[];
    try {
      names = readdirSync(join(this.deps.dataDir, 'sentinels'));
    } catch {
      return [];
    }
    const out: SentinelRecord[] = [];
    for (const name of names.sort()) {
      const record = this.read(name);
      if (record) out.push(record);
    }
    return out.sort((a, b) => a.state.startedAtMs - b.state.startedAtMs);
  }

  private eventLine(record: SentinelRecord, event: SentinelEventLogLine['event'], reason: string, nowMs: number): SentinelEventLogLine {
    return {
      schemaVersion: 1,
      at: new Date(nowMs).toISOString(),
      sentinelId: record.state.sentinelId,
      leadTaskId: record.state.leadTaskId,
      event,
      reason,
    };
  }

  /** Create a sentinel. In P0 it is always a dry run. */
  /** True while `KOOKR_SENTINEL_DISABLED` is on. */
  disabled(): boolean {
    return this.deps.isDisabled?.() === true;
  }

  start(input: SentinelStartInput): SentinelStatus {
    if (this.disabled()) throw new SentinelStartError('disabled', 'Sentinels are switched off (KOOKR_SENTINEL_DISABLED).');
    const forMs = input.forMs ?? SENTINEL_DEFAULT_FOR_MS;
    if (!Number.isFinite(forMs) || forMs < SENTINEL_MIN_FOR_MS || forMs > SENTINEL_MAX_FOR_MS) {
      throw new SentinelStartError('invalid_duration', 'The sentinel duration must be between 1h and 7d.');
    }
    const lead = this.deps.findLead(input.targetTaskId);
    if (!lead) throw new SentinelStartError('target_not_found', `Task not found: ${input.targetTaskId}`);
    if (!lead.live) throw new SentinelStartError('target_not_live', `Task ${input.targetTaskId} is not live, so there is nothing to guard.`);
    const covering = this.records().find((r) => r.status === 'active' && r.state.leadTaskId === lead.id);
    if (covering) {
      throw new SentinelStartError('already_covered', `Task ${lead.id} is already covered by sentinel ${covering.state.sentinelId}.`, covering.state.sentinelId);
    }

    const nowMs = this.now();
    const sentinelId = randomBytes(6).toString('hex');
    const dir = this.dir(sentinelId);
    const handoffDir = join(dir, 'handoff');
    mkdirSync(handoffDir, { recursive: true });
    const record: SentinelRecord = {
      schemaVersion: SENTINEL_RECORD_SCHEMA_VERSION,
      state: initialSentinelState({ sentinelId, leadTaskId: lead.id, startedAtMs: nowMs, expiresAtMs: nowMs + forMs, handoffDir }),
      leadName: lead.name,
      status: 'active',
      noTelegram: input.noTelegram === true,
      duties: {},
      contextTokens: 'unknown',
      wouldHaveDone: 0,
    };
    this.write(record);
    this.log(sentinelId, [this.eventLine(record, 'started', 'dry run: every duty decides and logs, none acts', nowMs)]);
    return this.statusOf(record, nowMs);
  }

  list(): SentinelStatus[] {
    const nowMs = this.now();
    return this.records().map((r) => this.statusOf(r, nowMs));
  }

  get(id: string): SentinelStatus | undefined {
    const record = this.read(id);
    return record ? this.statusOf(record, this.now()) : undefined;
  }

  /** End a sentinel. Idempotent; undefined when it does not exist. Cancels nothing: P0 opened nothing. */
  stop(id: string): SentinelStatus | undefined {
    const record = this.read(id);
    if (!record) return undefined;
    const nowMs = this.now();
    if (record.status !== 'active') return this.statusOf(record, nowMs);
    return this.statusOf(this.end(record, 'stopped', 'stopped by the operator', nowMs), nowMs);
  }

  private end(record: SentinelRecord, status: Exclude<SentinelRecordStatus, 'active'>, reason: string, nowMs: number): SentinelRecord {
    const ended: SentinelRecord = { ...record, status, endedAtMs: nowMs, endReason: reason };
    this.write(ended);
    this.log(record.state.sentinelId, [this.eventLine(ended, status === 'stopped' ? 'stopped' : 'ended', reason, nowMs)]);
    return ended;
  }

  /** One guard pass over every active sentinel. A failure of one never stops the others. */
  async tick(): Promise<void> {
    if (this.ticking || this.disabled()) return;
    this.ticking = true;
    try {
      for (const record of this.records()) {
        if (record.status !== 'active') continue;
        const nowMs = this.now();
        try {
          await this.tickOne(record, nowMs);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          try {
            // Re-read: a stop() that landed during the tick must not be undone.
            const fresh = this.read(record.state.sentinelId);
            if (fresh?.status === 'active') this.write({ ...fresh, lastTickAtMs: nowMs, lastTickError: { atMs: nowMs, message } });
          } catch {
            // The error itself cannot be saved (disk full?); the next tick tries again.
          }
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  private async tickOne(record: SentinelRecord, nowMs: number): Promise<void> {
    // P0: no duty is live, whatever state.json says.
    const state: SentinelState = { ...record.state, liveDuties: [] };
    const facts = await this.deps.facts(state, nowMs);
    // Gathering facts awaits I/O. A stop() that landed meanwhile wins: write nothing over it.
    if (this.read(record.state.sentinelId)?.status !== 'active') return;
    if (!facts) {
      this.end(record, 'ended', 'the lead task no longer exists', nowMs);
      return;
    }
    const routed = runGuardTick(facts, state, nowMs);
    const duties = { ...record.duties };
    for (const line of routed.log) duties[line.duty] = { decision: line.decision, reason: line.reason, atMs: nowMs };

    // Everything routed is "would have done": it is in the log lines and acts on nothing.
    const next: SentinelRecord = {
      ...record,
      state: { ...routed.state, liveDuties: [] },
      leadName: facts.lead.name,
      lastTickAtMs: nowMs,
      lastTickError: undefined,
      duties,
      contextTokens: facts.transcript.contextTokens,
      // Ending the sentinel's own record is the one thing that really happens.
      wouldHaveDone: record.wouldHaveDone + routed.actions.filter((a) => a.channel !== 'end-sentinel').length,
    };
    this.write(next);
    this.log(record.state.sentinelId, routed.log);

    const ending = routed.actions.find((a) => a.channel === 'end-sentinel');
    if (ending && ending.effect.kind === 'end-sentinel') {
      this.end(next, ending.effect.trigger === 'expired' ? 'expired' : 'ended', ending.effect.reason, nowMs);
    }
  }

  private statusOf(record: SentinelRecord, nowMs: number): SentinelStatus {
    const c = record.state.compaction;
    const step = c.sentAtMs !== undefined ? 'sent' : c.requestedAtMs !== undefined ? 'requested' : (c.deferredUntilMs ?? 0) > nowMs ? 'deferred' : 'idle';
    const iso = (ms: number): string => new Date(ms).toISOString();
    return {
      sentinelId: record.state.sentinelId,
      leadTaskId: record.state.leadTaskId,
      leadName: record.leadName,
      status: record.status,
      dryRun: true,
      liveDuties: [],
      dryRunDuties: [...SENTINEL_DUTIES],
      startedAt: iso(record.state.startedAtMs),
      expiresAt: iso(record.state.expiresAtMs),
      ...(record.endedAtMs !== undefined ? { endedAt: iso(record.endedAtMs) } : {}),
      ...(record.endReason !== undefined ? { endReason: record.endReason } : {}),
      tick: {
        ...(record.lastTickAtMs !== undefined ? { lastAt: iso(record.lastTickAtMs), ageMs: nowMs - record.lastTickAtMs } : {}),
        ...(record.lastTickError ? { lastError: { at: iso(record.lastTickError.atMs), message: record.lastTickError.message } } : {}),
      },
      duties: SENTINEL_DUTIES.flatMap((duty) => {
        const d = record.duties[duty];
        return d ? [{ duty, decision: d.decision, reason: d.reason, at: iso(d.atMs) }] : [];
      }),
      contextTokens: record.contextTokens,
      compaction: { step, failures: c.failures },
      dedup: Object.entries(record.state.dedup)
        .filter(([, until]) => until > nowMs)
        .map(([key, until]) => ({ key, expiresAt: iso(until) })),
      wouldHaveDone: record.wouldHaveDone,
      stateDir: this.dir(record.state.sentinelId),
    };
  }
}
