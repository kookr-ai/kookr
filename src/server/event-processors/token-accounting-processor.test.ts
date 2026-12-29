import { describe, expect, test, vi } from 'vitest';
import type { Task } from '../../core/tasks.js';
import { createTokenAccountingProcessor } from './token-accounting-processor.js';

function mockTask(id = 'task-1', agentType: Task['agentType'] = 'claude-code'): Task {
  return {
    id,
    prompt: 'Task',
    cwd: '/repo',
    agentType,
    status: 'inProgress',
    createdAt: new Date(),
    updatedAt: new Date(),
    sessions: [{ tmuxSession: 'kookr-agent', agentType, createdAt: new Date(), cwd: '/repo' }],
  } as Task;
}

describe('TokenAccountingProcessor', () => {
  test('defers session_start transcript registration until the task is findable', () => {
    const taskStore = {
      findTaskBySession: vi.fn()
        .mockReturnValueOnce(null)
        .mockReturnValueOnce(null)
        .mockReturnValueOnce(mockTask()),
    };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: taskStore,
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-agent',
      event: { type: 'session_start', sessionId: 's1', transcriptPath: '/tmp/transcript.jsonl' },
    });

    expect(tokenTracker.register).not.toHaveBeenCalled();

    processor.process({
      tmuxName: 'kookr-agent',
      event: { type: 'tool_use', sessionId: 's1', toolName: 'Read', toolUseId: 'tu-1' },
    });

    expect(tokenTracker.register).toHaveBeenCalledTimes(1);
    expect(tokenTracker.register).toHaveBeenCalledWith('/tmp/transcript.jsonl', 'task-1', {
      role: 'unknown',
      tmuxSession: 'kookr-agent',
    });

    processor.process({
      tmuxName: 'kookr-agent',
      event: { type: 'tool_result', sessionId: 's1', toolName: 'Read', toolUseId: 'tu-1' },
    });

    expect(tokenTracker.register).toHaveBeenCalledTimes(1);
  });

  test('registers subagent transcript paths against the parent task', () => {
    const taskStore = { findTaskBySession: vi.fn().mockReturnValue(mockTask('parent-task')) };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: taskStore,
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-agent',
      event: {
        type: 'subagent_stop',
        sessionId: 's1',
        agentId: 'reviewer-1',
        agentType: 'reviewer',
        lastMessage: '',
        agentTranscriptPath: '/tmp/sidechain.jsonl',
      },
    });

    expect(tokenTracker.register).toHaveBeenCalledWith('/tmp/sidechain.jsonl', 'parent-task', {
      role: 'child',
      tmuxSession: 'kookr-agent',
      canonicalChildKey: 'reviewer-1',
    });
  });

  describe('following a subagent from its start', () => {
    const PARENT = '/srv/claude/projects/-repo/5e55.jsonl';
    const GUESSED = '/srv/claude/projects/-repo/5e55/subagents/agent-a1b2.jsonl';

    function build(task: Task | null = mockTask('parent-task')) {
      const tokenTracker = { register: vi.fn(), unregister: vi.fn() };
      const processor = createTokenAccountingProcessor({
        taskLookup: { findTaskBySession: vi.fn().mockReturnValue(task) },
        transcriptRegistry: tokenTracker,
      });
      const start = (overrides: { agentId?: string; transcriptPath?: string } = {}) => processor.process({
        tmuxName: 'kookr-agent',
        event: {
          type: 'subagent_start',
          sessionId: 's1',
          agentId: 'a1b2',
          agentType: 'general-purpose',
          transcriptPath: PARENT,
          ...overrides,
        },
      });
      const stop = (agentTranscriptPath: string | undefined, agentId = 'a1b2') => processor.process({
        tmuxName: 'kookr-agent',
        event: { type: 'subagent_stop', sessionId: 's1', agentId, agentType: 'general-purpose', lastMessage: '', agentTranscriptPath },
      });
      return { tokenTracker, start, stop };
    }

    test('registers the subagent transcript when the subagent starts', () => {
      const { tokenTracker, start } = build();
      start();
      expect(tokenTracker.register).toHaveBeenCalledWith(GUESSED, 'parent-task', {
        role: 'child',
        tmuxSession: 'kookr-agent',
        canonicalChildKey: 'a1b2',
      });
    });

    test('the stop report for the same path changes nothing', () => {
      const { tokenTracker, start, stop } = build();
      start();
      stop(GUESSED);
      expect(tokenTracker.unregister).not.toHaveBeenCalled();
      // Registered again with the same path: the tracker ignores a path it already has.
      const expectedOpts = { role: 'child', tmuxSession: 'kookr-agent', canonicalChildKey: 'a1b2' };
      expect(tokenTracker.register.mock.calls).toEqual([
        [GUESSED, 'parent-task', expectedOpts],
        [GUESSED, 'parent-task', expectedOpts],
      ]);
    });

    test('a wrong guess is dropped once the real path is reported', () => {
      const { tokenTracker, start, stop } = build();
      const real = '/srv/claude/projects/-repo/5e55/subagents/workflows/wf_1/agent-a1b2.jsonl';
      start();
      stop(real);
      expect(tokenTracker.unregister).toHaveBeenCalledWith(GUESSED);
      expect(tokenTracker.register).toHaveBeenLastCalledWith(real, 'parent-task', {
        role: 'child',
        tmuxSession: 'kookr-agent',
        canonicalChildKey: 'a1b2',
      });
    });

    test('a start without a parent transcript, or with an unsafe id, registers nothing', () => {
      const { tokenTracker, start } = build();
      start({ transcriptPath: undefined });
      start({ agentId: '../../etc/passwd' });
      expect(tokenTracker.register).not.toHaveBeenCalled();
    });

    test('does nothing for an agent whose task is unknown, or a Grok Build task', () => {
      const unknown = build(null);
      unknown.start();
      expect(unknown.tokenTracker.register).not.toHaveBeenCalled();

      const grok = build(mockTask('grok-task', 'grok-build'));
      grok.start();
      expect(grok.tokenTracker.register).not.toHaveBeenCalled();
    });

    test('remembers at most 2,000 running subagents, forgetting the oldest first', () => {
      const { tokenTracker, start, stop } = build();
      const real = (id: string) => `/srv/claude/projects/-repo/5e55/subagents/workflows/wf_1/agent-${id}.jsonl`;
      // 2,001 subagents start and none has stopped yet: the first one's guess is forgotten.
      for (let i = 0; i <= 2_000; i++) start({ agentId: `a${i}` });

      // The forgotten one: its stop cannot name a guess to drop, so nothing is unregistered.
      stop(real('a0'), 'a0');
      expect(tokenTracker.unregister).not.toHaveBeenCalled();
      // One that is still remembered: its wrong guess is dropped as usual.
      stop(real('a2000'), 'a2000');
      expect(tokenTracker.unregister).toHaveBeenCalledWith('/srv/claude/projects/-repo/5e55/subagents/agent-a2000.jsonl');
    });

    test('a stop with no path report leaves the guessed registration in place', () => {
      const { tokenTracker, start, stop } = build();
      start();
      stop(undefined);
      expect(tokenTracker.unregister).not.toHaveBeenCalled();
      expect(tokenTracker.register).toHaveBeenCalledTimes(1);
    });
  });

  test('does not register Grok Build transcripts with the Claude-format TokenTracker', () => {
    // Grok writes a different transcript schema and is metered by its own
    // adapter at stop (issue #1581); registering here yields phantom all-zero
    // usage that would clobber the real counts.
    const taskStore = { findTaskBySession: vi.fn().mockReturnValue(mockTask('grok-task', 'grok-build')) };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: taskStore,
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-agent',
      event: { type: 'session_start', sessionId: 's1', transcriptPath: '/tmp/grok.jsonl' },
    });
    processor.process({
      tmuxName: 'kookr-agent',
      event: {
        type: 'subagent_stop',
        sessionId: 's1',
        agentId: 'sub-1',
        agentType: 'general-purpose',
        lastMessage: '',
        agentTranscriptPath: '/tmp/grok-sidechain.jsonl',
      },
    });

    expect(tokenTracker.register).not.toHaveBeenCalled();
  });

  test('does not register a Grok transcript even via the deferred pending-drain path', () => {
    // session_start arrives before the task is findable (returns null), so the
    // path defers; a later event drains the pending registration. The grok skip
    // must hold on that drain path too, not only on the direct registration.
    const taskStore = {
      findTaskBySession: vi.fn()
        .mockReturnValueOnce(null)
        .mockReturnValue(mockTask('grok-task', 'grok-build')),
    };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: taskStore,
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-agent',
      event: { type: 'session_start', sessionId: 's1', transcriptPath: '/tmp/grok.jsonl' },
    });
    processor.process({
      tmuxName: 'kookr-agent',
      event: { type: 'tool_use', sessionId: 's1', toolName: 'read_file', toolUseId: 'tu-1' },
    });

    expect(tokenTracker.register).not.toHaveBeenCalled();
  });

  test('registers agy-cli parent and child transcripts with format agy on session_start and stop', () => {
    const taskStore = { findTaskBySession: vi.fn().mockReturnValue(mockTask('agy-task', 'agy-cli')) };
    const tokenTracker = { register: vi.fn(), unregister: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: taskStore,
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'session_start', sessionId: 'parent-1', transcriptPath: '/agy/parent.jsonl' },
    });
    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'session_start', sessionId: 'child-1', transcriptPath: '/agy/child-1.jsonl' },
    });
    // A child whose SessionStart was missed still registers on stop.
    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'stop', sessionId: 'child-2', lastMessage: '', transcriptPath: '/agy/child-2.jsonl' },
    });
    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'stop_failure', sessionId: 'child-3', error: 'boom', lastMessage: '', transcriptPath: '/agy/child-3.jsonl' },
    });
    // Claude-specific subagent_start / subagent_stop path guessing must not run for agy-cli.
    processor.process({
      tmuxName: 'kookr-agy',
      event: {
        type: 'subagent_start',
        sessionId: 'parent-1',
        agentId: 'sub-99',
        agentType: 'general-purpose',
        transcriptPath: '/agy/parent.jsonl',
      },
    });
    processor.process({
      tmuxName: 'kookr-agy',
      event: {
        type: 'subagent_stop',
        sessionId: 'parent-1',
        agentId: 'sub-99',
        agentType: 'general-purpose',
        lastMessage: '',
        agentTranscriptPath: '/agy/sub-99.jsonl',
      },
    });

    expect(tokenTracker.register).toHaveBeenCalledTimes(4);
    const unknownAgy = { format: 'agy', role: 'unknown', tmuxSession: 'kookr-agy' };
    expect(tokenTracker.register).toHaveBeenNthCalledWith(1, '/agy/parent.jsonl', 'agy-task', unknownAgy);
    expect(tokenTracker.register).toHaveBeenNthCalledWith(2, '/agy/child-1.jsonl', 'agy-task', unknownAgy);
    expect(tokenTracker.register).toHaveBeenNthCalledWith(3, '/agy/child-2.jsonl', 'agy-task', unknownAgy);
    expect(tokenTracker.register).toHaveBeenNthCalledWith(4, '/agy/child-3.jsonl', 'agy-task', unknownAgy);
    expect(tokenTracker.unregister).not.toHaveBeenCalled();
  });

  test('drains multiple pending agy-cli session_start paths without clobbering child transcripts', () => {
    const taskStore = {
      findTaskBySession: vi.fn()
        .mockReturnValueOnce(null)
        .mockReturnValueOnce(null)
        .mockReturnValue(mockTask('agy-task', 'agy-cli')),
    };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: taskStore,
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'session_start', sessionId: 'parent-1', transcriptPath: '/agy/parent.jsonl' },
    });
    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'session_start', sessionId: 'child-1', transcriptPath: '/agy/child-1.jsonl' },
    });
    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'tool_use', sessionId: 'parent-1', toolName: 'run_command', toolUseId: 'tu-1' },
    });

    expect(tokenTracker.register).toHaveBeenCalledTimes(2);
    const unknownAgy = { format: 'agy', role: 'unknown', tmuxSession: 'kookr-agy' };
    expect(tokenTracker.register).toHaveBeenCalledWith('/agy/parent.jsonl', 'agy-task', unknownAgy);
    expect(tokenTracker.register).toHaveBeenCalledWith('/agy/child-1.jsonl', 'agy-task', unknownAgy);
  });

  test('does not register transcriptPath on stop or stop_failure for non-agy tasks', () => {
    const taskStore = { findTaskBySession: vi.fn().mockReturnValue(mockTask('claude-task', 'claude-code')) };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: taskStore,
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-claude',
      event: { type: 'stop', sessionId: 's1', lastMessage: '', transcriptPath: '/claude/session.jsonl' },
    });
    processor.process({
      tmuxName: 'kookr-claude',
      event: { type: 'stop_failure', sessionId: 's1', error: 'err', lastMessage: '', transcriptPath: '/claude/session-2.jsonl' },
    });

    expect(tokenTracker.register).not.toHaveBeenCalled();
  });

  test('re-registers persisted agy-cli child transcripts on session_start across same and reopened sessions', () => {
    const task = {
      ...mockTask('agy-reopen', 'agy-cli'),
      sessions: [
        {
          tmuxSession: 'kookr-agy-1',
          agentType: 'agy-cli' as const,
          createdAt: new Date(),
          cwd: '/repo',
          transcriptPath: '/agy/parent.jsonl',
          childSessionIds: {
            'child-1': {
              firstSeenAt: '2026-01-01T00:00:00.000Z',
              transcriptPath: '/agy/child-1.jsonl',
              reason: 'inherited_settings' as const,
            },
            'child-dup': {
              firstSeenAt: '2026-01-01T00:01:00.000Z',
              transcriptPath: '/agy/child-1.jsonl',
              reason: 'inherited_settings' as const,
            },
            'child-parent-dup': {
              firstSeenAt: '2026-01-01T00:02:00.000Z',
              transcriptPath: '/agy/parent.jsonl',
              reason: 'inherited_settings' as const,
            },
            'child-no-path': {
              firstSeenAt: '2026-01-01T00:03:00.000Z',
              reason: 'inherited_settings' as const,
            },
          },
        },
        {
          tmuxSession: 'kookr-agy-2',
          agentType: 'agy-cli' as const,
          createdAt: new Date(),
          cwd: '/repo',
          childSessionIds: {
            'child-2': {
              firstSeenAt: '2026-01-02T00:00:00.000Z',
              transcriptPath: '/agy/child-2.jsonl',
              reason: 'inherited_settings' as const,
            },
          },
        },
        {
          tmuxSession: 'kookr-other',
          agentType: 'claude-code' as const,
          createdAt: new Date(),
          cwd: '/repo',
          childSessionIds: {
            'ignored-child': {
              firstSeenAt: '2026-01-02T00:00:00.000Z',
              transcriptPath: '/claude/child.jsonl',
              reason: 'inherited_settings' as const,
            },
          },
        },
      ],
    };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: { findTaskBySession: vi.fn().mockReturnValue(task) },
      transcriptRegistry: tokenTracker,
    });

    // Reopened session emitting session_start re-registers its parent and every
    // persisted agy-cli child transcript once, skipping duplicates and non-agy sessions.
    processor.process({
      tmuxName: 'kookr-agy-2',
      event: { type: 'session_start', sessionId: 'parent-1', transcriptPath: '/agy/parent.jsonl' },
    });

    expect(tokenTracker.register.mock.calls).toEqual([
      ['/agy/parent.jsonl', 'agy-reopen', { format: 'agy', role: 'unknown', tmuxSession: 'kookr-agy-2' }],
      ['/agy/child-1.jsonl', 'agy-reopen', { format: 'agy', role: 'child', tmuxSession: 'kookr-agy-1', canonicalChildKey: 'child-1' }],
      ['/agy/child-2.jsonl', 'agy-reopen', { format: 'agy', role: 'child', tmuxSession: 'kookr-agy-2', canonicalChildKey: 'child-2' }],
    ]);
  });

  test('re-registers persisted agy-cli child transcripts when deferred session_start drains (including without transcriptPath)', () => {
    const task = {
      ...mockTask('agy-deferred', 'agy-cli'),
      sessions: [
        {
          tmuxSession: 'kookr-agy-1',
          agentType: 'agy-cli' as const,
          createdAt: new Date(),
          cwd: '/repo',
          childSessionIds: {
            'child-1': {
              firstSeenAt: '2026-01-01T00:00:00.000Z',
              transcriptPath: '/agy/child-1.jsonl',
              reason: 'inherited_settings' as const,
            },
          },
        },
      ],
    };
    const taskStore = {
      findTaskBySession: vi.fn()
        // Same-event lookup + immediate pending retry both run during session_start.
        .mockReturnValueOnce(null)
        .mockReturnValueOnce(null)
        .mockReturnValue(task),
    };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: taskStore,
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-agy-1',
      event: { type: 'session_start', sessionId: 'parent-1' },
    });
    expect(tokenTracker.register).not.toHaveBeenCalled();

    processor.process({
      tmuxName: 'kookr-agy-1',
      event: { type: 'tool_use', sessionId: 'parent-1', toolName: 'read_file', toolUseId: 'tu-1' },
    });

    expect(tokenTracker.register.mock.calls).toEqual([
      ['/agy/child-1.jsonl', 'agy-deferred', { format: 'agy', role: 'child', tmuxSession: 'kookr-agy-1', canonicalChildKey: 'child-1' }],
    ]);
  });

  test('does not re-register persisted childSessionIds on session_start for non-agy tasks', () => {
    const task = {
      ...mockTask('claude-reopen', 'claude-code'),
      sessions: [
        {
          tmuxSession: 'kookr-claude',
          agentType: 'claude-code' as const,
          createdAt: new Date(),
          cwd: '/repo',
          childSessionIds: {
            'child-1': {
              firstSeenAt: '2026-01-01T00:00:00.000Z',
              transcriptPath: '/claude/child-1.jsonl',
              reason: 'inherited_settings' as const,
            },
          },
        },
      ],
    };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: { findTaskBySession: vi.fn().mockReturnValue(task) },
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-claude',
      event: { type: 'session_start', sessionId: 's1', transcriptPath: '/claude/parent.jsonl' },
    });

    expect(tokenTracker.register.mock.calls).toEqual([
      ['/claude/parent.jsonl', 'claude-reopen', { role: 'unknown', tmuxSession: 'kookr-claude' }],
    ]);
  });

  test('re-registers prior agy session parent transcript alongside persisted children on reopen (#4550)', () => {
    const task = {
      ...mockTask('agy-reopen-parent', 'agy-cli'),
      sessions: [
        {
          tmuxSession: 'kookr-agy-old',
          agentType: 'agy-cli' as const,
          createdAt: new Date(),
          cwd: '/repo',
          transcriptPath: '/agy/old-parent.jsonl',
          childSessionIds: {
            'child-1': {
              firstSeenAt: '2026-01-01T00:00:00.000Z',
              transcriptPath: '/agy/child-1.jsonl',
              reason: 'inherited_settings' as const,
            },
          },
        },
        {
          tmuxSession: 'kookr-agy-new',
          agentType: 'agy-cli' as const,
          createdAt: new Date(),
          cwd: '/repo',
          transcriptPath: '/agy/new-parent.jsonl',
        },
      ],
    };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: { findTaskBySession: vi.fn().mockReturnValue(task) },
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-agy-new',
      event: { type: 'session_start', sessionId: 's-new', transcriptPath: '/agy/new-parent.jsonl' },
    });

    expect(tokenTracker.register.mock.calls).toEqual([
      ['/agy/new-parent.jsonl', 'agy-reopen-parent', { format: 'agy', role: 'unknown', tmuxSession: 'kookr-agy-new' }],
      ['/agy/old-parent.jsonl', 'agy-reopen-parent', { format: 'agy', role: 'parent', tmuxSession: 'kookr-agy-old' }],
      ['/agy/child-1.jsonl', 'agy-reopen-parent', { format: 'agy', role: 'child', tmuxSession: 'kookr-agy-old', canonicalChildKey: 'child-1' }],
    ]);
  });

  test('skips foreign parentage and guards agy child stop against overwriting parent transcript path', () => {
    const task = {
      ...mockTask('agy-guard', 'agy-cli'),
      sessions: [
        {
          tmuxSession: 'kookr-agy',
          agentType: 'agy-cli' as const,
          createdAt: new Date(),
          cwd: '/repo',
          transcriptPath: '/agy/parent.jsonl',
        },
      ],
    };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: { findTaskBySession: vi.fn().mockReturnValue(task) },
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'session_start', sessionId: 'foreign-1', transcriptPath: '/other/foreign.jsonl' },
      meta: { parentage: 'foreign' },
    });
    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'stop', sessionId: 'child-1', lastMessage: '', transcriptPath: '/agy/parent.jsonl' },
      meta: { parentage: 'child', canonicalChildKey: 'transcript-sha256:0123456789abcdef' },
    });
    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'stop', sessionId: 'child-1', lastMessage: '', transcriptPath: '/agy/child-1.jsonl' },
      meta: { parentage: 'child', canonicalChildKey: 'transcript-sha256:0123456789abcdef' },
    });

    expect(tokenTracker.register.mock.calls).toEqual([
      [
        '/agy/child-1.jsonl',
        'agy-guard',
        {
          format: 'agy',
          role: 'child',
          tmuxSession: 'kookr-agy',
          canonicalChildKey: 'transcript-sha256:0123456789abcdef',
        },
      ],
    ]);
  });

  test('preserves unknown parentage so a later child event can upgrade role from unknown to child', () => {
    const taskStore = { findTaskBySession: vi.fn().mockReturnValue(mockTask('agy-upgrade', 'agy-cli')) };
    const tokenTracker = { register: vi.fn() };
    const processor = createTokenAccountingProcessor({
      taskLookup: taskStore,
      transcriptRegistry: tokenTracker,
    });

    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'session_start', sessionId: 'early-1', transcriptPath: '/agy/early.jsonl' },
      meta: { parentage: 'unknown' },
    });
    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'session_start', sessionId: 'confirmed-parent', transcriptPath: '/agy/parent.jsonl' },
      meta: { parentage: 'parent' },
    });
    processor.process({
      tmuxName: 'kookr-agy',
      event: { type: 'stop', sessionId: 'early-1', lastMessage: '', transcriptPath: '/agy/early.jsonl' },
      meta: { parentage: 'child', canonicalChildKey: 'transcript-sha256:abcdef0123456789' },
    });

    expect(tokenTracker.register.mock.calls).toEqual([
      ['/agy/early.jsonl', 'agy-upgrade', { format: 'agy', role: 'unknown', tmuxSession: 'kookr-agy' }],
      ['/agy/parent.jsonl', 'agy-upgrade', { format: 'agy', role: 'parent', tmuxSession: 'kookr-agy' }],
      [
        '/agy/early.jsonl',
        'agy-upgrade',
        {
          format: 'agy',
          role: 'child',
          tmuxSession: 'kookr-agy',
          canonicalChildKey: 'transcript-sha256:abcdef0123456789',
        },
      ],
    ]);
  });
});
