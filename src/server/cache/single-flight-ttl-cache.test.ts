import { describe, expect, it, vi } from 'vitest';
import { SingleFlightTtlCache } from './single-flight-ttl-cache.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('SingleFlightTtlCache', () => {
  it('returns cache hits with metadata until ttlMs expires', async () => {
    let nowMs = 1_000;
    const cache = new SingleFlightTtlCache<string>({ ttlMs: 30_000, now: () => nowMs });
    const loader = vi.fn(async () => 'v1');

    const first = await cache.getWithMeta('plugins', loader);
    expect(first).toEqual({
      value: 'v1',
      fetchedAt: new Date(1_000).toISOString(),
      cached: false,
      ageMs: 0,
    });
    expect(loader).toHaveBeenCalledTimes(1);

    nowMs = 16_000;
    const second = await cache.getWithMeta('plugins', loader);
    expect(second).toEqual({
      value: 'v1',
      fetchedAt: new Date(1_000).toISOString(),
      cached: true,
      ageMs: 15_000,
    });
    expect(loader).toHaveBeenCalledTimes(1);

    nowMs = 31_000;
    loader.mockResolvedValueOnce('v2');
    const third = await cache.getWithMeta('plugins', loader);
    expect(third).toEqual({
      value: 'v2',
      fetchedAt: new Date(31_000).toISOString(),
      cached: false,
      ageMs: 0,
    });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent misses onto a single in-flight loader call', async () => {
    const cache = new SingleFlightTtlCache<number>({ ttlMs: 30_000 });
    const gate = deferred<number>();
    const loader = vi.fn(() => gate.promise);

    const p1 = cache.getWithMeta('status', loader);
    const p2 = cache.getWithMeta('status', loader);
    const p3 = cache.get('status', loader);

    expect(loader).toHaveBeenCalledTimes(1);
    gate.resolve(42);

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1.value).toBe(42);
    expect(r2.value).toBe(42);
    expect(r3).toBe(42);
    expect(r1.cached).toBe(false);
    expect(r2.cached).toBe(false);
  });

  it('prevents a slow pre-invalidation read from repopulating stale data', async () => {
    const cache = new SingleFlightTtlCache<string>({ ttlMs: 30_000 });
    const slowPreInvalidation = deferred<string>();
    const fastPostInvalidation = deferred<string>();
    const loader = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => slowPreInvalidation.promise)
      .mockImplementationOnce(() => fastPostInvalidation.promise);

    const staleReq = cache.getWithMeta('k', loader);
    cache.invalidate('k');

    const freshReq = cache.getWithMeta('k', loader);
    fastPostInvalidation.resolve('fresh');
    expect((await freshReq).value).toBe('fresh');

    // Late resolution of the pre-invalidation read must not overwrite cache.
    slowPreInvalidation.resolve('stale');
    expect((await staleReq).value).toBe('stale');

    const after = await cache.getWithMeta('k', loader);
    expect(after.value).toBe('fresh');
    expect(after.cached).toBe(true);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('does not cache a slow pre-invalidation read even if no newer read started yet', async () => {
    const cache = new SingleFlightTtlCache<string>({ ttlMs: 30_000 });
    const slow = deferred<string>();
    const loader = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => slow.promise)
      .mockResolvedValueOnce('current');

    const staleReq = cache.getWithMeta('k', loader);
    cache.invalidate('k');
    slow.resolve('old');
    await staleReq;

    const next = await cache.getWithMeta('k', loader);
    expect(next.value).toBe('current');
    expect(next.cached).toBe(false);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('bypass skips cache, bumps generation, and ignores older in-flight resolutions', async () => {
    let nowMs = 10_000;
    const cache = new SingleFlightTtlCache<string>({ ttlMs: 30_000, now: () => nowMs });
    const slow = deferred<string>();
    const bypassed = deferred<string>();
    const loader = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => slow.promise)
      .mockImplementationOnce(() => bypassed.promise);

    const first = cache.getWithMeta('k', loader);
    nowMs = 12_000;
    const second = cache.getWithMeta('k', loader, { bypass: true });
    bypassed.resolve('bypassed-value');
    const secondResult = await second;
    expect(secondResult).toEqual({
      value: 'bypassed-value',
      fetchedAt: new Date(12_000).toISOString(),
      cached: false,
      ageMs: 0,
    });

    slow.resolve('older-value');
    await first;

    const warm = await cache.getWithMeta('k', loader);
    expect(warm.value).toBe('bypassed-value');
    expect(warm.cached).toBe(true);
    expect(warm.fetchedAt).toBe(new Date(12_000).toISOString());
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('enforces timeoutMs without poisoning the cache', async () => {
    vi.useFakeTimers();
    try {
      const cache = new SingleFlightTtlCache<string>({ ttlMs: 30_000, timeoutMs: 100 });
      const never = deferred<string>();
      const loader = vi
        .fn<() => Promise<string>>()
        .mockImplementationOnce(() => never.promise)
        .mockResolvedValueOnce('recovered');

      const timedOut = cache.getWithMeta('probe', loader);
      const assertion = expect(timedOut).rejects.toThrow(/timed out after 100ms/i);
      await vi.advanceTimersByTimeAsync(100);
      await assertion;

      const recovered = await cache.getWithMeta('probe', loader);
      expect(recovered.value).toBe('recovered');
      expect(recovered.cached).toBe(false);
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
