/**
 * Build auth headers for Kookr CLI HTTP requests.
 *
 * When both `KOOKR_SUPERVISOR_TOKEN` and `KOOKR_API_TOKEN` are configured on a
 * non-loopback server, send BOTH headers so supervisor-gated routes receive the
 * supervisor bearer token while the `/api/*` auth gate can satisfy owner/API
 * authentication via `X-Kookr-Api-Token` (issue #4520).
 */
export function cliAuthHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const supervisor = env.KOOKR_SUPERVISOR_TOKEN?.trim();
  const apiToken = env.KOOKR_API_TOKEN?.trim();
  if (supervisor && apiToken) {
    return {
      Authorization: `Bearer ${supervisor}`,
      'X-Kookr-Api-Token': apiToken,
    };
  }
  if (supervisor) return { Authorization: `Bearer ${supervisor}` };
  if (apiToken) return { Authorization: `Bearer ${apiToken}` };
  return {};
}
