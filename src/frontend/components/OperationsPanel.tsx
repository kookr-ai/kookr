import React, { useRef, useState } from 'react';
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
import { CanonicalAuditLogView } from './system/CanonicalAuditLogView.js';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { useDialogFocus } from '../hooks/useDialogFocus.js';

export type OperationsTab = 'outcomes' | 'health' | 'audit' | 'maintenance';

const OPERATIONS_TABS: readonly { id: OperationsTab; label: string }[] = [
  { id: 'outcomes', label: 'Outcomes & Cost' },
  { id: 'health', label: 'Health & Detectors' },
  { id: 'audit', label: 'Audit Log' },
  { id: 'maintenance', label: 'Audio & Maintenance' },
];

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

/**
 * Tabbed Diagnostics dialog splitting the former vertical stack into four
 * focused views: Outcomes & Cost, Health & Detectors, Audit Log, and Audio &
 * Maintenance (Wave 3, I-06). Only the active tab panel mounts so keyboard
 * focus trapping (`useDialogFocus`) stays strictly aligned with visible controls.
 */
export function OperationsPanel({
  send,
  onClose,
  expandLiveFriction = false,
  outcomeProjects,
  outcomeLiveTaskIds,
  onOpenOutcomeTask,
}: Props) {
  const [activeTab, setActiveTab] = useState<OperationsTab>(
    expandLiveFriction ? 'health' : 'outcomes',
  );
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const liveFrictionHeaderRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<Record<OperationsTab, HTMLButtonElement | null>>({
    outcomes: null,
    health: null,
    audit: null,
    maintenance: null,
  });
  const titleId = 'operations-panel-title';

  useDialogFocus({
    dialogRef,
    initialFocusRef: expandLiveFriction ? liveFrictionHeaderRef : closeButtonRef,
  });
  useEscapeToClose(onClose);

  function handleTabKeyDown(current: OperationsTab, event: React.KeyboardEvent<HTMLButtonElement>): void {
    const idx = OPERATIONS_TABS.findIndex((tab) => tab.id === current);
    if (idx === -1) return;
    let nextIdx = -1;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % OPERATIONS_TABS.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + OPERATIONS_TABS.length) % OPERATIONS_TABS.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = OPERATIONS_TABS.length - 1;
    if (nextIdx === -1) return;
    event.preventDefault();
    const nextTab = OPERATIONS_TABS[nextIdx]!.id;
    setActiveTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  }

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

        <div
          className="operations-panel__tabs"
          role="tablist"
          aria-label="Diagnostics sections"
        >
          {OPERATIONS_TABS.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                ref={(node) => {
                  tabRefs.current[tab.id] = node;
                }}
                type="button"
                role="tab"
                id={`operations-tab-${tab.id}`}
                aria-selected={isActive}
                aria-controls={`operations-tabpanel-${tab.id}`}
                tabIndex={isActive ? 0 : -1}
                className={`operations-panel__tab${isActive ? ' operations-panel__tab--active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(tab.id, event)}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="operations-panel-body">
          {activeTab === 'outcomes' && (
            <div
              role="tabpanel"
              id="operations-tabpanel-outcomes"
              aria-labelledby="operations-tab-outcomes"
            >
              <OutcomeLedgerPanel
                projects={outcomeProjects}
                liveTaskIds={outcomeLiveTaskIds}
                onOpenTask={onOpenOutcomeTask}
              />
            </div>
          )}

          {activeTab === 'health' && (
            <div
              role="tabpanel"
              id="operations-tabpanel-health"
              aria-labelledby="operations-tab-health"
            >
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
          )}

          {activeTab === 'audit' && (
            <div
              role="tabpanel"
              id="operations-tabpanel-audit"
              aria-labelledby="operations-tab-audit"
            >
              <CanonicalAuditLogView syncUrl={false} />
            </div>
          )}

          {activeTab === 'maintenance' && (
            <div
              role="tabpanel"
              id="operations-tabpanel-maintenance"
              aria-labelledby="operations-tab-maintenance"
            >
              <p className="operations-panel__settings-note">
                Audio alert defaults and SQLite cleanup preferences also live in Settings.
              </p>
              <AudioAlertsPanel />
              <MaintenancePanel />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
