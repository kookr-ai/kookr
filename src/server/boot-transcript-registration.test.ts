import { describe, test, expect } from 'vitest';
import type { Task } from '../core/task-read-model.js';
import type { TaskStatus } from '../core/task-status.js';
import type { AgentType } from '../core/agent-types.js';
import { collectBootTranscriptRegistrations } from './boot-transcript-registration.js';

function makeTask(overrides: {
  id: string;
  status: TaskStatus;
  agentType?: AgentType;
  sessions: Array<{
    transcriptPath?: string;
    agentType?: AgentType;
    childSessionIds?: Record<string, { firstSeenAt: string; transcriptPath?: string; reason: 'inherited_settings' }>;
  }>;
}): Task {
  return {
    id: overrides.id,
    prompt: 'p',
    cwd: '/tmp',
    agentType: overrides.agentType ?? 'claude-code',
    status: overrides.status,
    createdAt: new Date(0),
    sessions: overrides.sessions.map((s, i) => ({
      tmuxSession: `${overrides.id}-s${i}`,
      agentType: s.agentType,
      cwd: '/tmp',
      createdAt: new Date(0),
      ...(s.transcriptPath ? { transcriptPath: s.transcriptPath } : {}),
      ...(s.childSessionIds ? { childSessionIds: s.childSessionIds } : {}),
    })),
  } as unknown as Task;
}

describe('collectBootTranscriptRegistrations', () => {
  test('registers non-terminal Claude Code sessions with a transcript', () => {
    const tasks = [
      makeTask({ id: 'active', status: 'inProgress', sessions: [{ transcriptPath: '/t/active.jsonl' }] }),
      makeTask({ id: 'open', status: 'open', sessions: [{ transcriptPath: '/t/open.jsonl' }] }),
    ];
    expect(collectBootTranscriptRegistrations(tasks)).toEqual([
      { transcriptPath: '/t/active.jsonl', taskId: 'active', role: 'parent', tmuxSession: 'active-s0' },
      { transcriptPath: '/t/open.jsonl', taskId: 'open', role: 'parent', tmuxSession: 'open-s0' },
    ]);
  });

  test('does NOT register terminal tasks (completed / terminated / cancelled)', () => {
    const tasks = [
      makeTask({ id: 'done', status: 'completed', sessions: [{ transcriptPath: '/t/done.jsonl' }] }),
      makeTask({ id: 'term', status: 'terminated', sessions: [{ transcriptPath: '/t/term.jsonl' }] }),
      makeTask({ id: 'cancel', status: 'cancelled', sessions: [{ transcriptPath: '/t/cancel.jsonl' }] }),
    ];
    expect(collectBootTranscriptRegistrations(tasks)).toEqual([]);
  });

  test('skips non-Claude transcript formats (Codex / Grok rollouts)', () => {
    const tasks = [
      makeTask({
        id: 'mixed',
        status: 'inProgress',
        sessions: [
          { transcriptPath: '/t/claude.jsonl', agentType: 'claude-code' },
          { transcriptPath: '/t/codex-rollout.jsonl', agentType: 'codex-cli' },
          { transcriptPath: '/t/grok.jsonl', agentType: 'grok-build' },
        ],
      }),
    ];
    expect(collectBootTranscriptRegistrations(tasks)).toEqual([
      { transcriptPath: '/t/claude.jsonl', taskId: 'mixed', role: 'parent', tmuxSession: 'mixed-s0' },
    ]);
  });

  test('treats a missing agentType as Claude Code (historical default)', () => {
    const tasks = [
      makeTask({ id: 'legacy', status: 'inProgress', sessions: [{ transcriptPath: '/t/legacy.jsonl', agentType: undefined }] }),
    ];
    expect(collectBootTranscriptRegistrations(tasks)).toEqual([
      { transcriptPath: '/t/legacy.jsonl', taskId: 'legacy', role: 'parent', tmuxSession: 'legacy-s0' },
    ]);
  });

  test('falls back to task.agentType when session.agentType is omitted for non-Claude tasks', () => {
    const tasks = [
      makeTask({
        id: 'codex-legacy',
        status: 'inProgress',
        agentType: 'codex-cli',
        sessions: [{ transcriptPath: '/t/codex-rollout.jsonl', agentType: undefined }],
      }),
    ];
    expect(collectBootTranscriptRegistrations(tasks)).toEqual([]);
  });

  test('skips sessions without a transcript path', () => {
    const tasks = [
      makeTask({ id: 't', status: 'inProgress', sessions: [{}, { transcriptPath: '/t/has.jsonl' }] }),
    ];
    expect(collectBootTranscriptRegistrations(tasks)).toEqual([
      { transcriptPath: '/t/has.jsonl', taskId: 't', role: 'parent', tmuxSession: 't-s1' },
    ]);
  });

  test('registers non-terminal agy-cli parent and persisted child transcripts with format agy, deduped', () => {
    const tasks = [
      makeTask({
        id: 'agy-live',
        status: 'inProgress',
        agentType: 'agy-cli',
        sessions: [
          {
            transcriptPath: '/agy/parent.jsonl',
            agentType: 'agy-cli',
            childSessionIds: {
              'child-1': { firstSeenAt: '2026-12-20T00:00:00Z', transcriptPath: '/agy/child-1.jsonl', reason: 'inherited_settings' },
              'child-dup': { firstSeenAt: '2026-12-20T00:00:00Z', transcriptPath: '/agy/parent.jsonl', reason: 'inherited_settings' },
              'child-no-path': { firstSeenAt: '2026-12-20T00:00:00Z', reason: 'inherited_settings' },
            },
          },
        ],
      }),
      makeTask({
        id: 'agy-legacy',
        status: 'inProgress',
        agentType: 'agy-cli',
        sessions: [{ transcriptPath: '/agy/legacy.jsonl', agentType: undefined }],
      }),
      makeTask({
        id: 'agy-done',
        status: 'completed',
        agentType: 'agy-cli',
        sessions: [
          {
            transcriptPath: '/agy/done.jsonl',
            agentType: 'agy-cli',
            childSessionIds: {
              'child-done': { firstSeenAt: '2026-12-20T00:00:00Z', transcriptPath: '/agy/done-child.jsonl', reason: 'inherited_settings' },
            },
          },
        ],
      }),
      makeTask({
        id: 'claude-with-child',
        status: 'inProgress',
        agentType: 'claude-code',
        sessions: [
          {
            transcriptPath: '/claude/parent.jsonl',
            agentType: 'claude-code',
            childSessionIds: {
              'cross': { firstSeenAt: '2026-12-20T00:00:00Z', transcriptPath: '/claude/cross.jsonl', reason: 'inherited_settings' },
            },
          },
        ],
      }),
    ];
    expect(collectBootTranscriptRegistrations(tasks)).toEqual([
      { transcriptPath: '/agy/parent.jsonl', taskId: 'agy-live', format: 'agy', role: 'parent', tmuxSession: 'agy-live-s0' },
      { transcriptPath: '/agy/child-1.jsonl', taskId: 'agy-live', format: 'agy', role: 'child', tmuxSession: 'agy-live-s0', canonicalChildKey: 'child-1' },
      { transcriptPath: '/agy/legacy.jsonl', taskId: 'agy-legacy', format: 'agy', role: 'parent', tmuxSession: 'agy-legacy-s0' },
      { transcriptPath: '/claude/parent.jsonl', taskId: 'claude-with-child', role: 'parent', tmuxSession: 'claude-with-child-s0' },
    ]);
  });
});
