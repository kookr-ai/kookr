/**
 * The one place the server assembles {@link LifecycleDeps} (issue #4360).
 *
 * Every complete/cancel/terminate/delete path runs the same teardown: release
 * issue claims, drop token-tracker transcripts, clean up the terminal-input
 * session, release workspace leases, honour `cleanupWorktreeOnComplete=false`,
 * snapshot the task tail, and so on. Each of those is an optional field of
 * `LifecycleDeps`, so a hand-built literal that forgets one compiles fine and
 * silently skips that teardown step. That drift had already leaked claims and
 * deleted worktrees the operator asked to keep.
 *
 * The fix has two parts:
 * - `createServerLifecycleDeps` takes every `LifecycleDeps` key as a required
 *   property (the value may be `undefined`). Adding a field to `LifecycleDeps`
 *   therefore breaks the build here until someone decides how it is wired.
 * - The server builds the object once in `index.ts` and threads it to the WS
 *   router, the HTTP routes, the timers, Ralph, playbook chains and the remote
 *   relay. A path that must behave differently derives from the canonical
 *   object with one of the named helpers below instead of rebuilding it.
 */
import { completeTask, type LifecycleDeps } from '../agent-lifecycle.js';

/**
 * Every `LifecycleDeps` key, each one required. A key that is genuinely not
 * wired is written out as `undefined`, which makes the omission visible.
 */
export type LifecycleDepsSources = {
  // Mapping over Required<…> (not `-?`) keeps `undefined` in each value type.
  [K in keyof Required<LifecycleDeps>]: LifecycleDeps[K] | undefined;
};

/** Build the canonical lifecycle deps, dropping keys whose value is `undefined`. */
export function createServerLifecycleDeps(sources: LifecycleDepsSources): LifecycleDeps {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(sources)) {
    if (value !== undefined) out[key] = value;
  }
  return out as unknown as LifecycleDeps;
}

/**
 * The canonical deps without the provider-transient auto-retry and its
 * exhaustion alert (issue #1712). Used when an operator completes a task by
 * hand (dashboard button, WS message, coordinator batch-complete): the
 * reclassification to `provider_transient` still happens, but nobody should
 * relaunch work the operator just closed, and there is no one to page.
 */
export function withoutAutoRetry(base: LifecycleDeps): LifecycleDeps {
  const { providerTransientRetry: _retry, providerTransientAlert: _alert, ...rest } = base;
  return rest;
}

/**
 * A `completeTask` bound to the canonical deps minus the auto-retry. The Ralph
 * loop, playbook chains and the remote relay each own their own relaunch (or
 * were closed by an operator), so they complete through this one factory
 * instead of repeating the closure in `index.ts` (issue #4386). `complete` is
 * injectable so a test can observe the deps it receives.
 */
export function createAutoRetryFreeCompleteTask(
  base: LifecycleDeps,
  complete: typeof completeTask = completeTask,
): (taskId: string, opts?: Parameters<typeof completeTask>[2]) => Promise<void> {
  return (taskId, opts) => complete(taskId, withoutAutoRetry(base), opts);
}

/**
 * Add caller-specific deps on top of the canonical ones, such as the extra
 * delete-path deps the task routes need. Never use it to re-supply a field
 * the canonical object already wires.
 */
export function withLifecycleOverrides<T extends object>(
  base: LifecycleDeps,
  overrides: T,
): LifecycleDeps & T {
  return { ...base, ...overrides };
}
