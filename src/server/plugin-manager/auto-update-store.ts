/**
 * AutoUpdateStore — the single Kookr-owned persistence for Layer-4 auto-update
 * state (RFC Layer 4 / R6): per-plugin policy, the last-observed installed
 * version (external-change baseline), persistent banners, and retained
 * pre-update snapshot metadata. ONE versioned JSON file under the Kookr data dir
 * (`<kookrDir>/plugin-auto-update.json`), same shape discipline as
 * `LoadoutStore` / `ConfigEpochStore`.
 *
 * Reads are malformed-tolerant: a missing file resolves to empty silently, and
 * an unreadable or corrupt file logs a warning and resolves to empty without
 * touching disk (an auto-update store that 500s must not be able to block a
 * spawn or the fleet view). Writes serialize through an internal promise chain,
 * treat only `ENOENT` as empty, rethrow non-`ENOENT` read errors without
 * writing, quarantine unparseable or non-object JSON before replacing it, and
 * persist via atomic replace.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile, quarantineCorruptJsonFile } from '../../core/persistence-utils.js';
import {
  AUTO_UPDATE_POLICIES,
  DEFAULT_AUTO_UPDATE_POLICY,
  type AutoUpdateBanner,
  type AutoUpdateFlagScope,
  type AutoUpdatePolicy,
  type AutoUpdateSnapshotMeta,
  type AutoUpdateStoreData,
} from '../../shared/contracts/plugins.js';
import { SETTINGS_SCOPES_HIGHEST_FIRST, type SettingsScope } from '../../core/claude-settings/settings-store.js';

// Compile-time guard: the contract's scope union must stay identical to the
// settings store's `SettingsScope` (the contract cannot import from core).
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const FLAG_SCOPE_MATCHES_SETTINGS_SCOPE: Equal<AutoUpdateFlagScope, SettingsScope> = true;
void FLAG_SCOPE_MATCHES_SETTINGS_SCOPE;

export const AUTO_UPDATE_STORE_FILENAME = 'plugin-auto-update.json';
export const AUTO_UPDATE_STORE_VERSION = 1;

function emptyData(): AutoUpdateStoreData {
  return {
    version: AUTO_UPDATE_STORE_VERSION,
    policies: {},
    observed: {},
    banners: {},
    snapshots: {},
    autoUpdateOwnership: {},
  };
}

function isFlagScope(value: unknown): value is AutoUpdateFlagScope {
  return typeof value === 'string' && (SETTINGS_SCOPES_HIGHEST_FIRST as readonly string[]).includes(value);
}

function isPolicy(value: unknown): value is AutoUpdatePolicy {
  return typeof value === 'string' && (AUTO_UPDATE_POLICIES as readonly string[]).includes(value);
}

function coerceBanner(value: unknown): AutoUpdateBanner | null {
  if (typeof value !== 'object' || value === null) return null;
  const b = value as Record<string, unknown>;
  if (typeof b.pluginId !== 'string') return null;
  if (b.kind !== 'verify-failed' && b.kind !== 'rollback-failed' && b.kind !== 'post-session') return null;
  if (typeof b.message !== 'string' || typeof b.raisedAt !== 'string') return null;
  return {
    pluginId: b.pluginId,
    kind: b.kind,
    message: b.message,
    raisedAt: b.raisedAt,
    ...(typeof b.snapshotPath === 'string' ? { snapshotPath: b.snapshotPath } : {}),
  };
}

function coerceSnapshot(value: unknown): AutoUpdateSnapshotMeta | null {
  if (typeof value !== 'object' || value === null) return null;
  const s = value as Record<string, unknown>;
  if (
    typeof s.pluginId !== 'string' ||
    typeof s.installPath !== 'string' ||
    typeof s.snapshotPath !== 'string' ||
    typeof s.takenAt !== 'string' ||
    typeof s.retainUntil !== 'string'
  ) {
    return null;
  }
  return {
    pluginId: s.pluginId,
    installPath: s.installPath,
    snapshotPath: s.snapshotPath,
    fromVersion: typeof s.fromVersion === 'string' ? s.fromVersion : null,
    takenAt: s.takenAt,
    retainUntil: s.retainUntil,
  };
}

function coerceData(parsed: unknown): AutoUpdateStoreData {
  if (typeof parsed !== 'object' || parsed === null) return emptyData();
  const obj = parsed as Partial<AutoUpdateStoreData>;
  const out = emptyData();
  for (const [id, p] of Object.entries(obj.policies ?? {})) {
    if (isPolicy(p)) out.policies[id] = p;
  }
  for (const [id, v] of Object.entries(obj.observed ?? {})) {
    if (typeof v === 'string' || v === null) out.observed[id] = v;
  }
  for (const [id, b] of Object.entries(obj.banners ?? {})) {
    const banner = coerceBanner(b);
    if (banner) out.banners[id] = banner;
  }
  for (const [id, s] of Object.entries(obj.snapshots ?? {})) {
    const snap = coerceSnapshot(s);
    if (snap) out.snapshots[id] = snap;
  }
  for (const [marketplace, o] of Object.entries(obj.autoUpdateOwnership ?? {})) {
    if (typeof o !== 'object' || o === null) continue;
    const { previousValue: prev, alsoPinned } = o as { previousValue?: unknown; alsoPinned?: unknown };
    if (prev === true || prev === false || prev === null) {
      const pins: Partial<Record<AutoUpdateFlagScope, boolean | null>> = {};
      if (typeof alsoPinned === 'object' && alsoPinned !== null) {
        for (const [scope, v] of Object.entries(alsoPinned)) {
          if (isFlagScope(scope) && (v === true || v === false || v === null)) pins[scope] = v;
        }
      }
      out.autoUpdateOwnership[marketplace] =
        Object.keys(pins).length > 0 ? { previousValue: prev, alsoPinned: pins } : { previousValue: prev };
    }
  }
  return out;
}

type ReadState =
  | { status: 'missing' | 'ok'; data: AutoUpdateStoreData }
  | { status: 'malformed' | 'unreadable'; data: AutoUpdateStoreData; error: unknown };

function isEnoentError(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

export class AutoUpdateStore {
  private readonly path: string;
  private updateChain: Promise<void> = Promise.resolve();

  constructor(dataDir: string, filename: string = AUTO_UPDATE_STORE_FILENAME) {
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
      if (isEnoentError(err)) return { status: 'missing', data: emptyData() };
      return { status: 'unreadable', data: emptyData(), error: err };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return { status: 'malformed', data: emptyData(), error: err };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        status: 'malformed',
        data: emptyData(),
        error: new Error(`Expected JSON object in ${this.path}`),
      };
    }
    return { status: 'ok', data: coerceData(parsed) };
  }

  /** Read the whole store (missing → empty; unreadable/corrupt → warn and return empty). */
  async read(): Promise<AutoUpdateStoreData> {
    const state = await this.readState();
    if (state.status === 'unreadable') {
      console.warn(`[auto-update-store] failed to read ${this.path}; returning empty defaults`, state.error);
    } else if (state.status === 'malformed') {
      console.warn(`[auto-update-store] corrupt JSON in ${this.path}; returning empty defaults`, state.error);
    }
    return state.data;
  }

  private async write(data: AutoUpdateStoreData): Promise<void> {
    await atomicWriteFile(this.path, `${JSON.stringify(data, null, 2)}\n`);
  }

  /**
   * Mutate the store under a serialized read-modify-write and persist atomically.
   * Non-`ENOENT` read errors rethrow without writing; corrupt JSON is quarantined
   * after `mutate` succeeds and before the replacement is written.
   */
  async update(mutate: (data: AutoUpdateStoreData) => void): Promise<AutoUpdateStoreData> {
    const run = this.updateChain.then(async () => {
      const state = await this.readState();
      if (state.status === 'unreadable') throw state.error;
      mutate(state.data);
      if (state.status === 'malformed') {
        const quarantinedPath = await quarantineCorruptJsonFile(this.path);
        console.warn(
          `[auto-update-store] corrupt JSON in ${this.path}; quarantined at ${quarantinedPath} before writing`,
          state.error,
        );
      }
      await this.write(state.data);
      return state.data;
    });
    // Keep the chain alive after a rejection so subsequent updates still run.
    this.updateChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The policy for a plugin (absent ⇒ default `off`). */
  async getPolicy(pluginId: string): Promise<AutoUpdatePolicy> {
    return (await this.read()).policies[pluginId] ?? DEFAULT_AUTO_UPDATE_POLICY;
  }

  /** Set (or clear, when `off`) a plugin's policy. */
  async setPolicy(pluginId: string, policy: AutoUpdatePolicy): Promise<void> {
    await this.update((data) => {
      if (policy === DEFAULT_AUTO_UPDATE_POLICY) delete data.policies[pluginId];
      else data.policies[pluginId] = policy;
    });
  }
}
