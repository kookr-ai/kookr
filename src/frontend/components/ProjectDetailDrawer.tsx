import React, { useEffect, useState } from 'react';
import type { ProjectSummary, ClientMessage, TaskSummary } from '../../shared/protocol.js';
import { formatCost } from '../presentation.js';

interface Props {
  project: ProjectSummary;
  onClose: () => void;
  send: (msg: ClientMessage) => boolean;
  onOpenWorkspace?: () => void;
  onLaunchManual?: () => void;
  onRunPlaybook?: () => void;
  /**
   * Open a recent task in the main detail panel. The app wires this to the
   * store's existing agent selection. Rows are only made selectable when their
   * task is still present in the live agent projection (`selectableTaskIds`);
   * historical-only rows stay display-only so a stale id never opens an
   * unrelated task.
   */
  onSelectTask?: (taskId: string) => void;
  /** Task ids currently backed by a live agent — the selectable set. */
  selectableTaskIds?: ReadonlySet<string>;
  compact?: boolean;
}

const COLLAPSED_TASK_COUNT = 3;
type EditableProjectConfigField = 'dailyPrLimit' | 'budgetWarnUsd' | 'zeroDrainIssueLimit' | 'notes';

function relativeAgo(iso: string): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

function formatPausedSince(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return `since ${iso}`;
  const ago = relativeAgo(iso);
  const formatted = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date).replace(/\bSept\b/, 'Sep');
  return ago ? `${ago} · ${formatted}` : formatted;
}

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

function TaskRow({ task, onSelect }: { task: TaskSummary; onSelect?: () => void }) {
  const status = task.status === 'inProgress' ? 'running' : task.status;
  const label = task.name ?? task.taskId.slice(0, 8);
  const dot = <span className={`task-status-dot ${task.status}`} aria-hidden />;
  const name = <span className="task-name" title={task.name ?? task.taskId}>{label}</span>;
  const statusText = <span className="task-status-text">{status}</span>;

  // Selectable only when the task is still in the live projection (the app
  // passes onSelect just for those rows). Historical-only rows render as a
  // plain, non-interactive div exactly as before.
  if (onSelect) {
    return (
      <button
        type="button"
        className="project-drawer-task project-drawer-task-selectable"
        onClick={onSelect}
        aria-label={`Open task ${label} (${status})`}
        data-testid="project-drawer-task-select"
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

export function ProjectDetailDrawer({ project, onClose, send, onOpenWorkspace, onLaunchManual, onRunPlaybook, onSelectTask, selectableTaskIds, compact = false }: Props) {
  const zeroDrainHintId = `zero-drain-issue-limit-hint-${project.project}`;
  const inheritedZeroDrainIssueLimit = project.zeroDrainIssueLimit === undefined
    ? (project.effectiveZeroDrainIssueLimit ?? project.zeroDrainIssueLimitMax ?? -1)
    : (project.zeroDrainIssueLimitMax ?? -1);
  const [dailyLimit, setDailyLimit] = useState<string>(project.dailyLimit?.toString() ?? '');
  const [dailyLimitError, setDailyLimitError] = useState<string | null>(null);
  const [budgetWarnUsd, setBudgetWarnUsd] = useState<string>(project.budgetWarnUsd?.toString() ?? '');
  const [zeroDrainIssueLimit, setZeroDrainIssueLimit] = useState<string>(project.zeroDrainIssueLimit?.toString() ?? '');
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSendError, setSaveSendError] = useState<string | null>(null);
  const [notes, setNotes] = useState(project.notes ?? '');
  const [dirtyFields, setDirtyFields] = useState<Partial<Record<EditableProjectConfigField, true>>>({});
  const [tasksExpanded, setTasksExpanded] = useState(false);
  const dirty = Object.keys(dirtyFields).length > 0;

  // Server broadcasts may refresh this project while the drawer stays mounted.
  // Sync only untouched inputs; edited fields remain the user's pending patch.
  useEffect(() => {
    if (!dirtyFields.dailyPrLimit) setDailyLimit(project.dailyLimit?.toString() ?? '');
    if (!dirtyFields.budgetWarnUsd) setBudgetWarnUsd(project.budgetWarnUsd?.toString() ?? '');
    if (!dirtyFields.zeroDrainIssueLimit) {
      setZeroDrainIssueLimit(project.zeroDrainIssueLimit?.toString() ?? '');
    }
    if (!dirtyFields.notes) setNotes(project.notes ?? '');
  }, [project.dailyLimit, project.budgetWarnUsd, project.zeroDrainIssueLimit, project.notes]);

  const atLimit = project.dailyLimit !== undefined && project.todayPrCount >= project.dailyLimit;
  const limitPct = project.dailyLimit ? Math.min(100, Math.round((project.todayPrCount / project.dailyLimit) * 100)) : 0;

  const budgetThreshold = project.budgetWarnUsd !== undefined && project.budgetWarnUsd > 0 ? project.budgetWarnUsd : undefined;
  const spendUsd = project.costUsd;
  const showSpend = spendUsd !== undefined || budgetThreshold !== undefined;
  const overBudget = budgetThreshold !== undefined && (spendUsd ?? 0) > budgetThreshold;

  function markDirty(field: EditableProjectConfigField): void {
    setDirtyFields((fields) => ({ ...fields, [field]: true }));
  }

  function handleSave() {
    setSaveSendError(null);
    const limit = Number(dailyLimit);
    const budget = Number(budgetWarnUsd);
    const zeroDrainLimit = Number(zeroDrainIssueLimit);
    if (
      dirtyFields.dailyPrLimit
      && dailyLimit.trim() !== ''
      && (!Number.isSafeInteger(limit) || limit < 0)
    ) {
      setDailyLimitError('Daily PR cap must be a non-negative whole number.');
      return;
    }
    if (dirtyFields.zeroDrainIssueLimit && zeroDrainIssueLimit.trim() !== '') {
      if (!Number.isSafeInteger(zeroDrainLimit) || zeroDrainLimit < -1) {
        setSaveError('Zero-drain issue limit must be -1 or a non-negative whole number.');
        return;
      }
      if (
        project.zeroDrainIssueLimitMax !== undefined
        && (zeroDrainLimit === -1 || zeroDrainLimit > project.zeroDrainIssueLimitMax)
      ) {
        setSaveError(`This Kookr installation allows at most ${project.zeroDrainIssueLimitMax}.`);
        return;
      }
    }
    const config: Extract<ClientMessage, { type: 'setProjectConfig' }>['config'] = {
      project: project.project,
    };
    if (dirtyFields.dailyPrLimit) {
      config.dailyPrLimit = dailyLimit.trim() === '' ? null : limit;
    }
    if (dirtyFields.budgetWarnUsd) {
      config.budgetWarnUsd = budgetWarnUsd.trim() === '' || !Number.isFinite(budget) ? null : budget;
    }
    if (dirtyFields.zeroDrainIssueLimit) {
      config.zeroDrainIssueLimit = zeroDrainIssueLimit.trim() === '' || !Number.isFinite(zeroDrainLimit)
        ? null
        : zeroDrainLimit;
    }
    if (dirtyFields.notes) {
      config.notes = notes.trim() === '' ? null : notes;
    }
    const sent = send({
      type: 'setProjectConfig',
      project: project.project,
      config,
    });
    if (!sent) {
      setSaveSendError('Project settings were not saved. Kookr may be disconnected, or this view may be read-only.');
      return;
    }
    setDailyLimitError(null);
    setSaveError(null);
    setDirtyFields({});
  }

  const repoHealth = project.repoHealth;
  const repoHealthFetchedAt = repoHealth?.lastFetchedAt;
  const repoHealthTooltip = repoHealthFetchedAt
    ? `Updated ${new Date(repoHealthFetchedAt).toLocaleString()}`
    : undefined;
  const repoHealthAgo = repoHealthFetchedAt ? relativeAgo(repoHealthFetchedAt) : undefined;
  const updatedHint = repoHealthAgo ? <span className="project-drawer-stat-hint"> · {repoHealthAgo}</span> : null;

  const lastShippedAgo = project.lastContribution ? relativeAgo(project.lastContribution) : undefined;
  const lastShippedTooltip = project.lastContribution
    ? new Date(project.lastContribution).toLocaleString()
    : undefined;

  const tiedIssues = project.openIssuesTiedToActiveTasks ?? 0;
  const tiedPrs = project.openPrsTiedToActiveTasks ?? 0;
  const links = project.activeTaskGithubLinks ?? [];
  const issueLinks = links.filter((l) => l.kind === 'issue');
  const prLinks = links.filter((l) => l.kind === 'pr');
  const linksTooltip = (kindLinks: typeof links): string | undefined => {
    if (kindLinks.length === 0) return undefined;
    const lines = kindLinks.map((l) => `#${l.number} ← ${l.taskName ?? l.taskId.slice(0, 8)}`);
    return repoHealthTooltip ? [...lines, '', repoHealthTooltip].join('\n') : lines.join('\n');
  };

  const visibleTasks = tasksExpanded ? project.recentTasks : project.recentTasks.slice(0, COLLAPSED_TASK_COUNT);
  const hiddenTaskCount = Math.max(0, project.recentTasks.length - COLLAPSED_TASK_COUNT);
  const automationEnabled = project.automationEnabled !== false;

  function handleAutomationToggle(): void {
    setSaveSendError(null);
    const nextEnabled = !automationEnabled;
    const sent = send({
      type: 'setProjectConfig',
      project: project.project,
      config: { project: project.project, automationEnabled: nextEnabled },
    });
    if (!sent) {
      setSaveSendError('Project settings were not saved. Kookr may be disconnected, or this view may be read-only.');
    }
  }

  return (
    <div className={`project-drawer${compact ? ' compact' : ''}`} data-testid="project-detail-drawer">
      <div className="project-drawer-header">
        <div className="project-drawer-header-row">
          <h3>{project.displayName}</h3>
          {repoHealth?.repoUrl && (
            <a
              className="project-drawer-repo-link"
              href={repoHealth.repoUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={`Open ${repoHealth.repoUrl}`}
              aria-label="Open repository on GitHub"
              data-testid="open-on-github"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                <polyline points="15 3 21 3 21 9" />
                <line x1="10" y1="14" x2="21" y2="3" />
              </svg>
            </a>
          )}
          <button className="project-drawer-close" onClick={onClose} title="Close" aria-label="Close">
            {'×'}
          </button>
        </div>
        {(onLaunchManual || onRunPlaybook || onOpenWorkspace) && (
          <div className="project-drawer-header-actions">
            {onLaunchManual && (
              <button
                className="project-drawer-action project-drawer-action-primary"
                onClick={onLaunchManual}
                data-testid="launch-manual-task-btn"
              >
                Manual task
              </button>
            )}
            {onRunPlaybook && (
              <button className="project-drawer-action" onClick={onRunPlaybook} data-testid="run-playbook-btn">Playbook task</button>
            )}
            {onOpenWorkspace && (
              <button
                className="project-drawer-action project-drawer-action-workspace"
                onClick={onOpenWorkspace}
                data-testid="project-workspace-btn"
              >
                Workspace
              </button>
            )}
          </div>
        )}
        {compact && (
          <div className="project-drawer-compact-stats" aria-label="Project summary">
            <span>{project.activeAgents} agent{project.activeAgents === 1 ? '' : 's'}</span>
            <span>{project.findingCount} finding{project.findingCount === 1 ? '' : 's'}</span>
            <span>{project.openContributionAttempts} contribution attempt{project.openContributionAttempts === 1 ? '' : 's'}</span>
            {tiedIssues > 0 && repoHealth && Number.isFinite(repoHealth.openIssues) && (
              <span data-testid="compact-tied-issues" title={linksTooltip(issueLinks)}>
                {tiedIssues}/{repoHealth.openIssues} issue{tiedIssues === 1 ? '' : 's'}
              </span>
            )}
            {tiedPrs > 0 && repoHealth && Number.isFinite(repoHealth.openPullRequests) && (
              <span data-testid="compact-tied-prs" title={linksTooltip(prLinks)}>
                {tiedPrs}/{repoHealth.openPullRequests} PR{tiedPrs === 1 ? '' : 's'}
              </span>
            )}
          </div>
        )}
      </div>

      {!compact && (
        <section className="project-drawer-stats" aria-label="Project stats">
          <div className={`project-drawer-stat-row${atLimit ? ' at-limit' : ''}`}>
            <span className="project-drawer-stat-label">Today</span>
            <span className="project-drawer-stat-value">
              {project.dailyLimit !== undefined ? (
                <span
                  className="project-drawer-meter"
                  role="progressbar"
                  aria-valuenow={project.todayPrCount}
                  aria-valuemin={0}
                  aria-valuemax={project.dailyLimit}
                  aria-label={`${project.todayPrCount} of ${project.dailyLimit} daily PRs${atLimit ? ' (limit reached)' : ''}`}
                >
                  <span className="project-drawer-meter-track">
                    <span className="project-drawer-meter-fill" style={{ width: `${limitPct}%` }} />
                  </span>
                  <span className="project-drawer-meter-text">{project.todayPrCount}/{project.dailyLimit}</span>
                </span>
              ) : (
                project.todayPrCount
              )}
            </span>
          </div>
          <StatRow label="This week" value={project.weekPrCount} />
          <StatRow label="Open contribution attempts" value={project.openContributionAttempts} />
          <StatRow label="Active agents" value={project.activeAgents} />
          {/*
            Show the stalled count only when there is one, so healthy projects
            stay noise-free. Unlike the sidebar (which falls back to findingCount
            when stalledAgents is absent), the drawer hides the row entirely for
            an undefined value — the live producer always sets stalledAgents, so
            undefined means an older/partial payload we'd rather omit than guess.
          */}
          {(project.stalledAgents ?? 0) > 0 && (
            <StatRow
              label="Stalled agents"
              value={
                <span data-testid="stalled-agents-value">{project.stalledAgents}</span>
              }
            />
          )}
          {lastShippedAgo && (
            <StatRow
              label="Last shipped"
              value={
                <span data-testid="last-shipped-value" title={lastShippedTooltip}>
                  {lastShippedAgo}
                </span>
              }
            />
          )}
          {showSpend && (
            <div
              className={`project-drawer-stat-row${overBudget ? ' at-limit' : ''}`}
              data-testid="project-spend-row"
              aria-label={`Spend ${formatCost(spendUsd ?? 0)}${budgetThreshold !== undefined ? ` of ${formatCost(budgetThreshold)}` : ''}${overBudget ? ' (over threshold)' : ''}`}
            >
              <span className="project-drawer-stat-label">Spend</span>
              <span className="project-drawer-stat-value" data-testid="project-spend-value">
                {formatCost(spendUsd ?? 0)}
                {budgetThreshold !== undefined && (
                  <span className="project-drawer-stat-hint"> / {formatCost(budgetThreshold)}</span>
                )}
              </span>
            </div>
          )}
          {repoHealth && Number.isFinite(repoHealth.openIssues) && (
            <a
              className="project-drawer-stat-row project-drawer-stat-row-link"
              href={`${repoHealth.repoUrl}/issues`}
              target="_blank"
              rel="noopener noreferrer"
              title={linksTooltip(issueLinks) ?? repoHealthTooltip}
              data-testid="repo-open-issues"
            >
              <span className="project-drawer-stat-label">Open issues</span>
              <span className="project-drawer-stat-value">
                {tiedIssues > 0 ? (
                  <span data-testid="open-issues-tied">
                    <span className="project-drawer-tied-count">{tiedIssues}</span>
                    <span className="project-drawer-tied-sep">/</span>
                    {repoHealth.openIssues}
                  </span>
                ) : (
                  repoHealth.openIssues
                )}
                {updatedHint}
              </span>
            </a>
          )}
          {repoHealth && Number.isFinite(repoHealth.openPullRequests) && (
            <a
              className="project-drawer-stat-row project-drawer-stat-row-link"
              href={`${repoHealth.repoUrl}/pulls`}
              target="_blank"
              rel="noopener noreferrer"
              title={linksTooltip(prLinks) ?? repoHealthTooltip}
              data-testid="repo-open-prs"
            >
              <span className="project-drawer-stat-label">Open PRs</span>
              <span className="project-drawer-stat-value">
                {tiedPrs > 0 ? (
                  <span data-testid="open-prs-tied">
                    <span className="project-drawer-tied-count">{tiedPrs}</span>
                    <span className="project-drawer-tied-sep">/</span>
                    {repoHealth.openPullRequests}
                  </span>
                ) : (
                  repoHealth.openPullRequests
                )}
                {updatedHint}
              </span>
            </a>
          )}
          {project.prLessonsProcessed !== undefined && (
            <StatRow
              label="PR lessons"
              value={`${project.prLessonsProcessed} PRs`}
              hint={project.prLessonsDistillations !== undefined && (
                <span className="project-drawer-stat-hint"> · {project.prLessonsDistillations} distill</span>
              )}
            />
          )}
        </section>
      )}

      {!compact && repoHealth && repoHealth.pendingReviewPrs.length > 0 && (
        <div className="project-drawer-section" data-testid="pending-review-section">
          <h4>Needs your attention</h4>
          <div className="project-drawer-pending-prs">
            {repoHealth.pendingReviewPrs.map((pr) => (
              <a
                key={pr.number}
                className="project-drawer-pending-pr"
                href={pr.url}
                target="_blank"
                rel="noopener noreferrer"
                title={pr.title}
              >
                <span className="pending-pr-number">#{pr.number}</span>
                <span className="pending-pr-title">{pr.title}</span>
              </a>
            ))}
          </div>
        </div>
      )}

      {!compact && project.recentTasks.length > 0 && (
        <section className="project-drawer-section" aria-labelledby={`recent-agents-${project.project}`}>
          <h4 id={`recent-agents-${project.project}`}>Recent agents</h4>
          <div className="project-drawer-tasks">
            {visibleTasks.map((task) => {
              const selectable = onSelectTask && selectableTaskIds?.has(task.taskId)
                ? () => onSelectTask(task.taskId)
                : undefined;
              return <TaskRow key={task.taskId} task={task} onSelect={selectable} />;
            })}
          </div>
          {!tasksExpanded && hiddenTaskCount > 0 && (
            <button className="project-drawer-link" onClick={() => setTasksExpanded(true)}>
              Show {hiddenTaskCount} more
            </button>
          )}
        </section>
      )}

      {!compact && (
        <section className="project-drawer-section" aria-labelledby={`settings-${project.project}`}>
          <details className="project-drawer-settings-disclosure" open data-testid="project-settings-disclosure">
            <summary className="project-drawer-section-summary">
              <h4 id={`settings-${project.project}`}>Settings</h4>
            </summary>
            <div className="project-drawer-settings-body">
              <div className="project-drawer-setting project-drawer-automation">
                <div className="project-drawer-automation-copy">
                  <label htmlFor={`automation-enabled-${project.project}`}>Project automation</label>
                  <span
                    className="project-drawer-setting-hint"
                    title={project.automationPausedSince ? `Paused since ${project.automationPausedSince}` : undefined}
                  >
                    {automationEnabled
                      ? 'Autonomous launches for this project are allowed (still subject to SAFE MODE).'
                      : `Paused${project.automationPausedSince ? ` ${formatPausedSince(project.automationPausedSince)}` : ''}. Schedules stay enabled; the next fire skips.`}
                  </span>
                </div>
                <button
                  type="button"
                  id={`automation-enabled-${project.project}`}
                  className={`settings-toggle ${automationEnabled ? 'active' : ''}`}
                  onClick={handleAutomationToggle}
                  aria-label="Project automation"
                  aria-pressed={automationEnabled}
                  data-testid="project-automation-toggle"
                >
                  <span className="settings-toggle-knob" />
                </button>
              </div>
              <div className="project-drawer-setting project-drawer-setting-block">
                <div className="project-drawer-setting">
                  <label htmlFor={`daily-limit-${project.project}`}>Daily PR cap</label>
                  <input
                    id={`daily-limit-${project.project}`}
                    type="number"
                    min="0"
                    value={dailyLimit}
                    placeholder="—"
                    onChange={(e) => { setDailyLimit(e.target.value); setDailyLimitError(null); markDirty('dailyPrLimit'); }}
                    aria-invalid={dailyLimitError !== null}
                    className="project-drawer-input"
                    data-testid="daily-limit-input"
                  />
                </div>
                {dailyLimitError && (
                  <span className="project-drawer-setting-error" role="alert">{dailyLimitError}</span>
                )}
              </div>
              <div className="project-drawer-setting">
                <label htmlFor={`budget-warn-${project.project}`}>Cost warning (USD)</label>
                <input
                  id={`budget-warn-${project.project}`}
                  type="number"
                  min="0"
                  step="0.01"
                  value={budgetWarnUsd}
                  placeholder="Global default"
                  onChange={(e) => { setBudgetWarnUsd(e.target.value); markDirty('budgetWarnUsd'); }}
                  className="project-drawer-input"
                  data-testid="budget-warn-input"
                />
              </div>
              <div className="project-drawer-setting project-drawer-setting-block">
                <div className="project-drawer-setting">
                  <label htmlFor={`zero-drain-issue-limit-${project.project}`}>Zero-drain issue limit</label>
                  <input
                    id={`zero-drain-issue-limit-${project.project}`}
                    type="number"
                    min={project.zeroDrainIssueLimitMax === undefined ? -1 : 0}
                    step="1"
                    max={project.zeroDrainIssueLimitMax}
                    value={zeroDrainIssueLimit}
                    placeholder={inheritedZeroDrainIssueLimit === -1
                      ? '-1 (unlimited)'
                      : `${inheritedZeroDrainIssueLimit}`}
                    onChange={(e) => { setZeroDrainIssueLimit(e.target.value); setSaveError(null); markDirty('zeroDrainIssueLimit'); }}
                    aria-invalid={saveError !== null}
                    aria-describedby={zeroDrainHintId}
                    className="project-drawer-input"
                    data-testid="zero-drain-issue-limit-input"
                  />
                </div>
                <span id={zeroDrainHintId} className="project-drawer-setting-hint">
                  Issues allowed when the repository closed none in the drain window.
                  {project.zeroDrainIssueLimitMax === undefined
                    ? ` Leave blank to inherit ${inheritedZeroDrainIssueLimit === -1 ? '-1 (unlimited)' : inheritedZeroDrainIssueLimit}.`
                    : ` Leave blank to inherit the installation maximum of ${inheritedZeroDrainIssueLimit}; unlimited is unavailable.`}
                </span>
                {saveError && <span className="project-drawer-setting-error" role="alert">{saveError}</span>}
              </div>
              <div className="project-drawer-setting project-drawer-setting-block">
                <label htmlFor={`notes-${project.project}`}>Notes</label>
                <textarea
                  id={`notes-${project.project}`}
                  value={notes}
                  onChange={(e) => { setNotes(e.target.value); markDirty('notes'); }}
                  className="project-drawer-textarea"
                  placeholder="Contribution strategy…"
                  data-testid="project-notes-input"
                />
              </div>
              {saveSendError && (
                <span className="project-drawer-setting-error" role="alert">{saveSendError}</span>
              )}
              {dirty && (
                <button className="btn-primary project-drawer-save" onClick={handleSave} data-testid="save-config">
                  Save
                </button>
              )}
            </div>
          </details>
        </section>
      )}
    </div>
  );
}
