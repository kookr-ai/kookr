import React from 'react';
import type { GuardedEvent } from '../../../shared/contracts/guarded-event.js';
import { useGuardedEventsStore } from '../../store/guarded-events-store.js';
import { Badge, Button, Dialog, Icon } from '../ui/index.js';

export interface BlastRadiusCheckInput {
  taskCount: number;
  bypassEnabled: boolean;
  projectedCeilingUsd: number;
  p90Usd?: number | null;
}

export interface BlastRadiusCheckResult {
  triggered: boolean;
  reasons: string[];
}

/**
 * Pure blast-radius gate check shared by Quick-Launch batch dispatch and tests.
 * Triggers when dispatching 3+ tasks, running with permission bypass enabled,
 * or exceeding 2x the historical p90 run cost when a positive baseline exists.
 */
export function shouldTriggerBlastRadiusGate({
  taskCount,
  bypassEnabled,
  projectedCeilingUsd,
  p90Usd,
}: BlastRadiusCheckInput): BlastRadiusCheckResult {
  const reasons: string[] = [];
  if (taskCount >= 3) {
    reasons.push(`Dispatching ${taskCount} tasks in parallel (3+ task threshold).`);
  }
  if (bypassEnabled) {
    reasons.push('Permission bypass is ON for this dispatch.');
  }
  if (typeof p90Usd === 'number' && Number.isFinite(p90Usd) && p90Usd > 0 && projectedCeilingUsd > 2 * p90Usd) {
    reasons.push(
      `Projected ceiling $${projectedCeilingUsd.toFixed(2)} exceeds 2x p90 ($${(2 * p90Usd).toFixed(2)}).`,
    );
  }
  return { triggered: reasons.length > 0, reasons };
}

export interface BatchBlastRadiusDialogProps {
  open?: boolean;
  taskCount: number;
  bypassEnabled: boolean;
  projectedCeilingUsd: number;
  p90Usd?: number | null;
  worktreeCount?: number;
  idempotencyKey: string;
  actor?: string;
  onConfirm: (event: GuardedEvent) => void;
  onCancel: () => void;
}

function formatUsd(value: number): string {
  return `$${Math.max(0, value).toFixed(2)}`;
}

/**
 * Confirmation gate shown before high-blast-radius launches. Confirming writes
 * an idempotent policy GuardedEvent before delegating dispatch to `onConfirm`.
 */
export function BatchBlastRadiusDialog({
  open = true,
  taskCount,
  bypassEnabled,
  projectedCeilingUsd,
  p90Usd = null,
  worktreeCount,
  idempotencyKey,
  actor = 'operator',
  onConfirm,
  onCancel,
}: BatchBlastRadiusDialogProps): React.ReactElement | null {
  const { reasons } = shouldTriggerBlastRadiusGate({
    taskCount,
    bypassEnabled,
    projectedCeilingUsd,
    p90Usd,
  });
  const hasBaseline = typeof p90Usd === 'number' && Number.isFinite(p90Usd) && p90Usd > 0;
  const resolvedWorktrees = worktreeCount ?? taskCount;
  const taskLabel = taskCount === 1 ? 'task' : 'tasks';
  const worktreeLabel = resolvedWorktrees === 1 ? 'worktree' : 'worktrees';

  function handleConfirm() {
    const { event } = useGuardedEventsStore.getState().recordEvent({
      idempotencyKey,
      source: 'policy',
      actor,
      state: 'committed',
      summary: `Confirmed batch dispatch: ${taskCount} ${taskLabel}, ceiling ${formatUsd(projectedCeilingUsd)}, bypass ${bypassEnabled ? 'ON' : 'OFF'}`,
      details: {
        taskCount,
        bypassEnabled,
        projectedCeilingUsd,
        p90Usd: hasBaseline ? p90Usd : null,
      },
    });
    onConfirm(event);
  }

  return (
    <Dialog
      open={open}
      onClose={onCancel}
      className="blast-radius-dialog"
      data-testid="batch-blast-radius-dialog"
      closeLabel="Cancel batch confirmation"
      title={(
        <span className="blast-radius-dialog__title-row">
          <Icon name="warning" size={20} className="blast-radius-dialog__icon" />
          <span>
            Batch Blast-Radius Confirm
            {bypassEnabled ? ' (bypass ON)' : ''}
          </span>
        </span>
      )}
      description={
        resolvedWorktrees > 0
          ? `Dispatching ${taskCount} ${taskLabel} across ${resolvedWorktrees} isolated ${worktreeLabel}.`
          : `Dispatching ${taskCount} ${taskLabel} in the active workspace checkout.`
      }
      footer={(
        <div className="blast-radius-dialog__footer">
          <Badge status="required" icon={false}>GuardedEvent</Badge>
          <div className="blast-radius-dialog__actions">
            <Button variant="secondary" onClick={onCancel}>
              Edit caps
            </Button>
            <Button variant="destructive" onClick={handleConfirm}>
              {`Confirm & Dispatch ${taskCount}`}
            </Button>
          </div>
        </div>
      )}
    >
      <div className="blast-radius-dialog__body">
        <div className="blast-radius-dialog__metrics tnum">
          <div className="blast-radius-dialog__metric">
            <span className="blast-radius-dialog__metric-label">Task count</span>
            <strong className="blast-radius-dialog__metric-value">{taskCount}</strong>
          </div>
          <div className="blast-radius-dialog__metric">
            <span className="blast-radius-dialog__metric-label">Bypass</span>
            <Badge tone={bypassEnabled ? 'critical' : 'ok'} icon={false}>
              {bypassEnabled ? 'ON' : 'OFF'}
            </Badge>
          </div>
          <div className="blast-radius-dialog__metric">
            <span className="blast-radius-dialog__metric-label">Projected ceiling</span>
            <strong className="blast-radius-dialog__metric-value">
              {formatUsd(projectedCeilingUsd)}
            </strong>
          </div>
          <div className="blast-radius-dialog__metric">
            <span className="blast-radius-dialog__metric-label">2x p90 baseline</span>
            <strong className="blast-radius-dialog__metric-value">
              {hasBaseline ? formatUsd(2 * p90Usd) : 'Too few runs for a baseline yet'}
            </strong>
          </div>
        </div>

        {reasons.length > 0 && (
          <div className="blast-radius-dialog__reasons">
            <span className="blast-radius-dialog__reasons-title">Triggered gates</span>
            <ul className="blast-radius-dialog__reasons-list">
              {reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Dialog>
  );
}
