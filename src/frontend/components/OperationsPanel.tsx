import React, { useRef } from 'react';
import type { ClientMessage } from '../../shared/protocol.js';
import { DetectionStatsPanel } from './DetectionStatsPanel.js';
import { SessionHealthPanel } from './SessionHealthPanel.js';
import { CircuitBreakerPanel } from './CircuitBreakerPanel.js';
import { AudioAlertsPanel } from './AudioAlertsPanel.js';
import { MaintenancePanel } from './MaintenancePanel.js';
import { FindingEvidenceDiagnosticsPanel } from './FindingEvidenceDiagnosticsPanel.js';
import { LiveFrictionCalibrationPanel } from './LiveFrictionCalibrationPanel.js';
import { OutcomeLedgerPanel, type OutcomeLedgerProjectOption } from './OutcomeLedgerPanel.js';
import { PipelineStarvationPanel } from './PipelineStarvationPanel.js';
import { LessonYieldPanel } from './LessonYieldPanel.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';

interface Props {
  send: (msg: ClientMessage) => void;
  onClose: () => void;
  /** Expand the live-friction section (status-bar chip deep-link, issue #2596). */
  expandLiveFriction?: boolean;
  /** Tracked projects offered in the Outcome Scoreboard scope selector (issue #2850). */
  outcomeProjects?: OutcomeLedgerProjectOption[];
  /** Task IDs with a live dashboard agent, so Outcome Scoreboard findings can offer an "Open task" affordance (issue #2783). */
  outcomeLiveTaskIds?: ReadonlySet<string>;
  /** Select the live task behind an Outcome Scoreboard finding (issue #2783). */
  onOpenOutcomeTask?: (taskId: string) => void;
}

export function OperationsPanel({
  send,
  onClose,
  expandLiveFriction = false,
  outcomeProjects,
  outcomeLiveTaskIds,
  onOpenOutcomeTask,
}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const liveFrictionHeaderRef = useRef<HTMLButtonElement>(null);
  const titleId = 'operations-panel-title';

  useDialogFocus({
    dialogRef,
    initialFocusRef: expandLiveFriction ? liveFrictionHeaderRef : closeButtonRef,
  });
  useEscapeToClose(onClose);

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div
        ref={dialogRef}
        className="dialog operations-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="dialog-header operations-panel-header">
          <h3 id={titleId}>Diagnostics</h3>
          <button
            ref={closeButtonRef}
            type="button"
            className="dialog-close operations-panel-close"
            onClick={onClose}
            aria-label="Close diagnostics"
          >
            <span aria-hidden="true">&times;</span>
          </button>
        </div>
        <div className="operations-panel-body">
          <OutcomeLedgerPanel
            projects={outcomeProjects}
            liveTaskIds={outcomeLiveTaskIds}
            onOpenTask={onOpenOutcomeTask}
          />
          <AudioAlertsPanel />
          <MaintenancePanel />
          <DetectionStatsPanel defaultExpanded showEmpty />
          <SessionHealthPanel />
          <PipelineStarvationPanel />
          <LessonYieldPanel />
          <LiveFrictionCalibrationPanel
            defaultExpanded={expandLiveFriction}
            headerRef={liveFrictionHeaderRef}
          />
          <FindingEvidenceDiagnosticsPanel />
          <CircuitBreakerPanel send={send} defaultExpanded showEmpty />
        </div>
      </div>
    </div>
  );
}
