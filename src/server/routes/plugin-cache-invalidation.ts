/**
 * Per-app invalidation registry for server-side plugin route caches.
 *
 * `plugin-routes.ts` and `plugin-auto-update-routes.ts` each maintain their
 * own `SingleFlightTtlCache`, and mutations in one file can change data read
 * by the other (for example, auto-update policy/rollback changes or fleet/plugin
 * updates). Keying invalidators by the Hono `app` instance lets either route
 * module clear both caches without widening server deps or leaking state across
 * separate test `app` instances.
 */
const invalidatorsByApp = new WeakMap<object, Set<() => void>>();

/** Register a cache invalidation callback scoped to `app`. */
export function registerPluginCacheInvalidator(app: object, invalidate: () => void): void {
  let set = invalidatorsByApp.get(app);
  if (!set) {
    set = new Set();
    invalidatorsByApp.set(app, set);
  }
  set.add(invalidate);
}

/** Invoke every plugin cache invalidator registered on `app`. */
export function invalidatePluginRouteCaches(app: object): void {
  const set = invalidatorsByApp.get(app);
  if (!set) return;
  for (const invalidate of set) {
    invalidate();
  }
}
