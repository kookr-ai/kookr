import React, { useCallback, useMemo, useRef, useState } from 'react';
import type { AgentState, TaskRelation } from '../../../shared/protocol.js';
import type { TruthTier } from '../../design-system/truth-contract.js';
import { computeDescendants } from '../related-tasks-model.js';
import { Button, Icon } from '../ui/index.js';

/**
 * Semantic `role="tree"` parent -> child execution hierarchy (I-05).
 *
 * Derives descendants from `parentTaskId`, `childTaskIds`, and optional typed
 * `taskRelations` (reusing `computeDescendants`) with explicit cycle guards.
 * Rolls up `tokenUsage.costUsd` honestly: any node missing a finite cost
 * produces `unpriced` or `~ partial` rather than silently pretending `$0.00`.
 */

export interface SubagentTreeNode {
  key: string;
  agent: AgentState;
  children: SubagentTreeNode[];
  level: number;
}

export interface TreeCostRollup {
  totalUsd: number;
  pricedCount: number;
  unpricedCount: number;
  totalNodes: number;
  label: string;
  isPartial: boolean;
}

export interface SubagentTreeProps {
  rootAgent: AgentState;
  allAgents: readonly AgentState[];
  taskRelations?: readonly TaskRelation[];
  selectedAgentId?: string | null;
  selectedTaskId?: string | null;
  /** Number of verbose read events folded behind the explicit retention chip. */
  foldedReadsCount?: number;
  /** Controlled expanded state for the folded-reads retention chip. */
  foldedReadsExpanded?: boolean;
  onToggleFoldedReads?: (expanded: boolean) => void;
  /** Called when an item is clicked or activated with Enter / Space. */
  onSelectTask?: (agentId: string, taskId: string | undefined) => void;
  className?: string;
}

interface FlatTreeRow {
  node: SubagentTreeNode;
  parentKey: string | null;
  hasChildren: boolean;
  isExpanded: boolean;
  descendantCount: number;
}

function nodeKey(agent: Pick<AgentState, 'agentId' | 'taskId'>): string {
  return agent.taskId ? `task:${agent.taskId}` : `agent:${agent.agentId}`;
}

function safeCostUsd(agent: AgentState): number | null {
  const raw = agent.tokenUsage?.costUsd;
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : null;
}

function formatNodeCost(agent: AgentState): { text: string; unpriced: boolean } {
  const cost = safeCostUsd(agent);
  if (cost === null) return { text: 'unpriced', unpriced: true };
  return { text: `$${cost.toFixed(2)}`, unpriced: false };
}

function deriveNodeStatus(agent: AgentState): { label: string; tier: TruthTier } {
  if (agent.anomaly?.severity === 'critical') {
    return {
      label: agent.anomaly.type === 'permission_blocked' ? 'permission' : 'blocked',
      tier: 'critical',
    };
  }
  if (agent.osJobHold) {
    return {
      label: agent.osJobHold.holdsGpu ? 'held:gpu' : 'held:lock',
      tier: 'degraded',
    };
  }
  if (agent.taskStatus === 'completed') return { label: 'done', tier: 'ok' };
  if (agent.taskStatus === 'cancelled') return { label: 'cancelled', tier: 'info' };
  if (agent.taskStatus === 'terminated') return { label: 'terminated', tier: 'info' };
  if (agent.taskStatus === 'pending') return { label: 'queued', tier: 'info' };
  if (agent.anomaly?.severity === 'warning') return { label: 'warning', tier: 'degraded' };
  if (agent.turnState === 'completed_turn') return { label: 'idle', tier: 'ok' };
  return { label: 'running', tier: 'info' };
}

function shortBranchOrWorktree(agent: AgentState): string {
  if (agent.gitBranch && agent.gitBranch.trim().length > 0) return agent.gitBranch.trim();
  if (agent.cwd && agent.cwd.trim().length > 0) {
    const trimmed = agent.cwd.trim().replace(/\/+$/, '');
    const parts = trimmed.split('/');
    return parts[parts.length - 1] ?? trimmed;
  }
  return '';
}

function nodeTitle(agent: AgentState): string {
  if (agent.taskName && agent.taskName.trim().length > 0) return agent.taskName.trim();
  if (agent.description && agent.description.trim().length > 0) return agent.description.trim();
  return agent.taskId ?? agent.agentId;
}

function countDescendants(node: SubagentTreeNode): number {
  let count = 0;
  for (const child of node.children) {
    count += 1 + countDescendants(child);
  }
  return count;
}

function sumEvents(node: SubagentTreeNode): number {
  let total = node.agent.lastEventSeq ?? node.agent.events.length;
  for (const child of node.children) {
    total += sumEvents(child);
  }
  return total;
}

/**
 * Build a cycle-safe tree rooted at `rootAgent` using `parentTaskId`,
 * `childTaskIds`, and optional `taskRelations`.
 */
export function buildSubagentTree(
  rootAgent: AgentState,
  allAgents: readonly AgentState[],
  taskRelations: readonly TaskRelation[] = [],
): SubagentTreeNode {
  const byTaskId = new Map<string, AgentState>();
  const register = (agent: AgentState): void => {
    if (agent.taskId && !byTaskId.has(agent.taskId)) {
      byTaskId.set(agent.taskId, agent);
    }
  };
  register(rootAgent);
  for (const agent of allAgents) register(agent);

  const childrenByParentTaskId = new Map<string, string[]>();
  const seenEdge = new Set<string>();
  const addEdge = (parentTaskId: string, childTaskId: string): void => {
    if (!parentTaskId || !childTaskId || parentTaskId === childTaskId) return;
    if (!byTaskId.has(childTaskId)) return;
    const edgeKey = `${parentTaskId}\0${childTaskId}`;
    if (seenEdge.has(edgeKey)) return;
    seenEdge.add(edgeKey);
    const list = childrenByParentTaskId.get(parentTaskId);
    if (list) list.push(childTaskId);
    else childrenByParentTaskId.set(parentTaskId, [childTaskId]);
  };

  for (const agent of [rootAgent, ...allAgents]) {
    if (agent.parentTaskId && agent.taskId) {
      addEdge(agent.parentTaskId, agent.taskId);
    }
    if (agent.taskId && agent.childTaskIds) {
      for (const childId of agent.childTaskIds) {
        addEdge(agent.taskId, childId);
      }
    }
  }

  if (rootAgent.taskId && taskRelations.length > 0) {
    const allowed = computeDescendants(rootAgent.taskId, taskRelations);
    allowed.add(rootAgent.taskId);
    for (const relation of taskRelations) {
      if (relation.lifecycle !== 'active') continue;
      if (relation.type !== 'spawned_by' && relation.type !== 'successor_of') continue;
      if (allowed.has(relation.targetTaskId) && allowed.has(relation.sourceTaskId)) {
        addEdge(relation.targetTaskId, relation.sourceTaskId);
      }
    }
  }

  const visitedKeys = new Set<string>();

  function buildNode(agent: AgentState, level: number): SubagentTreeNode {
    const key = nodeKey(agent);
    visitedKeys.add(key);
    const children: SubagentTreeNode[] = [];
    if (agent.taskId) {
      const childTaskIds = childrenByParentTaskId.get(agent.taskId) ?? [];
      for (const childTaskId of childTaskIds) {
        const childAgent = byTaskId.get(childTaskId);
        if (!childAgent) continue;
        const childKey = nodeKey(childAgent);
        if (visitedKeys.has(childKey)) continue;
        children.push(buildNode(childAgent, level + 1));
      }
    }
    return { key, agent, children, level };
  }

  return buildNode(rootAgent, 1);
}

/**
 * Roll up `tokenUsage.costUsd` across the entire tree without treating missing
 * pricing as `$0.00`.
 */
export function computeTreeCostRollup(root: SubagentTreeNode): TreeCostRollup {
  let totalUsd = 0;
  let pricedCount = 0;
  let unpricedCount = 0;

  const visit = (node: SubagentTreeNode): void => {
    const cost = safeCostUsd(node.agent);
    if (cost === null) {
      unpricedCount += 1;
    } else {
      totalUsd += cost;
      pricedCount += 1;
    }
    for (const child of node.children) visit(child);
  };
  visit(root);

  const totalNodes = pricedCount + unpricedCount;
  const isPartial = unpricedCount > 0;
  const label = pricedCount === 0
    ? 'unpriced'
    : isPartial
      ? `$${totalUsd.toFixed(2)}~ partial`
      : `$${totalUsd.toFixed(2)}`;

  return { totalUsd, pricedCount, unpricedCount, totalNodes, label, isPartial };
}

function collectExpandableKeys(root: SubagentTreeNode): Set<string> {
  const keys = new Set<string>();
  const visit = (node: SubagentTreeNode): void => {
    if (node.children.length > 0) {
      keys.add(node.key);
      for (const child of node.children) visit(child);
    }
  };
  visit(root);
  return keys;
}

export function SubagentTree({
  rootAgent,
  allAgents,
  taskRelations,
  selectedAgentId,
  selectedTaskId,
  foldedReadsCount = 0,
  foldedReadsExpanded,
  onToggleFoldedReads,
  onSelectTask,
  className,
}: SubagentTreeProps) {
  const rootNode = useMemo(
    () => buildSubagentTree(rootAgent, allAgents, taskRelations),
    [rootAgent, allAgents, taskRelations],
  );
  const costRollup = useMemo(() => computeTreeCostRollup(rootNode), [rootNode]);
  const totalEvents = useMemo(() => sumEvents(rootNode), [rootNode]);
  const rootChildCount = useMemo(() => countDescendants(rootNode), [rootNode]);

  const [collapsedKeys, setCollapsedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [localFoldedExpanded, setLocalFoldedExpanded] = useState(false);
  const itemRefs = useRef(new Map<string, HTMLLIElement>());

  const isFoldedExpanded = foldedReadsExpanded ?? localFoldedExpanded;

  const visibleRows = useMemo<FlatTreeRow[]>(() => {
    const rows: FlatTreeRow[] = [];
    const walk = (node: SubagentTreeNode, parentKey: string | null): void => {
      const hasChildren = node.children.length > 0;
      const isExpanded = hasChildren && !collapsedKeys.has(node.key);
      rows.push({
        node,
        parentKey,
        hasChildren,
        isExpanded,
        descendantCount: countDescendants(node),
      });
      if (isExpanded) {
        for (const child of node.children) walk(child, node.key);
      }
    };
    walk(rootNode, null);
    return rows;
  }, [rootNode, collapsedKeys]);

  const selectedKey = useMemo(() => {
    if (selectedTaskId) {
      const byTask = visibleRows.find((r) => r.node.agent.taskId === selectedTaskId);
      if (byTask) return byTask.node.key;
    }
    if (selectedAgentId) {
      const byAgent = visibleRows.find((r) => r.node.agent.agentId === selectedAgentId);
      if (byAgent) return byAgent.node.key;
    }
    return null;
  }, [selectedAgentId, selectedTaskId, visibleRows]);

  const [focusedKeyState, setFocusedKeyState] = useState<string>(rootNode.key);
  const focusedKey = visibleRows.some((row) => row.node.key === focusedKeyState)
    ? focusedKeyState
    : (selectedKey ?? visibleRows[0]?.node.key ?? rootNode.key);

  const focusRowByKey = useCallback((key: string): void => {
    setFocusedKeyState(key);
    itemRefs.current.get(key)?.focus();
  }, []);

  const setExpanded = useCallback((key: string, expanded: boolean): void => {
    setCollapsedKeys((prev) => {
      const next = new Set(prev);
      if (expanded) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLLIElement>, row: FlatTreeRow, index: number): void => {
    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        const next = visibleRows[index + 1];
        if (next) focusRowByKey(next.node.key);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        const prev = visibleRows[index - 1];
        if (prev) focusRowByKey(prev.node.key);
        break;
      }
      case 'ArrowRight': {
        event.preventDefault();
        if (row.hasChildren) {
          if (!row.isExpanded) setExpanded(row.node.key, true);
          else if (row.node.children[0]) focusRowByKey(row.node.children[0].key);
        }
        break;
      }
      case 'ArrowLeft': {
        event.preventDefault();
        if (row.hasChildren && row.isExpanded) {
          setExpanded(row.node.key, false);
        } else if (row.parentKey) {
          focusRowByKey(row.parentKey);
        }
        break;
      }
      case 'Home': {
        event.preventDefault();
        const first = visibleRows[0];
        if (first) focusRowByKey(first.node.key);
        break;
      }
      case 'End': {
        event.preventDefault();
        const last = visibleRows[visibleRows.length - 1];
        if (last) focusRowByKey(last.node.key);
        break;
      }
      case 'Enter':
      case ' ': {
        event.preventDefault();
        onSelectTask?.(row.node.agent.agentId, row.node.agent.taskId);
        break;
      }
      default:
        break;
    }
  }, [visibleRows, focusRowByKey, setExpanded, onSelectTask]);

  const expandableCount = useMemo(() => collectExpandableKeys(rootNode).size, [rootNode]);
  const handleToggleFolded = (): void => {
    const next = !isFoldedExpanded;
    if (foldedReadsExpanded === undefined) setLocalFoldedExpanded(next);
    onToggleFoldedReads?.(next);
  };

  return (
    <section
      className={['subagent-tree-panel', className].filter(Boolean).join(' ')}
      aria-label="Subagent hierarchy"
      data-testid="subagent-tree-panel"
    >
      <header className="subagent-tree-panel__header">
        <span className="subagent-tree-panel__eyebrow">
          Hierarchy · {rootChildCount} {rootChildCount === 1 ? 'child' : 'children'}
        </span>
        <span
          className={['subagent-tree-panel__rollup-cost', 'tnum', costRollup.isPartial ? 'is-partial' : ''].filter(Boolean).join(' ')}
          data-testid="subagent-tree-rollup-cost"
          title={costRollup.isPartial
            ? `Partial rollup: ${costRollup.unpricedCount} of ${costRollup.totalNodes} node(s) missing tokenUsage.costUsd`
            : `Rolled-up cost across ${costRollup.totalNodes} node(s)`}
        >
          {costRollup.label}
        </span>
      </header>

      <ul
        className="subagent-tree"
        role="tree"
        aria-label="Parent and child agents"
        data-testid="subagent-tree"
      >
        {visibleRows.map((row, index) => {
          const { node, hasChildren, isExpanded } = row;
          const isRoot = node.level === 1;
          const isSelected = selectedKey === node.key;
          const isFocusable = focusedKey === node.key;
          const status = deriveNodeStatus(node.agent);
          const branch = shortBranchOrWorktree(node.agent);
          const nodeCost = formatNodeCost(node.agent);
          const subtitleParts = [
            branch,
            isRoot && totalEvents > 0 ? `${totalEvents.toLocaleString('en-US')} total events` : null,
            hasChildren ? `${row.descendantCount} ${row.descendantCount === 1 ? 'child' : 'children'}` : null,
            status.label,
          ].filter((part): part is string => Boolean(part));

          return (
            <li
              key={node.key}
              ref={(el) => {
                if (el) itemRefs.current.set(node.key, el);
                else itemRefs.current.delete(node.key);
              }}
              role="treeitem"
              aria-level={node.level}
              aria-selected={isSelected}
              aria-expanded={hasChildren ? isExpanded : undefined}
              tabIndex={isFocusable ? 0 : -1}
              data-testid={`subagent-treeitem-${node.agent.taskId ?? node.agent.agentId}`}
              className={[
                'subagent-tree__item',
                isRoot ? 'subagent-tree__item--root' : '',
                isSelected ? 'subagent-tree__item--selected' : '',
              ].filter(Boolean).join(' ')}
              style={{ '--tree-level': node.level } as React.CSSProperties}
              onFocus={() => setFocusedKeyState(node.key)}
              onKeyDown={(event) => handleKeyDown(event, row, index)}
              onClick={() => {
                setFocusedKeyState(node.key);
                onSelectTask?.(node.agent.agentId, node.agent.taskId);
              }}
            >
              <span className="subagent-tree__row">
                {hasChildren && expandableCount > 0 ? (
                  <span
                    className="subagent-tree__disclosure"
                    aria-hidden="true"
                    onClick={(event) => {
                      event.stopPropagation();
                      setExpanded(node.key, !isExpanded);
                    }}
                  >
                    <Icon name={isExpanded ? 'chevron-down' : 'chevron-right'} size={16} />
                  </span>
                ) : (
                  <span className="subagent-tree__branch-tick" aria-hidden="true" />
                )}

                <span
                  className={`subagent-tree__dot subagent-tree__dot--${status.tier}`}
                  aria-hidden="true"
                />

                <span className="subagent-tree__meta">
                  <span className="subagent-tree__title">{nodeTitle(node.agent)}</span>
                  <span className="subagent-tree__subtitle tnum">
                    {subtitleParts.join(' · ')}
                  </span>
                </span>

                <span
                  className={['subagent-tree__cost', 'tnum', nodeCost.unpriced ? 'is-unpriced' : ''].filter(Boolean).join(' ')}
                >
                  {nodeCost.text}
                </span>
              </span>
            </li>
          );
        })}
      </ul>

      {(foldedReadsCount > 0 || onToggleFoldedReads) && (
        <div className="subagent-tree__retention" data-testid="subagent-tree-retention">
          <div className="subagent-tree__retention-row">
            <span className="subagent-tree__retention-copy tnum">
              {foldedReadsCount > 0
                ? `${foldedReadsCount} verbose reads folded — ${isFoldedExpanded ? 'expanded' : 'expand'}`
                : '0 verbose reads folded'}
            </span>
            {foldedReadsCount > 0 && (
              <Button
                variant="secondary"
                size="sm"
                aria-expanded={isFoldedExpanded}
                data-testid="subagent-tree-folded-toggle"
                onClick={handleToggleFolded}
              >
                {isFoldedExpanded ? 'Collapse' : 'Expand'}
              </Button>
            )}
          </div>
          <span className="subagent-tree__retention-note">
            0 silently dropped events · retention explicit
          </span>
        </div>
      )}
    </section>
  );
}
