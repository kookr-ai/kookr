/**
 * Label and tooltip for the "agent unavailable" System pill. Shown while an
 * optional agent (codex-cli, grok-build, agy-cli, opencode) is out of the
 * agent picker because its binary failed the preflight probe. Kookr keeps
 * re-checking the binary and lists the agent again on its own once it
 * responds, so this says what is missing, why, and when the next check runs.
 */

import type { UnavailableAgentStatus } from '../store/store-types.js';

export function shouldShowAgentUnavailablePill(
  agents: readonly UnavailableAgentStatus[] | null | undefined,
): boolean {
  return (agents?.length ?? 0) > 0;
}

/** Compact label: `agy-cli unavailable`, or `2 agents unavailable`. */
export function formatAgentUnavailableLabel(agents: readonly UnavailableAgentStatus[]): string {
  return agents.length === 1 ? `${agents[0]!.agentType} unavailable` : `${agents.length} agents unavailable`;
}

/** Tooltip: each agent with its reason and next automatic re-check. */
export function formatAgentUnavailableTitle(agents: readonly UnavailableAgentStatus[]): string {
  const lines = agents.map((agent) => {
    const next = agent.nextCheckAtMs !== null
      ? `; next re-check ${new Date(agent.nextCheckAtMs).toISOString()}`
      : '';
    return `${agent.agentType}: ${agent.reason}${next}`;
  });
  lines.push('Kookr lists the agent again automatically once its binary responds; no restart needed · GET /api/health.agentAvailability');
  return lines.join(' · ');
}
