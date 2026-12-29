/**
 * WorkspaceAttemptRepository — single owner of durable attempt records.
 *
 * Every preflight and cleanup action writes a record here.
 * Records survive UI disconnects and partial failures.
 * CleanupService writes through this boundary;
 * ContributionWorkspaceQuery reads through it.
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, openSync, readFileSync, renameSync, closeSync, unlinkSync, writeFileSync, fsyncSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  WorkspaceAttemptRecord,
  AttemptType,
  AttemptStatus,
  AttemptDisposition,
} from './workspace-types.js';

interface WorkspaceAttemptFile {
  version: 1;
  attempts: WorkspaceAttemptRecord[];
}

export class WorkspaceAttemptRepository {
  private attempts = new Map<string, WorkspaceAttemptRecord>();
  private filePath?: string;
  private loadError: Error | null = null;

  constructor(filePath?: string) {
    this.filePath = filePath;
    this.load();
  }

  /** Create a new attempt record. Returns the generated attemptId. */
  createAttempt(params: {
    type: AttemptType;
    projectId: string;
    worktreePath?: string;
    branch?: string;
    baselineRef?: string;
    baselineSha?: string;
    reasonCode: string;
    source: string;
    evidenceSummary: string;
    correlatedTaskId?: string;
    correlatedSessionId?: string;
    requestedDeleteBranch?: boolean;
    requestedDiscardDirtyState?: boolean;
    reviewFingerprint?: string;
    sweepRunId?: string;
  }): WorkspaceAttemptRecord {
    const now = new Date().toISOString();
    const record: WorkspaceAttemptRecord = {
      attemptId: randomUUID(),
      type: params.type,
      projectId: params.projectId,
      worktreePath: params.worktreePath,
      branch: params.branch,
      baselineRef: params.baselineRef,
      baselineSha: params.baselineSha,
      reasonCode: params.reasonCode,
      source: params.source,
      observedAt: now,
      startedAt: now,
      status: 'running',
      disposition: 'blocked',
      evidenceSummary: params.evidenceSummary,
      correlatedTaskId: params.correlatedTaskId,
      correlatedSessionId: params.correlatedSessionId,
      requestedDeleteBranch: params.requestedDeleteBranch,
      requestedDiscardDirtyState: params.requestedDiscardDirtyState,
      reviewFingerprint: params.reviewFingerprint,
      sweepRunId: params.sweepRunId,
    };
    this.attempts.set(record.attemptId, record);
    this.persist();
    return record;
  }

  /** Update an attempt's status and disposition. */
  updateAttempt(
    attemptId: string,
    patch: {
      status?: AttemptStatus;
      disposition?: AttemptDisposition;
      finishedAt?: string;
      lastProgressAt?: string;
      evidenceSummary?: string;
      stderrSummary?: string;
      correlatedTaskId?: string;
      correlatedSessionId?: string;
    },
  ): WorkspaceAttemptRecord | undefined {
    const record = this.attempts.get(attemptId);
    if (!record) return undefined;
    if (patch.status !== undefined) record.status = patch.status;
    if (patch.disposition !== undefined) record.disposition = patch.disposition;
    if (patch.finishedAt !== undefined) record.finishedAt = patch.finishedAt;
    if (patch.lastProgressAt !== undefined) record.lastProgressAt = patch.lastProgressAt;
    if (patch.evidenceSummary !== undefined) record.evidenceSummary = patch.evidenceSummary;
    if (patch.stderrSummary !== undefined) record.stderrSummary = patch.stderrSummary;
    if (patch.correlatedTaskId !== undefined) record.correlatedTaskId = patch.correlatedTaskId;
    if (patch.correlatedSessionId !== undefined) record.correlatedSessionId = patch.correlatedSessionId;
    this.persist();
    return record;
  }

  /** Complete an attempt (set status + disposition + finishedAt). */
  completeAttempt(
    attemptId: string,
    disposition: AttemptDisposition,
    evidenceSummary?: string,
  ): WorkspaceAttemptRecord | undefined {
    return this.updateAttempt(attemptId, {
      status: 'completed',
      disposition,
      finishedAt: new Date().toISOString(),
      evidenceSummary,
    });
  }

  /** Mark an attempt as passed. */
  passAttempt(attemptId: string, evidenceSummary?: string): WorkspaceAttemptRecord | undefined {
    return this.updateAttempt(attemptId, {
      status: 'passed',
      disposition: 'passed',
      finishedAt: new Date().toISOString(),
      evidenceSummary,
    });
  }

  /** Mark an attempt as blocked. */
  blockAttempt(attemptId: string, evidenceSummary?: string): WorkspaceAttemptRecord | undefined {
    return this.updateAttempt(attemptId, {
      status: 'blocked',
      disposition: 'blocked',
      finishedAt: new Date().toISOString(),
      evidenceSummary,
    });
  }

  /** Get a single attempt by ID. */
  getAttempt(attemptId: string): WorkspaceAttemptRecord | undefined {
    return this.attempts.get(attemptId);
  }

  /** List attempts for a project, ordered by startedAt descending. */
  listByProject(projectId: string, limit = 20): WorkspaceAttemptRecord[] {
    const result: WorkspaceAttemptRecord[] = [];
    for (const record of this.attempts.values()) {
      if (record.projectId === projectId) {
        result.push(record);
      }
    }
    result.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return result.slice(0, limit);
  }

  /**
   * List every attempt stamped with a given sweep runId, ordered by startedAt
   * ascending. Backs the reconnect-after-completion reconstruction of a sweep's
   * Removed manifest from durable state (no server-side report retention).
   */
  listBySweepRunId(sweepRunId: string): WorkspaceAttemptRecord[] {
    const result: WorkspaceAttemptRecord[] = [];
    for (const record of this.attempts.values()) {
      if (record.sweepRunId === sweepRunId) {
        result.push(record);
      }
    }
    result.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    return result;
  }

  private load(): void {
    if (!this.filePath) return;

    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf-8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.loadError = null;
        return;
      }
      // Not readable right now (permissions, I/O, not a regular file): record
      // loadError so persist() refuses to overwrite unseen audit history.
      this.loadError = err instanceof Error ? err : new Error(String(err));
      console.warn('[workspace] Failed to load workspace attempt history:', this.loadError.message);
      return;
    }

    try {
      const parsed = JSON.parse(raw) as Partial<WorkspaceAttemptFile>;
      for (const attempt of parsed.attempts ?? []) {
        this.attempts.set(attempt.attemptId, attempt);
      }
      this.loadError = null;
    } catch (err) {
      this.attempts.clear();
      // The content is damaged, and the next persist() replaces this file. Move
      // it aside first: the attempt history is an audit record and may be
      // recoverable by hand.
      const keptAt = this.setAsideDamagedFile();
      console.warn(
        '[workspace] Failed to load workspace attempt history:',
        err instanceof Error ? err.message : err,
        keptAt ? `(kept as ${keptAt})` : '(could not be moved aside; the next write replaces it)',
      );
    }
  }

  private setAsideDamagedFile(): string | null {
    if (!this.filePath) return null;
    const target = `${this.filePath}.corrupt-${new Date().toISOString()}-${randomUUID().slice(0, 8)}`;
    try {
      renameSync(this.filePath, target);
      return target;
    } catch {
      return null;
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    if (this.loadError) {
      throw new Error(
        `Cannot persist workspace attempt history while loadError is set (${this.loadError.message}). `
        + `Repair or remove ${this.filePath} and restart Kookr before modifying attempts.`,
        { cause: this.loadError },
      );
    }

    mkdirSync(dirname(this.filePath), { recursive: true });
    const tempPath = join(dirname(this.filePath), `.tmp-${randomUUID()}`);
    const payload: WorkspaceAttemptFile = {
      version: 1,
      attempts: Array.from(this.attempts.values()),
    };

    let renamed = false;
    try {
      const fd = openSync(tempPath, 'w');
      try {
        // Compact JSON: create/update rewrites the full attempts array; pretty-print
        // inflates bytes/CPU on every mutation with no parse benefit (issue #2280).
        // Load still accepts legacy pretty-printed files via JSON.parse.
        writeFileSync(fd, JSON.stringify(payload) + '\n', 'utf-8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }

      renameSync(tempPath, this.filePath);
      renamed = true;
    } finally {
      if (!renamed) {
        try { unlinkSync(tempPath); } catch { /* best-effort temp cleanup */ }
      }
    }
  }
}
