/**
 * Per-key single-flight TTL cache with monotonic generation fencing.
 *
 * Designed for slow server-side probe endpoints (such as plugin and daemon
 * status checks) where concurrent callers should share one in-flight probe,
 * warm reads should stay fast within a short TTL, and mutations must never be
 * clobbered by a slow pre-mutation read finishing late.
 */

export interface SingleFlightTtlCacheOptions {
  /** Cache entry lifetime in milliseconds. Defaults to 30,000 ms. */
  ttlMs?: number;
  /** Optional upper bound in milliseconds for each underlying loader call. */
  timeoutMs?: number;
  /** Optional clock override for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

export interface CacheGetOptions {
  /** Skip cached entries and in-flight probes, bump generation, and re-run loader. */
  bypass?: boolean;
}

export interface CacheMetaResult<T> {
  value: T;
  fetchedAt: string;
  cached: boolean;
  ageMs: number;
}

interface CachedEntry<T> {
  value: T;
  fetchedAtMs: number;
  fetchedAt: string;
}

interface InflightLoad<T> {
  generation: number;
  promise: Promise<CacheMetaResult<T>>;
}

interface KeyState<T> {
  generation: number;
  entry?: CachedEntry<T>;
  inflight?: InflightLoad<T>;
}

export const DEFAULT_PROBE_CACHE_TTL_MS = 30_000;

export class SingleFlightTtlCache<T> {
  private readonly ttlMs: number;
  private readonly timeoutMs: number | undefined;
  private readonly now: () => number;
  private readonly keys = new Map<string, KeyState<T>>();

  constructor(options: SingleFlightTtlCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_PROBE_CACHE_TTL_MS;
    this.timeoutMs = options.timeoutMs;
    this.now = options.now ?? Date.now;
  }

  private stateFor(key: string): KeyState<T> {
    let state = this.keys.get(key);
    if (!state) {
      state = { generation: 0 };
      this.keys.set(key, state);
    }
    return state;
  }

  private runWithOptionalTimeout(key: string, loader: () => Promise<T>): Promise<T> {
    if (this.timeoutMs === undefined || this.timeoutMs <= 0) {
      return loader();
    }
    const timeoutMs = this.timeoutMs;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Cache loader timed out after ${timeoutMs}ms for key "${key}"`));
      }, timeoutMs);
      loader().then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  /**
   * Read a cached value along with freshness metadata, coalescing concurrent
   * misses on the same key onto a single in-flight probe.
   *
   * When `options.bypass` is true, the key's generation counter increments and
   * any cached value or in-flight load is bypassed so older slow loads cannot
   * overwrite the fresh result once they settle.
   */
  async getWithMeta(
    key: string,
    loader: () => Promise<T>,
    options: CacheGetOptions = {},
  ): Promise<CacheMetaResult<T>> {
    const state = this.stateFor(key);
    const bypass = options.bypass === true;

    if (bypass) {
      state.generation += 1;
      state.entry = undefined;
      state.inflight = undefined;
    } else {
      const existing = state.entry;
      if (existing && this.ttlMs > 0) {
        const ageMs = Math.max(0, this.now() - existing.fetchedAtMs);
        if (ageMs < this.ttlMs) {
          return {
            value: existing.value,
            fetchedAt: existing.fetchedAt,
            cached: true,
            ageMs,
          };
        }
      }
      if (state.inflight && state.inflight.generation === state.generation) {
        return state.inflight.promise;
      }
    }

    const capturedGen = state.generation;
    const inflight: InflightLoad<T> = {
      generation: capturedGen,
      promise: undefined as unknown as Promise<CacheMetaResult<T>>,
    };

    const promise = this.runWithOptionalTimeout(key, loader)
      .then((value): CacheMetaResult<T> => {
        const fetchedAtMs = this.now();
        const fetchedAt = new Date(fetchedAtMs).toISOString();
        // Fence against late pre-invalidation or pre-bypass resolutions.
        if (state.generation === capturedGen) {
          state.entry = { value, fetchedAtMs, fetchedAt };
        }
        return {
          value,
          fetchedAt,
          cached: false,
          ageMs: 0,
        };
      })
      .finally(() => {
        if (state.inflight === inflight) {
          state.inflight = undefined;
        }
      });

    inflight.promise = promise;
    state.inflight = inflight;
    return promise;
  }

  /**
   * Convenience wrapper returning only the cached or freshly loaded value.
   */
  async get(
    key: string,
    loader: () => Promise<T>,
    options?: CacheGetOptions,
  ): Promise<T> {
    const result = await this.getWithMeta(key, loader, options);
    return result.value;
  }

  /**
   * Drop the cached entry and detach any in-flight load for `key` (or for all
   * keys when omitted), bumping generation so late pre-invalidation loads do
   * not repopulate stale state.
   */
  invalidate(key?: string): void {
    if (key !== undefined) {
      const state = this.keys.get(key);
      if (!state) return;
      state.generation += 1;
      state.entry = undefined;
      state.inflight = undefined;
      return;
    }
    for (const state of this.keys.values()) {
      state.generation += 1;
      state.entry = undefined;
      state.inflight = undefined;
    }
  }
}
