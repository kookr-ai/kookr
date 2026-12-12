import {
  createElement,
  lazy,
  type ComponentProps,
  type ComponentType,
  type LazyExoticComponent,
  type ReactElement,
} from 'react';

// Resilience for the dashboard's code-split dialogs.
//
// The dashboard is a long-lived single-page app served from a hashed Vite build
// (`vite.config.mts` → `build.emptyOutDir: true`, content-hashed chunk names). A
// client that loaded hours ago still holds a module graph that points at
// `SettingsDialog-<oldhash>.js`. When the server is rebuilt the hash changes and
// the previous chunk is deleted, so the already-loaded client's dynamic
// `import()` 404s. React surfaces that rejection through the nearest lazy /
// Suspense boundary, which `AppErrorBoundary` catches and renders as the
// "Kookr hit a panel error" fallback — the intermittent Settings-panel failure
// reported during UX dogfooding.
//
// `lazyWithReload` wraps a `lazy(importFn)` factory so that a failed dynamic
// import is retried once (covering a transient network blip), and — when the
// failure looks like a missing/stale chunk — triggers a single controlled full
// reload to pull the fresh `index.html` and its new hashes. A short re-arm
// window guards against reload loops: a genuine build break (which reloading
// cannot fix) reloads at most once and then falls through to the error
// boundary. `installPreloadErrorReload` handles Vite's own `vite:preloadError`
// window event the same way, for preloads that fail outside a lazy boundary.

/** sessionStorage key holding the epoch-ms of the last chunk-triggered reload. */
export const LAZY_RELOAD_MARKER = 'kookr:lazy-chunk-reload-at';

/**
 * Same-origin endpoint returning `204 No Content` with `Clear-Site-Data: "cache"`.
 * A plain `window.location.reload()` does not evict `immutable` subresource
 * entries from Chrome's HTTP disk cache, so chunk-load recovery clears the
 * browser cache before reloading (otherwise a poisoned 404 entry causes an
 * endless reload loop every time the dialog is opened).
 */
export const CLEAR_HTTP_CACHE_PATH = '/_kookr/clear-cache';

/** localStorage key recording the last one-time HTTP cache migration epoch. */
export const HTTP_CACHE_EPOCH_KEY = 'kookr:http-cache-epoch';

/**
 * Current one-time HTTP cache healing epoch. Bumping this causes already-loaded
 * browsers to clear their HTTP disk cache once in the background on boot (e.g.
 * to evict `immutable` 404 entries cached before PR #4464).
 */
export const HTTP_CACHE_EPOCH = '1';

const CLEAR_HTTP_CACHE_TIMEOUT_MS = 1_500;

/**
 * How long after an auto-reload we refuse to auto-reload again. One stale build
 * is fixed by a single reload; if a chunk is still unfetchable this soon after,
 * the cause is not a stale hash (reloading would loop), so we stop and let the
 * error boundary show. After the window a genuinely newer stale build can
 * re-arm the one reload.
 */
export const LAZY_RELOAD_REARM_MS = 10_000;

type MinimalStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface RetryDynamicImportOptions {
  /** Retries after the first attempt. Default 1 ("retry once"). */
  retries?: number;
  /** Delay before each retry, in ms. Default 300. Tests pass 0. */
  retryDelayMs?: number;
  /** Full-page reload trigger. Default `window.location.reload()`. */
  reload?: () => void;
  /**
   * Optional hook invoked before reloading to evict any poisoned HTTP cache
   * entries (for example an `immutable` 404 cached during an earlier rebuild).
   * Defaults to {@link clearBrowserHttpCache}.
   */
  clearCache?: (error?: unknown) => Promise<unknown> | void;
  /**
   * Store for the one-reload guard. Default `window.sessionStorage`, or `null`
   * when it is unavailable (private mode / disabled / quota). The guard is
   * fail-closed: if the one-reload marker cannot be persisted we do NOT reload
   * (and let the error boundary show), because an unpersisted marker cannot
   * stop the reloaded page from hitting the same failure and reloading again.
   */
  storage?: MinimalStorage | null;
  /** Clock, for the re-arm window. Default `Date.now`. */
  now?: () => number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * True when `error` looks like a failed *fetch* of a dynamically imported
 * module — the stale-hash / missing-chunk case a reload can fix. A module that
 * fetches but throws while evaluating (a genuine build/export break) does NOT
 * match, so we never reload-loop on code that is actually broken.
 */
export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const name = error instanceof Error ? error.name : '';
  if (name === 'ChunkLoadError') return true;
  return /failed to fetch dynamically imported module|error loading dynamically imported module|unable to preload|importing a module script failed|module script failed|not a valid javascript mime type|expected a javascript(?:-or-wasm)? module script/i.test(
    message,
  );
}

function resolveStorage(opts: RetryDynamicImportOptions): MinimalStorage | null {
  if (opts.storage !== undefined) return opts.storage;
  try {
    return window.sessionStorage;
  } catch {
    // sessionStorage can throw when access is blocked (private mode, sandbox).
    return null;
  }
}

/** True when we auto-reloaded within the re-arm window and should not again. */
function recentlyReloaded(storage: MinimalStorage | null, now: () => number): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(LAZY_RELOAD_MARKER);
    if (!raw) return false;
    const at = Number(raw);
    if (!Number.isFinite(at)) return false;
    return now() - at < LAZY_RELOAD_REARM_MS;
  } catch {
    return false;
  }
}

/** Persist the one-reload marker. Returns true only if it was actually stored. */
function recordReload(storage: MinimalStorage | null, now: () => number): boolean {
  if (!storage) return false;
  try {
    storage.setItem(LAZY_RELOAD_MARKER, String(now()));
    return true;
  } catch {
    // Storage blocked / over quota — the guard is NOT persisted.
    return false;
  }
}

function triggerReload(reload?: () => void): void {
  if (reload) {
    reload();
    return;
  }
  window.location.reload();
}

/**
 * Extract a normalized same-origin `/assets/...` pathname from a chunk-load
 * error message, if present. Used as a fallback for plain-HTTP LAN origins
 * where browsers ignore `Clear-Site-Data: "cache"`.
 */
export function extractFailedAssetPath(error: unknown): string | null {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!message) return null;
  const match = message.match(/(?:https?:\/\/[^\s"'<>)]+)?(\/assets\/[^\s"'<>)]+)/i);
  if (!match) return null;
  const full = match[0].replace(/[.,;:]+$/, '');
  const hasOrigin = typeof window !== 'undefined' && Boolean(window.location?.origin && window.location.origin !== 'null');
  const baseOrigin = hasOrigin ? window.location.origin : 'http://localhost';
  try {
    const parsed = new URL(full, baseOrigin);
    if (parsed.origin !== baseOrigin) {
      return null;
    }
    return parsed.pathname.startsWith('/assets/') ? parsed.pathname : null;
  } catch {
    return null;
  }
}

export interface ClearBrowserHttpCacheOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Ask the server to evict this origin's HTTP disk cache via
 * `Clear-Site-Data: "cache"` and, when an asset path can be parsed from
 * `error`, also revalidate that URL with `cache: 'reload'`.
 *
 * Best-effort and bounded by a short timeout so an unreachable server never
 * blocks recovery reloads. Returns `true` only when the cache-clear endpoint
 * responded with `204 No Content` (rejecting `200 OK` SPA HTML fallbacks from
 * older server processes or dev servers so `HTTP_CACHE_EPOCH` is never burned
 * before the real endpoint actually runs).
 */
export async function clearBrowserHttpCache(
  error?: unknown,
  opts: ClearBrowserHttpCacheOptions = {},
): Promise<boolean> {
  const fetchFn =
    opts.fetchFn ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
  if (!fetchFn) return false;

  // Skip relative browser fetches in non-HTTP test environments (e.g. happy-dom
  // `about:blank`) unless a test explicitly injected `fetchFn`.
  if (!opts.fetchFn && typeof window !== 'undefined' && window.location && !/^https?:$/.test(window.location.protocol)) {
    return false;
  }

  const timeoutMs = opts.timeoutMs ?? CLEAR_HTTP_CACHE_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const signal = controller?.signal;

  try {
    const clearRequest = fetchFn(CLEAR_HTTP_CACHE_PATH, {
      cache: 'no-store',
      credentials: 'same-origin',
      ...(signal ? { signal } : {}),
    });

    const failedAssetPath = extractFailedAssetPath(error);
    const assetRequest = failedAssetPath
      ? fetchFn(failedAssetPath, {
          cache: 'reload',
          credentials: 'same-origin',
          ...(signal ? { signal } : {}),
        }).catch(() => null)
      : null;

    const [clearResult] = await Promise.allSettled([clearRequest, ...(assetRequest ? [assetRequest] : [])]);
    return clearResult.status === 'fulfilled' && clearResult.value.status === 204;
  } catch {
    return false;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function resolveLocalStorage(storage?: MinimalStorage | null): MinimalStorage | null {
  if (storage !== undefined) return storage;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/**
 * Evict this origin's HTTP disk cache once per {@link HTTP_CACHE_EPOCH}.
 *
 * Older Kookr builds stamped `Cache-Control: public, max-age=31536000, immutable`
 * onto temporary 404 responses for `/assets/*` during rebuilds. Any browser that
 * hit that window keeps serving cached 404s for unchanged chunks across normal
 * reloads. Calling this fire-and-forget on startup heals those browsers in the
 * background before the operator opens a lazy dialog.
 */
export async function clearPoisonedHttpCacheOnce(opts: {
  storage?: MinimalStorage | null;
  clearCache?: () => Promise<boolean>;
} = {}): Promise<boolean> {
  const storage = resolveLocalStorage(opts.storage);
  if (!storage) return false;
  try {
    if (storage.getItem(HTTP_CACHE_EPOCH_KEY) === HTTP_CACHE_EPOCH) return false;
  } catch {
    return false;
  }

  let cleared = false;
  try {
    cleared = await (opts.clearCache ? opts.clearCache() : clearBrowserHttpCache());
  } catch {
    return false;
  }

  if (cleared) {
    try {
      storage.setItem(HTTP_CACHE_EPOCH_KEY, HTTP_CACHE_EPOCH);
    } catch {
      // Ignore quota/storage errors — worst case we try again next load.
    }
  }
  return cleared;
}

/**
 * Number of `retryDynamicImport` attempts currently awaiting `importFn()`.
 *
 * Vite wraps dynamic `import()` calls in `__vitePreload`, which dispatches a
 * synchronous `vite:preloadError` window event before rejecting the promise.
 * While `retryDynamicImport` owns an attempt, `installPreloadErrorReload` must
 * stay out of the way so:
 *  1. `retryDynamicImport` gets its transient-blip retry instead of burning
 *     the one-reload window on attempt 0;
 *  2. `__vitePreload` rejects cleanly instead of resolving to `undefined` when
 *     the event's default is prevented.
 */
let activeLazyImportDepth = 0;

/** Reset callbacks for `lazyWithReload` cells whose last import rejected. */
const failedLazyResets = new Set<() => void>();

/**
 * Reset every `lazyWithReload` component whose last dynamic import rejected.
 *
 * `React.lazy()` permanently caches a rejected promise on its module-level
 * singleton, so clicking "Try again" in an error boundary would otherwise
 * re-throw the stale error forever without ever re-fetching. Replacing the
 * cached cell lets the next render perform a fresh import attempt.
 */
export function resetFailedLazyComponents(): void {
  const resets = [...failedLazyResets];
  failedLazyResets.clear();
  for (const reset of resets) reset();
}

/**
 * Run a dynamic-import factory with one retry, and on a persistent
 * chunk-fetch failure trigger a single guarded full reload. On the reload path
 * the returned promise stays pending forever so the Suspense fallback (null)
 * holds while the browser navigates, instead of flashing the error boundary.
 */
export async function retryDynamicImport<T>(
  importFn: () => Promise<T>,
  opts: RetryDynamicImportOptions = {},
): Promise<T> {
  const retries = opts.retries ?? 1;
  const retryDelayMs = opts.retryDelayMs ?? 300;
  const now = opts.now ?? Date.now;
  const storage = resolveStorage(opts);

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0 && retryDelayMs > 0) {
      await sleep(retryDelayMs);
    }
    activeLazyImportDepth += 1;
    try {
      return await importFn();
    } catch (error) {
      lastError = error;
    } finally {
      activeLazyImportDepth -= 1;
    }
  }

  if (isChunkLoadError(lastError) && !recentlyReloaded(storage, now) && recordReload(storage, now)) {
    // recordReload returned true → the one-reload guard is persisted, so the
    // reloaded page will not loop. (If it could not be persisted we fall
    // through and let the error boundary show instead — fail-closed.)
    // Clear the origin HTTP cache before reloading so an `immutable` 404 cached
    // earlier cannot survive `window.location.reload()` and trigger another loop.
    const clearCache = opts.clearCache ?? clearBrowserHttpCache;
    try {
      await clearCache(lastError);
    } catch {
      // Cache eviction is best-effort; never block the recovery reload.
    }
    triggerReload(opts.reload);
    // Never settles: keeps Suspense pending (null fallback) during navigation.
    return new Promise<T>(() => {});
  }

  throw lastError;
}

/**
 * Drop-in replacement for `React.lazy(importFn)` that is resilient to stale
 * code-split chunks after a server rebuild and recoverable after a rejected
 * import via {@link resetFailedLazyComponents}. Apply it to every lazily loaded
 * dialog/panel, not just the one that was reported failing.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- `any` is required: `unknown` props make every lazy component reject its real props (issue #4361).
export function lazyWithReload<T extends ComponentType<any>>(
  importFn: () => Promise<{ default: T }>,
  opts?: RetryDynamicImportOptions,
): ComponentType<ComponentProps<T>> {
  let cell: LazyExoticComponent<T> | null = null;
  const resetCell = (): void => {
    cell = null;
  };
  const createCell = (): LazyExoticComponent<T> =>
    lazy(() =>
      retryDynamicImport(importFn, opts).catch((error: unknown) => {
        failedLazyResets.add(resetCell);
        throw error;
      }),
    );

  function RecoverableLazy(props: ComponentProps<T>): ReactElement {
    if (cell === null) {
      cell = createCell();
    }
    const Target = cell as ComponentType<ComponentProps<T>>;
    return createElement(Target, props);
  }
  return RecoverableLazy;
}

/**
 * Handle Vite's `vite:preloadError` event (fired when a modulepreload fetch
 * fails, e.g. a stale `<link rel="modulepreload">` after a rebuild) with the
 * same one-reload-per-window guard. Returns a disposer. Safe to call once at
 * startup.
 */
export function installPreloadErrorReload(
  opts: Pick<RetryDynamicImportOptions, 'reload' | 'storage' | 'now' | 'clearCache'> = {},
): () => void {
  const now = opts.now ?? Date.now;
  const handler = (event: Event): void => {
    // Let `retryDynamicImport` own preload errors raised inside a `lazyWithReload`
    // call so its retry loop runs and `__vitePreload` rejects cleanly instead of
    // resolving to `undefined`.
    if (activeLazyImportDepth > 0) return;
    const storage = resolveStorage(opts);
    // When we are NOT going to reload (already reloaded this window, or the
    // guard can't be persisted → fail-closed), do not preventDefault: let Vite
    // rethrow the real "failed to fetch" error so the specific message reaches
    // the error boundary instead of a later undefined-module access.
    if (recentlyReloaded(storage, now)) return;
    if (!recordReload(storage, now)) return;
    // We will reload: suppress Vite's default rethrow synchronously, evict any
    // poisoned HTTP cache entries, and then navigate.
    event.preventDefault();
    const preloadError = (event as Event & { payload?: unknown }).payload;
    const clearCache = opts.clearCache ?? clearBrowserHttpCache;
    void Promise.resolve()
      .then(() => clearCache(preloadError))
      .catch(() => {})
      .finally(() => triggerReload(opts.reload));
  };
  window.addEventListener('vite:preloadError', handler);
  return () => window.removeEventListener('vite:preloadError', handler);
}
