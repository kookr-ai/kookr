import type { ServerMessage, ClientMessage } from '../../shared/contracts/messages.js';
import type { AgentAdapter } from '../../adapters/agent-adapter.js';
import type { Monitor } from '../../core/monitor.js';
import type { Watchdog } from '../../core/watchdog.js';
import type { AttentionQueue } from '../../core/attention-queue.js';
import type { DeferredInteractionLogWriter } from '../../core/interaction-log.js';
import { SUPPRESSION_THRESHOLD, type SnoozeSuppressionTracker } from '../../core/snooze-suppression.js';
import type { Task, TaskStore } from '../../core/tasks.js';
import { nowISO } from '../../core/interaction-log.js';
import { recordFalseNegative, recordFalsePositive } from '../../core/anomaly-detector.js';
import { validatePermissionApprovalBinding } from '../permission-request-binding.js';
import { DASHBOARD_PERMISSION_APPROVAL_TTL_MS } from '../../shared/contracts/permission-request-binding.js';
import { sendDirectAgentInput } from '../use-cases/agent-input.js';
import type { SupervisorFeedbackCaseStore } from '../supervisor-feedback-case-store.js';
import { SUPERVISOR_FEEDBACK_CASE_SCHEMA_VERSION } from '../supervisor-feedback-case-store.js';
import type { UserInputDeliveryService } from '../user-input-delivery-service.js';
import { isCompletionPresentation } from '../../shared/contracts/completion-hold.js';
import { isSharedTaskId } from '../../shared/contracts/contact-share.js';

/**
 * Narrow dependency bag for anomaly-response messages.
 *
 * Groups agent-level triage operations: sending input/keystrokes, clearing
 * or snoozing findings, permission choices, and false-positive feedback.
 * These all mutate per-agent state — none of them touch task-level lifecycle
 * or workspace state.
 */
export interface AnomalyHandlerDeps {
  send: (msg: ServerMessage) => void;
  adapter: AgentAdapter;
  taskStore: TaskStore;
  monitor: Monitor;
  watchdog?: Pick<Watchdog, 'recordInputReceived'>;
  queue: AttentionQueue;
  interactionLog?: DeferredInteractionLogWriter;
  userInputDeliveries?: UserInputDeliveryService;
  suppressionTracker?: SnoozeSuppressionTracker;
  onRespond?: (agentId: string, outcome?: 'used' | 'cleared') => void;
  /** Persistent case log capturing user-reported FP/FN snapshots for offline analysis. */
  caseLogStore?: SupervisorFeedbackCaseStore;
  /** Max number of recent agent events to include in case snapshots (default 30). */
  caseSnapshotEventCap?: number;
  /** Single process-wide owner for operator "not complete yet" holds. */
  completionHoldService?: import('../completion-hold-service.js').CompletionHoldService;
}

type AnomalyMessage = Extract<ClientMessage, {
  type:
    | 'respond'
    | 'respondAll'
    | 'directReply'
    | 'skip'
    | 'skipAll'
    | 'snooze'
    | 'cancelSnooze'
    | 'findingFeedback'
    | 'missedFinding'
    | 'permissionChoice'
}>;

function latestLiveSession(task: Task): Task['sessions'][number] | undefined {
  return [...task.sessions].reverse().find(
    (session) => session.lastStatus !== 'completed'
      && session.lastStatus !== 'aborted'
      && !session.crashRecovered,
  );
}

/**
 * Handles anomaly/triage client messages.
 *
 * `respondAll` and `skipAll` fan out into individual `respond`/`skip`
 * messages; callers pass a dispatcher so the recursion stays on the main
 * router (which is also responsible for the `_lastLaunchDuplicate` reset
 * on every top-level message).
 */
export class AnomalyHandler {
  constructor(private readonly deps: AnomalyHandlerDeps) {}

  async handle(
    msg: AnomalyMessage,
    dispatch: (msg: ClientMessage) => Promise<void>,
  ): Promise<void> {
    switch (msg.type) {
      case 'respond': {
        // Capture anomaly from the queue (persisted detectedAt) before clearing
        const preAnomaly = this.deps.queue.getAnomaly(msg.agentId);
        if (this.deps.userInputDeliveries) {
          await this.deps.userInputDeliveries.submitMessage(msg.agentId, msg.input, 'respond', msg.clientMsgId);
        } else {
          await this.deps.adapter.sendInput(msg.agentId, msg.input);
        }
        if (this.deps.monitor.markInputReceived(msg.agentId)) {
          this.deps.watchdog?.recordInputReceived(msg.agentId);
        }
        this.deps.queue.respondAndAdvance(msg.agentId);
        // Cancel in-flight suggestion generation and clear any stale suggestions
        this.deps.onRespond?.(msg.agentId, 'used');
        this.deps.send({ type: 'suggestion', agentId: msg.agentId, suggestions: [], quickActions: [] });
        // Reset suppression — user actively responded, so re-enable monitoring
        if (this.deps.suppressionTracker?.isSuppressed(msg.agentId)) {
          this.deps.suppressionTracker.reset(msg.agentId);
          await this.deps.interactionLog?.append({
            type: 'monitoring_resumed',
            agentId: msg.agentId,
            reason: 'respond',
            timestamp: nowISO(),
          });
        }
        const ts = nowISO();
        if (!this.deps.userInputDeliveries) {
          await this.deps.interactionLog?.append({
            type: 'user_input',
            agentId: msg.agentId,
            content: msg.input,
            timestamp: ts,
          });
        }
        if (preAnomaly) {
          await this.deps.interactionLog?.append({
            type: 'finding_resolved',
            agentId: msg.agentId,
            anomalyType: preAnomaly.type,
            method: 'input',
            durationMs: Date.now() - preAnomaly.detectedAt.getTime(),
            timestamp: ts,
          });
        }
        return;
      }

      case 'respondAll': {
        // Batch-respond to multiple agents with the same input (grouped findings)
        const uniqueAgentIds = [...new Set(msg.agentIds)];
        const results = await Promise.allSettled(
          uniqueAgentIds.map((agentId) => dispatch({ type: 'respond', agentId, input: msg.input })),
        );
        const failures = results.filter((result) => result.status === 'rejected');
        if (failures.length > 0) {
          throw new Error(`Failed to respond to ${failures.length} of ${uniqueAgentIds.length} agents`);
        }
        return;
      }

      case 'directReply': {
        if (this.deps.userInputDeliveries) {
          await this.deps.userInputDeliveries.submitMessage(msg.agentId, msg.input, 'directReply', msg.clientMsgId);
        } else {
          await sendDirectAgentInput({
            adapter: this.deps.adapter,
            interactionLog: this.deps.interactionLog,
            isAwaitingChoice: (id) => this.deps.monitor.isAwaitingChoice(id),
          }, msg.agentId, msg.input);
        }
        return;
      }

      case 'skip': {
        const skipAnomaly = this.deps.queue.getAnomaly(msg.agentId);
        const skipType = skipAnomaly?.type ?? 'needs_input';
        this.deps.queue.skip(msg.agentId);
        const skipTs = nowISO();
        await this.deps.interactionLog?.append({
          type: 'finding_skipped',
          agentId: msg.agentId,
          anomalyType: skipType,
          timestamp: skipTs,
        });
        if (skipAnomaly) {
          await this.deps.interactionLog?.append({
            type: 'finding_resolved',
            agentId: msg.agentId,
            anomalyType: skipType,
            method: 'skip',
            durationMs: Date.now() - skipAnomaly.detectedAt.getTime(),
            timestamp: skipTs,
          });
        }
        return;
      }

      case 'skipAll': {
        for (const agentId of msg.agentIds) {
          await dispatch({ type: 'skip', agentId });
        }
        return;
      }

      case 'snooze': {
        const peekedAnomaly = this.deps.queue.peek(msg.agentId);
        const snoozeAnomaly = this.deps.queue.getAnomaly(msg.agentId);

        // If resumeMonitoring is set, reset suppression instead of snoozing
        if (msg.resumeMonitoring && this.deps.suppressionTracker) {
          this.deps.suppressionTracker.reset(msg.agentId);
          const resumeTs = nowISO();
          await this.deps.interactionLog?.append({
            type: 'monitoring_resumed',
            agentId: msg.agentId,
            reason: 'respond',
            timestamp: resumeTs,
          });
          return;
        }

        const resolvedTask = msg.taskId
          ? this.deps.taskStore.getTask(msg.taskId)
          : this.deps.taskStore.findTaskBySession(msg.agentId);

        if (!snoozeAnomaly) {
          const sessionTask = this.deps.taskStore.findTaskBySession(msg.agentId);
          const liveSession = resolvedTask ? latestLiveSession(resolvedTask) : undefined;
          const validTask = resolvedTask
            && resolvedTask.status === 'inProgress'
            && sessionTask?.id === resolvedTask.id
            && liveSession?.tmuxSession === msg.agentId
            && (msg.taskId === undefined || msg.taskId === resolvedTask.id);
          if (!validTask) {
            this.deps.send({
              type: 'alert',
              agentId: msg.agentId,
              summary: 'Cannot snooze this task',
              details: 'Only active running tasks and findings can be snoozed.',
              severity: 'warning',
            });
            return;
          }
        }

        const turnState = this.deps.monitor.getAgentState?.(msg.agentId)?.turnState;
        const looksComplete = isCompletionPresentation({
          pendingSignalKind: resolvedTask?.pendingSignal?.kind,
          anomalyType: peekedAnomaly?.type,
          anomalySubType: peekedAnomaly?.subType,
          turnState,
        });
        const shouldHold = Boolean(
          looksComplete
          && msg.markIncomplete !== false
          && resolvedTask
          && this.deps.completionHoldService,
        );

        // Validate and place the completion hold BEFORE queue.snooze so a
        // rejected hold (SharedTask or race to terminal) leaves no ghost snooze.
        let holdApplied = false;
        if (shouldHold && resolvedTask && this.deps.completionHoldService) {
          if (isSharedTaskId(resolvedTask.id)) {
            this.deps.send({
              type: 'alert',
              agentId: msg.agentId,
              summary: 'Cannot mark task not complete',
              details: 'SharedTask IDs are remote-owned',
              severity: 'warning',
            });
            return;
          }
          const holdResult = this.deps.completionHoldService.markTaskIncomplete(resolvedTask.id, {
            fromSnooze: true,
            skipQueueRemove: true,
            holdDurationMs: msg.durationMs,
            reason: msg.reason,
            actor: 'operator:snooze',
          });
          if (!holdResult.ok) {
            this.deps.send({
              type: 'alert',
              agentId: msg.agentId,
              summary: 'Cannot mark task not complete',
              details: holdResult.error,
              severity: 'warning',
            });
            return;
          }
          holdApplied = true;
        }

        const snooze = this.deps.queue.snooze(msg.agentId, msg.durationMs, msg.reason, snoozeAnomaly ?? undefined);
        if (!snooze) return;
        if (holdApplied) {
          this.deps.queue.downgradeSnoozeToTask(snooze.key);
        }
        const snoozeTs = nowISO();
        if (snoozeAnomaly) {
          await this.deps.interactionLog?.append({
            type: 'finding_snoozed',
            agentId: msg.agentId,
            durationMs: msg.durationMs,
            anomalyType: snoozeAnomaly.type,
            timestamp: snoozeTs,
          });
          await this.deps.interactionLog?.append({
            type: 'finding_resolved',
            agentId: msg.agentId,
            anomalyType: snoozeAnomaly.type,
            method: 'snooze',
            durationMs: Date.now() - snoozeAnomaly.detectedAt.getTime(),
            timestamp: snoozeTs,
          });

          // Record in suppression tracker; emit auto_suppressed if threshold crossed
          if (this.deps.suppressionTracker) {
            const newlySuppressed = this.deps.suppressionTracker.recordSnooze(msg.agentId, snoozeAnomaly.type);
            if (newlySuppressed) {
              await this.deps.interactionLog?.append({
                type: 'auto_suppressed',
                agentId: msg.agentId,
                anomalyType: snoozeAnomaly.type,
                suppressionCount: SUPPRESSION_THRESHOLD,
                timestamp: snoozeTs,
              });
            }
          }
        }
        return;
      }

      case 'cancelSnooze': {
        const snoozedEntries = this.deps.queue.getSnoozed();
        const sessionTask = this.deps.taskStore.findTaskBySession(msg.agentId);
        const agentSnooze = snoozedEntries.find(
          (entry) => entry.agentId === msg.agentId || (sessionTask && entry.key === sessionTask.id),
        );
        const isTaskKeyedSnooze = Boolean(agentSnooze && agentSnooze.key !== agentSnooze.agentId);
        if (isTaskKeyedSnooze && msg.taskId === undefined) {
          this.deps.send({
            type: 'alert',
            agentId: msg.agentId,
            summary: 'Cannot resume monitoring',
            details: 'Task snoozes require a matching task identity to resume.',
            severity: 'warning',
          });
          return;
        }

        let cancelAgentId = msg.agentId;
        let restoreAgentId = msg.agentId;
        if (msg.taskId !== undefined) {
          const task = this.deps.taskStore.getTask(msg.taskId);
          const snoozedTask = snoozedEntries.find((entry) => entry.key === msg.taskId);
          if (!task || !snoozedTask || sessionTask?.id !== task.id) {
            this.deps.send({
              type: 'alert',
              agentId: msg.agentId,
              summary: 'Cannot resume monitoring',
              details: 'The selected task session no longer matches the requested task.',
              severity: 'warning',
            });
            return;
          }
          const liveSession = latestLiveSession(task);
          if (!liveSession && snoozedTask.anomaly) {
            return;
          }
          cancelAgentId = liveSession?.tmuxSession ?? msg.agentId;
          restoreAgentId = liveSession?.tmuxSession ?? msg.agentId;
        }
        const preAnomaly = this.deps.queue.getAnomaly(cancelAgentId);
        const wasSnoozing = this.deps.queue.cancelSnooze(cancelAgentId, restoreAgentId);
        if (wasSnoozing && preAnomaly) {
          await this.deps.interactionLog?.append({
            type: 'finding_resolved',
            agentId: cancelAgentId,
            anomalyType: preAnomaly.type,
            method: 'input',
            durationMs: 0,
            timestamp: nowISO(),
          });
        }
        return;
      }

      case 'findingFeedback': {
        const fpTs = nowISO();
        await this.deps.interactionLog?.append({
          type: 'finding_feedback',
          agentId: msg.agentId,
          anomalyType: msg.anomalyType,
          verdict: msg.verdict,
          explanation: msg.explanation,
          ...(msg.userReason ? { userReason: msg.userReason } : {}),
          timestamp: fpTs,
        });
        await this.deps.interactionLog?.append({
          type: 'finding_resolved',
          agentId: msg.agentId,
          anomalyType: msg.anomalyType,
          method: 'false_positive',
          durationMs: 0,
          timestamp: fpTs,
        });
        recordFalsePositive(msg.anomalyType);
        if (msg.anomalyType === 'stale_agent') {
          this.deps.monitor.recordStaleFalsePositive?.(msg.agentId);
        }
        await this.deps.caseLogStore?.append({
          schemaVersion: SUPERVISOR_FEEDBACK_CASE_SCHEMA_VERSION,
          kind: 'false_positive',
          agentId: msg.agentId,
          timestamp: fpTs,
          anomalyType: msg.anomalyType,
          supervisorExplanation: msg.explanation,
          ...(msg.userReason ? { userReason: msg.userReason } : {}),
          snapshot: this.captureSnapshot(msg.agentId, msg.explanation),
        });
        this.deps.queue.remove(msg.agentId);
        // An explicit FP flag is a decisive "wrong for this agent" signal —
        // suppress the liveness type immediately so the same finding does not
        // re-fire on the next watchdog tick and force the user to flag it
        // again (the long-running-background-tool re-flag storm). Non-liveness
        // types are ignored by the tracker. Cleared on respond/resume.
        if (this.deps.suppressionTracker) {
          const newlySuppressed = this.deps.suppressionTracker.recordFalsePositive(
            msg.agentId,
            msg.anomalyType,
          );
          if (newlySuppressed) {
            await this.deps.interactionLog?.append({
              type: 'auto_suppressed',
              agentId: msg.agentId,
              anomalyType: msg.anomalyType,
              suppressionCount: SUPPRESSION_THRESHOLD,
              timestamp: fpTs,
            });
          }
        }
        return;
      }

      case 'missedFinding': {
        const fnTs = nowISO();
        await this.deps.interactionLog?.append({
          type: 'missed_finding',
          agentId: msg.agentId,
          userReason: msg.userReason,
          ...(msg.suspectedType ? { suspectedType: msg.suspectedType } : {}),
          timestamp: fnTs,
        });
        if (msg.suspectedType) recordFalseNegative(msg.suspectedType);
        await this.deps.caseLogStore?.append({
          schemaVersion: SUPERVISOR_FEEDBACK_CASE_SCHEMA_VERSION,
          kind: 'false_negative',
          agentId: msg.agentId,
          timestamp: fnTs,
          userReason: msg.userReason,
          ...(msg.suspectedType ? { suspectedType: msg.suspectedType } : {}),
          snapshot: this.captureSnapshot(msg.agentId),
        });
        return;
      }

      case 'permissionChoice': {
        // Validate keystroke: single char from whitelist only
        if (!/^[1-9yna]$/.test(msg.keystroke)) {
          return;
        }
        // Stale guard: agent must still be permission_blocked
        const permState = this.deps.monitor.getSnapshot().find(s => s.agentId === msg.agentId);
        if (permState?.anomaly?.type !== 'permission_blocked') {
          return;
        }
        const prePermAnomaly = this.deps.queue.getAnomaly(msg.agentId);
        const binding = validatePermissionApprovalBinding({
          sessionId: msg.agentId,
          events: this.deps.monitor.getAgentEvents(msg.agentId),
          anomaly: prePermAnomaly,
          payload: { permissionRequest: msg.permissionRequest },
          // Lucy's card keeps its buttons for as long as the prompt is open (R7-F5).
          maxTtlMs: DASHBOARD_PERMISSION_APPROVAL_TTL_MS,
        });
        // The UI may hold a stale quick action after the terminal prompt has
        // advanced. Drop it instead of sending a keystroke to a new prompt.
        if (!binding.ok) return;
        await this.deps.adapter.sendKeystroke(msg.agentId, msg.keystroke);
        if (this.deps.monitor.markInputReceived(msg.agentId)) {
          this.deps.watchdog?.recordInputReceived(msg.agentId);
        }
        this.deps.queue.respondAndAdvance(msg.agentId);
        this.deps.onRespond?.(msg.agentId, 'used');
        this.deps.send({ type: 'suggestion', agentId: msg.agentId, suggestions: [], quickActions: [] });
        const permTs = nowISO();
        await this.deps.interactionLog?.append({
          type: 'user_input',
          agentId: msg.agentId,
          content: `[permission button: ${msg.keystroke}]`,
          timestamp: permTs,
        });
        if (prePermAnomaly) {
          await this.deps.interactionLog?.append({
            type: 'finding_resolved',
            agentId: msg.agentId,
            anomalyType: prePermAnomaly.type,
            method: 'input',
            durationMs: Date.now() - prePermAnomaly.detectedAt.getTime(),
            timestamp: permTs,
          });
        }
        return;
      }
    }
  }

  /**
   * Lean snapshot capturing the agent's recent event tail at flag-time.
   * Pane text and audit-record context are intentionally out of scope for
   * this layer — they'd require wiring providers and add coupling for
   * marginal additional signal beyond the user's free-text reason.
   */
  private captureSnapshot(agentId: string, anomalyExplanation?: string) {
    const cap = this.deps.caseSnapshotEventCap ?? 30;
    const events = this.deps.monitor.getAgentEvents(agentId);
    return {
      recentEvents: events.slice(-cap),
      ...(anomalyExplanation ? { anomalyExplanation } : {}),
    };
  }
}
