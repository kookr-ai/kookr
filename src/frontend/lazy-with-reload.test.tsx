// @vitest-environment happy-dom

import React, { act, Suspense } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import {
  CLEAR_HTTP_CACHE_PATH,
  clearBrowserHttpCache,
  clearPoisonedHttpCacheOnce,
  extractFailedAssetPath,
  HTTP_CACHE_EPOCH,
  HTTP_CACHE_EPOCH_KEY,
  installPreloadErrorReload,
  isChunkLoadError,
  LAZY_RELOAD_MARKER,
  LAZY_RELOAD_REARM_MS,
  lazyWithReload,
  resetFailedLazyComponents,
  retryDynamicImport,
} from './lazy-with-reload.js';

function makeStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
}

describe('isChunkLoadError', () => {
  test('matches the reported stale-chunk fetch failure', () => {
    expect(
      isChunkLoadError(
        new Error(
          'Failed to fetch dynamically imported module: http://localhost:4800/assets/SettingsDialog-abc123.js',
        ),
      ),
    ).toBe(true);
  });

  test('matches the index.html-instead-of-module (404 fallback) shape', () => {
    expect(
      isChunkLoadError(
        new Error("Expected a JavaScript module script but the server responded with a MIME type of 'text/html'."),
      ),
    ).toBe(true);
  });

  test('matches a ChunkLoadError by error name', () => {
    const err = new Error('loading chunk failed');
    err.name = 'ChunkLoadError';
    expect(isChunkLoadError(err)).toBe(true);
  });

  test("matches Safari's 'Importing a module script failed' shape", () => {
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
  });

  test('does NOT match a genuine evaluation/build break', () => {
    expect(isChunkLoadError(new Error('SettingsDialog is not a function'))).toBe(false);
    expect(isChunkLoadError(new TypeError('Cannot read properties of undefined'))).toBe(false);
  });
});

describe('retryDynamicImport', () => {
  let reload: ReturnType<typeof vi.fn>;
  let storage: Pick<Storage, 'getItem' | 'setItem'>;

  beforeEach(() => {
    reload = vi.fn();
    storage = makeStorage();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('resolves without retrying or reloading when the import succeeds', async () => {
    const importFn = vi.fn().mockResolvedValue({ default: 'Panel' });

    const mod = await retryDynamicImport(importFn, { reload, storage, retryDelayMs: 0 });

    expect(mod).toEqual({ default: 'Panel' });
    expect(importFn).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
    expect(storage.getItem(LAZY_RELOAD_MARKER)).toBeNull();
  });

  test('retries once and succeeds on a transient failure without reloading', async () => {
    const importFn = vi
      .fn()
      .mockRejectedValueOnce(new Error('Failed to fetch dynamically imported module: /assets/X-1.js'))
      .mockResolvedValueOnce({ default: 'Panel' });

    const mod = await retryDynamicImport(importFn, { reload, storage, retryDelayMs: 0 });

    expect(mod).toEqual({ default: 'Panel' });
    expect(importFn).toHaveBeenCalledTimes(2);
    expect(reload).not.toHaveBeenCalled();
  });

  test('retries once, then reloads on a persistent chunk-fetch failure', async () => {
    const importFn = vi
      .fn()
      .mockRejectedValue(
        new Error('Failed to fetch dynamically imported module: /assets/SettingsDialog-old.js'),
      );

    // The reload branch never settles (keeps Suspense pending during
    // navigation), so assert on observable effects rather than awaiting it.
    void retryDynamicImport(importFn, { reload, storage, retryDelayMs: 0 });

    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(importFn).toHaveBeenCalledTimes(2); // initial + one retry
    expect(storage.getItem(LAZY_RELOAD_MARKER)).not.toBeNull();
  });

  test('does NOT reload again within the re-arm window (loop guard)', async () => {
    const now = () => 1_000_000;
    // A reload happened "just now".
    storage.setItem(LAZY_RELOAD_MARKER, String(now()));
    const importFn = vi
      .fn()
      .mockRejectedValue(new Error('Failed to fetch dynamically imported module: /assets/X.js'));

    await expect(
      retryDynamicImport(importFn, { reload, storage, retryDelayMs: 0, now }),
    ).rejects.toThrow(/Failed to fetch/);
    expect(reload).not.toHaveBeenCalled();
  });

  test('re-arms the reload after the window elapses', async () => {
    const base = 1_000_000;
    storage.setItem(LAZY_RELOAD_MARKER, String(base));
    const now = () => base + LAZY_RELOAD_REARM_MS + 1;
    const importFn = vi
      .fn()
      .mockRejectedValue(new Error('Failed to fetch dynamically imported module: /assets/X.js'));

    void retryDynamicImport(importFn, { reload, storage, retryDelayMs: 0, now });

    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  test('fails closed: does NOT reload when storage is unavailable (null)', async () => {
    // Without a place to persist the one-reload marker, the reloaded page could
    // not tell it already reloaded and would loop — so we must not reload.
    const importFn = vi
      .fn()
      .mockRejectedValue(new Error('Failed to fetch dynamically imported module: /assets/X.js'));

    await expect(
      retryDynamicImport(importFn, { reload, storage: null, retryDelayMs: 0 }),
    ).rejects.toThrow(/Failed to fetch/);
    expect(reload).not.toHaveBeenCalled();
  });

  test('fails closed: does NOT reload when the marker write throws (quota/blocked)', async () => {
    const throwingStorage: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    const importFn = vi
      .fn()
      .mockRejectedValue(new Error('Failed to fetch dynamically imported module: /assets/X.js'));

    await expect(
      retryDynamicImport(importFn, { reload, storage: throwingStorage, retryDelayMs: 0 }),
    ).rejects.toThrow(/Failed to fetch/);
    expect(reload).not.toHaveBeenCalled();
  });

  test('does NOT reload on a persistent non-chunk (genuine build break) error', async () => {
    const importFn = vi.fn().mockRejectedValue(new Error('SettingsDialog is not a function'));

    await expect(
      retryDynamicImport(importFn, { reload, storage, retryDelayMs: 0 }),
    ).rejects.toThrow(/is not a function/);
    expect(reload).toHaveBeenCalledTimes(0);
    expect(storage.getItem(LAZY_RELOAD_MARKER)).toBeNull();
  });
});

describe('lazyWithReload (wiring to React.lazy)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  test('renders the resolved component on a successful import', async () => {
    const Panel = (): React.ReactElement => <div>panel loaded</div>;
    const Lazy = lazyWithReload(() => Promise.resolve({ default: Panel }));

    await act(async () => {
      root.render(
        <Suspense fallback={<div>loading</div>}>
          <Lazy />
        </Suspense>,
      );
    });

    expect(container.textContent).toContain('panel loaded');
  });

  test('recovers on retry after resetFailedLazyComponents clears a rejected cell', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const Panel = (): React.ReactElement => <div>recovered panel</div>;
      let shouldFail = true;
      const importFn = vi.fn(async () => {
        if (shouldFail) {
          throw new Error('Failed to fetch dynamically imported module: /assets/LaunchTaskDialog-x.js');
        }
        return { default: Panel };
      });
      const Lazy = lazyWithReload(importFn, {
        retries: 0,
        retryDelayMs: 0,
        storage: null, // fail-closed so the rejection reaches the boundary
      });

      class LocalBoundary extends React.Component<{ children: React.ReactNode }, { err: string | null }> {
        state = { err: null as string | null };
        static getDerivedStateFromError(error: unknown) {
          return { err: error instanceof Error ? error.message : String(error) };
        }
        render() {
          if (this.state.err) return <div data-testid="err">{this.state.err}</div>;
          return this.props.children;
        }
      }

      const boundaryRef = React.createRef<LocalBoundary>();
      await act(async () => {
        root.render(
          <LocalBoundary ref={boundaryRef}>
            <Suspense fallback={<div>loading</div>}>
              <Lazy />
            </Suspense>
          </LocalBoundary>,
        );
      });
      expect(container.textContent).toContain('Failed to fetch dynamically imported module');
      expect(importFn).toHaveBeenCalledTimes(1);

      shouldFail = false;
      resetFailedLazyComponents();
      await act(async () => {
        boundaryRef.current?.setState({ err: null });
      });

      expect(importFn).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain('recovered panel');
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('installPreloadErrorReload', () => {
  let reload: ReturnType<typeof vi.fn>;
  let storage: Pick<Storage, 'getItem' | 'setItem'>;

  beforeEach(() => {
    reload = vi.fn();
    storage = makeStorage();
  });

  test('does not preempt vite:preloadError while retryDynamicImport owns the attempt', async () => {
    const dispose = installPreloadErrorReload({ reload, storage });
    try {
      let attempt = 0;
      const importFn = vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          // Simulate Vite's __vitePreload dispatching vite:preloadError before throwing.
          const ev = new Event('vite:preloadError', { cancelable: true });
          window.dispatchEvent(ev);
          expect(ev.defaultPrevented).toBe(false);
          throw new Error('Failed to fetch dynamically imported module: /assets/LaunchTaskDialog-x.js');
        }
        return { default: 'Recovered' };
      });

      const mod = await retryDynamicImport(importFn, { reload, storage, retries: 1, retryDelayMs: 0 });
      expect(mod).toEqual({ default: 'Recovered' });
      expect(importFn).toHaveBeenCalledTimes(2);
      expect(reload).not.toHaveBeenCalled();
      expect(storage.getItem(LAZY_RELOAD_MARKER)).toBeNull();
    } finally {
      dispose();
    }
  });

  test('reloads once on vite:preloadError and guards against a second within the window', async () => {
    const now = () => 5_000;
    const order: string[] = [];
    const clearCache = vi.fn(async () => {
      order.push('clearCache');
    });
    const trackedReload = vi.fn(() => {
      order.push('reload');
    });
    const dispose = installPreloadErrorReload({ reload: trackedReload, storage, now, clearCache });
    try {
      const first = new Event('vite:preloadError', { cancelable: true });
      window.dispatchEvent(first);
      const second = new Event('vite:preloadError', { cancelable: true });
      window.dispatchEvent(second);
      // Only the reloading dispatch suppresses Vite's default rethrow; the
      // declined one lets the real error surface to the boundary.
      expect(first.defaultPrevented).toBe(true);
      expect(second.defaultPrevented).toBe(false);
      await vi.waitFor(() => expect(trackedReload).toHaveBeenCalledTimes(1));
      expect(clearCache).toHaveBeenCalledTimes(1);
      expect(order).toEqual(['clearCache', 'reload']);
    } finally {
      dispose();
    }
  });

  test('does not preventDefault when it fails closed (storage unavailable)', () => {
    const dispose = installPreloadErrorReload({ reload, storage: null });
    try {
      const event = new Event('vite:preloadError', { cancelable: true });
      window.dispatchEvent(event);
      expect(reload).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    } finally {
      dispose();
    }
  });

  test('forwards vite:preloadError payload to clearCache and still reloads if clearCache rejects', async () => {
    const preloadErr = new Error('Unable to preload CSS for /assets/DictationCorpusStatus-C1Rg8uQ-.css');
    const clearCache = vi.fn(async () => {
      throw new Error('offline');
    });
    const dispose = installPreloadErrorReload({ reload, storage, clearCache });
    try {
      const event = Object.assign(new Event('vite:preloadError', { cancelable: true }), {
        payload: preloadErr,
      });
      window.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      expect(clearCache).toHaveBeenCalledWith(preloadErr);
    } finally {
      dispose();
    }
  });

  test('disposer removes the listener', () => {
    const dispose = installPreloadErrorReload({ reload, storage });
    dispose();
    window.dispatchEvent(new Event('vite:preloadError'));
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('HTTP cache eviction helpers', () => {
  test('extractFailedAssetPath normalizes same-origin /assets/* paths and rejects traversal or foreign origins', () => {
    expect(
      extractFailedAssetPath(new Error('Unable to preload CSS for /assets/DictationCorpusStatus-C1Rg8uQ-.css.')),
    ).toBe('/assets/DictationCorpusStatus-C1Rg8uQ-.css');
    expect(
      extractFailedAssetPath(new Error('Unable to preload /assets/chunk.js?v=1#hash')),
    ).toBe('/assets/chunk.js');
    expect(
      extractFailedAssetPath(new Error('Failed to fetch /assets/../api/settings')),
    ).toBeNull();
    expect(
      extractFailedAssetPath(new Error(`Failed to fetch dynamically imported module: ${window.location.origin}/assets/LaunchTaskDialog-abc.js`)),
    ).toBe('/assets/LaunchTaskDialog-abc.js');
    expect(
      extractFailedAssetPath(new Error('Failed to fetch dynamically imported module: https://evil.example/assets/chunk.js')),
    ).toBeNull();
    expect(extractFailedAssetPath(new Error('Something unrelated'))).toBeNull();
  });

  test('clearBrowserHttpCache fetches /_kookr/clear-cache and revalidates a named failed asset', async () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 })) as unknown as typeof fetch;

    const ok = await clearBrowserHttpCache(
      new Error('Unable to preload CSS for /assets/DictationCorpusStatus-C1Rg8uQ-.css'),
      { fetchFn },
    );

    expect(ok).toBe(true);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenNthCalledWith(
      1,
      CLEAR_HTTP_CACHE_PATH,
      expect.objectContaining({ cache: 'no-store', credentials: 'same-origin' }),
    );
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      '/assets/DictationCorpusStatus-C1Rg8uQ-.css',
      expect.objectContaining({ cache: 'reload', credentials: 'same-origin' }),
    );
  });

  test('clearBrowserHttpCache returns false for a 200 OK SPA HTML fallback so epoch is not burned early', async () => {
    const storage = makeStorage();
    const fetchFn = vi.fn(
      async () => new Response('<!doctype html><html></html>', { status: 200, headers: { 'content-type': 'text/html' } }),
    ) as unknown as typeof fetch;

    await expect(clearBrowserHttpCache(undefined, { fetchFn })).resolves.toBe(false);
    await expect(
      clearPoisonedHttpCacheOnce({
        storage,
        clearCache: () => clearBrowserHttpCache(undefined, { fetchFn }),
      }),
    ).resolves.toBe(false);
    expect(storage.getItem(HTTP_CACHE_EPOCH_KEY)).toBeNull();
  });

  test('clearBrowserHttpCache aborts cleanly on timeout without throwing', async () => {
    const fetchFn = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    ) as unknown as typeof fetch;

    await expect(clearBrowserHttpCache(undefined, { fetchFn, timeoutMs: 15 })).resolves.toBe(false);
  });

  test('clearBrowserHttpCache never throws when fetch rejects', async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error('network down');
    }) as unknown as typeof fetch;

    await expect(clearBrowserHttpCache(undefined, { fetchFn })).resolves.toBe(false);
  });

  test('retryDynamicImport awaits clearCache before reloading and still reloads if clearCache throws', async () => {
    const storage = makeStorage();
    const order: string[] = [];
    const clearCache = vi.fn(async () => {
      order.push('clearCache');
      throw new Error('offline');
    });
    const reload = vi.fn(() => {
      order.push('reload');
    });
    const importFn = vi
      .fn()
      .mockRejectedValue(new Error('Failed to fetch dynamically imported module: /assets/FilterableSelect-x.js'));

    void retryDynamicImport(importFn, { reload, clearCache, storage, retryDelayMs: 0 });

    await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(clearCache).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['clearCache', 'reload']);
  });

  test('clearPoisonedHttpCacheOnce clears once per epoch and skips subsequent boots', async () => {
    const storage = makeStorage();
    const clearCache = vi.fn(async () => true);

    await expect(clearPoisonedHttpCacheOnce({ storage, clearCache })).resolves.toBe(true);
    expect(clearCache).toHaveBeenCalledTimes(1);
    expect(storage.getItem(HTTP_CACHE_EPOCH_KEY)).toBe(HTTP_CACHE_EPOCH);

    await expect(clearPoisonedHttpCacheOnce({ storage, clearCache })).resolves.toBe(false);
    expect(clearCache).toHaveBeenCalledTimes(1);
  });

  test('clearPoisonedHttpCacheOnce does not record the epoch when cache clearing fails', async () => {
    const storage = makeStorage();
    const clearCache = vi.fn(async () => false);

    await expect(clearPoisonedHttpCacheOnce({ storage, clearCache })).resolves.toBe(false);
    expect(storage.getItem(HTTP_CACHE_EPOCH_KEY)).toBeNull();
  });
});
