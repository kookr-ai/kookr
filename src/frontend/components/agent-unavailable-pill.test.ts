import { describe, expect, test } from 'vitest';
import { parseUnavailableAgents } from '../hooks/useOpsHealthPoll.js';
import {
  formatAgentUnavailableLabel,
  formatAgentUnavailableTitle,
  shouldShowAgentUnavailablePill,
} from './agent-unavailable-pill.js';
import { systemAttentionReasons } from './SystemStatusDetails.js';

describe('agent-unavailable pill', () => {
  const healthBlock = [
    { agentType: 'claude-code', status: 'available', binary: 'claude', reprobeCount: 0 },
    {
      agentType: 'agy-cli',
      status: 'unavailable',
      binary: 'agy',
      reason: 'binary "agy" timed out responding to probe',
      cause: 'timeout',
      unavailableSince: '2026-12-23T01:17:00.000Z',
      nextCheckAt: '2026-12-23T01:17:15.000Z',
      reprobeCount: 0,
    },
  ];

  test('parses only the unavailable agents from /api/health.agentAvailability', () => {
    expect(parseUnavailableAgents(healthBlock)).toEqual([
      {
        agentType: 'agy-cli',
        reason: 'binary "agy" timed out responding to probe',
        cause: 'timeout',
        unavailableSinceMs: Date.parse('2026-12-23T01:17:00.000Z'),
        nextCheckAtMs: Date.parse('2026-12-23T01:17:15.000Z'),
      },
    ]);
  });

  test('an older server without the block shows nothing', () => {
    expect(parseUnavailableAgents(undefined)).toBeNull();
    expect(shouldShowAgentUnavailablePill(null)).toBe(false);
    expect(shouldShowAgentUnavailablePill(parseUnavailableAgents([healthBlock[0]]))).toBe(false);
  });

  test('names the agent, the reason and the next re-check, and raises a System reason', () => {
    const agents = parseUnavailableAgents(healthBlock)!;
    expect(shouldShowAgentUnavailablePill(agents)).toBe(true);
    expect(formatAgentUnavailableLabel(agents)).toBe('agy-cli unavailable');
    const title = formatAgentUnavailableTitle(agents);
    expect(title).toContain('agy-cli: binary "agy" timed out responding to probe');
    expect(title).toContain('next re-check 2026-12-23T01:17:15.000Z');
    expect(systemAttentionReasons({ unavailableAgents: agents })).toContain('agent unavailable: agy-cli');
  });

  test('counts several unavailable agents in the label', () => {
    const agents = parseUnavailableAgents([
      healthBlock[1],
      { agentType: 'codex-cli', status: 'unavailable', reason: 'binary "codex" not found on PATH' },
    ])!;
    expect(formatAgentUnavailableLabel(agents)).toBe('2 agents unavailable');
  });
});
