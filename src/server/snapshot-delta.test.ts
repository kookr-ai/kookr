import { describe, expect, test, vi } from 'vitest';

import { classifySessionHealth, type SessionHealthInput } from '../core/session-health.js';
import type { AgentState } from '../shared/contracts/agent-state.js';
import type { SnapshotMessage } from '../shared/contracts/messages.js';
import {
  agentStreamKey,
  buildDeltaFromSnapshots,
  createSnapshotDeltaCache,
  diffAggregates,
  diffProjectedAgents,
  readWsDeltaEnabledFromEnv,
  scopeDeltaForProjects,
} from './snapshot-delta.js';

function agent(partial: Partial<AgentState> & { agentId: string }): AgentState {
  return {
    events: [],
    anomaly: null,
    ...partial,
  } as AgentState;
}

function snap(overrides: Partial<SnapshotMessage> = {}): SnapshotMessage {
  return {
    type: 'snapshot',
    agents: [],
    serverCwd: '/repo',
    epoch: 'E1',
    seq: 1,
    ...overrides,
  };
}

describe('snapshot-delta (#1754 Stage 2)', () => {
  describe('readWsDeltaEnabledFromEnv', () => {
    test('defaults on when unset', () => {
      expect(readWsDeltaEnabledFromEnv({})).toBe(true);
    });
    test.each(['0', 'false', 'off', 'no', 'FALSE'])('disables on %s', (raw) => {
      expect(readWsDeltaEnabledFromEnv({ KOOKR_WS_DELTA: raw })).toBe(false);
    });
    test.each(['1', 'true', 'on', 'yes'])('enables on %s', (raw) => {
      expect(readWsDeltaEnabledFromEnv({ KOOKR_WS_DELTA: raw })).toBe(true);
    });
  });

  describe('diffProjectedAgents', () => {
    test('unchanged fleet yields empty delta', () => {
      const a = agent({ agentId: 's1', taskId: 't1', taskName: 'A' });
      expect(diffProjectedAgents([a], [a])).toEqual({ upserts: [], removed: [] });
    });

    test('changed agent becomes an upsert; removed key is listed', () => {
      const prev = [
        agent({ agentId: 's1', taskId: 't1', taskName: 'A' }),
        agent({ agentId: 's2', taskId: 't2', taskName: 'B' }),
      ];
      const next = [
        agent({ agentId: 's1', taskId: 't1', taskName: 'A-changed' }),
        agent({ agentId: 's3', taskId: 't3', taskName: 'C' }),
      ];
      const d = diffProjectedAgents(prev, next);
      expect(d.upserts.map((u) => agentStreamKey(u)).sort()).toEqual(['s1:t1', 's3:t3']);
      expect(d.removed).toEqual(['s2:t2']);
    });
  });

  describe('session health clock readings', () => {
    const sample = (now: number, overrides: Partial<SessionHealthInput> = {}) => agent({
      agentId: 's1',
      taskId: 't1',
      sessionHealth: classifySessionHealth({
        sessionId: 's1',
        now,
        restartEpoch: 0,
        taskStatus: 'inProgress',
        turnState: 'running',
        pty: { ringHead: now, lastByteAt: now - 5 },
        hooks: { lastEventAt: now - 900 },
        transcript: { present: true, lastRecordAt: now - 400 },
        backend: {
          socketPresent: true, identityVerified: true, masterPid: 1, agentPid: 2, attachChildAlive: true,
          recoveryInProgress: false, attachGeneration: 1, reattachCount: 0, lastAttachAt: 1,
        },
        browser: { bridgeOpen: true, lastOpenAt: 1, lastReplayAt: 1, lastLiveByteAt: now - 5 },
        ...overrides,
      }),
    });
    const NOW = 1_000_000;

    test('an agent whose only change is elapsed time is not sent again', () => {
      const [before, after] = [sample(NOW), sample(NOW + 250)];
      expect(after.sessionHealth).not.toEqual(before.sessionHealth);
      expect(diffProjectedAgents([before], [after])).toEqual({ upserts: [], removed: [] });
    });

    test('nor is one whose health is unknown or part of a coordinated stall', () => {
      const unknown = (now: number) => sample(now, { turnState: 'unknown' });
      expect(unknown(NOW).sessionHealth?.unknownDetail).toBeDefined();
      const agedUnknown = sample(NOW + 250, { turnState: 'unknown', hooks: { lastEventAt: NOW - 900 } });
      expect(agedUnknown.sessionHealth?.unknownDetail).not.toEqual(unknown(NOW).sessionHealth?.unknownDetail);
      expect(diffProjectedAgents([unknown(NOW)], [agedUnknown]).upserts).toEqual([]);

      const stalled = (now: number) => {
        const base = sample(now);
        return {
          ...base,
          sessionHealth: {
            ...base.sessionHealth!,
            coordinatedStall: {
              id: 'coordinated-stall:1', rootCause: 'coordinated-provider-stall' as const,
              detectedAt: new Date(now).toISOString(), sessionIds: ['s1', 's2'], windowMs: 10,
              restartEpoch: new Date(0).toISOString(), postRestart: true, evidence: [],
            },
          },
        };
      };
      expect(diffProjectedAgents([stalled(NOW)], [stalled(NOW + 250)]).upserts).toEqual([]);
      expect(diffProjectedAgents([sample(NOW)], [stalled(NOW)]).upserts).toEqual([stalled(NOW)]);
    });

    test.each([
      ['terminal state', { pty: { state: 'stale' } }],
      ['hook state', { hooks: { state: 'stale' } }],
      ['transcript state', { transcript: { state: 'stale' } }],
      ['transcript presence', { transcript: { present: false } }],
    ] as const)('a changed %s is sent on its own', (_name, change) => {
      const base = sample(NOW);
      const { signals } = base.sessionHealth!;
      const changed = {
        ...base,
        sessionHealth: {
          ...base.sessionHealth!,
          signals: {
            pty: { ...signals.pty, ...('pty' in change ? change.pty : {}) },
            hooks: { ...signals.hooks, ...('hooks' in change ? change.hooks : {}) },
            transcript: { ...signals.transcript, ...('transcript' in change ? change.transcript : {}) },
          },
        },
      };
      expect(diffProjectedAgents([base], [changed]).upserts).toEqual([changed]);
    });

    test('a changed classification is sent, with the current clock readings', () => {
      const stalled = sample(NOW + 3_600_000, {
        pty: { ringHead: NOW, lastByteAt: NOW + 3_600_000 - 5 },
        hooks: { lastEventAt: NOW },
        transcript: { present: true, lastRecordAt: NOW },
      });
      expect(stalled.sessionHealth?.classification).not.toBe(sample(NOW).sessionHealth?.classification);
      expect(diffProjectedAgents([sample(NOW)], [stalled]).upserts).toEqual([stalled]);
    });

    test('a detached terminal is sent even when the session keeps its events', () => {
      const base = sample(NOW);
      const detached = {
        ...base,
        sessionHealth: { ...base.sessionHealth!, backend: { ...base.sessionHealth!.backend, attachState: 'stalled' as const } },
      };
      expect(diffProjectedAgents([base], [detached]).upserts).toEqual([detached]);
    });
  });

  describe('buildDeltaFromSnapshots', () => {
    test('produces a dense-seq keep-alive when nothing changed', () => {
      const prev = snap({ seq: 4, agents: [agent({ agentId: 's1', taskId: 't1' })] });
      const cur = snap({ seq: 5, agents: [agent({ agentId: 's1', taskId: 't1' })] });
      const { delta, empty } = buildDeltaFromSnapshots(prev, cur);
      expect(empty).toBe(true);
      expect(delta).toEqual({ type: 'delta', epoch: 'E1', seq: 5 });
    });

    test('includes agent upserts, removed, relations, and aggregates', () => {
      const prev = snap({
        seq: 1,
        agents: [agent({ agentId: 's1', taskId: 't1' })],
        totalSpendUsd: 1,
        taskRelations: [],
      });
      const cur = snap({
        seq: 2,
        agents: [agent({ agentId: 's1', taskId: 't1', taskName: 'x' })],
        totalSpendUsd: 2,
        taskRelations: [{
          id: 'r1',
          sourceTaskId: 't1',
          targetTaskId: 't2',
          type: 'spawned_by',
          confidence: 1,
          source: 'kookr-spawn',
          evidence: [],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
          lifecycle: 'active',
        }],
      });
      const { delta, empty } = buildDeltaFromSnapshots(prev, cur);
      expect(empty).toBe(false);
      expect(delta.seq).toBe(2);
      expect(delta.agents?.upserts).toHaveLength(1);
      expect(delta.aggregates?.totalSpendUsd).toBe(2);
      expect(delta.taskRelations).toHaveLength(1);
    });

    test('reuses cached per-agent JSON across consecutive flushes without re-stringifying previous', () => {
      const cache = createSnapshotDeltaCache();
      const s1 = snap({ seq: 1, agents: [agent({ agentId: 'a1', taskId: 't1' }), agent({ agentId: 'a2', taskId: 't2' })] });
      const s2 = snap({ seq: 2, agents: [agent({ agentId: 'a1', taskId: 't1' }), agent({ agentId: 'a2', taskId: 't2', taskName: 'changed' })] });
      const s3 = snap({ seq: 3, agents: [agent({ agentId: 'a1', taskId: 't1' }), agent({ agentId: 'a2', taskId: 't2', taskName: 'changed' })] });

      // First flush warms cache from s1 -> s2.
      const first = buildDeltaFromSnapshots(s1, s2, cache);
      expect(first.delta.agents?.upserts.map((a) => a.agentId)).toEqual(['a2']);

      // Second flush (s2 -> s3) reuses s2's cached strings and only stringifies s3's 2 agents.
      const stringifySpy = vi.spyOn(JSON, 'stringify');
      try {
        const second = buildDeltaFromSnapshots(s2, s3, cache);
        expect(second.empty).toBe(true);
        expect(stringifySpy).toHaveBeenCalledTimes(2);
      } finally {
        stringifySpy.mockRestore();
      }
    });
  });

  describe('diffAggregates', () => {
    test('omits unchanged aggregate keys', () => {
      const prev = snap({ totalSpendUsd: 5, maxActiveTasks: 3 });
      const cur = snap({ totalSpendUsd: 5, maxActiveTasks: 4 });
      expect(diffAggregates(prev, cur)).toEqual({ maxActiveTasks: 4 });
    });
  });

  describe('scopeDeltaForProjects', () => {
    test('filters upserts/removals to in-scope projectIds and drops aggregates', () => {
      const previous = [
        agent({ agentId: 's1', taskId: 't1', projectId: 'p1' }),
        agent({ agentId: 's2', taskId: 't2', projectId: 'p2' }),
      ];
      const delta = {
        type: 'delta' as const,
        epoch: 'E1',
        seq: 3,
        agents: {
          upserts: [
            agent({ agentId: 's1', taskId: 't1', projectId: 'p1', taskName: 'upd' }),
            agent({ agentId: 's2', taskId: 't2', projectId: 'p2', taskName: 'other' }),
          ],
          removed: ['s1:t1', 's2:t2'],
        },
        aggregates: { totalSpendUsd: 99 },
      };
      const scoped = scopeDeltaForProjects(delta, previous, ['p1']);
      expect(scoped.agents?.upserts.map((a) => a.agentId)).toEqual(['s1']);
      expect(scoped.agents?.removed).toEqual(['s1:t1']);
      expect(scoped.aggregates).toBeUndefined();
    });
  });
});
