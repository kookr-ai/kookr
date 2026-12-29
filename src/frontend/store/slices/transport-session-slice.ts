import type { AgentState } from '../../../shared/protocol.js';
import type { FocusZone, NarrowTab, TransportSessionSlice, StoreGet, StoreSet } from '../store-types.js';
import { SEVERITY_ORDER } from '../store-types.js';
import { loadSTTLanguage, saveSTTLanguage } from '../stt-language.js';
import { mergeActivityAgent } from '../activity-history.js';
import { firstReadyKookrSTTEndpoint } from '../../../shared/contracts/speech.js';
import {
  DASHBOARD_TASK_QUERY,
  parseDashboardTaskId,
  stripDashboardTaskQuery,
} from '../../../shared/dashboard-task-url.js';
import { clearSelectedTask, loadSelectedTask } from '../selected-task-storage.js';
import { loadDeployIntentActive, saveDeployIntent } from '../deploy-intent-storage.js';
import { withSelectionTransitionSource } from '../../selection-transition-recorder.js';
import { tabAfterTaskSwitch } from '../tab-after-task-switch.js';
import { QUOTA_NO_HEADROOM_UTILIZATION } from '../../../shared/quota-headroom-admission.js';

/**
 * Minimum gap between `lastInboundAt` stamps (#2803). The freshness banner is
 * minute-grained, so sub-second precision buys nothing — coalescing stamps here
 * keeps a high-throughput stream (e.g. streaming terminal output) from writing
 * the store and re-rendering ConnectionBanner on every single frame.
 */
export const INBOUND_STAMP_THROTTLE_MS = 1_000;

function isTerminalTaskStatus(status: AgentState['taskStatus']): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'terminated';
}

function isUserDismissedTaskStatus(status: AgentState['taskStatus']): boolean {
  return status === 'completed' || status === 'cancelled';
}

function isActionableFinding(agent: AgentState): boolean {
  return (
    agent.anomaly !== null
    && !agent.snoozedUntil
    && !agent.suppressed
    && agent.taskStatus !== 'pending'
    && !isTerminalTaskStatus(agent.taskStatus)
  );
}

function nextActionableFindingId(agents: AgentState[], excludingAgentId: string): string | null {
  const findings = agents
    .filter((agent) => agent.agentId !== excludingAgentId && isActionableFinding(agent))
    .sort((left, right) => SEVERITY_ORDER[left.anomaly!.severity] - SEVERITY_ORDER[right.anomaly!.severity]);

  return findings[0]?.agentId ?? null;
}

function findAgent(
  agents: readonly AgentState[],
  selectedAgentId: string,
  selectedTaskId: string | null,
): AgentState | undefined {
  return selectedTaskId
    ? agents.find((agent) => agent.agentId === selectedAgentId && agent.taskId === selectedTaskId)
    : agents.find((agent) => agent.agentId === selectedAgentId);
}

function selectedAgentUpdateAfterServerState(
  selectedAgentId: string | null,
  selectedTaskId: string | null,
  previousAgents: AgentState[],
  nextAgents: AgentState[],
  archivedAgents: readonly AgentState[],
  currentTab: NarrowTab,
): { selectedAgentId?: string | null; selectedTaskId?: string | null; selectedAgentSource?: 'manual'; focusZone?: FocusZone; respondAllAgentIds?: null; leftPane?: 'activity'; narrowTab?: NarrowTab; shortcutsArmed?: false } {
  if (!selectedAgentId) return {};

  const previousSelected = findAgent(previousAgents, selectedAgentId, selectedTaskId);
  let nextSelected = findAgent(nextAgents, selectedAgentId, selectedTaskId);
  // A queued or starting row's `pending-<taskId>` id is replaced by the session
  // id once the agent is ready: the selection follows the task.
  let handover: { selectedAgentId: string; selectedAgentSource: 'manual' } | undefined;
  if (!nextSelected && selectedTaskId && selectedAgentId === `pending-${selectedTaskId}`) {
    nextSelected = nextAgents.find((agent) => agent.taskId === selectedTaskId);
    if (nextSelected) handover = { selectedAgentId: nextSelected.agentId, selectedAgentSource: 'manual' };
  }
  if (!nextSelected) {
    // An archive-only row is not in the live snapshot. Keep the selection so a
    // refresh cannot yank the user off older history they just opened.
    if (findAgent(archivedAgents, selectedAgentId, selectedTaskId)) return {};
    // Server evicted the agent. Tag as 'manual' so the engagement guard isn't
    // confused into thinking the (now null) selection is an auto-advance landing.
    return { selectedAgentId: null, selectedTaskId: null, selectedAgentSource: 'manual', focusZone: 'none', respondAllAgentIds: null };
  }

  if (
    previousSelected
    && !isUserDismissedTaskStatus(previousSelected.taskStatus)
    && isUserDismissedTaskStatus(nextSelected.taskStatus)
  ) {
    const nextAgentId = nextActionableFindingId(nextAgents, selectedAgentId);
    const nextAgent = nextAgentId ? nextAgents.find((agent) => agent.agentId === nextAgentId) : null;
    return {
      selectedAgentId: nextAgentId,
      selectedTaskId: nextAgent?.taskId ?? null,
      selectedAgentSource: 'manual',
      ...(nextAgentId ? {} : { focusZone: 'none' as const }),
      respondAllAgentIds: null,
      ...tabAfterTaskSwitch(currentTab),
      shortcutsArmed: false,
    };
  }

  return handover ?? {};
}

function consumeDashboardTaskIdFromWindow(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const search = window.location.search;
    const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
    if (!params.has(DASHBOARD_TASK_QUERY)) return parseDashboardTaskId(search);
    const next = stripDashboardTaskQuery(
      `${window.location.pathname}${window.location.search}${window.location.hash}`,
    );
    window.history.replaceState(window.history.state, '', next);
    return parseDashboardTaskId(search);
  } catch {
    return null;
  }
}

function selectionFromTaskId(nextAgents: AgentState[], taskId: string, currentTab: NarrowTab): {
  selectedAgentId: string;
  selectedTaskId: string | null;
  selectedAgentSource: 'manual';
  respondAllAgentIds: null;
  leftPane: 'activity';
  narrowTab: NarrowTab;
  shortcutsArmed: false;
} | null {
  const matched = nextAgents.find((agent) => agent.taskId === taskId);
  if (!matched) return null;
  return {
    selectedAgentId: matched.agentId,
    selectedTaskId: matched.taskId ?? null,
    selectedAgentSource: 'manual',
    respondAllAgentIds: null,
    ...tabAfterTaskSwitch(currentTab),
    shortcutsArmed: false,
  };
}

function selectedAgentRestoreAfterFirstSnapshot(
  agentsHydrated: boolean,
  selectedAgentId: string | null,
  nextAgents: AgentState[],
  deepLinkTaskId: string | null,
  currentTab: NarrowTab,
): {
  update: {
    selectedAgentId?: string | null;
    selectedTaskId?: string | null;
    selectedAgentSource?: 'manual';
    focusZone?: FocusZone;
    respondAllAgentIds?: null;
    leftPane?: 'activity';
    narrowTab?: NarrowTab;
    shortcutsArmed?: false;
  };
  missed: boolean;
} {
  if (agentsHydrated) return { update: {}, missed: false };
  if (selectedAgentId) return { update: {}, missed: false };

  if (deepLinkTaskId) {
    const linked = selectionFromTaskId(nextAgents, deepLinkTaskId, currentTab);
    if (linked) return { update: linked, missed: false };
    // Unknown id: ignore it and fall through to the stored last selection.
  }

  const stored = loadSelectedTask();
  if (!stored) return { update: {}, missed: false };

  const restored = (
    stored.taskId
      ? nextAgents.find((agent) => agent.taskId === stored.taskId)
      : undefined
  ) ?? (
    stored.agentId
      ? nextAgents.find((agent) => agent.agentId === stored.agentId)
      : undefined
  );

  if (!restored) {
    clearSelectedTask();
    return {
      update: {
        selectedAgentId: null,
        selectedTaskId: null,
        selectedAgentSource: 'manual',
        focusZone: 'none',
        respondAllAgentIds: null,
      },
      missed: true,
    };
  }

  return {
    update: {
      selectedAgentId: restored.agentId,
      selectedTaskId: restored.taskId ?? null,
      selectedAgentSource: 'manual',
      respondAllAgentIds: null,
      ...tabAfterTaskSwitch(currentTab),
      shortcutsArmed: false,
    },
    missed: false,
  };
}

export function createTransportSessionSlice(set: StoreSet, get: StoreGet): TransportSessionSlice {
  return {
    agents: [],
    agentsHydrated: false,
    connected: false,
    lastInboundAt: null,
    // Hydrate sticky intent so a remount mid-prod:update still shows redeploy copy.
    deploying: loadDeployIntentActive(),
    terminalOutput: {},
    serverCwd: '',
    availableAgentTypes: [],
    defaultAgentType: 'claude-code',
    roundRobinIndex: 0,
    quotaHeadroomThreshold: QUOTA_NO_HEADROOM_UTILIZATION,
    buildInfo: null,
    serverStartedAt: null,
    playbooks: [],
    playbooksLoading: false,
    playbooksLastFetchedAt: 0,
    playbooksLastFetchedCwd: '',
    hostCapabilities: {},
    playbooksCheckoutMissing: null,
    sttUrl: '',
    ttsUrl: '',
    speechCapabilities: null,
    activeSTTInputId: null,
    sttLanguage: loadSTTLanguage(),
    totalSpendUsd: 0,
    maxActiveTasks: 0,
    bypassAllPermissions: false,
    drainStatus: { accepting: true, draining: false },
    safeMode: { engaged: false },
    coordinator: null,
    dashboardSelection: { selectedTaskId: null, selectedSessionId: null, selectionVersion: 0 },
    taskRelations: [],
    relationFilter: { mode: 'off', rootTaskId: null },
    setRelationFilter: (filter) => set(() => ({ relationFilter: filter })),

    handleSnapshot: (agents, serverCwd, build, serverStartedAt, sttEnabled, sttUrl, totalSpendUsd, achievements, availableAgentTypes, defaultAgentType, workspaceEnabled, sweepRunning, maxActiveTasks, speechCapabilities, coordinator, ttsUrl, bypassAllPermissions, drainStatus, sweepProgress) => {
      let restoreMissed = false;
      // Consume `?task=` outside the Zustand updater so a double recipe run
      // cannot strip the query on the first pass and restore last-selected
      // on the second. Only the first hydration reads the deep link.
      const deepLinkTaskId = get().agentsHydrated ? null : consumeDashboardTaskIdFromWindow();
      withSelectionTransitionSource({ source: 'selectedAgentUpdateAfterServerState', reason: 'snapshot_reconcile' }, () => {
        set((prev) => {
          const previousByKey = new Map(prev.agents.map((agent) => [`${agent.agentId}:${agent.taskId ?? ''}`, agent]));
          const previousById = new Map(prev.agents.map((agent) => [agent.agentId, agent]));
          const mergedAgents = agents.map((agent) => (
            mergeActivityAgent(
              previousByKey.get(`${agent.agentId}:${agent.taskId ?? ''}`) ?? (!agent.taskId ? previousById.get(agent.agentId) : undefined),
              agent,
            )
          ));
          const descriptorSttUrl = firstReadyKookrSTTEndpoint(speechCapabilities);
          const nextSttUrl = sttEnabled && sttUrl ? sttUrl : descriptorSttUrl;
          const restoredSelection = selectedAgentRestoreAfterFirstSnapshot(
            prev.agentsHydrated,
            prev.selectedAgentId,
            mergedAgents,
            deepLinkTaskId,
            prev.narrowTab,
          );
          restoreMissed = restoredSelection.missed;
          return {
            agents: mergedAgents,
            ...selectedAgentUpdateAfterServerState(prev.selectedAgentId, prev.selectedTaskId, prev.agents, mergedAgents, prev.archivedAgents, prev.narrowTab),
            ...restoredSelection.update,
            agentsHydrated: true,
            ...(serverCwd !== undefined ? { serverCwd } : {}),
            ...(availableAgentTypes !== undefined ? { availableAgentTypes } : {}),
            ...(defaultAgentType !== undefined ? { defaultAgentType } : {}),
            ...(build !== undefined ? { buildInfo: build } : {}),
            ...(serverStartedAt !== undefined ? { serverStartedAt } : {}),
            // A new server boot restarts its schedule revision counter at 1, so a
            // revision kept from the previous boot would drop every fresh push
            // (issue #4359).
            ...(serverStartedAt !== undefined && prev.serverStartedAt !== null && serverStartedAt !== prev.serverStartedAt
              ? { scheduleRevision: 0 }
              : {}),
            ...(nextSttUrl ? { sttUrl: nextSttUrl } : {}),
            ...(ttsUrl !== undefined ? { ttsUrl } : {}),
            ...(speechCapabilities !== undefined ? { speechCapabilities } : {}),
            ...(totalSpendUsd !== undefined ? { totalSpendUsd } : {}),
            ...(achievements !== undefined ? { achievements } : {}),
            ...(workspaceEnabled !== undefined ? { workspaceEnabled } : {}),
            ...(sweepRunning !== undefined ? {
              sweepRunning,
              ...(sweepRunning ? {} : { sweepProgress: null }),
            } : {}),
            ...(sweepProgress !== undefined ? {
              sweepProgress: {
                ...sweepProgress,
                projectStatuses: { [sweepProgress.projectId]: sweepProgress.status },
              },
            } : {}),
            ...(maxActiveTasks !== undefined ? { maxActiveTasks } : {}),
            bypassAllPermissions: bypassAllPermissions === true,
            ...(drainStatus !== undefined ? { drainStatus } : {}),
            ...(coordinator !== undefined ? { coordinator } : {}),
          };
        });
      });
      if (restoreMissed) {
        get().handleAlert('workspace', 'Previously watched task finished or was removed.', 'info');
      }
    },

    handleUpdate: (agentId, state) => {
      withSelectionTransitionSource({ source: 'selectedAgentUpdateAfterServerState', reason: 'agent_update_reconcile' }, () => {
        set((prev) => {
          const agents = prev.agents.map((agent) => (
            agent.agentId === agentId && (!state.taskId || agent.taskId === state.taskId)
              ? mergeActivityAgent(agent, state)
              : agent
          ));
          return {
            agents,
            ...selectedAgentUpdateAfterServerState(prev.selectedAgentId, prev.selectedTaskId, prev.agents, agents, prev.archivedAgents, prev.narrowTab),
          };
        });
      });
    },

    handleDelta: (delta) => {
      withSelectionTransitionSource({ source: 'selectedAgentUpdateAfterServerState', reason: 'delta_reconcile' }, () => {
        set((prev) => {
          const removed = new Set(delta.agents?.removed ?? []);
          const upserts = delta.agents?.upserts ?? [];
          const byKey = new Map<string, AgentState>();
          for (const agent of prev.agents) {
            const key = `${agent.agentId}:${agent.taskId ?? ''}`;
            if (!removed.has(key)) byKey.set(key, agent);
          }
          for (const incoming of upserts) {
            const key = `${incoming.agentId}:${incoming.taskId ?? ''}`;
            byKey.set(key, mergeActivityAgent(byKey.get(key), incoming));
          }
          // Preserve prior order for survivors; append brand-new upserts at end.
          const agents: AgentState[] = [];
          const seen = new Set<string>();
          for (const agent of prev.agents) {
            const key = `${agent.agentId}:${agent.taskId ?? ''}`;
            if (removed.has(key) || seen.has(key)) continue;
            const next = byKey.get(key);
            if (next) {
              agents.push(next);
              seen.add(key);
            }
          }
          for (const incoming of upserts) {
            const key = `${incoming.agentId}:${incoming.taskId ?? ''}`;
            if (seen.has(key)) continue;
            const next = byKey.get(key);
            if (next) {
              agents.push(next);
              seen.add(key);
            }
          }

          const aggregates = delta.aggregates ?? {};
          return {
            agents,
            ...selectedAgentUpdateAfterServerState(prev.selectedAgentId, prev.selectedTaskId, prev.agents, agents, prev.archivedAgents, prev.narrowTab),
            ...(delta.taskRelations !== undefined ? { taskRelations: delta.taskRelations } : {}),
            ...(aggregates.totalSpendUsd !== undefined ? { totalSpendUsd: aggregates.totalSpendUsd } : {}),
            ...(aggregates.maxActiveTasks !== undefined ? { maxActiveTasks: aggregates.maxActiveTasks } : {}),
            ...(aggregates.drainStatus !== undefined ? { drainStatus: aggregates.drainStatus } : {}),
            ...(aggregates.coordinator !== undefined ? { coordinator: aggregates.coordinator } : {}),
            ...(aggregates.achievements !== undefined ? { achievements: aggregates.achievements } : {}),
            ...(aggregates.achievementCounters !== undefined
              ? { achievementCounters: aggregates.achievementCounters }
              : {}),
            ...(aggregates.achievementStreak !== undefined
              ? { achievementStreak: aggregates.achievementStreak }
              : {}),
            ...(aggregates.bypassAllPermissions !== undefined
              ? { bypassAllPermissions: aggregates.bypassAllPermissions === true }
              : {}),
          };
        });
      });
    },

    handlePlaybooks: (playbooks, cwd, capabilities, checkoutMissing) => {
      set({
        playbooks,
        hostCapabilities: capabilities ?? {},
        // Reset on every list so a notice never leaks across projects.
        playbooksCheckoutMissing: checkoutMissing ?? null,
        playbooksLoading: false,
        playbooksLastFetchedAt: Date.now(),
        playbooksLastFetchedCwd: cwd,
      });
    },

    setConnected: (connected) => {
      set({ connected });
    },

    recordInboundReceived: (at) => {
      const stamp = at ?? Date.now();
      const prev = get().lastInboundAt;
      // Coalesce sub-second bursts: skip the write entirely (no set() → no
      // subscriber notification) when the last stamp is younger than the
      // throttle window. A reconnect always has a much larger gap, so the first
      // post-reconnect frame still stamps immediately.
      if (prev !== null && stamp - prev < INBOUND_STAMP_THROTTLE_MS) return;
      set({ lastInboundAt: stamp });
    },

    setDeploying: (deploying, preDeployCommit) => {
      saveDeployIntent(deploying, { preDeployCommit });
      set({ deploying });
    },

    handleDashboardSelection: (selection) => {
      withSelectionTransitionSource({ source: 'handleDashboardSelection', reason: 'server_dashboard_selection' }, () => {
        const prev = get();
        // An echo of the task already on screen leaves the tab alone; moving to
        // another task follows the same tab rule as every other selection path.
        // A missing task id on either side matches any task of that session,
        // as in `findAgent`.
        const nextTaskId = selection.selectedTaskId ?? null;
        const movesToAnotherTask = selection.selectedSessionId !== undefined
          && selection.selectedSessionId !== null
          && (selection.selectedSessionId !== prev.selectedAgentId
            || (nextTaskId !== null && prev.selectedTaskId !== null && nextTaskId !== prev.selectedTaskId));
        set({
          dashboardSelection: selection,
          ...(selection.selectedSessionId !== undefined
            ? {
                selectedAgentId: selection.selectedSessionId,
                selectedTaskId: selection.selectedTaskId,
                selectedAgentSource: 'manual' as const,
                ...(selection.selectedSessionId === null ? { focusZone: 'none' as const } : {}),
                ...(movesToAnotherTask ? tabAfterTaskSwitch(prev.narrowTab) : {}),
              }
            : {}),
        });
      });
    },

    setTerminalOutput: (agentId, output) => {
      set((prev) => ({
        terminalOutput: { ...prev.terminalOutput, [agentId]: output },
      }));
    },

    setPlaybooksLoading: (loading) => {
      set({ playbooksLoading: loading });
    },

    setActiveSTTInput: (id) => {
      set({ activeSTTInputId: id });
    },

    setSTTLanguage: (language) => {
      saveSTTLanguage(language);
      set({ sttLanguage: language });
    },
  };
}
