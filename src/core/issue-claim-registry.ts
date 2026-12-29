import { isTerminalStatus } from './task-status.js';
import {
  claimKeyString,
  type ClaimEvent,
  type ClaimKey,
  type ClaimManyResult,
  type ClaimOwnerRecord,
  type ClaimResult,
  type ClaimTaskPort,
  type ClaimTaskView,
  type IssueClaim,
} from './issue-claim-types.js';

/**
 * IssueClaimRegistry — single owner of authoritative issue-ownership state
 * (RFC: rfc-issue-ownership-lock).
 *
 * Modeled on {@link WorktreeLeaseService}: an in-memory Map is the live
 * authority (R2); `Task.issueClaim` / `Task.issueClaims` are its durable
 * projection, written only through the injected port (R3). The whole `claim()`
 * and `claimMany()` bodies are synchronous — no await between check and set
 * (R4) — which, combined with the single server process (R27), makes the
 * compare-and-set atomic by construction.
 *
 * Liveness/staleness is deliberately NOT consulted here: the only ownership
 * test is the synchronous store status (`isTerminalStatus`). Confirmed-dead
 * reclaim rides the reconcile-driven terminate → `releaseAllFor` (R12);
 * time-based staleness raises a coordinator finding elsewhere (R13).
 *
 * Every decision is emitted through the injected sink — the sink is the sole
 * audit author (R21); callers consume the structured return values instead of
 * re-deriving events.
 */
export class IssueClaimRegistry {
  /** key (claimKeyString) → owning taskId. The live authority. */
  private owners = new Map<string, string>();

  constructor(
    private readonly port: ClaimTaskPort,
    private readonly emit: (event: ClaimEvent) => void,
  ) {}

  /**
   * Rebuild the authority map from persisted `issueClaims` / `issueClaim`
   * fields on non-terminal tasks. Called once at boot, before the HTTP
   * listener serves requests (RFC §8 boot-ordering invariant).
   */
  rebuildFromTasks(): { owners: number; activeTasks: number; ignoredTerminalFields: number } {
    this.owners.clear();
    let ignoredTerminalFields = 0;
    const views = this.port.activeTaskViews();
    for (const view of views) {
      const claims = this.claimsOfView(view);
      if (claims.length === 0) continue;
      if (isTerminalStatus(view.status)) {
        ignoredTerminalFields += claims.length;
        continue;
      }
      for (const claim of claims) {
        const key = claimKeyString(claim);
        // First non-terminal owner wins on (impossible-by-invariant) duplicates.
        if (!this.owners.has(key)) this.owners.set(key, view.id);
      }
    }
    return { owners: this.owners.size, activeTasks: views.length, ignoredTerminalFields };
  }

  /**
   * Atomic claim. Fully synchronous (R4): the held-check reads the holder's
   * in-memory store status only — never an async liveness probe.
   *
   * Re-entrant for the owner (R6). With `force`, displaces a live holder,
   * recording the takeover (R17). A holder that is terminal or missing is
   * reclaimed inline (orphan reclaim, R11) — its release should already have
   * fired via the lifecycle wrappers; this is the self-healing backstop.
   */
  claim(
    key: ClaimKey,
    claimant: { taskId: string; sessionId?: string },
    opts: { force?: boolean } = {},
  ): ClaimResult {
    const k = claimKeyString(key);
    const holderId = this.owners.get(k);

    if (holderId !== undefined) {
      const holder = this.port.getTaskView(holderId);
      const holderLive = holder !== undefined && !isTerminalStatus(holder.status);

      if (holderLive && holderId === claimant.taskId) {
        // Refresh the designated session — after a crash-relaunch the task
        // re-claims from a NEW session, and the owner block's `doing` must
        // follow the live session, not the dead one.
        if (claimant.sessionId !== undefined) {
          const claims = this.claimsOfView(holder);
          if (claims.length > 0) {
            const updated = claims.map((c) =>
              c.repo === key.repo && c.number === key.number
                ? { ...c, sessionId: claimant.sessionId }
                : c,
            );
            this.writeClaims(holderId, updated, updated.length === 1);
          }
        }
        this.emit({ decision: 'reentrant', ...key, requestingTaskId: claimant.taskId, requestingSessionId: claimant.sessionId });
        return { ok: true, reentrant: true };
      }

      if (holderLive && !opts.force) {
        this.emit({
          decision: 'denied', ...key,
          requestingTaskId: claimant.taskId,
          requestingSessionId: claimant.sessionId,
          priorOwnerTaskId: holderId,
        });
        return { ok: false, owner: this.toOwnerRecord(holder, key) };
      }

      if (holderLive && opts.force) {
        // CAS-guarded takeover (R17): still inside the synchronous section.
        const displaced = this.toOwnerRecord(holder, key);
        this.removeKeysFromHolderProjection(holderId, new Set([k]));
        this.owners.delete(k);
        this.grant(key, claimant, holderId);
        this.emit({
          decision: 'force', ...key,
          requestingTaskId: claimant.taskId,
          requestingSessionId: claimant.sessionId,
          priorOwnerTaskId: holderId,
          reason: `displaced owner status=${displaced.ownerStatus}`,
        });
        return { ok: true, reentrant: false, tookOver: displaced };
      }

      // Holder terminal or missing: stale map entry — reclaim and grant.
      this.owners.delete(k);
      if (holder) this.removeKeysFromHolderProjection(holderId, new Set([k]));
      this.emit({
        decision: 'orphan_reclaim', ...key,
        requestingTaskId: claimant.taskId,
        priorOwnerTaskId: holderId,
      });
    }

    this.grant(key, claimant);
    this.emit({ decision: 'granted', ...key, requestingTaskId: claimant.taskId, requestingSessionId: claimant.sessionId });
    return { ok: true, reentrant: false };
  }

  /**
   * Synchronous all-or-nothing atomic claim over multiple distinct issues
   * (RFC unified-issue-delivery Follow-up B).
   *
   * Validates that `keys` is non-empty and deduplicated, then inspects every
   * key before mutating anything. If any key is held by another live task
   * without `opts.force`, zero claims are modified, zero orphan reclaims run,
   * and zero existing claims of `claimant.taskId` are released.
   */
  claimMany(
    keys: ClaimKey[],
    claimant: { taskId: string; sessionId?: string },
    opts: { force?: boolean } = {},
  ): ClaimManyResult {
    if (!Array.isArray(keys) || keys.length === 0) {
      throw new Error('claimMany requires at least one issue key');
    }
    const normalized: Array<{ key: ClaimKey; k: string }> = [];
    const requestedSet = new Set<string>();
    for (const key of keys) {
      if (!key.repo || !Number.isInteger(key.number) || key.number <= 0) {
        throw new Error(`claimMany received invalid key: ${String(key.repo)}#${String(key.number)}`);
      }
      const k = claimKeyString(key);
      if (requestedSet.has(k)) {
        throw new Error(`claimMany received duplicate key: ${key.repo}#${key.number}`);
      }
      requestedSet.add(k);
      normalized.push({ key: { repo: key.repo, number: key.number }, k });
    }

    type PlanEntry =
      | { kind: 'free'; key: ClaimKey; k: string }
      | { kind: 'reentrant'; key: ClaimKey; k: string }
      | { kind: 'orphan'; key: ClaimKey; k: string; holderId: string; holder?: ClaimTaskView }
      | { kind: 'force'; key: ClaimKey; k: string; holderId: string; holder: ClaimTaskView };

    // Phase 1: check every key with zero mutations.
    const plan: PlanEntry[] = [];
    for (const { key, k } of normalized) {
      const holderId = this.owners.get(k);
      if (holderId === undefined) {
        plan.push({ kind: 'free', key, k });
        continue;
      }
      const holder = this.port.getTaskView(holderId);
      const holderLive = holder !== undefined && !isTerminalStatus(holder.status);
      if (holderLive && holderId === claimant.taskId) {
        plan.push({ kind: 'reentrant', key, k });
        continue;
      }
      if (holderLive && !opts.force) {
        this.emit({
          decision: 'denied',
          ...key,
          requestingTaskId: claimant.taskId,
          requestingSessionId: claimant.sessionId,
          priorOwnerTaskId: holderId,
        });
        return { ok: false, key, owner: this.toOwnerRecord(holder, key) };
      }
      if (holderLive && opts.force) {
        plan.push({ kind: 'force', key, k, holderId, holder });
        continue;
      }
      plan.push({ kind: 'orphan', key, k, holderId, holder });
    }

    // Collect any keys currently owned by claimant outside the requested set.
    const extraOwnedKeys: Array<{ k: string; key: ClaimKey }> = [];
    for (const [k, ownerId] of this.owners) {
      if (ownerId !== claimant.taskId || requestedSet.has(k)) continue;
      extraOwnedKeys.push({ k, key: this.parseKeyString(k) });
    }

    const allReentrant = plan.every((p) => p.kind === 'reentrant');
    if (allReentrant && extraOwnedKeys.length === 0) {
      if (claimant.sessionId !== undefined) {
        const holder = this.port.getTaskView(claimant.taskId);
        const existing = holder ? this.claimsOfView(holder) : [];
        if (existing.length > 0) {
          const updated = existing.map((c) => ({ ...c, sessionId: claimant.sessionId }));
          this.writeClaims(claimant.taskId, updated, updated.length === 1);
        }
      }
      for (const entry of plan) {
        this.emit({
          decision: 'reentrant',
          ...entry.key,
          requestingTaskId: claimant.taskId,
          requestingSessionId: claimant.sessionId,
        });
      }
      return { ok: true, reentrant: true };
    }

    // Phase 2: all keys are clear — mutate atomically with zero yields.
    for (const { k, key } of extraOwnedKeys) {
      this.owners.delete(k);
      this.emit({
        decision: 'released',
        ...key,
        requestingTaskId: claimant.taskId,
        priorOwnerTaskId: claimant.taskId,
      });
    }

    const claimantView = this.port.getTaskView(claimant.taskId);
    const existingByKey = new Map<string, IssueClaim>();
    if (claimantView) {
      for (const existingClaim of this.claimsOfView(claimantView)) {
        existingByKey.set(claimKeyString(existingClaim), existingClaim);
      }
    }

    const tookOver: ClaimOwnerRecord[] = [];
    const removedByHolder = new Map<string, Set<string>>();
    const markRemoved = (holderId: string, k: string): void => {
      let set = removedByHolder.get(holderId);
      if (!set) {
        set = new Set();
        removedByHolder.set(holderId, set);
      }
      set.add(k);
    };

    for (const entry of plan) {
      if (entry.kind === 'force') {
        tookOver.push(this.toOwnerRecord(entry.holder, entry.key));
        this.owners.delete(entry.k);
        markRemoved(entry.holderId, entry.k);
      } else if (entry.kind === 'orphan') {
        this.owners.delete(entry.k);
        if (entry.holder) markRemoved(entry.holderId, entry.k);
      }
    }
    for (const [holderId, removedKeys] of removedByHolder) {
      this.removeKeysFromHolderProjection(holderId, removedKeys);
    }

    const now = new Date().toISOString();
    const finalClaims: IssueClaim[] = [];
    for (const entry of plan) {
      this.owners.set(entry.k, claimant.taskId);
      if (entry.kind === 'reentrant') {
        const prev = existingByKey.get(entry.k);
        finalClaims.push({
          repo: entry.key.repo,
          number: entry.key.number,
          claimedAt: prev?.claimedAt ?? now,
          ...(claimant.sessionId !== undefined
            ? { sessionId: claimant.sessionId }
            : prev?.sessionId !== undefined
              ? { sessionId: prev.sessionId }
              : {}),
          ...(prev?.takeoverOf !== undefined ? { takeoverOf: prev.takeoverOf } : {}),
        });
      } else {
        finalClaims.push({
          repo: entry.key.repo,
          number: entry.key.number,
          claimedAt: now,
          ...(claimant.sessionId !== undefined ? { sessionId: claimant.sessionId } : {}),
          ...(entry.kind === 'force' ? { takeoverOf: entry.holderId } : {}),
        });
      }
    }

    this.writeClaims(claimant.taskId, finalClaims, finalClaims.length === 1);

    let tookOverIdx = 0;
    for (const entry of plan) {
      if (entry.kind === 'reentrant') {
        this.emit({
          decision: 'reentrant',
          ...entry.key,
          requestingTaskId: claimant.taskId,
          requestingSessionId: claimant.sessionId,
        });
      } else if (entry.kind === 'force') {
        const displaced = tookOver[tookOverIdx++]!;
        this.emit({
          decision: 'force',
          ...entry.key,
          requestingTaskId: claimant.taskId,
          requestingSessionId: claimant.sessionId,
          priorOwnerTaskId: entry.holderId,
          reason: `displaced owner status=${displaced.ownerStatus}`,
        });
      } else if (entry.kind === 'orphan') {
        this.emit({
          decision: 'orphan_reclaim',
          ...entry.key,
          requestingTaskId: claimant.taskId,
          priorOwnerTaskId: entry.holderId,
        });
        this.emit({
          decision: 'granted',
          ...entry.key,
          requestingTaskId: claimant.taskId,
          requestingSessionId: claimant.sessionId,
        });
      } else {
        this.emit({
          decision: 'granted',
          ...entry.key,
          requestingTaskId: claimant.taskId,
          requestingSessionId: claimant.sessionId,
        });
      }
    }

    return {
      ok: true,
      reentrant: false,
      ...(tookOver.length > 0 ? { tookOver } : {}),
    };
  }

  /**
   * Release a single claim held by a task, leaving any sibling claims intact.
   * Holder-checked: only removes the key when `owners.get(k) === taskId` so a
   * stale or non-owning caller cannot release another task's claim (R10).
   */
  releaseOne(
    key: ClaimKey,
    taskId: string,
    reason: 'released' | 'dead_reclaim' | 'orphan_reclaim' = 'released',
  ): boolean {
    const k = claimKeyString(key);
    if (this.owners.get(k) !== taskId) return false;
    this.owners.delete(k);
    this.removeKeysFromHolderProjection(taskId, new Set([k]));
    this.emit({ decision: reason, ...key, requestingTaskId: taskId, priorOwnerTaskId: taskId });
    return true;
  }

  /**
   * Release every claim held by a task. Holder-checked by construction: only
   * map entries pointing at `taskId` are cleared, so a displaced-then-
   * terminal old owner cannot delete the new owner's claim (R10).
   */
  releaseAllFor(
    taskId: string,
    reason: 'released' | 'dead_reclaim' | 'orphan_reclaim' = 'released',
  ): ClaimKey[] {
    const released: ClaimKey[] = [];
    for (const [k, ownerId] of this.owners) {
      if (ownerId !== taskId) continue;
      this.owners.delete(k);
      const key = this.parseKeyString(k);
      released.push(key);
      this.emit({ decision: reason, ...key, requestingTaskId: taskId, priorOwnerTaskId: taskId });
    }
    if (released.length > 0) this.port.clearIssueClaim(taskId);
    return released;
  }

  /**
   * Release wrapper for hot-path call sites (terminal wrappers, reconcile —
   * RFC R9b): NEVER throws, so a registry defect cannot abort task-completion
   * cleanup or a reconcile tick. A failure is not silent either — it logs at
   * error level and emits `release_failed`, because a swallowed release
   * failure is a leaked claim and R14's no-leak guarantee is unfalsifiable
   * without the signal.
   */
  safeReleaseAllFor(
    taskId: string,
    reason: 'released' | 'dead_reclaim' | 'orphan_reclaim' = 'released',
  ): ClaimKey[] {
    try {
      return this.releaseAllFor(taskId, reason);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[issue-claims] release failed for task ${taskId}: ${message}`);
      try {
        let repo = '';
        let number = 0;
        try {
          const view = this.port.getTaskView(taskId);
          const claim = view ? this.claimsOfView(view)[0] : undefined;
          if (claim) ({ repo, number } = claim);
        } catch {
          // view lookup failed too — emit with empty key
        }
        this.emit({ decision: 'release_failed', repo, number, requestingTaskId: taskId, reason: message });
      } catch {
        // sink failure is already logged inside the sink; nothing else to do
      }
      return [];
    }
  }

  /** Bare ownership fact for one key, or null. Live decoration is server-side (R22). */
  ownerRecord(key: ClaimKey): ClaimOwnerRecord | null {
    const holderId = this.owners.get(claimKeyString(key));
    if (holderId === undefined) return null;
    const holder = this.port.getTaskView(holderId);
    if (!holder || isTerminalStatus(holder.status)) return null;
    return this.toOwnerRecord(holder, key);
  }

  /** All active claims, optionally filtered. */
  listRecords(filter: { repo?: string; number?: number } = {}): ClaimOwnerRecord[] {
    const records: ClaimOwnerRecord[] = [];
    for (const [k, holderId] of this.owners) {
      const holder = this.port.getTaskView(holderId);
      if (!holder || isTerminalStatus(holder.status)) continue;
      const key = this.parseKeyString(k);
      if (filter.repo !== undefined && key.repo !== filter.repo) continue;
      if (filter.number !== undefined && key.number !== filter.number) continue;
      records.push(this.toOwnerRecord(holder, key));
    }
    return records;
  }

  /**
   * Record that an automatic caller exhausted re-selection after exit-6
   * denials (RFC R16). Emits a single `exhausted` ClaimEvent so give-up is
   * observable in the audit log — callers also surface a coordinator finding.
   * Does not mutate ownership state.
   */
  recordExhausted(
    key: ClaimKey,
    opts: { requestingTaskId?: string; reason?: string } = {},
  ): void {
    this.emit({
      decision: 'exhausted',
      ...key,
      ...(opts.requestingTaskId !== undefined ? { requestingTaskId: opts.requestingTaskId } : {}),
      ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
    });
  }

  private grant(key: ClaimKey, claimant: { taskId: string; sessionId?: string }, takeoverOf?: string): void {
    // Single-claim call: claiming a new key releases any prior claim(s) held by the task.
    this.releaseAllFor(claimant.taskId);
    this.owners.set(claimKeyString(key), claimant.taskId);
    this.port.setIssueClaim(claimant.taskId, {
      repo: key.repo,
      number: key.number,
      claimedAt: new Date().toISOString(),
      ...(claimant.sessionId !== undefined ? { sessionId: claimant.sessionId } : {}),
      ...(takeoverOf !== undefined ? { takeoverOf } : {}),
    });
  }

  private claimsOfView(view: ClaimTaskView): IssueClaim[] {
    if (view.issueClaims && view.issueClaims.length > 0) return view.issueClaims;
    return view.issueClaim ? [view.issueClaim] : [];
  }

  private writeClaims(taskId: string, claims: IssueClaim[], preferSingle: boolean): void {
    if (claims.length === 0) {
      this.port.clearIssueClaim(taskId);
      return;
    }
    if (!preferSingle && this.port.setIssueClaims) {
      this.port.setIssueClaims(taskId, claims);
      return;
    }
    this.port.setIssueClaim(taskId, claims[0]!);
  }

  private removeKeysFromHolderProjection(holderId: string, removedKeys: Set<string>): void {
    const holder = this.port.getTaskView(holderId);
    if (!holder) return;
    const remaining = this.claimsOfView(holder).filter((c) => !removedKeys.has(claimKeyString(c)));
    if (remaining.length === 0) {
      this.port.clearIssueClaim(holderId);
      return;
    }
    this.writeClaims(holderId, remaining, remaining.length === 1);
  }

  private parseKeyString(k: string): ClaimKey {
    const [repo, numberStr] = k.split('\t');
    return { repo: repo ?? '', number: Number(numberStr) };
  }

  private toOwnerRecord(view: ClaimTaskView, key?: ClaimKey): ClaimOwnerRecord {
    const claims = this.claimsOfView(view);
    const claim = key
      ? claims.find((c) => c.repo === key.repo && c.number === key.number)
      : claims[0];
    return {
      repo: claim?.repo ?? key?.repo ?? '',
      number: claim?.number ?? key?.number ?? 0,
      taskId: view.id,
      claimedAt: claim?.claimedAt ?? '',
      ownerStatus: view.status,
      ...(claim?.sessionId !== undefined ? { sessionId: claim.sessionId } : {}),
      ...(claim?.takeoverOf !== undefined ? { takeoverOf: claim.takeoverOf } : {}),
      ...(view.name !== undefined ? { ownerName: view.name } : {}),
      ...(view.worktreePath !== undefined ? { worktreePath: view.worktreePath } : {}),
    };
  }
}
