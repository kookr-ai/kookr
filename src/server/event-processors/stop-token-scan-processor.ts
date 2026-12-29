import type { SessionInfo, Task } from '../../core/tasks.js';
import type { TokenUsage } from '../../core/types.js';
import type { TranscriptDelta } from '../../core/token-tracker.js';

type TokenScanTask = Pick<Task, 'id'> & { sessions: Pick<SessionInfo, 'tmuxSession' | 'lastStatus'>[] };

interface TaskTokenUsageWriter {
  updateTokenUsage(taskId: string, usage: TokenUsage): void;
}

interface TaskTokenScanner {
  scanTask(taskId: string): Promise<boolean>;
  scanTaskWithDeltas?(taskId: string): Promise<{ changed: boolean; deltas: TranscriptDelta[] }>;
  getUsage(taskId: string): TokenUsage | undefined;
}

interface TokenActivityRecorder {
  recordTokenActivity(tmuxName: string): void;
}

interface SubagentActivityRecorder {
  recordSubagentActivity(tmuxName: string, canonicalChildKey?: string): void;
}

export interface StopTokenScanProcessorDeps {
  tokenUsageWriter: TaskTokenUsageWriter;
  tokenScanner: TaskTokenScanner;
  tokenActivityRecorder: TokenActivityRecorder;
  subagentActivityRecorder?: SubagentActivityRecorder;
  broadcastSnapshot: () => void;
  publishTaskProjection?: (taskId: string) => void;
}

export interface StopTokenScanProcessor {
  process(stopTask: TokenScanTask | undefined): void;
}

export function createStopTokenScanProcessor({
  tokenUsageWriter,
  tokenScanner,
  tokenActivityRecorder,
  subagentActivityRecorder,
  broadcastSnapshot,
  publishTaskProjection,
}: StopTokenScanProcessorDeps): StopTokenScanProcessor {
  return {
    process(stopTask) {
      if (!stopTask) return;

      const scanPromise = tokenScanner.scanTaskWithDeltas
        ? tokenScanner.scanTaskWithDeltas(stopTask.id)
        : tokenScanner.scanTask(stopTask.id).then((changed) => ({ changed, deltas: [] as TranscriptDelta[] }));

      // On stop/stop_failure events, immediately scan transcript for updated spending.
      scanPromise.then(({ changed, deltas }) => {
        if (deltas.length > 0) {
          for (const delta of deltas) {
            if (!delta.tmuxSession) continue;
            if (delta.role === 'child') {
              if (delta.canonicalChildKey) {
                subagentActivityRecorder?.recordSubagentActivity(delta.tmuxSession, delta.canonicalChildKey);
              }
            } else {
              tokenActivityRecorder.recordTokenActivity(delta.tmuxSession);
            }
          }
        }
        if (!changed) return;
        const usage = tokenScanner.getUsage(stopTask.id);
        if (usage) {
          tokenUsageWriter.updateTokenUsage(stopTask.id, usage);
        }
        // Fallback only for narrow test doubles without scanTaskWithDeltas.
        if (!tokenScanner.scanTaskWithDeltas) {
          for (const session of stopTask.sessions) {
            if (session.lastStatus !== 'completed' && session.lastStatus !== 'aborted') {
              tokenActivityRecorder.recordTokenActivity(session.tmuxSession);
            }
          }
        }
        broadcastSnapshot();
        publishTaskProjection?.(stopTask.id);
      }).catch(() => { /* scan failure is non-critical — fallback poll will catch it */ });
    },
  };
}
