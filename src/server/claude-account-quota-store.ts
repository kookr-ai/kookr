/**
 * Holds the per-account out-of-quota state in memory and mirrors it to a small
 * file (`<kookrDir>/claude-account-quota.json`), so a restart does not forget
 * that an account is still limited. Pure rules live in
 * `core/claude-account-quota.ts`.
 */

import { readFileSync } from 'node:fs';
import { atomicWriteFile } from '../core/persistence-utils.js';
import {
  clearOutOfQuota,
  emptyClaudeAccountQuotaState,
  isOutOfQuota,
  markOutOfQuota,
  parseClaudeAccountQuotaState,
  type ClaudeAccountQuotaState,
} from '../core/claude-account-quota.js';

export class ClaudeAccountQuotaStore {
  private state: ClaudeAccountQuotaState;
  /** Writes run one after another so the file always ends at the latest state. */
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly file?: string) {
    this.state = emptyClaudeAccountQuotaState();
    if (file) {
      try {
        this.state = parseClaudeAccountQuotaState(JSON.parse(readFileSync(file, 'utf-8')));
      } catch {
        // Missing or unreadable: start empty. The state is a hint, never a gate on its own.
      }
    }
  }

  snapshot(): ClaudeAccountQuotaState {
    return this.state;
  }

  isOutOfQuota(account: string, nowMs: number = Date.now()): boolean {
    return isOutOfQuota(this.state, account, nowMs);
  }

  markOutOfQuota(account: string, resetMs?: number, nowMs: number = Date.now()): void {
    this.state = markOutOfQuota(this.state, account, nowMs, resetMs);
    this.persist();
  }

  clear(account: string): void {
    const next = clearOutOfQuota(this.state, account);
    if (next === this.state) return;
    this.state = next;
    this.persist();
  }

  private persist(): void {
    if (!this.file) return;
    // Best effort and asynchronous: the in-memory state is what the sweeps read.
    const file = this.file;
    const body = `${JSON.stringify(this.state, null, 2)}\n`;
    this.writes = this.writes
      .then(() => atomicWriteFile(file, body))
      .catch((err: unknown) => {
        console.warn('[claude-failover] could not save the out-of-quota state:', err instanceof Error ? err.message : err);
      });
  }
}
