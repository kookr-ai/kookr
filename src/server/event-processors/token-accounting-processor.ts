import type { Task } from '../../core/tasks.js';
import type { AgentEvent, EventMeta } from '../../core/types.js';
import { toCanonicalChildKey } from '../../core/hook-parentage.js';
import type { TranscriptRegisterOptions, TranscriptRole } from '../../core/token-tracker.js';
import { deriveSubagentTranscriptPath } from '../../core/subagent-transcript-path.js';

type TokenOwnerSession = {
  tmuxSession?: string;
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

interface PendingTranscriptRegistration {
  transcriptPath: string;
  role: TranscriptRole;
  tmuxSession: string;
  canonicalChildKey?: string;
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
  meta?: Pick<EventMeta, 'parentage' | 'canonicalChildKey'>;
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
  // keep every unseen path + role attribution so parent and child entries do
  // not clobber each other before the next event drains them.
  const pendingTranscriptRegistrations = new Map<string, Map<string, PendingTranscriptRegistration>>();
  // Sessions whose session_start arrived before the task was findable and
  // still need persisted agy-cli child transcripts re-registered on drain.
  const pendingAgyChildSync = new Set<string>();

  const queuePending = (entry: PendingTranscriptRegistration): void => {
    let paths = pendingTranscriptRegistrations.get(entry.tmuxSession);
    if (!paths) {
      paths = new Map<string, PendingTranscriptRegistration>();
      pendingTranscriptRegistrations.set(entry.tmuxSession, paths);
    }
    const existing = paths.get(entry.transcriptPath);
    if (!existing || (existing.role === 'unknown' && entry.role !== 'unknown')) {
      paths.set(entry.transcriptPath, entry);
    }
  };

  // The shared TokenTracker parses Claude Code (`message.usage`) and
  // Antigravity CLI (`PLANNER_RESPONSE`) transcript schemas incrementally.
  // Grok Build and opencode write different schemas and meter token usage
  // inside their own adapters; skip them here so TokenTracker does not
  // overwrite real counts with zeros.
  const registerTranscript = (
    task: TokenOwnerTask,
    transcriptPath: string,
    attribution: { role: TranscriptRole; tmuxSession: string; canonicalChildKey?: string },
  ): void => {
    if (task.agentType === 'grok-build' || task.agentType === 'opencode') return;
    const opts: TranscriptRegisterOptions = {
      ...(task.agentType === 'agy-cli' ? { format: 'agy' as const } : {}),
      role: attribution.role,
      tmuxSession: attribution.tmuxSession,
      ...(attribution.canonicalChildKey ? { canonicalChildKey: attribution.canonicalChildKey } : {}),
    };
    transcriptRegistry.register(transcriptPath, task.id, opts);
  };

  // On task reopen, prior agy-cli parent and child transcripts are not
  // announced by new hooks until spoken to again. Re-register them alongside
  // the incoming session_start so live scans match boot-time registration
  // (collectBootTranscriptRegistrations) and never undercount prior parent tokens.
  const registerPersistedAgyChildren = (
    task: TokenOwnerTask,
    fallbackTmuxName: string,
    excludePaths?: ReadonlySet<string>,
  ): void => {
    if (task.agentType !== 'agy-cli' || !task.sessions) return;
    const seen = new Set<string>(excludePaths);
    for (const session of task.sessions) {
      const effectiveAgentType = session.agentType ?? task.agentType;
      if (effectiveAgentType !== 'agy-cli') continue;
      const sessionTmux = session.tmuxSession ?? fallbackTmuxName;
      if (session.transcriptPath && !seen.has(session.transcriptPath)) {
        seen.add(session.transcriptPath);
        registerTranscript(task, session.transcriptPath, { role: 'parent', tmuxSession: sessionTmux });
      }
      if (!session.childSessionIds) continue;
      for (const [storageKey, child] of Object.entries(session.childSessionIds)) {
        const transcriptPath = child?.transcriptPath;
        if (!transcriptPath || seen.has(transcriptPath)) continue;
        seen.add(transcriptPath);
        registerTranscript(task, transcriptPath, {
          role: 'child',
          tmuxSession: sessionTmux,
          canonicalChildKey: toCanonicalChildKey(storageKey),
        });
      }
    }
  };

  const resolveParentTranscriptPath = (task: TokenOwnerTask, tmuxName: string): string | undefined => {
    const matching = task.sessions?.find((s) => s.tmuxSession === tmuxName);
    return matching?.transcriptPath;
  };

  // `${tmuxName}\u0000${agentId}` -> the transcript path guessed at SubagentStart.
  const guessedSubagentPaths = new Map<string, string>();
  const subagentKey = (tmuxName: string, agentId: string): string => `${tmuxName}\u0000${agentId}`;

  return {
    process({ tmuxName, event, meta }) {
      const parentage = meta?.parentage;
      // Skip foreign sessions completely so they can never be registered for
      // this task's token totals or liveness attribution.
      if (parentage === 'foreign') return;
      // Keep `'unknown'` upgradeable so a child transcript seen before parent
      // SessionStart can still upgrade `'unknown' -> 'child'` later (consumers
      // already treat `'unknown'` as parent liveness until upgraded).
      const eventRole: TranscriptRole =
        parentage === 'child' ? 'child' : parentage === 'parent' ? 'parent' : 'unknown';
      const eventChildKey = parentage === 'child' ? meta?.canonicalChildKey : undefined;

      // Token tracking runs for parent and child parentages: a cross-session
      // child writing to the same Kookr hook file still has tokens that roll
      // up to the parent task, attributed with role='child' + canonicalChildKey.
      if (event.type === 'session_start') {
        const task = taskLookup.findTaskBySession(tmuxName);
        if (task) {
          let excluded: Set<string> | undefined;
          if (event.transcriptPath) {
            const parentPath = resolveParentTranscriptPath(task, tmuxName);
            const skipChildOverParent =
              eventRole === 'child' && parentPath !== undefined && event.transcriptPath === parentPath;
            if (!skipChildOverParent) {
              registerTranscript(task, event.transcriptPath, {
                role: eventRole,
                tmuxSession: tmuxName,
                ...(eventChildKey ? { canonicalChildKey: eventChildKey } : {}),
              });
              excluded = new Set([event.transcriptPath]);
            }
          }
          registerPersistedAgyChildren(task, tmuxName, excluded);
        } else {
          if (event.transcriptPath) {
            queuePending({
              transcriptPath: event.transcriptPath,
              role: eventRole,
              tmuxSession: tmuxName,
              ...(eventChildKey ? { canonicalChildKey: eventChildKey } : {}),
            });
          }
          pendingAgyChildSync.add(tmuxName);
        }
      }

      if ((event.type === 'stop' || event.type === 'stop_failure') && event.transcriptPath) {
        const task = taskLookup.findTaskBySession(tmuxName);
        if (task?.agentType === 'agy-cli') {
          const parentPath = resolveParentTranscriptPath(task, tmuxName);
          // Guard child stops from registering or shadowing the parent path.
          const skipChildOverParent =
            eventRole === 'child' && parentPath !== undefined && event.transcriptPath === parentPath;
          if (!skipChildOverParent) {
            registerTranscript(task, event.transcriptPath, {
              role: eventRole,
              tmuxSession: tmuxName,
              ...(eventChildKey ? { canonicalChildKey: eventChildKey } : {}),
            });
          }
        }
      }

      // Follow a subagent from its start, so its tokens are counted while it
      // runs and its transcript byte growth refreshes its `subagent_hook`
      // entry's `lastActivityAt` (#4702).
      if (event.type === 'subagent_start') {
        const guessed = deriveSubagentTranscriptPath(event.transcriptPath, event.agentId);
        const parentTask = guessed ? taskLookup.findTaskBySession(tmuxName) : null;
        if (guessed && parentTask && parentTask.agentType !== 'agy-cli') {
          registerTranscript(parentTask, guessed, {
            role: 'child',
            tmuxSession: tmuxName,
            canonicalChildKey: event.agentId,
          });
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
            registerTranscript(parentTask, event.agentTranscriptPath, {
              role: 'child',
              tmuxSession: tmuxName,
              canonicalChildKey: event.agentId,
            });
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
            const parentPath = resolveParentTranscriptPath(task, tmuxName);
            for (const entry of pending.values()) {
              const skipChildOverParent =
                entry.role === 'child' && parentPath !== undefined && entry.transcriptPath === parentPath;
              if (!skipChildOverParent) {
                registerTranscript(task, entry.transcriptPath, {
                  role: entry.role,
                  tmuxSession: entry.tmuxSession,
                  ...(entry.canonicalChildKey ? { canonicalChildKey: entry.canonicalChildKey } : {}),
                });
                drained.add(entry.transcriptPath);
              }
            }
            pendingTranscriptRegistrations.delete(tmuxName);
          }
          if (needsChildSync) {
            registerPersistedAgyChildren(task, tmuxName, drained);
            pendingAgyChildSync.delete(tmuxName);
          }
        }
      }
    },
  };
}
