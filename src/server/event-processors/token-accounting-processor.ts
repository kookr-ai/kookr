import type { Task } from '../../core/tasks.js';
import type { AgentEvent } from '../../core/types.js';
import type { TranscriptRegisterOptions } from '../../core/token-tracker.js';
import { deriveSubagentTranscriptPath } from '../../core/subagent-transcript-path.js';

type TokenOwnerSession = {
  agentType?: Task['agentType'];
  transcriptPath?: Task['sessions'][number]['transcriptPath'];
  childSessionIds?: Task['sessions'][number]['childSessionIds'];
};

type TokenOwnerTask = Pick<Task, 'id' | 'agentType'> & {
  sessions?: TokenOwnerSession[];
};

interface TaskSessionLookup {
  findTaskBySession(tmuxName: string): TokenOwnerTask | null | undefined;
}

interface TranscriptRegistry {
  register(transcriptPath: string, taskId: string, options?: TranscriptRegisterOptions): void;
  /** Stop tracking one transcript. Optional so narrow test doubles keep working. */
  unregister?(transcriptPath: string): void;
}

/**
 * Running subagents whose transcript path was guessed at SubagentStart. Bounded:
 * an entry leaves at SubagentStop, and a lost stop is evicted oldest-first.
 */
const MAX_GUESSED_SUBAGENT_PATHS = 2_000;

export interface TokenAccountingProcessorDeps {
  taskLookup: TaskSessionLookup;
  transcriptRegistry: TranscriptRegistry;
}

export interface TokenAccountingEvent {
  tmuxName: string;
  event: AgentEvent;
}

export interface TokenAccountingProcessor {
  process(input: TokenAccountingEvent): void;
}

export function createTokenAccountingProcessor({
  taskLookup,
  transcriptRegistry,
}: TokenAccountingProcessorDeps): TokenAccountingProcessor {
  // Pending transcript registrations: if session_start (or an agy stop) arrives
  // before the task is findable (race between hook event and task creation),
  // keep every unseen path so parent and child registrations do not clobber
  // each other before the next event drains them.
  const pendingTranscriptRegistrations = new Map<string, Set<string>>();
  // Sessions whose session_start arrived before the task was findable and
  // still need persisted agy-cli child transcripts re-registered on drain.
  const pendingAgyChildSync = new Set<string>();

  const queuePending = (tmuxName: string, transcriptPath: string): void => {
    let paths = pendingTranscriptRegistrations.get(tmuxName);
    if (!paths) {
      paths = new Set<string>();
      pendingTranscriptRegistrations.set(tmuxName, paths);
    }
    paths.add(transcriptPath);
  };

  // The shared TokenTracker parses Claude Code (`message.usage`) and
  // Antigravity CLI (`PLANNER_RESPONSE`) transcript schemas incrementally.
  // Grok Build and opencode write different schemas and meter token usage
  // inside their own adapters; skip them here so TokenTracker does not
  // overwrite real counts with zeros.
  const registerTranscript = (task: TokenOwnerTask, transcriptPath: string): void => {
    if (task.agentType === 'grok-build' || task.agentType === 'opencode') return;
    if (task.agentType === 'agy-cli') {
      transcriptRegistry.register(transcriptPath, task.id, { format: 'agy' });
      return;
    }
    transcriptRegistry.register(transcriptPath, task.id);
  };

  // On task reopen, prior agy-cli parent and child transcripts are not
  // announced by new hooks until spoken to again. Re-register them alongside
  // the incoming session_start so live scans match boot-time registration
  // (collectBootTranscriptRegistrations) and never undercount prior parent tokens.
  const registerPersistedAgyChildren = (
    task: TokenOwnerTask,
    excludePaths?: ReadonlySet<string>,
  ): void => {
    if (task.agentType !== 'agy-cli' || !task.sessions) return;
    const seen = new Set<string>(excludePaths);
    for (const session of task.sessions) {
      const effectiveAgentType = session.agentType ?? task.agentType;
      if (effectiveAgentType !== 'agy-cli') continue;
      if (session.transcriptPath && !seen.has(session.transcriptPath)) {
        seen.add(session.transcriptPath);
        registerTranscript(task, session.transcriptPath);
      }
      if (!session.childSessionIds) continue;
      for (const child of Object.values(session.childSessionIds)) {
        const transcriptPath = child?.transcriptPath;
        if (!transcriptPath || seen.has(transcriptPath)) continue;
        seen.add(transcriptPath);
        registerTranscript(task, transcriptPath);
      }
    }
  };

  // `${tmuxName}\u0000${agentId}` -> the transcript path guessed at SubagentStart.
  const guessedSubagentPaths = new Map<string, string>();
  const subagentKey = (tmuxName: string, agentId: string): string => `${tmuxName}\u0000${agentId}`;

  return {
    process({ tmuxName, event }) {
      // Token tracking runs for ALL parentages: a cross-session child writing to
      // the same Kookr hook file still has tokens that should roll up to the
      // parent task. The token tracker is path-keyed, so a child SessionStart
      // (or Stop for agy-cli if SessionStart was missed) with a distinct
      // transcriptPath registers a separate transcript associated with the
      // parent task. See rfc-activity-log-reliability §3.
      if (event.type === 'session_start') {
        const task = taskLookup.findTaskBySession(tmuxName);
        if (task) {
          let excluded: Set<string> | undefined;
          if (event.transcriptPath) {
            registerTranscript(task, event.transcriptPath);
            excluded = new Set([event.transcriptPath]);
          }
          registerPersistedAgyChildren(task, excluded);
        } else {
          if (event.transcriptPath) {
            queuePending(tmuxName, event.transcriptPath);
          }
          pendingAgyChildSync.add(tmuxName);
        }
      }

      if ((event.type === 'stop' || event.type === 'stop_failure') && event.transcriptPath) {
        const task = taskLookup.findTaskBySession(tmuxName);
        if (task?.agentType === 'agy-cli') {
          registerTranscript(task, event.transcriptPath);
        }
      }

      // Follow a subagent from its start, so its tokens are counted while it
      // runs. SubagentStop is the only hook that reports the subagent's own
      // transcript path, and waiting for it added a whole subagent's tokens to
      // the parent task in one step when it finished (one measured stop: 41,925
      // output tokens at once), which made the live token rate and the task's
      // live cost jump. The path is worked out from the parent session's
      // transcript; the file may not exist yet, or ever (see
      // `deriveSubagentTranscriptPath`), and the tracker treats that as empty.
      if (event.type === 'subagent_start') {
        const guessed = deriveSubagentTranscriptPath(event.transcriptPath, event.agentId);
        const parentTask = guessed ? taskLookup.findTaskBySession(tmuxName) : null;
        if (guessed && parentTask && parentTask.agentType !== 'agy-cli') {
          registerTranscript(parentTask, guessed);
          if (guessedSubagentPaths.size >= MAX_GUESSED_SUBAGENT_PATHS) {
            const oldest = guessedSubagentPaths.keys().next().value;
            if (oldest !== undefined) guessedSubagentPaths.delete(oldest);
          }
          guessedSubagentPaths.set(subagentKey(tmuxName, event.agentId), guessed);
        }
      }

      // Register subagent transcripts so their tokens are summed into the parent
      // task (rfc-cost-comparison-panel.md R13). `tokenTracker.register` is
      // idempotent on path, so multiple SubagentStop events for the same
      // isSidechain transcript, or a path already registered at SubagentStart,
      // do not double-count.
      if (event.type === 'subagent_stop') {
        const key = subagentKey(tmuxName, event.agentId);
        const guessed = guessedSubagentPaths.get(key);
        guessedSubagentPaths.delete(key);
        if (event.agentTranscriptPath) {
          // The guess was wrong (for example a workflow agent, stored one level
          // deeper): stop watching a file that will never exist.
          if (guessed && guessed !== event.agentTranscriptPath) {
            transcriptRegistry.unregister?.(guessed);
          }
          const parentTask = taskLookup.findTaskBySession(tmuxName);
          if (parentTask && parentTask.agentType !== 'agy-cli') {
            registerTranscript(parentTask, event.agentTranscriptPath);
          }
        }
      }

      // Retry pending registrations on any subsequent event.
      const pending = pendingTranscriptRegistrations.get(tmuxName);
      const needsChildSync = pendingAgyChildSync.has(tmuxName);
      if (pending || needsChildSync) {
        const task = taskLookup.findTaskBySession(tmuxName);
        if (task) {
          const drained = new Set<string>();
          if (pending) {
            for (const transcriptPath of pending) {
              registerTranscript(task, transcriptPath);
              drained.add(transcriptPath);
            }
            pendingTranscriptRegistrations.delete(tmuxName);
          }
          if (needsChildSync) {
            registerPersistedAgyChildren(task, drained);
            pendingAgyChildSync.delete(tmuxName);
          }
        }
      }
    },
  };
}
