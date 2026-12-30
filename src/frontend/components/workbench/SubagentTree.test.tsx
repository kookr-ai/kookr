// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentState, TaskRelation } from '../../../shared/protocol.js';
import { SubagentTree, buildSubagentTree, computeTreeCostRollup } from './SubagentTree.js';

function makeAgent(overrides: Partial<AgentState> & { agentId: string }): AgentState {
  return {
    events: [],
    anomaly: null,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = null;
});

afterEach(() => {
  act(() => root?.unmount());
  container.remove();
});

function renderTree(props: React.ComponentProps<typeof SubagentTree>): void {
  root = createRoot(container);
  act(() => {
    root!.render(<SubagentTree {...props} />);
  });
}

function makeUsage(costUsd: number) {
  return {
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd,
  };
}

describe('buildSubagentTree & computeTreeCostRollup', () => {
  test('builds parent -> child hierarchy from parentTaskId, childTaskIds, and taskRelations without cycles', () => {
    const rootAgent = makeAgent({
      agentId: 'a-root',
      taskId: 't-root',
      taskName: 'Root orchestrator',
      childTaskIds: ['t-c1', 't-root'], // includes self-loop
      tokenUsage: makeUsage(4.0),
    });
    const child1 = makeAgent({
      agentId: 'a-c1',
      taskId: 't-c1',
      taskName: 'Child one',
      parentTaskId: 't-root',
      childTaskIds: ['t-root', 't-gc1'], // includes back-edge cycle
      tokenUsage: makeUsage(2.5),
    });
    const grandchild = makeAgent({
      agentId: 'a-gc1',
      taskId: 't-gc1',
      taskName: 'Grandchild one',
      tokenUsage: makeUsage(1.25),
    });
    const relationChild = makeAgent({
      agentId: 'a-c2',
      taskId: 't-c2',
      taskName: 'Relation child',
      tokenUsage: makeUsage(0.75),
    });
    const taskRelations: TaskRelation[] = [
      {
        id: 'rel-1',
        sourceTaskId: 't-c2',
        targetTaskId: 't-root',
        type: 'spawned_by',
        confidence: 1,
        source: 'kookr-spawn',
        evidence: [],
        createdAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
        lifecycle: 'active',
      },
      {
        // Cycle back into root must not duplicate or loop
        id: 'rel-cycle',
        sourceTaskId: 't-root',
        targetTaskId: 't-c2',
        type: 'spawned_by',
        confidence: 1,
        source: 'kookr-spawn',
        evidence: [],
        createdAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
        lifecycle: 'active',
      },
    ];

    const tree = buildSubagentTree(rootAgent, [child1, grandchild, relationChild], taskRelations);
    expect(tree.level).toBe(1);
    expect(tree.children.map((c) => c.agent.taskId)).toEqual(['t-c1', 't-c2']);
    expect(tree.children[0]!.children.map((c) => c.agent.taskId)).toEqual(['t-gc1']);
    expect(tree.children[0]!.children[0]!.level).toBe(3);

    const rollup = computeTreeCostRollup(tree);
    expect(rollup).toMatchObject({
      totalUsd: 8.5,
      pricedCount: 4,
      unpricedCount: 0,
      isPartial: false,
      label: '$8.50',
    });
  });

  test('marks rolled-up cost partial or unpriced when any node lacks tokenUsage.costUsd', () => {
    const rootAgent = makeAgent({
      agentId: 'a-root',
      taskId: 't-root',
      childTaskIds: ['t-unpriced'],
      tokenUsage: makeUsage(3.2),
    });
    const unpricedChild = makeAgent({
      agentId: 'a-u',
      taskId: 't-unpriced',
      parentTaskId: 't-root',
    });

    const partial = computeTreeCostRollup(buildSubagentTree(rootAgent, [unpricedChild]));
    expect(partial.isPartial).toBe(true);
    expect(partial.label).toBe('$3.20~ partial');
    expect(partial.unpricedCount).toBe(1);

    const fullyUnpriced = computeTreeCostRollup(buildSubagentTree(makeAgent({ agentId: 'only', taskId: 't-only' }), []));
    expect(fullyUnpriced.label).toBe('unpriced');
    expect(fullyUnpriced.label).not.toContain('$0.00');
  });
});

describe('SubagentTree component', () => {
  test('renders semantic role="tree" / role="treeitem" with roving tabindex and keyboard navigation', () => {
    const rootAgent = makeAgent({
      agentId: 'a-root',
      taskId: 't-root',
      taskName: 'Fleet AI review',
      gitBranch: 'main',
      childTaskIds: ['t-c1', 't-c2'],
      tokenUsage: makeUsage(4.1),
      lastEventSeq: 120,
    });
    const child1 = makeAgent({
      agentId: 'a-c1',
      taskId: 't-c1',
      taskName: 'Wave 0 PPO fixer',
      gitBranch: 'wave0',
      parentTaskId: 't-root',
      taskStatus: 'completed',
      tokenUsage: makeUsage(2.0),
    });
    const child2 = makeAgent({
      agentId: 'a-c2',
      taskId: 't-c2',
      taskName: 'Clean-core PPO',
      gitBranch: 'fast',
      parentTaskId: 't-root',
    });
    const onSelectTask = vi.fn();
    const onToggleFoldedReads = vi.fn();

    renderTree({
      rootAgent,
      allAgents: [child1, child2],
      selectedTaskId: 't-c1',
      foldedReadsCount: 702,
      onToggleFoldedReads,
      onSelectTask,
    });

    const tree = container.querySelector('[role="tree"]');
    expect(tree).not.toBeNull();
    expect(container.querySelector('[data-testid="subagent-tree-rollup-cost"]')?.textContent).toBe('$6.10~ partial');

    const rootItem = container.querySelector<HTMLLIElement>('[data-testid="subagent-treeitem-t-root"]')!;
    const child1Item = container.querySelector<HTMLLIElement>('[data-testid="subagent-treeitem-t-c1"]')!;
    const child2Item = container.querySelector<HTMLLIElement>('[data-testid="subagent-treeitem-t-c2"]')!;

    expect(rootItem.getAttribute('aria-level')).toBe('1');
    expect(rootItem.getAttribute('aria-expanded')).toBe('true');
    expect(child1Item.getAttribute('aria-level')).toBe('2');
    expect(child1Item.getAttribute('aria-selected')).toBe('true');
    expect(child2Item.textContent).toContain('unpriced');
    expect(child2Item.textContent).not.toContain('$0.00');

    // Focus root, collapse with ArrowLeft, re-expand with ArrowRight, move with ArrowDown, select with Enter
    act(() => {
      rootItem.focus();
      rootItem.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(rootItem.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(1);

    act(() => {
      rootItem.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(rootItem.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(3);

    // Re-query after collapse/re-expand remounts child nodes
    const expandedChild1 = container.querySelector<HTMLLIElement>('[data-testid="subagent-treeitem-t-c1"]')!;
    const expandedChild2 = container.querySelector<HTMLLIElement>('[data-testid="subagent-treeitem-t-c2"]')!;

    act(() => {
      rootItem.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(expandedChild1);

    act(() => {
      expandedChild1.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onSelectTask).toHaveBeenCalledWith('a-c1', 't-c1');

    act(() => {
      expandedChild1.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(document.activeElement).toBe(expandedChild2);

    act(() => {
      expandedChild2.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    });
    expect(onSelectTask).toHaveBeenCalledWith('a-c2', 't-c2');

    // Retention chip toggle
    const retention = container.querySelector('[data-testid="subagent-tree-retention"]')!;
    expect(retention.textContent).toContain('702 verbose reads folded');
    const toggle = container.querySelector<HTMLButtonElement>('[data-testid="subagent-tree-folded-toggle"]')!;
    expect(toggle.textContent).toBe('Expand');
    act(() => toggle.click());
    expect(onToggleFoldedReads).toHaveBeenCalledWith(true);
    expect(toggle.textContent).toBe('Collapse');
  });
});
