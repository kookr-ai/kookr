import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useEscapeToClose } from '../hooks/useEscapeToClose.js';
import { useDialogFocus, DEFAULT_BACKGROUND_INERT_SELECTOR } from '../hooks/useDialogFocus.js';
import {
  COMMAND_BUS_CHORD_GRID,
  isLaunchDrawerChord,
  isQuickPeekKey,
} from '../design-system/keyboard-chords.js';
import {
  ASK_LUCY_MIN_CHARS,
  COMMAND_SCOPES,
  filterActions,
  filterFindings,
  filterPlaybooks,
  filterProjects,
  filterPrs,
  filterTasks,
  groupActionsBySection,
  normalizeCommandProjects,
  parseCommandQuery,
  type CommandAction,
  type CommandFindingItem,
  type CommandPlaybookItem,
  type CommandPrItem,
  type CommandProjectItem,
  type CommandScope,
  type CommandTaskItem,
  type NormalizedCommandProject,
} from './command-palette-model.js';
import { formatCost, taskStatusLabel } from '../presentation.js';
import { ScrollPanel, ScrollPanelBody, ScrollPanelFoot } from './ui/ScrollPanel.js';

interface CommandPaletteProps {
  actions: CommandAction[];
  tasks: CommandTaskItem[];
  findings: CommandFindingItem[];
  projects: CommandProjectItem[];
  /** Optional PR items searched under `:` scope or unprefixed queries. */
  prs?: CommandPrItem[];
  /** Optional playbook items searched under `/` scope or unprefixed queries. */
  playbooks?: CommandPlaybookItem[];
  onSelectTask: (agentId: string, taskId: string) => void;
  onSelectFinding: (agentId: string, taskId?: string | null) => void;
  onSelectProject: (projectId: string) => void;
  onLaunchProject?: (projectId: string) => void;
  onSelectPr?: (pr: CommandPrItem) => void;
  onSelectPlaybook?: (playbook: CommandPlaybookItem) => void;
  onAskLucy?: (text: string) => void;
  onClose: () => void;
}

type SelectableItem =
  | { kind: 'action'; action: CommandAction }
  | { kind: 'task'; task: CommandTaskItem }
  | { kind: 'finding'; finding: CommandFindingItem }
  | { kind: 'project'; project: NormalizedCommandProject }
  | { kind: 'projectLaunch'; project: NormalizedCommandProject }
  | { kind: 'pr'; pr: CommandPrItem }
  | { kind: 'playbook'; playbook: CommandPlaybookItem }
  | { kind: 'askLucy'; text: string };

type RenderRow =
  | { kind: 'header'; key: string; label: string }
  | { kind: 'item'; key: string; index: number; item: SelectableItem };

function SearchIcon(): React.ReactElement {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="11" cy="11" r="7" />
      <line x1="20" y1="20" x2="16.2" y2="16.2" />
    </svg>
  );
}

function getCommandRowId(listId: string, rowKey: string): string {
  return `${listId}-${rowKey}`;
}

function prPillTone(state: CommandPrItem['state']): '' | 'cmd-peek-pill--amber' | 'cmd-peek-pill--bad' {
  if (state === 'failing' || state === 'conflict') return 'cmd-peek-pill--bad';
  if (state === 'billing-ci') return 'cmd-peek-pill--amber';
  return '';
}

function prStateLabel(state: CommandPrItem['state']): string {
  switch (state) {
    case 'billing-ci': return 'Billing CI';
    case 'reviewing': return 'Reviewing';
    case 'failing': return 'Failing';
    case 'conflict': return 'Conflict';
    case 'merged': return 'Merged';
    case 'closed': return 'Closed';
    case 'open': return 'Open';
  }
}

/**
 * 2-pane Raycast-grade Command Bus (I-04).
 *
 * Supports prefix scopes (`@` Repos, `#` Tasks, `:` PRs, `/` Playbooks, `>` Verbs),
 * owner-stripped & deduplicated repository rows with collision-free monograms,
 * live right-hand Quick-Peek pane, and full backwards compatibility with
 * unprefixed browse/search workflows.
 */
export function CommandPalette({
  actions,
  tasks,
  findings,
  projects,
  prs = [],
  playbooks = [],
  onSelectTask,
  onSelectFinding,
  onSelectProject,
  onLaunchProject,
  onSelectPr,
  onSelectPlaybook,
  onAskLucy,
  onClose,
}: CommandPaletteProps): React.ReactElement {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [peekOpen, setPeekOpen] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const paletteId = useId();
  const listId = `${paletteId}-listbox`;

  useEscapeToClose(onClose);
  useDialogFocus({
    dialogRef,
    initialFocusRef: inputRef,
    inertTarget: DEFAULT_BACKGROUND_INERT_SELECTOR,
  });

  const normalizedProjects = useMemo(() => normalizeCommandProjects(projects), [projects]);
  const parsed = useMemo(() => parseCommandQuery(query), [query]);

  const { rows, selectable } = useMemo(() => {
    const rows: RenderRow[] = [];
    const selectable: SelectableItem[] = [];

    const pushAction = (action: CommandAction): void => {
      const index = selectable.length;
      selectable.push({ kind: 'action', action });
      rows.push({ kind: 'item', key: `action-${action.id}`, index, item: { kind: 'action', action } });
    };

    const pushProject = (project: NormalizedCommandProject, includeLaunchRow: boolean): void => {
      const selectIndex = selectable.length;
      selectable.push({ kind: 'project', project });
      rows.push({ kind: 'item', key: `project-${project.projectId}`, index: selectIndex, item: { kind: 'project', project } });
      if (includeLaunchRow && onLaunchProject) {
        const launchIndex = selectable.length;
        const launchItem: SelectableItem = { kind: 'projectLaunch', project };
        selectable.push(launchItem);
        rows.push({ kind: 'item', key: `project-launch-${project.projectId}`, index: launchIndex, item: launchItem });
      }
    };

    if (parsed.scope === 'repos') {
      const matchedRepos = filterProjects(normalizedProjects, parsed.term, true);
      if (matchedRepos.length > 0) {
        rows.push({ kind: 'header', key: 'h-repos', label: 'Active repositories · owner prefix stripped' });
        matchedRepos.forEach((project) => pushProject(project, false));
      }
    } else if (parsed.scope === 'tasks') {
      const matchedTasks = filterTasks(tasks, parsed.term, true);
      if (matchedTasks.length > 0) {
        rows.push({ kind: 'header', key: 'h-tasks', label: 'Tasks' });
        for (const task of matchedTasks) {
          const index = selectable.length;
          selectable.push({ kind: 'task', task });
          rows.push({ kind: 'item', key: `task-${task.taskId}`, index, item: { kind: 'task', task } });
        }
      }
    } else if (parsed.scope === 'prs') {
      const matchedPrs = filterPrs(prs, parsed.term, true);
      if (matchedPrs.length > 0) {
        rows.push({ kind: 'header', key: 'h-prs', label: 'Pull requests' });
        for (const pr of matchedPrs) {
          const index = selectable.length;
          selectable.push({ kind: 'pr', pr });
          rows.push({ kind: 'item', key: `pr-${pr.id}`, index, item: { kind: 'pr', pr } });
        }
      }
    } else if (parsed.scope === 'playbooks') {
      const matchedPlaybooks = filterPlaybooks(playbooks, parsed.term, true);
      if (matchedPlaybooks.length > 0) {
        rows.push({ kind: 'header', key: 'h-playbooks', label: 'Playbooks' });
        for (const playbook of matchedPlaybooks) {
          const index = selectable.length;
          selectable.push({ kind: 'playbook', playbook });
          rows.push({ kind: 'item', key: `playbook-${playbook.id}`, index, item: { kind: 'playbook', playbook } });
        }
      }
    } else if (parsed.scope === 'verbs') {
      const matchedActions = filterActions(actions, parsed.term);
      if (matchedActions.length > 0) {
        rows.push({ kind: 'header', key: 'h-verbs', label: 'Actions & verbs' });
        matchedActions.forEach(pushAction);
      }
    } else {
      const browse = parsed.term.length === 0;
      const matchedActions = filterActions(actions, parsed.term);
      const matchedTasks = filterTasks(tasks, parsed.term);
      const matchedFindings = filterFindings(findings, parsed.term);
      const matchedProjects = filterProjects(normalizedProjects, parsed.term);
      const matchedPrs = filterPrs(prs, parsed.term);
      const matchedPlaybooks = filterPlaybooks(playbooks, parsed.term);

      if (browse) {
        for (const group of groupActionsBySection(matchedActions)) {
          rows.push({ kind: 'header', key: `h-${group.section}`, label: group.label });
          group.actions.forEach(pushAction);
        }
      } else {
        if (matchedActions.length > 0) {
          rows.push({ kind: 'header', key: 'h-actions', label: 'Actions' });
          matchedActions.forEach(pushAction);
        }
        if (matchedTasks.length > 0) {
          rows.push({ kind: 'header', key: 'h-tasks', label: 'Tasks' });
          for (const task of matchedTasks) {
            const index = selectable.length;
            selectable.push({ kind: 'task', task });
            rows.push({ kind: 'item', key: `task-${task.taskId}`, index, item: { kind: 'task', task } });
          }
        }
        if (matchedFindings.length > 0) {
          rows.push({ kind: 'header', key: 'h-findings', label: 'Findings' });
          for (const finding of matchedFindings) {
            const index = selectable.length;
            selectable.push({ kind: 'finding', finding });
            rows.push({ kind: 'item', key: `finding-${finding.agentId}`, index, item: { kind: 'finding', finding } });
          }
        }
        if (matchedProjects.length > 0) {
          rows.push({ kind: 'header', key: 'h-projects', label: 'Projects' });
          matchedProjects.forEach((project) => pushProject(project, true));
        }
        if (matchedPrs.length > 0) {
          rows.push({ kind: 'header', key: 'h-prs', label: 'Pull requests' });
          for (const pr of matchedPrs) {
            const index = selectable.length;
            selectable.push({ kind: 'pr', pr });
            rows.push({ kind: 'item', key: `pr-${pr.id}`, index, item: { kind: 'pr', pr } });
          }
        }
        if (matchedPlaybooks.length > 0) {
          rows.push({ kind: 'header', key: 'h-playbooks', label: 'Playbooks' });
          for (const playbook of matchedPlaybooks) {
            const index = selectable.length;
            selectable.push({ kind: 'playbook', playbook });
            rows.push({ kind: 'item', key: `playbook-${playbook.id}`, index, item: { kind: 'playbook', playbook } });
          }
        }
      }

      if (onAskLucy && !browse && parsed.term.length >= ASK_LUCY_MIN_CHARS) {
        const index = selectable.length;
        const item: SelectableItem = { kind: 'askLucy', text: parsed.term };
        selectable.push(item);
        rows.push({ kind: 'header', key: 'h-ask-lucy', label: 'Lucy' });
        rows.push({ kind: 'item', key: 'ask-lucy', index, item });
      }
    }

    return { rows, selectable };
  }, [actions, findings, normalizedProjects, tasks, prs, playbooks, parsed, onLaunchProject, onAskLucy]);

  useEffect(() => {
    setSelectedIndex((prev) => (selectable.length === 0 ? 0 : Math.min(prev, selectable.length - 1)));
  }, [selectable.length]);

  const activeItem = selectable[selectedIndex] ?? null;

  const run = (item: SelectableItem): void => {
    onClose();
    switch (item.kind) {
      case 'action':
        item.action.run();
        break;
      case 'task':
        onSelectTask(item.task.agentId, item.task.taskId);
        break;
      case 'finding':
        onSelectFinding(item.finding.agentId, item.finding.taskId);
        break;
      case 'projectLaunch':
        onLaunchProject?.(item.project.projectId);
        break;
      case 'project':
        onSelectProject(item.project.projectId);
        break;
      case 'pr':
        if (onSelectPr) {
          onSelectPr(item.pr);
        } else if (item.pr.url && /^https?:\/\//i.test(item.pr.url) && typeof window !== 'undefined') {
          window.open(item.pr.url, '_blank', 'noopener,noreferrer');
        }
        break;
      case 'playbook':
        onSelectPlaybook?.(item.playbook);
        break;
      case 'askLucy':
        onAskLucy?.(item.text);
        break;
    }
  };

  const applyScope = (scope: Exclude<CommandScope, 'all'>, prefix: string): void => {
    setSelectedIndex(0);
    if (parsed.scope === scope && parsed.term.length === 0) {
      setQuery('');
    } else {
      setQuery(`${prefix}`);
    }
    inputRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedIndex((prev) => (selectable.length === 0 ? 0 : (prev + 1) % selectable.length));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedIndex((prev) => (selectable.length === 0 ? 0 : (prev - 1 + selectable.length) % selectable.length));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (activeItem) run(activeItem);
    } else if (isLaunchDrawerChord(e) && onLaunchProject && activeItem && (activeItem.kind === 'project' || activeItem.kind === 'projectLaunch')) {
      e.preventDefault();
      onClose();
      onLaunchProject(activeItem.project.projectId);
    } else if (isQuickPeekKey(e) && query.length === 0) {
      e.preventDefault();
      setPeekOpen((open) => !open);
    }
  };

  useEffect(() => {
    const active = listRef.current?.querySelector<HTMLElement>('.cmd-row.sel');
    active?.scrollIntoView?.({ block: 'nearest' });
  }, [selectedIndex]);

  const selectedRow = rows.find((row) => row.kind === 'item' && row.index === selectedIndex);
  const activeDescendant = selectedRow ? getCommandRowId(listId, selectedRow.key) : undefined;

  return (
    <div className="dialog-overlay command-palette-overlay" onClick={onClose}>
      <div
        ref={dialogRef}
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        data-testid="command-palette"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cmd-top-bar">
          <div className="cmd-input-row">
            <span className="cmd-input-mag" aria-hidden="true">
              <SearchIcon />
            </span>
            <input
              ref={inputRef}
              className="cmd-input"
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-controls={listId}
              aria-activedescendant={activeDescendant}
              value={query}
              placeholder="Search actions, @repos, #tasks, :prs, /playbooks, >verbs…"
              aria-label="Search actions, tasks, findings, and projects"
              data-testid="command-palette-input"
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleKeyDown}
            />
          </div>
          <div className="cmd-scope-pills" role="group" aria-label="Command scopes">
            {COMMAND_SCOPES.map((meta) => {
              const isActive = parsed.scope === meta.scope;
              const count = meta.scope === 'repos'
                ? normalizedProjects.length
                : meta.scope === 'tasks'
                  ? tasks.length
                  : meta.scope === 'prs'
                    ? prs.length
                    : meta.scope === 'playbooks'
                      ? playbooks.length
                      : actions.length;
              return (
                <button
                  key={meta.scope}
                  type="button"
                  className={`cmd-scope-pill${isActive ? ' cmd-scope-pill--active' : ''}`}
                  aria-pressed={isActive}
                  data-testid={`cmd-scope-${meta.scope}`}
                  onClick={() => applyScope(meta.scope, meta.prefix)}
                >
                  <span>{meta.prefix} {meta.label}</span>
                  {count > 0 && <span>({count})</span>}
                </button>
              );
            })}
          </div>
        </div>

        <div className="cmd-workspace">
          <ScrollPanel className="cmd-left-pane">
            <ScrollPanelBody
              className="cmd-body"
              ref={listRef}
              id={listId}
              role="listbox"
              aria-label="Command palette results"
              data-testid="command-palette-list"
            >
              {selectable.length === 0 ? (
                <div className="cmd-empty" role="option" aria-disabled="true" aria-selected="false">
                  {parsed.term.length > 0
                    ? `No matches for “${parsed.term}”.`
                    : `No items in ${parsed.scope}.`}
                </div>
              ) : (
                rows.map((row) =>
                  row.kind === 'header' ? (
                    <div key={row.key} className="cmd-section">
                      {row.label}
                    </div>
                  ) : (
                    <CommandRow
                      key={row.key}
                      id={getCommandRowId(listId, row.key)}
                      item={row.item}
                      selected={row.index === selectedIndex}
                      onHover={() => setSelectedIndex(row.index)}
                      onRun={() => run(row.item)}
                    />
                  ),
                )
              )}
            </ScrollPanelBody>

            <ScrollPanelFoot className="cmd-chords-footer" data-testid="cmd-route-chords">
              <div className="cmd-chords-heading">Global route chords</div>
              <div className="cmd-chords-grid">
                {COMMAND_BUS_CHORD_GRID.map((chord) => (
                  <span key={chord.target} className="cmd-chord-cell">
                    <kbd className="cmd-row-kbd">{chord.chord}</kbd>
                    <span>{chord.shortLabel}</span>
                  </span>
                ))}
              </div>
            </ScrollPanelFoot>
          </ScrollPanel>

          <aside
            className={`cmd-peek-pane${peekOpen ? ' cmd-peek-pane--open' : ''}`}
            aria-label="Quick peek"
            data-testid="command-palette-peek"
          >
            <CommandQuickPeek
              item={activeItem}
              tasks={tasks}
              prs={prs}
              onRun={() => activeItem && run(activeItem)}
              onSelectProject={(id) => {
                onClose();
                onSelectProject(id);
              }}
              onLaunchProject={onLaunchProject ? (id) => {
                onClose();
                onLaunchProject(id);
              } : undefined}
              onViewRepoPrs={(repoName) => {
                setSelectedIndex(0);
                setQuery(`: ${repoName}`);
                inputRef.current?.focus();
              }}
            />
          </aside>
        </div>

        <div className="cmd-foot">
          <div className="cmd-foot-hints">
            <span><kbd>↑↓</kbd> move</span>
            <span title="Press Space while the search input is empty to toggle Quick-Peek"><kbd>Space</kbd> quick-peek</span>
            <span><kbd>↵</kbd> open</span>
            <span><kbd>Esc</kbd> close</span>
          </div>
        </div>
      </div>
    </div>
  );
}

interface CommandRowProps {
  id: string;
  item: SelectableItem;
  selected: boolean;
  onHover: () => void;
  onRun: () => void;
}

function CommandRow({ id, item, selected, onHover, onRun }: CommandRowProps): React.ReactElement {
  if (item.kind === 'action') {
    const { action } = item;
    return (
      <button
        id={id}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-label={`Action: ${action.label}`}
        className={`cmd-row${selected ? ' sel' : ''}`}
        data-testid="command-palette-action"
        data-action-id={action.id}
        onMouseMove={onHover}
        onClick={onRun}
      >
        <span className="cmd-row-label">
          <span className="cmd-row-primary">{action.label}</span>
        </span>
        <span className="cmd-row-meta">
          {action.badge && (
            <span className={`cmd-row-badge cmd-row-badge--${action.badge.tone}`}>{action.badge.text}</span>
          )}
          {action.shortcut && <kbd className="cmd-row-kbd">{action.shortcut}</kbd>}
        </span>
      </button>
    );
  }

  if (item.kind === 'task') {
    const { task } = item;
    return (
      <button
        id={id}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-label={`Task: ${task.label}`}
        className={`cmd-row${selected ? ' sel' : ''}`}
        data-testid="command-palette-task"
        data-task-id={task.taskId}
        onMouseMove={onHover}
        onClick={onRun}
      >
        <span className="cmd-row-label">
          <span className="cmd-row-primary">{task.label}</span>
          {task.projectLabel && <span className="cmd-row-sub">{task.projectLabel}</span>}
        </span>
        {task.status && <span className="cmd-row-meta">{taskStatusLabel(task.status)}</span>}
      </button>
    );
  }

  if (item.kind === 'finding') {
    const { finding } = item;
    return (
      <button
        id={id}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-label={`Finding: ${finding.label}`}
        className={`cmd-row${selected ? ' sel' : ''}`}
        data-testid="command-palette-finding"
        data-agent-id={finding.agentId}
        onMouseMove={onHover}
        onClick={onRun}
      >
        <span className="cmd-row-label">
          <span className="cmd-row-primary">{finding.label}</span>
          {finding.projectLabel && <span className="cmd-row-sub">{finding.projectLabel}</span>}
        </span>
        <span className="cmd-row-meta">{finding.severity} · {finding.type}</span>
      </button>
    );
  }

  if (item.kind === 'pr') {
    const { pr } = item;
    return (
      <button
        id={id}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-label={`PR #${pr.number}: ${pr.title}`}
        className={`cmd-row${selected ? ' sel' : ''}`}
        data-testid="command-palette-pr"
        data-pr-id={pr.id}
        onMouseMove={onHover}
        onClick={onRun}
      >
        <span className="cmd-row-label">
          <span className="cmd-row-primary">PR #{pr.number} {pr.title}</span>
          <span className="cmd-row-sub">{pr.repoLabel}</span>
        </span>
        <span className="cmd-row-meta">{prStateLabel(pr.state)}</span>
      </button>
    );
  }

  if (item.kind === 'playbook') {
    const { playbook } = item;
    return (
      <button
        id={id}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-label={`Playbook: ${playbook.label}`}
        className={`cmd-row${selected ? ' sel' : ''}`}
        data-testid="command-palette-playbook"
        data-playbook-id={playbook.id}
        onMouseMove={onHover}
        onClick={onRun}
      >
        <span className="cmd-row-label">
          <span className="cmd-row-primary">{playbook.label}</span>
          {playbook.description && <span className="cmd-row-sub">{playbook.description}</span>}
        </span>
      </button>
    );
  }

  if (item.kind === 'askLucy') {
    return (
      <button
        id={id}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-label={`Ask Lucy: ${item.text}`}
        className={`cmd-row${selected ? ' sel' : ''}`}
        data-testid="command-palette-ask-lucy"
        onMouseMove={onHover}
        onClick={onRun}
      >
        <span className="cmd-row-label">
          <span className="cmd-row-primary">Ask Lucy: “{item.text}”</span>
          <span className="cmd-row-sub">Opens Lucy and sends this as a question</span>
        </span>
      </button>
    );
  }

  if (item.kind === 'projectLaunch') {
    const { project } = item;
    return (
      <button
        id={id}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={selected}
        aria-label={`Launch task in ${project.label} — opens the manual launch dialog`}
        className={`cmd-row${selected ? ' sel' : ''}`}
        data-testid="command-palette-project-launch"
        data-project-id={project.projectId}
        onMouseMove={onHover}
        onClick={onRun}
      >
        <span className="cmd-row-label">
          <span className="cmd-row-primary">Launch task in {project.label}</span>
          <span className="cmd-row-sub">Opens the manual launch dialog for this project</span>
        </span>
      </button>
    );
  }

  const { project } = item;
  const projectSummary = [
    project.activeAgents > 0 ? `${project.activeAgents} working` : 'idle',
    project.openPrCount != null && project.openPrCount > 0 ? `${project.openPrCount} open PR${project.openPrCount === 1 ? '' : 's'}` : null,
    project.findingCount > 0 ? `${project.findingCount} finding${project.findingCount === 1 ? '' : 's'}` : null,
    project.mergedCount > 1 ? 'merged local + remote entry' : null,
    project.tokenSummary ?? null,
  ].filter((value): value is string => Boolean(value)).join(' · ');

  return (
    <button
      id={id}
      type="button"
      role="option"
      tabIndex={-1}
      aria-selected={selected}
      aria-label={`Project: ${project.displayName}`}
      className={`cmd-row${selected ? ' sel' : ''}`}
      data-testid="command-palette-project"
      data-project-id={project.projectId}
      onMouseMove={onHover}
      onClick={onRun}
    >
      <span className="cmd-row-main">
        <span className={`cmd-monogram cmd-monogram--${project.hueIndex}`} data-testid="cmd-repo-monogram" aria-hidden="true">
          {project.monogram}
        </span>
        <span className="cmd-row-label">
          <span className="cmd-row-title-line">
            <span className="cmd-row-primary">{project.displayName}</span>
            {project.subLabel && <span className="cmd-row-sub">{project.subLabel}</span>}
          </span>
          <span className="cmd-row-sub">
            {projectSummary}
            {project.activeAgents > 0 && (
              <span className="sr-only"> ({project.activeAgents} active agent{project.activeAgents === 1 ? '' : 's'})</span>
            )}
            <span className="sr-only"> {project.projectId}</span>
          </span>
        </span>
      </span>
      <span className="cmd-row-keycap" aria-hidden="true">{selected ? '↵' : ''}</span>
    </button>
  );
}

interface CommandQuickPeekProps {
  item: SelectableItem | null;
  tasks: CommandTaskItem[];
  prs: CommandPrItem[];
  onRun: () => void;
  onSelectProject: (projectId: string) => void;
  onLaunchProject?: (projectId: string) => void;
  onViewRepoPrs: (repoName: string) => void;
}

function CommandQuickPeek({
  item,
  tasks,
  prs,
  onRun,
  onSelectProject,
  onLaunchProject,
  onViewRepoPrs,
}: CommandQuickPeekProps): React.ReactElement {
  if (!item) {
    return (
      <>
        <div className="cmd-peek-eyebrow">Quick-peek</div>
        <div className="cmd-peek-desc">Highlight any action, repository, task, PR, or playbook to preview details.</div>
      </>
    );
  }

  if (item.kind === 'project' || item.kind === 'projectLaunch') {
    const { project } = item;
    const rawDisplay = project.displayName.toLowerCase().trim();
    const repoNameLower = rawDisplay.includes('/') ? rawDisplay.slice(rawDisplay.lastIndexOf('/') + 1) : rawDisplay;
    const repoMatches = (raw: string): boolean => {
      const value = raw.toLowerCase().trim();
      if (!value) return false;
      const stripped = value.includes('/') ? value.slice(value.lastIndexOf('/') + 1) : value;
      return value === repoNameLower || stripped === repoNameLower;
    };
    const repoTasks = tasks.filter((t) => repoMatches(t.projectLabel ?? '')).slice(0, 2);
    const repoPrs = prs.filter((p) => repoMatches(p.repoLabel)).slice(0, 2);
    const spendLabel = project.spend7dUsd != null ? formatCost(project.spend7dUsd) : '\u2014';
    const openPrLabel = project.openPrCount != null ? String(project.openPrCount) : String(repoPrs.length);
    const verifiedLabel = project.verifiedCount != null && project.totalCompletedCount != null
      ? `${project.verifiedCount}/${project.totalCompletedCount}`
      : String(project.activeAgents);
    const thirdLabel = project.verifiedCount != null && project.totalCompletedCount != null ? 'Verified' : 'Working';

    return (
      <>
        <div className="cmd-peek-eyebrow">Quick-peek · repository</div>
        <div className="cmd-peek-header">
          <div>
            <div className="cmd-peek-title">{project.displayName}</div>
            {project.subLabel && <div className="cmd-row-sub">{project.subLabel}</div>}
          </div>
          <span className="cmd-peek-pill">
            {project.activeAgents > 0 ? `${project.activeAgents} Working` : 'Idle'}
          </span>
        </div>

        <div className="cmd-peek-stats">
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">7d Spend</span>
            <span className="cmd-peek-stat-value">{spendLabel}</span>
          </div>
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">Open PRs</span>
            <span className="cmd-peek-stat-value">{openPrLabel}</span>
          </div>
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">{thirdLabel}</span>
            <span className="cmd-peek-stat-value">{verifiedLabel}</span>
          </div>
        </div>

        {(repoTasks.length > 0 || repoPrs.length > 0) && (
          <div className="cmd-peek-list">
            <div className="cmd-peek-eyebrow">Live &amp; recent</div>
            {repoTasks.map((task) => (
              <div key={task.taskId} className="cmd-peek-item">
                <span>{task.label}</span>
                {task.elapsedLabel && <span className="cmd-peek-pill">{task.elapsedLabel}</span>}
              </div>
            ))}
            {repoPrs.map((pr) => (
              <div key={pr.id} className="cmd-peek-item">
                <span>PR #{pr.number} {pr.title}</span>
                <span className={`cmd-peek-pill ${prPillTone(pr.state)}`}>{prStateLabel(pr.state)}</span>
              </div>
            ))}
          </div>
        )}

        <div className="cmd-peek-actions">
          <button
            type="button"
            className="cmd-peek-btn-primary"
            onClick={() => onSelectProject(project.projectId)}
          >
            Open scope
          </button>
          {onLaunchProject && (
            <button
              type="button"
              className="cmd-peek-btn-secondary"
              onClick={() => onLaunchProject(project.projectId)}
            >
              Launch here <kbd className="cmd-row-kbd">Alt+L</kbd>
            </button>
          )}
          <button
            type="button"
            className="cmd-peek-btn-secondary"
            onClick={() => onViewRepoPrs(project.displayName)}
          >
            View PRs
          </button>
        </div>
      </>
    );
  }

  if (item.kind === 'task') {
    const { task } = item;
    const costLabel = task.costUsd != null ? formatCost(task.costUsd) : '\u2014';
    const hasMeta = Boolean(task.projectLabel || task.branch || task.cwd || task.anomalySummary);
    return (
      <>
        <div className="cmd-peek-eyebrow">Quick-peek · task</div>
        <div className="cmd-peek-header">
          <div className="cmd-peek-title">{task.label}</div>
          {task.status && <span className="cmd-peek-pill">{taskStatusLabel(task.status)}</span>}
        </div>
        <div className="cmd-peek-stats">
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">Elapsed</span>
            <span className="cmd-peek-stat-value">{task.elapsedLabel ?? '\u2014'}</span>
          </div>
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">Spend</span>
            <span className="cmd-peek-stat-value">{costLabel}</span>
          </div>
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">Tokens</span>
            <span className="cmd-peek-stat-value cmd-peek-stat-value--text">{task.tokenSummary ?? '\u2014'}</span>
          </div>
        </div>
        {hasMeta && (
          <div className="cmd-peek-list">
            {task.projectLabel && (
              <div className="cmd-peek-item">
                <span>Repository</span>
                <span className="cmd-row-sub">{task.projectLabel}</span>
              </div>
            )}
            {task.branch && (
              <div className="cmd-peek-item">
                <span>Branch</span>
                <span className="cmd-row-sub">{task.branch}</span>
              </div>
            )}
            {task.cwd && (
              <div className="cmd-peek-item">
                <span>Directory</span>
                <span className="cmd-row-sub">{task.cwd}</span>
              </div>
            )}
            {task.anomalySummary && (
              <div className="cmd-peek-item">
                <span>{task.anomalySummary}</span>
                <span className="cmd-peek-pill cmd-peek-pill--amber">Finding</span>
              </div>
            )}
          </div>
        )}
        <div className="cmd-peek-actions">
          <button type="button" className="cmd-peek-btn-primary" onClick={onRun}>Open task</button>
        </div>
      </>
    );
  }

  if (item.kind === 'pr') {
    const { pr } = item;
    const safeUrl = pr.url && /^https?:\/\//i.test(pr.url) ? pr.url : null;
    const reviewLabel = pr.reviewDecision
      ? pr.reviewDecision.replace(/_/g, ' ')
      : '\u2014';
    const mergeLabel = pr.mergeable
      ? pr.mergeable.replace(/_/g, ' ').toLowerCase()
      : '\u2014';
    return (
      <>
        <div className="cmd-peek-eyebrow">Quick-peek · pull request</div>
        <div className="cmd-peek-header">
          <div className="cmd-peek-title">PR #{pr.number} {pr.title}</div>
          <span className={`cmd-peek-pill ${prPillTone(pr.state)}`}>{prStateLabel(pr.state)}</span>
        </div>
        <div className="cmd-peek-stats">
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">Checks</span>
            <span className="cmd-peek-stat-value cmd-peek-stat-value--text">{pr.checksSummary ?? '\u2014'}</span>
          </div>
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">Review</span>
            <span className="cmd-peek-stat-value cmd-peek-stat-value--text">{reviewLabel}</span>
          </div>
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">Merge</span>
            <span className="cmd-peek-stat-value cmd-peek-stat-value--text">{mergeLabel}</span>
          </div>
        </div>
        <div className="cmd-peek-list">
          <div className="cmd-peek-item">
            <span>Repository</span>
            <span className="cmd-row-sub">{pr.repoLabel}</span>
          </div>
          {pr.branch && (
            <div className="cmd-peek-item">
              <span>Branch</span>
              <span className="cmd-row-sub">{pr.branch}</span>
            </div>
          )}
        </div>
        {pr.detail && <div className="cmd-peek-desc">{pr.detail}</div>}
        <div className="cmd-peek-actions">
          <button type="button" className="cmd-peek-btn-primary" onClick={onRun}>Open PR</button>
          {safeUrl && (
            <a
              className="cmd-peek-btn-secondary"
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              View on GitHub
            </a>
          )}
        </div>
      </>
    );
  }

  if (item.kind === 'playbook') {
    const { playbook } = item;
    return (
      <>
        <div className="cmd-peek-eyebrow">Quick-peek · playbook</div>
        <div className="cmd-peek-header">
          <div className="cmd-peek-title">{playbook.label}</div>
          {playbook.scope && <span className="cmd-peek-pill">{playbook.scope}</span>}
        </div>
        {playbook.description && <div className="cmd-peek-desc">{playbook.description}</div>}
        <div className="cmd-peek-stats">
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">Params</span>
            <span className="cmd-peek-stat-value">
              {playbook.parameterCount != null ? String(playbook.parameterCount) : '\u2014'}
            </span>
          </div>
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">Checklist</span>
            <span className="cmd-peek-stat-value">
              {playbook.checklistCount != null ? String(playbook.checklistCount) : '\u2014'}
            </span>
          </div>
          <div className="cmd-peek-stat">
            <span className="cmd-peek-stat-label">Model</span>
            <span className="cmd-peek-stat-value cmd-peek-stat-value--text">{playbook.model ?? '\u2014'}</span>
          </div>
        </div>
        {playbook.cwd && (
          <div className="cmd-peek-list">
            <div className="cmd-peek-item">
              <span>Default directory</span>
              <span className="cmd-row-sub">{playbook.cwd}</span>
            </div>
          </div>
        )}
        {playbook.tags && playbook.tags.length > 0 && (
          <div className="cmd-scope-pills">
            {playbook.tags.map((tag) => (
              <span key={tag} className="cmd-peek-pill">{tag}</span>
            ))}
          </div>
        )}
        <div className="cmd-peek-actions">
          <button type="button" className="cmd-peek-btn-primary" onClick={onRun}>Open playbook</button>
        </div>
      </>
    );
  }

  if (item.kind === 'finding') {
    return (
      <>
        <div className="cmd-peek-eyebrow">Quick-peek · finding</div>
        <div className="cmd-peek-header">
          <div className="cmd-peek-title">{item.finding.label}</div>
          <span className="cmd-peek-pill cmd-peek-pill--amber">{item.finding.severity}</span>
        </div>
        <div className="cmd-peek-list">
          <div className="cmd-peek-item">
            <span>Type</span>
            <span className="cmd-row-sub">{item.finding.type}</span>
          </div>
          {item.finding.projectLabel && (
            <div className="cmd-peek-item">
              <span>Repository</span>
              <span className="cmd-row-sub">{item.finding.projectLabel}</span>
            </div>
          )}
        </div>
        {item.finding.explanation && <div className="cmd-peek-desc">{item.finding.explanation}</div>}
        <div className="cmd-peek-actions">
          <button type="button" className="cmd-peek-btn-primary" onClick={onRun}>Inspect finding</button>
        </div>
      </>
    );
  }

  if (item.kind === 'askLucy') {
    return (
      <>
        <div className="cmd-peek-eyebrow">Quick-peek · Lucy</div>
        <div className="cmd-peek-title">Ask Lucy: “{item.text}”</div>
        <div className="cmd-peek-desc">Opens Lucy and submits this prompt directly. Nothing is sent while typing.</div>
        <div className="cmd-peek-actions">
          <button type="button" className="cmd-peek-btn-primary" onClick={onRun}>Ask Lucy</button>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="cmd-peek-eyebrow">Quick-peek · action</div>
      <div className="cmd-peek-header">
        <div className="cmd-peek-title">{item.action.label}</div>
        {item.action.shortcut && <kbd className="cmd-row-kbd">{item.action.shortcut}</kbd>}
      </div>
      {item.action.description && <div className="cmd-peek-desc">{item.action.description}</div>}
      <div className="cmd-peek-list">
        <div className="cmd-peek-item">
          <span>Section</span>
          <span className="cmd-peek-pill">{item.action.section}</span>
        </div>
        {item.action.badge && (
          <div className="cmd-peek-item">
            <span>Status</span>
            <span className={`cmd-peek-pill${item.action.badge.tone === 'attention' ? ' cmd-peek-pill--amber' : ''}`}>
              {item.action.badge.text}
            </span>
          </div>
        )}
      </div>
      {item.action.keywords && item.action.keywords.length > 0 && (
        <div className="cmd-scope-pills">
          {item.action.keywords.slice(0, 6).map((kw) => (
            <span key={kw} className="cmd-row-kbd">{kw}</span>
          ))}
        </div>
      )}
      <div className="cmd-peek-actions">
        <button type="button" className="cmd-peek-btn-primary" onClick={onRun}>
          Run action{item.action.shortcut ? ` (${item.action.shortcut})` : ''}
        </button>
      </div>
    </>
  );
}
