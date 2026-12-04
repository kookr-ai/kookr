import { readFile, writeFile, rename, copyFile, stat, mkdir, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * ClaudeSettingsStore — the single owner of Claude Code's *scoped* settings
 * files (user / user-local / project / project-local). RFC Layer 0 / R7.
 *
 * Pure with respect to locking: it takes **no** lock of its own. A caller that
 * mutates passes a `withLock(fn)` so the one module-owned
 * `PluginMutationService` lock serializes settings writes against plugins-dir
 * writes. The store owns three keys — `enabledPlugins`, `permissions.deny`, and
 * `extraKnownMarketplaces[*].autoUpdate` — and nothing else parses their format.
 *
 * Tri-state is load-bearing: a plugin absent from every scope's
 * `enabledPlugins` is `default` (native default), NOT `disabled`. Reads are
 * malformed-tolerant: a missing or unparseable file is skipped, never thrown.
 */

/** The settings scopes Claude Code reads, highest precedence first. */
export type SettingsScope = 'projectLocal' | 'project' | 'userLocal' | 'user';

/** Every {@link SettingsScope} in Claude Code's precedence order, highest first. */
export const SETTINGS_SCOPES_HIGHEST_FIRST: readonly SettingsScope[] = ['projectLocal', 'project', 'userLocal', 'user'];

/** True when scope `a` takes precedence over scope `b` (a setting in `a` overrides one in `b`). */
export function scopeOutranks(a: SettingsScope, b: SettingsScope): boolean {
  return SETTINGS_SCOPES_HIGHEST_FIRST.indexOf(a) < SETTINGS_SCOPES_HIGHEST_FIRST.indexOf(b);
}

/** Resolved tri-state enablement for a plugin. */
export type Enablement = 'enabled' | 'disabled' | 'default';

export interface EnablementResolution {
  state: Enablement;
  /** The scope whose explicit boolean decided it, when not `default`. */
  decidedBy?: SettingsScope;
}

export interface ScopeFile {
  scope: SettingsScope;
  path: string;
}

/** Minimal shape of a Claude Code settings file (only keys the store owns). */
interface SettingsFileData {
  enabledPlugins?: Record<string, unknown>;
  permissions?: { deny?: unknown; allow?: unknown };
  extraKnownMarketplaces?: Record<string, { autoUpdate?: unknown }>;
}

interface LoadedScope {
  scope: SettingsScope;
  path: string;
  data: SettingsFileData;
}

/**
 * Thrown when the target settings file changed on disk between the read and the
 * write (a terminal `/plugin` or `claude plugin enable` that does not take the
 * Kookr lock). Named loudly so the route can 409 (RFC Edge cases / R8).
 */
export class ConcurrentSettingsWriteError extends Error {
  constructor(public readonly path: string) {
    super(`Settings file changed under the lock before write: ${path}`);
    this.name = 'ConcurrentSettingsWriteError';
  }
}

/**
 * The settings file exists but is not a JSON object (syntax error, array,
 * scalar). Writing our single key over it would replace every permission,
 * hook and MCP setting the operator has, so the write is refused (#4354).
 */
export class MalformedSettingsFileError extends Error {
  constructor(public readonly path: string) {
    super(`Settings file is not a valid JSON object; refusing to overwrite it: ${path}`);
    this.name = 'MalformedSettingsFileError';
  }
}

/**
 * Build the scope → path list in Claude Code's documented precedence order
 * (highest first): project-local, project, user-local, user. Mirrors the files
 * `ralph-plugin-coexistence` scans, but keyed by scope.
 */
export function defaultScopeFiles(cwd: string, home: string = homedir()): ScopeFile[] {
  return [
    { scope: 'projectLocal', path: join(cwd, '.claude', 'settings.local.json') },
    { scope: 'project', path: join(cwd, '.claude', 'settings.json') },
    { scope: 'userLocal', path: join(home, '.claude', 'settings.local.json') },
    { scope: 'user', path: join(home, '.claude', 'settings.json') },
  ];
}

/**
 * Resolve a plugin's tri-state enablement from scopes in precedence order
 * (highest first). The first scope with an explicit boolean for the plugin
 * wins; if none has one, the result is `default`. Pure — exported for tests.
 */
export function resolveEnablementFromScopes(
  scopesHighestFirst: Array<{ scope: SettingsScope; enabledPlugins?: Record<string, unknown> }>,
  pluginId: string,
): EnablementResolution {
  for (const { scope, enabledPlugins } of scopesHighestFirst) {
    const value = enabledPlugins?.[pluginId];
    if (value === true) return { state: 'enabled', decidedBy: scope };
    if (value === false) return { state: 'disabled', decidedBy: scope };
  }
  return { state: 'default' };
}

/**
 * Apply an inverse single-key edit to `enabledPlugins`: set the plugin's
 * boolean when `value` is a boolean, or remove the key entirely when `value` is
 * `undefined` (restoring the tri-state `default`). Returns a NEW object; never
 * mutates the input, and leaves every other key untouched (R8: never a
 * whole-file rewrite of unrelated keys). Pure — exported for tests.
 */
export function applyEnabledPluginEdit(
  current: SettingsFileData,
  pluginId: string,
  value: boolean | undefined,
): SettingsFileData {
  const next: SettingsFileData = { ...current };
  const map: Record<string, unknown> = { ...(current.enabledPlugins ?? {}) };
  if (value === undefined) {
    delete map[pluginId];
  } else {
    map[pluginId] = value;
  }
  if (Object.keys(map).length === 0) {
    delete next.enabledPlugins;
  } else {
    next.enabledPlugins = map;
  }
  return next;
}

/**
 * Apply an inverse single-key edit to `extraKnownMarketplaces[marketplace]
 * .autoUpdate`: set the boolean when `value` is a boolean, or remove just the
 * `autoUpdate` key when `value` is `undefined` (restoring the native default).
 * Every OTHER field on the marketplace entry, and every other marketplace, is
 * preserved untouched; an entry that becomes empty, and an
 * `extraKnownMarketplaces` that becomes empty, are pruned. Returns a NEW object;
 * never mutates the input (R8: never a whole-file rewrite of unrelated keys).
 * Pure — exported for tests.
 */
export function applyAutoUpdateEdit(
  current: SettingsFileData,
  marketplace: string,
  value: boolean | undefined,
): SettingsFileData {
  const next: SettingsFileData = { ...current };
  const markets: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(current.extraKnownMarketplaces ?? {})) {
    markets[k] = { ...(v as Record<string, unknown>) };
  }
  const entry: Record<string, unknown> = { ...(markets[marketplace] ?? {}) };
  if (value === undefined) {
    delete entry.autoUpdate;
  } else {
    entry.autoUpdate = value;
  }
  if (Object.keys(entry).length === 0) {
    delete markets[marketplace];
  } else {
    markets[marketplace] = entry;
  }
  if (Object.keys(markets).length === 0) {
    delete next.extraKnownMarketplaces;
  } else {
    next.extraKnownMarketplaces = markets as Record<string, { autoUpdate?: unknown }>;
  }
  return next;
}

function parseSettings(raw: string): SettingsFileData | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  return parsed as SettingsFileData;
}

export interface WriteEnablementResult {
  path: string;
  /** The plugin's boolean before the edit, or `undefined` when it was absent (default). */
  previousValue: boolean | undefined;
  /** Where the pre-write backup copy was written, or null when the file did not exist. */
  backupPath: string | null;
}

export class ClaudeSettingsStore {
  constructor(private readonly scopeFiles: ScopeFile[]) {}

  /** Load every scope, skipping missing/malformed files (never throws). */
  private async loadScopes(): Promise<LoadedScope[]> {
    const loaded: LoadedScope[] = [];
    for (const { scope, path } of this.scopeFiles) {
      let raw: string;
      try {
        raw = await readFile(path, 'utf8');
      } catch {
        continue; // missing file — skip
      }
      const data = parseSettings(raw);
      if (data === null) continue; // malformed — skip
      loaded.push({ scope, path, data });
    }
    return loaded;
  }

  /** Resolve a plugin's tri-state enablement across all scopes (precedence-ordered). */
  async resolveEnablement(pluginId: string): Promise<EnablementResolution> {
    const scopes = await this.loadScopes();
    return resolveEnablementFromScopes(
      scopes.map(({ scope, data }) => ({ scope, enabledPlugins: data.enabledPlugins })),
      pluginId,
    );
  }

  /**
   * The effective `permissions.deny` list, collected across scopes (union).
   * Returns only string entries; malformed entries are dropped.
   */
  async readDenies(): Promise<string[]> {
    const scopes = await this.loadScopes();
    const out = new Set<string>();
    for (const { data } of scopes) {
      const deny = data.permissions?.deny;
      if (Array.isArray(deny)) {
        for (const d of deny) if (typeof d === 'string') out.add(d);
      }
    }
    return [...out];
  }

  /**
   * Read the per-marketplace `autoUpdate` flag from `extraKnownMarketplaces`,
   * resolving across scopes (highest precedence first). Returns `undefined`
   * when no scope sets it — the caller then applies the documented default
   * (ON for official/claude.ai, OFF for others) rather than assuming the key
   * exists (R6 / Edge cases).
   */
  async readAutoUpdate(marketplace: string): Promise<boolean | undefined> {
    const scopes = await this.loadScopes();
    for (const { data } of scopes) {
      const entry = data.extraKnownMarketplaces?.[marketplace];
      const value = entry?.autoUpdate;
      if (typeof value === 'boolean') return value;
    }
    return undefined;
  }

  /**
   * The explicit per-marketplace `autoUpdate` boolean held by EACH scope file
   * (a scope that does not set it is absent from the result). Unlike
   * {@link readAutoUpdate} this does not resolve precedence: a writer that must
   * restore each file exactly needs every file's own value, and one that wants
   * its value to take effect must also cover any higher-precedence scope.
   */
  async readAutoUpdateByScope(marketplace: string): Promise<Partial<Record<SettingsScope, boolean>>> {
    const out: Partial<Record<SettingsScope, boolean>> = {};
    for (const { scope, data } of await this.loadScopes()) {
      const value = data.extraKnownMarketplaces?.[marketplace]?.autoUpdate;
      if (typeof value === 'boolean') out[scope] = value;
    }
    return out;
  }

  /**
   * Inverse single-key write of `enabledPlugins[pluginId]` at the given scope,
   * lock-agnostic: the caller passes `withLock` so the one module-owned lock
   * serializes this write against plugins-dir mutations (R7). The sequence,
   * under the lock:
   *
   *   1. read + hash the target file;
   *   2. back it up (copy aside) before any write;
   *   3. re-read immediately before writing and assert the hash is unchanged —
   *      fail loudly ({@link ConcurrentSettingsWriteError}) on a concurrent
   *      writer (R8 / Edge cases);
   *   4. apply the single-key edit and write atomically (temp + rename).
   *
   * Returns the previous value so the caller can undo with an inverse edit
   * (never a whole-file restore).
   */
  async writeEnablement(
    pluginId: string,
    value: boolean | undefined,
    opts: { scope: SettingsScope; withLock: <T>(fn: () => Promise<T>) => Promise<T> },
  ): Promise<WriteEnablementResult> {
    const target = this.scopeFiles.find((s) => s.scope === opts.scope);
    if (!target) {
      throw new Error(`Unknown settings scope: ${opts.scope}`);
    }
    const path = target.path;

    // Snapshot the file the edit is based on, OUTSIDE the lock. Its hash is the
    // baseline the in-lock guard asserts against.
    const before = await readTarget(path);

    return opts.withLock(async () => {
      // Concurrent-writer guard (R8 / Edge cases): re-read under the lock and
      // fail loudly if the file changed since the snapshot — a terminal
      // /plugin or `claude plugin enable` that does not take the Kookr lock.
      const guard = await readTarget(path);
      if (guard.hash !== before.hash) {
        throw new ConcurrentSettingsWriteError(path);
      }

      const current = editableSettings(path, guard);
      const previousRaw = current.enabledPlugins?.[pluginId];
      const previousValue = typeof previousRaw === 'boolean' ? previousRaw : undefined;

      // Back up before writing (R8). Nothing to back up when the file is absent.
      let backupPath: string | null = null;
      if (guard.exists) {
        backupPath = `${path}.kookr-settings-backup-${Date.now()}-${process.pid}`;
        await copyFile(path, backupPath);
      }

      const next = applyEnabledPluginEdit(current, pluginId, value);
      await atomicWriteJson(path, next);
      return { path, previousValue, backupPath };
    });
  }

  /**
   * Inverse single-key write of `extraKnownMarketplaces[marketplace].autoUpdate`
   * at the given scope — the dual-writer guard for Layer-4 auto-update (R6):
   * Kookr writes `false` for a plugin it holds in `apply-when-idle` so Claude
   * Code's own updater and Kookr never both move it, and REVERTS (writes
   * `undefined` → removes the key → native default) when the policy returns to
   * `off`. Same lock-agnostic, back-up-then-TOCTOU-guard-then-atomic-write
   * sequence as {@link writeEnablement}. Returns the previous boolean (or
   * `undefined` when absent) so the caller knows whether a write/revert was even
   * needed.
   */
  async writeAutoUpdate(
    marketplace: string,
    value: boolean | undefined,
    opts: { scope: SettingsScope; withLock: <T>(fn: () => Promise<T>) => Promise<T> },
  ): Promise<WriteEnablementResult> {
    const target = this.scopeFiles.find((s) => s.scope === opts.scope);
    if (!target) {
      throw new Error(`Unknown settings scope: ${opts.scope}`);
    }
    const path = target.path;
    const before = await readTarget(path);

    return opts.withLock(async () => {
      const guard = await readTarget(path);
      if (guard.hash !== before.hash) {
        throw new ConcurrentSettingsWriteError(path);
      }

      const current = editableSettings(path, guard);
      const previousRaw = current.extraKnownMarketplaces?.[marketplace]?.autoUpdate;
      const previousValue = typeof previousRaw === 'boolean' ? previousRaw : undefined;

      let backupPath: string | null = null;
      if (guard.exists) {
        backupPath = `${path}.kookr-settings-backup-${Date.now()}-${process.pid}`;
        await copyFile(path, backupPath);
      }

      const next = applyAutoUpdateEdit(current, marketplace, value);
      await atomicWriteJson(path, next);
      return { path, previousValue, backupPath };
    });
  }
}

interface ReadTargetResult {
  exists: boolean;
  /** SHA-256 of the raw bytes, or null when the file does not exist. */
  hash: string | null;
  data: SettingsFileData | null;
}

async function readTarget(path: string): Promise<ReadTargetResult> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (err) {
    // Only a missing file is "absent". EACCES/EISDIR/EIO must not be mistaken
    // for an empty file and then overwritten.
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, hash: null, data: null };
    }
    throw err;
  }
  const hash = createHash('sha256').update(raw).digest('hex');
  return { exists: true, hash, data: parseSettings(raw) };
}

/** The object to edit: `{}` for an absent file, refusal for an unparseable one. */
function editableSettings(path: string, target: ReadTargetResult): SettingsFileData {
  if (!target.exists) return {};
  if (target.data === null) throw new MalformedSettingsFileError(path);
  return target.data;
}

async function atomicWriteJson(path: string, data: SettingsFileData): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.kookr-tmp-${Date.now()}-${process.pid}`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tmp, serialized, 'utf8');
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => { /* never created, or already renamed */ });
    throw err;
  }
}

/** Exposed for tests that assert mtime semantics without touching internals. */
export async function fileMtimeMs(path: string): Promise<number | null> {
  try {
    const s = await stat(path);
    return s.mtimeMs;
  } catch {
    return null;
  }
}
