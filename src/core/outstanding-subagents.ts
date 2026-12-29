import type { AgentEvent, Anomaly } from './types.js';

/**
 * Idle time after which an outstanding subagent entry is considered stale and
 * dropped. Caps suppression when a SubagentStop is lost or a child stream stops
 * emitting activity. Measured from last observed activity (`lastActivityAt`).
 */
export const SUBAGENT_TTL_MS = 30 * 60 * 1000;
export const SUBAGENT_IDLE_TTL_MS = SUBAGENT_TTL_MS;

/**
 * Non-bypassable ceiling measured from initial sighting (`startedAt`), anchored
 * to persisted `firstSeenAt` on restart for `child_stream` entries. Prevents a
 * looping child from holding suppression open indefinitely.
 */
export const SUBAGENT_MAX_TTL_MS = 90 * 60 * 1000;

const MAX_EXPIRED_CHILDREN_PER_AGENT = 512;

export type SubagentSource = 'subagent_hook' | 'child_stream';

interface SubagentEntry {
  startedAt: number;
  lastActivityAt: number;
  source: SubagentSource;
}

/**
 * Anomaly types suppressed while background subagents are still outstanding.
 *
 * - `needs_input`: parent Stop fires whenever its turn ends, including while
 *   waiting on a `run_in_background` subagent (rfc-subagent-aware-needs-input).
 * - `stale_agent` / `hook_disconnected`: parent emits no hooks while a subagent
 *   works; the watchdog would otherwise mint false positives
 *   (rfc-supervisor-stale-agent-false-positives).
 *
 * `permission_blocked` is deliberately excluded — a parent blocked on
 * permission is genuinely blocked regardless of subagent state.
 */
export const SUBAGENT_SUPPRESSIBLE_TYPES: ReadonlySet<Anomaly['type']> = new Set([
  'needs_input',
  'stale_agent',
  'hook_disconnected',
]);

export interface EvictStaleResult {
  /** Surviving outstanding subagent count after eviction. */
  remaining: number;
  /** How many entries were dropped by the TTL. */
  evicted: number;
}

export interface DetailedEvictStaleResult extends EvictStaleResult {
  subagentHookEvicted: number;
  childStreamIdleEvicted: number;
  childStreamMaxEvicted: number;
  childStreamEvicted: number;
}

export interface DetailedFlushResult {
  total: number;
  subagentHook: number;
  childStream: number;
}

export interface RecordChildEventResult {
  recorded: boolean;
  skipReason?: 'max_expired' | 'missing_ts' | 'expired';
}

export interface SuppressIfRunningResult {
  /** Anomaly after suppression, or null when swallowed. */
  anomaly: Anomaly | null;
  remaining: number;
  evicted: number;
}

export interface DetailedSuppressIfRunningResult extends SuppressIfRunningResult {
  subagentHookEvicted: number;
  childStreamIdleEvicted: number;
  childStreamMaxEvicted: number;
  childStreamEvicted: number;
}

/**
 * Tracks outstanding background subagents per parent agent and applies the
 * pure subagent-running suppression policy.
 *
 * Strictly path-free: keys are either hook `agentId` (`subagent_hook`) or
 * adapter-hashed `canonicalChildKey` (`child_stream`). Owns only the
 * outstanding-subagent map, `maxExpiredChildren` tombstone set, and TTL
 * eviction; callers record telemetry and own snapshot/turn-state side effects.
 */
export class OutstandingSubagentTracker {
  private outstanding = new Map<string, Map<string, SubagentEntry>>();
  private maxExpiredChildren = new Map<string, Set<string>>();

  /**
   * Update outstanding-subagent tracking for one event.
   * SubagentStart adds the subagentId with `now`; SubagentStop removes it;
   * a Stop hook with explicit zero active background tasks/crons clears all
   * entries; a Stop hook with `noSubordinateWork === true` clears only
   * `child_stream` entries (and their max-expired tombstones) without touching
   * Claude background/cron waits.
   */
  updateFromEvent(agentId: string, event: AgentEvent, now: number = Date.now()): void {
    if (event.type === 'subagent_start' && event.agentId) {
      let map = this.outstanding.get(agentId);
      if (!map) {
        map = new Map();
        this.outstanding.set(agentId, map);
      }
      map.set(event.agentId, { startedAt: now, lastActivityAt: now, source: 'subagent_hook' });
    } else if (event.type === 'subagent_stop' && event.agentId) {
      const map = this.outstanding.get(agentId);
      if (map) {
        map.delete(event.agentId);
        if (map.size === 0) this.outstanding.delete(agentId);
      }
    } else if (event.type === 'stop') {
      if (event.activeBackgroundTaskCount === 0 && event.activeSessionCronCount === 0) {
        this.outstanding.delete(agentId);
        this.maxExpiredChildren.delete(agentId);
      } else if (event.noSubordinateWork === true) {
        this.clearChildStreamsOnIdleStop(agentId);
      }
    }
  }

  /**
   * Record liveness from a child-conversation hook (`child_stream`).
   * On replay, requires an explicit valid `writtenAtMs <= now` within
   * {@link SUBAGENT_IDLE_TTL_MS}. Once a child hits {@link SUBAGENT_MAX_TTL_MS}
   * from its anchored `startedAt`, its key is tombstoned in
   * `maxExpiredChildren` so looping children cannot reset the 90m ceiling.
   */
  recordChildEvent(
    agentId: string,
    canonicalChildKey: string,
    opts: {
      now: number;
      isReplay: boolean;
      writtenAtMs?: number;
      firstSeenAtMs?: number;
    },
  ): RecordChildEventResult {
    if (!canonicalChildKey) return { recorded: false };
    const expiredSet = this.maxExpiredChildren.get(agentId);
    if (expiredSet?.has(canonicalChildKey)) {
      return { recorded: false, skipReason: 'max_expired' };
    }

    let activityAt = opts.now;
    if (opts.isReplay) {
      const w = opts.writtenAtMs;
      if (w === undefined || !Number.isSafeInteger(w) || w <= 0 || w > opts.now) {
        return { recorded: false, skipReason: 'missing_ts' };
      }
      if (opts.now - w > SUBAGENT_IDLE_TTL_MS) {
        return { recorded: false, skipReason: 'expired' };
      }
      activityAt = w;
    }

    const existing = this.outstanding.get(agentId)?.get(canonicalChildKey);
    const validFirstSeen =
      opts.firstSeenAtMs !== undefined &&
      Number.isSafeInteger(opts.firstSeenAtMs) &&
      opts.firstSeenAtMs > 0 &&
      opts.firstSeenAtMs <= opts.now
        ? opts.firstSeenAtMs
        : undefined;
    const candidateStart = validFirstSeen ?? activityAt;
    const startedAt = existing ? Math.min(existing.startedAt, candidateStart) : candidateStart;

    if (opts.now - startedAt > SUBAGENT_MAX_TTL_MS) {
      this.outstanding.get(agentId)?.delete(canonicalChildKey);
      if (this.outstanding.get(agentId)?.size === 0) this.outstanding.delete(agentId);
      this.markMaxExpired(agentId, canonicalChildKey);
      return { recorded: false, skipReason: 'max_expired' };
    }

    let map = this.outstanding.get(agentId);
    if (!map) {
      map = new Map();
      this.outstanding.set(agentId, map);
    }
    if (existing) {
      existing.startedAt = startedAt;
      existing.lastActivityAt = Math.max(existing.lastActivityAt, activityAt);
    } else {
      map.set(canonicalChildKey, {
        startedAt,
        lastActivityAt: activityAt,
        source: 'child_stream',
      });
    }
    return { recorded: true };
  }

  /**
   * Refresh `lastActivityAt` for an already-tracked child entry (e.g. from
   * attributed child transcript byte growth). Strictly update-only — never
   * inserts a new entry or revives a max-expired child.
   */
  recordActivity(agentId: string, canonicalChildKey: string, now: number = Date.now()): boolean {
    if (!canonicalChildKey) return false;
    if (this.maxExpiredChildren.get(agentId)?.has(canonicalChildKey)) return false;
    const map = this.outstanding.get(agentId);
    const entry = map?.get(canonicalChildKey);
    if (!entry) return false;
    if (now - entry.startedAt > SUBAGENT_MAX_TTL_MS) {
      map!.delete(canonicalChildKey);
      if (map!.size === 0) this.outstanding.delete(agentId);
      if (entry.source === 'child_stream') this.markMaxExpired(agentId, canonicalChildKey);
      return false;
    }
    entry.lastActivityAt = Math.max(entry.lastActivityAt, now);
    return true;
  }

  /**
   * Clear `child_stream` entries and max-expired tombstones on an authoritative
   * parent idle Stop while preserving `subagent_hook` entries (e.g. Claude
   * cron waits).
   */
  clearChildStreamsOnIdleStop(agentId: string): void {
    const map = this.outstanding.get(agentId);
    if (map) {
      for (const [key, entry] of map) {
        if (entry.source === 'child_stream') map.delete(key);
      }
      if (map.size === 0) this.outstanding.delete(agentId);
    }
    this.maxExpiredChildren.delete(agentId);
  }

  /**
   * Drop the outstanding-subagent map for an agent. Returns the orphan count
   * (entries whose SubagentStop never arrived). Caller records telemetry.
   * Idempotent: a second flush returns 0.
   */
  flush(agentId: string): number {
    return this.flushDetailed(agentId).total;
  }

  flushDetailed(agentId: string): DetailedFlushResult {
    const map = this.outstanding.get(agentId);
    let subagentHook = 0;
    let childStream = 0;
    if (map) {
      for (const entry of map.values()) {
        if (entry.source === 'child_stream') childStream++;
        else subagentHook++;
      }
    }
    this.outstanding.delete(agentId);
    this.maxExpiredChildren.delete(agentId);
    return { total: subagentHook + childStream, subagentHook, childStream };
  }

  /** Current outstanding count without TTL eviction. */
  size(agentId: string): number {
    return this.outstanding.get(agentId)?.size ?? 0;
  }

  /** Current outstanding count filtered by entry source without TTL eviction. */
  sizeBySource(agentId: string, source: SubagentSource): number {
    const map = this.outstanding.get(agentId);
    if (!map) return 0;
    let count = 0;
    for (const entry of map.values()) {
      if (entry.source === source) count++;
    }
    return count;
  }

  /** Distinct parents with a non-empty outstanding map (pre-TTL). */
  parentCount(): number {
    return this.outstanding.size;
  }

  /** Sum of outstanding subagent entries across all parents (pre-TTL). */
  totalOutstanding(): number {
    let total = 0;
    for (const map of this.outstanding.values()) total += map.size;
    return total;
  }

  /** Retention counts for memory-ledger diagnostics. */
  getRetentionMetrics(): { maxExpiredAgents: number; maxExpiredEntries: number } {
    let maxExpiredEntries = 0;
    for (const set of this.maxExpiredChildren.values()) maxExpiredEntries += set.size;
    return {
      maxExpiredAgents: this.maxExpiredChildren.size,
      maxExpiredEntries,
    };
  }

  /**
   * Pure read-only check whether `agentId` has at least one subagent entry
   * still within both the 30m idle TTL and 90m max ceiling.
   */
  hasFresh(agentId: string, now: number = Date.now()): boolean {
    const map = this.outstanding.get(agentId);
    if (!map) return false;
    for (const entry of map.values()) {
      if (this.isFresh(entry, now)) return true;
    }
    return false;
  }

  /**
   * Outstanding subagents across all parents that are still inside the idle
   * TTL and max ceiling. Read-only: unlike {@link evictStale} it drops nothing.
   */
  totalFresh(now: number = Date.now()): number {
    let total = 0;
    for (const map of this.outstanding.values()) {
      for (const entry of map.values()) {
        if (this.isFresh(entry, now)) total++;
      }
    }
    return total;
  }

  /**
   * Drop subagent entries past the 30m idle TTL or 90m max ceiling.
   */
  evictStale(agentId: string, now: number = Date.now()): EvictStaleResult {
    const res = this.evictStaleDetailed(agentId, now);
    return { remaining: res.remaining, evicted: res.evicted };
  }

  evictStaleDetailed(agentId: string, now: number = Date.now()): DetailedEvictStaleResult {
    const map = this.outstanding.get(agentId);
    if (!map) {
      return {
        remaining: 0,
        evicted: 0,
        subagentHookEvicted: 0,
        childStreamIdleEvicted: 0,
        childStreamMaxEvicted: 0,
        childStreamEvicted: 0,
      };
    }
    let subagentHookEvicted = 0;
    let childStreamIdleEvicted = 0;
    let childStreamMaxEvicted = 0;
    for (const [subagentId, entry] of map) {
      if (now - entry.startedAt > SUBAGENT_MAX_TTL_MS) {
        map.delete(subagentId);
        if (entry.source === 'child_stream') {
          childStreamMaxEvicted++;
          this.markMaxExpired(agentId, subagentId);
        } else {
          subagentHookEvicted++;
        }
      } else if (now - entry.lastActivityAt > SUBAGENT_IDLE_TTL_MS) {
        map.delete(subagentId);
        if (entry.source === 'child_stream') childStreamIdleEvicted++;
        else subagentHookEvicted++;
      }
    }
    if (map.size === 0) this.outstanding.delete(agentId);
    const childStreamEvicted = childStreamIdleEvicted + childStreamMaxEvicted;
    return {
      remaining: map.size,
      evicted: subagentHookEvicted + childStreamEvicted,
      subagentHookEvicted,
      childStreamIdleEvicted,
      childStreamMaxEvicted,
      childStreamEvicted,
    };
  }

  /**
   * Suppress eligible anomaly types when one or more background subagents are
   * still running after TTL eviction. Other anomaly types pass through.
   *
   * Side-effect free w.r.t. detection-stats so it can be called from both write
   * (processEvents, applyWatchdogVerdict) and read (getEventAnomaly) paths.
   */
  suppressIfRunning(
    anomaly: Anomaly | null,
    agentId: string,
    now: number = Date.now(),
  ): SuppressIfRunningResult {
    const res = this.suppressIfRunningDetailed(anomaly, agentId, now);
    return { anomaly: res.anomaly, remaining: res.remaining, evicted: res.evicted };
  }

  suppressIfRunningDetailed(
    anomaly: Anomaly | null,
    agentId: string,
    now: number = Date.now(),
  ): DetailedSuppressIfRunningResult {
    if (!anomaly || !SUBAGENT_SUPPRESSIBLE_TYPES.has(anomaly.type)) {
      return {
        anomaly,
        remaining: this.size(agentId),
        evicted: 0,
        subagentHookEvicted: 0,
        childStreamIdleEvicted: 0,
        childStreamMaxEvicted: 0,
        childStreamEvicted: 0,
      };
    }
    const res = this.evictStaleDetailed(agentId, now);
    return {
      anomaly: res.remaining > 0 ? null : anomaly,
      ...res,
    };
  }

  private isFresh(entry: SubagentEntry, now: number): boolean {
    return now - entry.lastActivityAt <= SUBAGENT_IDLE_TTL_MS && now - entry.startedAt <= SUBAGENT_MAX_TTL_MS;
  }

  private markMaxExpired(agentId: string, key: string): void {
    let set = this.maxExpiredChildren.get(agentId);
    if (!set) {
      set = new Set();
      this.maxExpiredChildren.set(agentId, set);
    }
    if (set.has(key)) return;
    if (set.size >= MAX_EXPIRED_CHILDREN_PER_AGENT) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
    set.add(key);
  }
}
