import React, { useMemo, useState } from 'react';
import type { AgentState, ProjectSummary } from '../../shared/protocol.js';
import { isTerminalStatus } from '../../shared/contracts/task-status.js';

export interface FleetOverviewDrawerProps {
  projectSummaries: readonly ProjectSummary[];
  agents: readonly AgentState[];
  schedulesCount: number;
  enabledSchedulesCount: number;
  pausedSchedulesCount?: number;
  needsYouCount: number;
  findingsCount: number;
  maxActiveTasks?: number;
  onLaunchManual?: () => void;
  onRunPlaybook?: () => void;
  onOpenSchedules?: () => void;
  onOpenInbox?: () => void;
  onOpenSettings?: () => void;
  /**
   * Open a live recent agent in the main detail panel. Rows are only rendered
   * as buttons when `selectableTaskIds` contains their `taskId`.
   */
  onSelectTask?: (taskId: string) => void;
  selectableTaskIds?: ReadonlySet<string>;
  compact?: boolean;
}

const COLLAPSED_AGENT_COUNT = 3;

function StatRow({ label, value, hint }: { label: string; value: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="project-drawer-stat-row">
      <span className="project-drawer-stat-label">{label}</span>
      <span className="project-drawer-stat-value">
        {value}
        {hint}
      </span>
    </div>
  );
}

function getAgentSortTimestamp(agent: AgentState): number {
  const candidates = [agent.finishedAt, agent.terminalAt, agent.startedAt];
  for (const raw of candidates) {
    if (!raw) continue;
    const ms = new Date(raw).getTime();
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function FleetAgentRow({ agent, onSelect }: { agent: AgentState; onSelect?: () => void }) {
  const statusKey = agent.taskStatus ?? (agent.anomaly ? 'inProgress' : 'unknown');
  const status = statusKey === 'inProgress' ? 'running' : statusKey;
  const label = agent.taskName ?? (agent.taskId ? agent.taskId.slice(0, 8) : agent.agentId.slice(0, 8));
  const dot = <span className={`task-status-dot ${statusKey}`} aria-hidden="true" />;
  const name = <span className="task-name" title={agent.taskName ?? agent.taskId ?? agent.agentId}>{label}</span>;
  const statusText = <span className="task-status-text">{status}</span>;

  if (onSelect) {
    return (
      <button
        type="button"
        className="project-drawer-task project-drawer-task-selectable"
        onClick={onSelect}
        aria-label={`Open task ${label} (${status})`}
        data-testid="fleet-drawer-task-select"
      >
        {dot}
        {name}
        {statusText}
      </button>
    );
  }

  return (
    <div className="project-drawer-task">
      {dot}
      {name}
      {statusText}
    </div>
  );
}

/**
 * Fleet-wide inspector drawer rendered in the same 3-pane slot as
 * `ProjectDetailDrawer` when `All Projects` is active (`selectedProject === null`).
 *
 * Reuses `.project-drawer*` tokens and visual anatomy so switching between
 * `All Projects` and any scoped project keeps identical layout geometry.
 */
export function FleetOverviewDrawer({
  projectSummaries,
  agents,
  schedulesCount,
  enabledSchedulesCount,
  pausedSchedulesCount = 0,
  needsYouCount,
  findingsCount,
  maxActiveTasks = 0,
  onLaunchManual,
  onRunPlaybook,
  onOpenSchedules,
  onOpenInbox,
  onOpenSettings,
  onSelectTask,
  selectableTaskIds,
  compact = false,
}: FleetOverviewDrawerProps): React.ReactElement {
  const [tasksExpanded, setTasksExpanded] = useState(false);

  const stats = useMemo(() => {
    const trackedCount = projectSummaries.filter((project) => project.tracked).length;
    const activeAgents = agents.filter(
      (agent) => agent.taskStatus === 'inProgress' || agent.launchStartedAt !== undefined,
    ).length;
    const todayPrCount = projectSummaries.reduce((sum, project) => sum + project.todayPrCount, 0);
    let cappedTodayPrCount = 0;
    let totalDailyLimit = 0;
    let hasDailyLimit = false;
    let openIssues = 0;
    let hasRepoHealthIssues = false;
    let tiedIssues = 0;
    for (const project of projectSummaries) {
      if (project.dailyLimit !== undefined && Number.isFinite(project.dailyLimit) && project.dailyLimit > 0) {
        totalDailyLimit += project.dailyLimit;
        cappedTodayPrCount += project.todayPrCount;
        hasDailyLimit = true;
      }
      if (project.repoHealth && Number.isFinite(project.repoHealth.openIssues)) {
        openIssues += project.repoHealth.openIssues;
        hasRepoHealthIssues = true;
      }
      tiedIssues += project.openIssuesTiedToActiveTasks ?? 0;
    }
    return {
      trackedCount,
      repoCount: projectSummaries.length,
      activeAgents,
      todayPrCount,
      cappedTodayPrCount,
      dailyLimit: hasDailyLimit ? totalDailyLimit : undefined,
      openIssues,
      hasRepoHealthIssues,
      tiedIssues,
    };
  }, [agents, projectSummaries]);

  const recentAgents = useMemo(() => {
    const seen = new Set<string>();
    const deduped: AgentState[] = [];
    for (const agent of agents) {
      const key = agent.taskId ?? agent.agentId;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(agent);
    }
    return deduped.sort((a, b) => {
      const aActive = a.taskStatus !== undefined && !isTerminalStatus(a.taskStatus) ? 0 : 1;
      const bActive = b.taskStatus !== undefined && !isTerminalStatus(b.taskStatus) ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      const aFinding = a.anomaly ? 0 : 1;
      const bFinding = b.anomaly ? 0 : 1;
      if (aFinding !== bFinding) return aFinding - bFinding;
      return getAgentSortTimestamp(b) - getAgentSortTimestamp(a);
    });
  }, [agents]);

  const repoCountText = stats.trackedCount > 0
    ? `${stats.trackedCount} tracked repo${stats.trackedCount === 1 ? '' : 's'} · Fleet inspector`
    : `${stats.repoCount} repo${stats.repoCount === 1 ? '' : 's'} · Fleet inspector`;

  const atLimit = stats.dailyLimit !== undefined && stats.cappedTodayPrCount >= stats.dailyLimit;
  const limitPct = stats.dailyLimit
    ? Math.min(100, Math.round((stats.cappedTodayPrCount / stats.dailyLimit) * 100))
    : 0;

  const visibleAgents = tasksExpanded ? recentAgents : recentAgents.slice(0, COLLAPSED_AGENT_COUNT);
  const hiddenAgentCount = Math.max(0, recentAgents.length - COLLAPSED_AGENT_COUNT);

  return (
    <div
      className={`project-drawer fleet-overview-drawer${compact ? ' compact' : ''}`}
      data-testid="fleet-overview-drawer"
    >
      <div className="project-drawer-header">
        <div className="project-drawer-header-row">
          <h3>All Projects</h3>
        </div>
        <p className="project-drawer-subtitle" data-testid="fleet-repo-subtitle">
          {repoCountText}
        </p>
        {(onLaunchManual || onRunPlaybook) && (
          <div className="project-drawer-header-actions">
            {onLaunchManual && (
              <button
                type="button"
                className="project-drawer-action project-drawer-action-primary"
                onClick={onLaunchManual}
                data-testid="fleet-launch-manual-btn"
              >
                Manual task
              </button>
            )}
            {onRunPlaybook && (
              <button
                type="button"
                className="project-drawer-action"
                onClick={onRunPlaybook}
                data-testid="fleet-run-playbook-btn"
              >
                Playbook task
              </button>
            )}
          </div>
        )}
        {compact && (
          <div className="project-drawer-compact-stats" aria-label="Fleet summary">
            <span>{stats.activeAgents} agent{stats.activeAgents === 1 ? '' : 's'}</span>
            <span>{findingsCount} finding{findingsCount === 1 ? '' : 's'}</span>
            <span>{needsYouCount} need{needsYouCount === 1 ? 's' : ''} you</span>
          </div>
        )}
      </div>

      {!compact && (
        <section className="project-drawer-stats" aria-label="Fleet stats">
          <StatRow
            label="Active agents"
            value={stats.activeAgents}
            hint={maxActiveTasks > 0 ? <span className="project-drawer-stat-hint"> / {maxActiveTasks}</span> : undefined}
          />
          <div className={`project-drawer-stat-row${atLimit ? ' at-limit' : ''}`}>
            <span className="project-drawer-stat-label">Today PR cap</span>
            <span className="project-drawer-stat-value">
              {stats.dailyLimit !== undefined ? (
                <span
                  className="project-drawer-meter"
                  role="progressbar"
                  aria-valuenow={stats.cappedTodayPrCount}
                  aria-valuemin={0}
                  aria-valuemax={stats.dailyLimit}
                  aria-label={`${stats.cappedTodayPrCount} of ${stats.dailyLimit} daily PRs on capped repos${atLimit ? ' (limit reached)' : ''}`}
                >
                  <span className="project-drawer-meter-track">
                    <span className="project-drawer-meter-fill" style={{ width: `${limitPct}%` }} />
                  </span>
                  <span className="project-drawer-meter-text">{stats.cappedTodayPrCount}/{stats.dailyLimit}</span>
                </span>
              ) : (
                stats.todayPrCount
              )}
            </span>
          </div>
          {stats.hasRepoHealthIssues && (
            <StatRow
              label="Open issues"
              value={stats.tiedIssues > 0 ? (
                <span>
                  <span className="project-drawer-tied-count">{stats.tiedIssues}</span>
                  <span className="project-drawer-tied-sep">/</span>
                  {stats.openIssues}
                </span>
              ) : stats.openIssues}
            />
          )}
          <div className="project-drawer-stat-row">
            <span className="project-drawer-stat-label">Schedules</span>
            <span className="project-drawer-stat-value">
              {onOpenSchedules ? (
                <button
                  type="button"
                  className="project-drawer-link-chip"
                  data-testid="fleet-schedules-link"
                  onClick={onOpenSchedules}
                >
                  <span>{enabledSchedulesCount}/{schedulesCount}</span>
                  {pausedSchedulesCount > 0 && (
                    <span className="project-drawer-stat-hint"> · {pausedSchedulesCount} paused</span>
                  )}
                </button>
              ) : (
                <>
                  {enabledSchedulesCount}/{schedulesCount}
                  {pausedSchedulesCount > 0 && (
                    <span className="project-drawer-stat-hint"> · {pausedSchedulesCount} paused</span>
                  )}
                </>
              )}
            </span>
          </div>
          <StatRow label="Findings" value={findingsCount} />
          <div className="project-drawer-stat-row">
            <span className="project-drawer-stat-label">Needs you</span>
            <span className="project-drawer-stat-value">
              {onOpenInbox ? (
                <button
                  type="button"
                  className="project-drawer-link-chip"
                  data-testid="fleet-needs-you-link"
                  onClick={onOpenInbox}
                >
                  {needsYouCount}
                </button>
              ) : (
                needsYouCount
              )}
            </span>
          </div>
        </section>
      )}

      {!compact && needsYouCount > 0 && (
        <section className="project-drawer-section" data-testid="fleet-needs-you-section">
          <h4>Needs your attention</h4>
          {onOpenInbox ? (
            <button
              type="button"
              className="project-drawer-pending-pr fleet-attention-card"
              data-testid="fleet-needs-you-card"
              onClick={onOpenInbox}
            >
              <span className="pending-pr-number">{needsYouCount}</span>
              <span className="pending-pr-title">
                {needsYouCount === 1 ? '1 item waiting' : `${needsYouCount} items waiting`}
                {findingsCount > 0 ? ` · ${findingsCount} finding${findingsCount === 1 ? '' : 's'}` : ''}
              </span>
            </button>
          ) : (
            <div className="project-drawer-pending-pr fleet-attention-card" data-testid="fleet-needs-you-card">
              <span className="pending-pr-number">{needsYouCount}</span>
              <span className="pending-pr-title">
                {needsYouCount === 1 ? '1 item waiting' : `${needsYouCount} items waiting`}
              </span>
            </div>
          )}
        </section>
      )}

      {!compact && recentAgents.length > 0 && (
        <section className="project-drawer-section" aria-labelledby="fleet-recent-agents-heading">
          <h4 id="fleet-recent-agents-heading">Recent agents</h4>
          <div className="project-drawer-tasks">
            {visibleAgents.map((agent) => {
              const selectable = onSelectTask && agent.taskId && selectableTaskIds?.has(agent.taskId)
                ? () => onSelectTask(agent.taskId!)
                : undefined;
              return (
                <FleetAgentRow
                  key={agent.taskId ?? agent.agentId}
                  agent={agent}
                  onSelect={selectable}
                />
              );
            })}
          </div>
          {!tasksExpanded && hiddenAgentCount > 0 && (
            <button
              type="button"
              className="project-drawer-link"
              onClick={() => setTasksExpanded(true)}
            >
              Show {hiddenAgentCount} more
            </button>
          )}
        </section>
      )}

      {!compact && (
        <details className="project-drawer-settings-disclosure" data-testid="fleet-settings-disclosure">
          <summary className="project-drawer-section-summary">Fleet Settings</summary>
          <div className="project-drawer-stats">
            <StatRow label="Tracked repos" value={stats.trackedCount} />
            <StatRow label="Concurrency cap" value={maxActiveTasks > 0 ? maxActiveTasks : 'Unlimited'} />
            <StatRow label="Paused schedules" value={pausedSchedulesCount} />
          </div>
          {onOpenSettings && (
            <button
              type="button"
              className="project-drawer-action"
              data-testid="fleet-open-settings-btn"
              onClick={onOpenSettings}
            >
              Open Settings
            </button>
          )}
        </details>
      )}
    </div>
  );
}
