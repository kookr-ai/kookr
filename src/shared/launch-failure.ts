/**
 * Why a finished task never started, or undefined when it did start.
 * Used for live and archived tasks; archived records are untyped JSON.
 * A launch refused because its state could not be saved ends as `cancelled`,
 * every other failed launch as `terminated`.
 */
export function launchFailureText(status: unknown, disposition: unknown): string | undefined {
  if (status !== 'terminated' && status !== 'cancelled') return undefined;
  if (disposition === null || typeof disposition !== 'object') return undefined;
  const { reason, detail } = disposition as { reason?: unknown; detail?: unknown };
  if (reason !== 'launch_error' && reason !== 'launch_timeout') return undefined;
  const text = typeof detail === 'string' ? detail.trim() : '';
  return text || 'The launch failed before the agent started.';
}
