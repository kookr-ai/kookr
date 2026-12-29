import React from 'react';
import type { AgentState } from '../../../shared/protocol.js';
import { track } from '../../telemetry.js';
import { useKookrStore } from '../../store/useStore.js';
import { StartingStatus } from '../StartingStatus.js';
import { agentProjectLabel } from './shared.js';
import { RailRowSelectionTarget } from './RailRowSelectionTarget.js';

/**
 * Working-list card for a task whose agent is still booting. It has no reply,
 * snooze or report actions: there is no session to apply them to.
 */
export function StartingRow({ agent, selected }: { agent: AgentState; selected: boolean }) {
  const projectLabelText = agentProjectLabel(agent);
  function select() {
    track({ type: 'agent_clicked', agentId: agent.agentId, source: 'healthy_row', anomalyType: null });
    useKookrStore.getState().selectAgent(agent.agentId, agent.taskId);
  }
  return (
    <div className={`healthy-row starting-row${selected ? ' selected' : ''}`} onClick={select}>
      <RailRowSelectionTarget label={agent.taskName ?? agent.agentId} selected={selected} onActivate={select} />
      <div className="healthy-row-name" title={agent.taskName ?? agent.agentId}>
        {agent.taskName ?? agent.agentId}
      </div>
      <div className="healthy-row-meta">
        {projectLabelText && <>{projectLabelText}<span aria-hidden="true">·</span></>}
        <StartingStatus agent={agent} />
      </div>
    </div>
  );
}
