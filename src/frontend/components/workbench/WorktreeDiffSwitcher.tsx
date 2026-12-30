import React from 'react';
import type { AgentState } from '../../../shared/protocol.js';

/**
 * Worktree diff switcher pills (I-05).
 *
 * Lets the operator jump between sibling worktrees belonging to the same
 * project without losing the Changes tab context. Renders `null` when fewer
 * than 2 worktrees exist so single-worktree tasks stay uncluttered.
 */

export interface WorktreeDiffItem {
  taskId: string;
  agentId?: string;
  label: string;
  branch?: string;
  additions?: number | null;
  deletions?: number | null;
  /** Explicitly mark a worktree clean when diff counts are not passed separately. */
  clean?: boolean;
  /** Highlight that this sibling has active edits or live execution. */
  active?: boolean;
}

export interface WorktreeDiffStats {
  additions: number;
  deletions: number;
  clean?: boolean;
}

export interface WorktreeDiffSwitcherProps {
  items: readonly WorktreeDiffItem[];
  activeTaskId?: string | null;
  onSelectTask: (taskId: string) => void;
  label?: string;
  className?: string;
}

function worktreeLabel(agent: AgentState): string {
  if (agent.gitBranch && agent.gitBranch.trim().length > 0) return agent.gitBranch.trim();
  if (agent.taskName && agent.taskName.trim().length > 0) return agent.taskName.trim();
  if (agent.cwd && agent.cwd.trim().length > 0) {
    const trimmed = agent.cwd.trim().replace(/\/+$/, '');
    const segments = trimmed.split('/');
    return segments[segments.length - 1] ?? trimmed;
  }
  return agent.taskId ?? agent.agentId;
}

/**
 * Derive switcher pills from agents sharing `projectId`. Unknown diff counts
 * remain `null`/`undefined` rather than being mislabeled as clean.
 */
export function deriveWorktreeDiffItems(
  agents: readonly AgentState[],
  projectId: string | null | undefined,
  diffStatsByTaskId?: ReadonlyMap<string, WorktreeDiffStats>,
): WorktreeDiffItem[] {
  if (!projectId) return [];
  const seenTaskIds = new Set<string>();
  const items: WorktreeDiffItem[] = [];

  for (const agent of agents) {
    if (agent.projectId !== projectId || !agent.taskId) continue;
    if (seenTaskIds.has(agent.taskId)) continue;
    seenTaskIds.add(agent.taskId);

    const stats = diffStatsByTaskId?.get(agent.taskId);
    const additions = stats ? stats.additions : null;
    const deletions = stats ? stats.deletions : null;
    const hasChanges = (additions ?? 0) > 0 || (deletions ?? 0) > 0;
    const clean = stats ? (stats.clean ?? (stats.additions === 0 && stats.deletions === 0)) : undefined;

    items.push({
      taskId: agent.taskId,
      agentId: agent.agentId,
      label: worktreeLabel(agent),
      branch: agent.gitBranch,
      additions,
      deletions,
      ...(clean !== undefined ? { clean } : {}),
      active: agent.taskStatus === 'inProgress' || hasChanges,
    });
  }

  return items;
}

function formatDiffSummary(item: WorktreeDiffItem): string {
  const hasAdd = typeof item.additions === 'number' && Number.isFinite(item.additions);
  const hasDel = typeof item.deletions === 'number' && Number.isFinite(item.deletions);

  if (hasAdd && hasDel) {
    if (item.additions === 0 && item.deletions === 0) return 'clean';
    return `+${item.additions}/-${item.deletions}`;
  }
  if (hasAdd) {
    return item.additions === 0 ? 'clean' : `+${item.additions}`;
  }
  if (hasDel) {
    return item.deletions === 0 ? 'clean' : `-${item.deletions}`;
  }
  if (item.clean === true) return 'clean';
  return '';
}

export function WorktreeDiffSwitcher({
  items,
  activeTaskId,
  onSelectTask,
  label = 'Worktree diff switcher',
  className,
}: WorktreeDiffSwitcherProps) {
  if (items.length < 2) return null;

  return (
    <div
      className={['wt-switcher', className].filter(Boolean).join(' ')}
      role="group"
      aria-label={label}
      data-testid="worktree-diff-switcher"
    >
      <span className="wt-switcher__eyebrow">{label}</span>
      <div className="wt-switcher__strip">
        {items.map((item) => {
          const isActive = item.taskId === activeTaskId;
          const summary = formatDiffSummary(item);
          return (
            <button
              key={item.taskId}
              type="button"
              className={[
                'wt-switcher__pill',
                'tnum',
                isActive ? 'wt-switcher__pill--active' : '',
              ].filter(Boolean).join(' ')}
              aria-pressed={isActive}
              data-testid={`worktree-pill-${item.taskId}`}
              title={item.branch ? `${item.label} (${item.branch})` : item.label}
              onClick={() => onSelectTask(item.taskId)}
            >
              <span className="wt-switcher__pill-label">{item.label}</span>
              {summary && (
                <span className="wt-switcher__pill-stat">({summary})</span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
