// @vitest-environment happy-dom

/**
 * Issue #4359: the workspace panel shows a loading state while it waits for
 * the server's reply. A request that could not be sent gets no reply, so the
 * panel must not stay loading.
 */
import React from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createKookrStore, useKookrStore } from '../store/useStore.js';
import { ContributionWorkspace } from './ContributionWorkspace.js';

function syncGlobalStore() {
  const freshState = createKookrStore().getState();
  useKookrStore.setState(Object.fromEntries(
    Object.entries(freshState).filter(([, value]) => typeof value !== 'function'),
  ));
}

describe('ContributionWorkspace loading state', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    document.body.innerHTML = '';
    syncGlobalStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    syncGlobalStore();
    container.remove();
  });

  function mount(send: (msg: unknown) => boolean): void {
    act(() => {
      root.render(<ContributionWorkspace send={send} projectId="github.com/acme/repo" onClose={() => {}} />);
    });
  }

  test('a view request that could not be sent does not leave the panel loading', () => {
    const send = vi.fn(() => false);
    mount(send);

    expect(send).toHaveBeenCalledWith({ type: 'workspace:getView', projectId: 'github.com/acme/repo' });
    expect(useKookrStore.getState().workspaceLoading).toBe(false);
  });

  test('a sent view request shows loading until the reply arrives', () => {
    const send = vi.fn(() => true);
    mount(send);

    expect(send).toHaveBeenCalledWith({ type: 'workspace:getView', projectId: 'github.com/acme/repo' });
    expect(useKookrStore.getState().workspaceLoading).toBe(true);
  });

  test('a cleanup detail request that could not be sent clears workspaceCleanupDetailLoading', () => {
    useKookrStore.getState().handleWorkspaceView({
      projectId: 'github.com/acme/repo',
      displayName: 'acme/repo',
      repoPath: '/tmp/repo',
      policy: 'safe',
      candidates: [{
        worktreePath: '/tmp/repo-wt',
        branch: 'feat/test',
        classification: 'safe',
        reasonCode: 'merged',
        capabilities: {
          canSafeRemove: true,
          canRemovePathKeepBranch: true,
          canRemoveAndDeleteBranch: true,
          requiresRiskAcceptance: false,
          defaultActionLabel: 'Review cleanup',
          riskSummary: 'Safe to remove',
        },
      }],
      recentAttempts: [],
      activeLeases: [],
    } as never);
    const send = vi.fn(() => false);
    mount(send);

    const reviewBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      /review/i.test(b.textContent ?? ''),
    );
    expect(reviewBtn).toBeDefined();
    act(() => { reviewBtn!.click(); });

    expect(send).toHaveBeenCalledWith({
      type: 'workspace:getCleanupDetail',
      projectId: 'github.com/acme/repo',
      worktreePath: '/tmp/repo-wt',
    });
    expect(useKookrStore.getState().workspaceCleanupDetailLoading).toBe(false);
  });

  test('clearWorkspaceView resets workspaceLoading', () => {
    useKookrStore.getState().setWorkspaceLoading(true);
    useKookrStore.getState().clearWorkspaceView();
    expect(useKookrStore.getState().workspaceLoading).toBe(false);
  });
});
