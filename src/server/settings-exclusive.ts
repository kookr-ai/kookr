/**
 * Runs settings changes one after the other. A change reads the saved settings, builds the new ones and
 * writes them; two of them in flight at once would let the later write put back what the earlier one
 * changed. The whole-settings save (`PUT /api/settings`) and the one-kind mute
 * (`POST /api/lucy/says-mute`) take turns here, keyed by the settings object they share.
 */
const tails = new WeakMap<object, Promise<unknown>>();

export function runSettingsExclusive<T>(owner: object, change: () => Promise<T>): Promise<T> {
  const run = (tails.get(owner) ?? Promise.resolve()).then(change);
  tails.set(owner, run.catch(() => undefined));
  return run;
}
