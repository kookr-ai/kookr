import React, { useEffect, useState } from 'react';
import type { AgentState } from '../../shared/protocol.js';
import { agentProviderPresentation } from '../presentation.js';

/** "Starting Claude Code · 15 s", counting up each second from the start of this launch attempt. */
export function StartingStatus({ agent }: { agent: AgentState }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const startedMs = Date.parse(agent.launchStartedAt ?? '');
  // Clamped: the server's clock may be slightly ahead of the browser's.
  const seconds = Number.isFinite(startedMs) ? Math.max(0, Math.floor((now - startedMs) / 1000)) : 0;
  const name = agent.agentType ? agentProviderPresentation(agent.agentType).label : 'agent';
  return <span className="starting-status">Starting {name} · {seconds} s</span>;
}
