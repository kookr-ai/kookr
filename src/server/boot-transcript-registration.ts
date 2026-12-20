import type { Task } from '../core/task-read-model.js';
import { isTerminalStatus } from '../core/task-status.js';
import type { TranscriptFormat } from '../core/token-tracker.js';

/** A transcript that should be registered with the token tracker at boot. */
export interface BootTranscriptRegistration {
  transcriptPath: string;
  taskId: string;
  /** Transcript schema; omitted for Claude Code (the TokenTracker default). */
  format?: TranscriptFormat;
}

/**
 * Decide which persisted-task transcripts to register with the token tracker at
 * boot (issue #1620, change a).
 *
 * Historically the boot loop registered `session.transcriptPath` for EVERY
 * session of EVERY persisted task. On a long-lived prod host that meant the
 * token tracker re-scanned 100+ transcripts every 5s — including 10-day-old
 * terminal tasks and multi-hundred-MB Codex rollout files — which was the
 * dominant RSS allocation-churn driver.
 *
 * Two filters keep boot registration aligned with the event-path
 * (token-accounting-processor) behavior:
 *  - **Non-terminal tasks only.** A completed / terminated / cancelled task will
 *    never grow again, so there is nothing to re-scan.
 *  - **Claude Code and Antigravity CLI (`agy-cli`) transcripts only.** Codex /
 *    Grok / opencode sessions are metered elsewhere and their rollout files use
 *    other (often huge) formats. A missing `session.agentType` falls back to
 *    `task.agentType` (or Claude Code when both are absent). For `agy-cli`,
 *    persisted child subagent transcripts (`childSessionIds[*].transcriptPath`)
 *    are registered alongside the parent transcript so subagent tokens keep
 *    streaming after a server restart.
 */
export function collectBootTranscriptRegistrations(tasks: Task[]): BootTranscriptRegistration[] {
  const registrations: BootTranscriptRegistration[] = [];
  const seenPaths = new Set<string>();
  const add = (transcriptPath: string, taskId: string, format?: TranscriptFormat): void => {
    if (!transcriptPath || seenPaths.has(transcriptPath)) return;
    seenPaths.add(transcriptPath);
    registrations.push(format ? { transcriptPath, taskId, format } : { transcriptPath, taskId });
  };

  for (const task of tasks) {
    if (isTerminalStatus(task.status)) continue;
    for (const session of task.sessions) {
      const effectiveAgentType = session.agentType ?? task.agentType;
      if (effectiveAgentType && effectiveAgentType !== 'claude-code' && effectiveAgentType !== 'agy-cli') {
        continue;
      }
      const format: TranscriptFormat | undefined = effectiveAgentType === 'agy-cli' ? 'agy' : undefined;
      if (session.transcriptPath) {
        add(session.transcriptPath, task.id, format);
      }
      if (effectiveAgentType === 'agy-cli' && session.childSessionIds) {
        for (const child of Object.values(session.childSessionIds)) {
          if (child?.transcriptPath) {
            add(child.transcriptPath, task.id, 'agy');
          }
        }
      }
    }
  }
  return registrations;
}
