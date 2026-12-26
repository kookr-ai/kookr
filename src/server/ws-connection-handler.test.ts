import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import type { WebSocket } from 'ws';
import type { Actor } from './auth.js';
import type { ClientMessage } from '../shared/protocol.js';
import type { MessageRouterDeps } from './ws.js';
import type { SnapshotPayloadSizeObservation } from './snapshot-payload-size-policy.js';

// Mock the MessageRouter so we can assert the read-only gate never reaches the
// mutation path (handleMessageSafe) for a viewer. handleConnect is a no-op so
// the initial-connection burst doesn't touch real state.
const handleMessageSafe = vi.fn(async () => {});
const handleConnect = vi.fn(() => {});
const routerDeps: MessageRouterDeps[] = [];
vi.mock('./ws.js', () => ({
  MessageRouter: class {
    lastLaunchDuplicate = false;
    private readonly send: MessageRouterDeps['send'];
    constructor(deps: MessageRouterDeps) {
      this.send = deps.send;
      routerDeps.push(deps);
    }
    handleConnect = () => {
      handleConnect();
      this.send({ type: 'snapshot', agents: [], serverCwd: '/repo' });
    };
    // #1754: the resync escape hatch re-bases an owner via this builder.
    buildConnectSnapshot = () => ({ type: 'snapshot', agents: [], serverCwd: '/repo', epoch: 'E1', seq: 7 });
    handleMessageSafe = handleMessageSafe;
  },
}));

// Mock the snapshot/use-case helpers so connection setup and the post-message
// rebroadcast don't require a fully-wired monitor/ledger/etc.
const getProjectSummaries = vi.fn(() => [] as unknown[]);
vi.mock('./use-cases/get-snapshot.js', () => ({
  createSnapshotMessage: () => ({ type: 'snapshot' }),
  getProjectSummaries: (...args: unknown[]) => getProjectSummaries(...(args as [])),
}));

import {
  ALLOWED_VIEWER_INBOUND,
  isAllowedViewerInbound,
  handleWsConnection,
  type WsConnectionDeps,
} from './ws-connection-handler.js';

const OWNER: Actor = { kind: 'owner' };
const VIEWER: Actor = { kind: 'viewer', grantId: 'g1', scope: { kind: 'all' } };
const VIEWER_PROJECTS: Actor = {
  kind: 'viewer',
  grantId: 'gp',
  scope: { kind: 'projects', projectIds: ['github.com/acme/alpha'] },
};

// A representative sample of every category of inbound message: mutations,
// feedback, launches, the inline achievement:* handlers, and read paths. None
// of these are in the (empty) viewer allow-list, so all must be denied a viewer.
const KNOWN_TYPES: ClientMessage['type'][] = [
  'respond', 'respondAll', 'directReply', 'navigate', 'getNext',
  'selectionChanged', 'emptyEnterIntent', 'skip', 'skipAll', 'snooze',
  'cancelSnooze', 'launch', 'launchPlaybook', 'completeTask', 'setTaskFeedback',
  'requestTaskReflect', 'requestTaskSnapshotReflect', 'relaunch', 'cancelTask',
  'reopenTask', 'dismissAgentSignal', 'deleteTask', 'renameTask',
  'setTaskPriority', 'stop', 'reflect', 'listPlaybooks', 'telemetry',
  'setProjectConfig', 'clearCompleted', 'ackTerminatedTask',
  'achievement:reset', 'achievement:setEnabled', 'permissionChoice',
  'rearmCircuitBreaker', 'findingFeedback', 'missedFinding',
  'workspace:getView', 'workspace:getCleanupDetail', 'workspace:cleanupCandidate',
  'workspace:bulkSafeCleanup', 'workspace:runCleanupDiagnostic', 'workspace:sweep',
  'switchClaudeAccount',
];

describe('isAllowedViewerInbound (#806 WS read-only gate)', () => {
  it('allows owners every message type', () => {
    for (const type of KNOWN_TYPES) {
      expect(isAllowedViewerInbound(OWNER, type)).toBe(true);
    }
    // Owners are unaffected even by an unknown/future type.
    expect(isAllowedViewerInbound(OWNER, 'someFutureType' as ClientMessage['type'])).toBe(true);
  });

  it('denies a viewer every known mutating/inline inbound type', () => {
    for (const type of KNOWN_TYPES) {
      expect(isAllowedViewerInbound(VIEWER, type)).toBe(false);
    }
  });

  it('denies a viewer unknown/future types (default-deny)', () => {
    expect(isAllowedViewerInbound(VIEWER, 'someFutureMutation' as ClientMessage['type'])).toBe(false);
  });

  it('viewer allow-list admits only the read-only requestResync escape hatch', () => {
    // Guards against a future edit that widens viewer access by populating the
    // allow-list with a MUTATING type. The only admitted type is the read-only
    // delta-protocol resync request (#1754), which triggers a re-base snapshot
    // back to the requester and mutates no state.
    for (const type of KNOWN_TYPES) {
      expect(ALLOWED_VIEWER_INBOUND.has(type)).toBe(false);
    }
    expect([...ALLOWED_VIEWER_INBOUND]).toEqual(['requestResync']);
  });

  it('allows a viewer to send the read-only requestResync escape hatch (#1754)', () => {
    expect(isAllowedViewerInbound(VIEWER, 'requestResync')).toBe(true);
    expect(isAllowedViewerInbound(VIEWER_PROJECTS, 'requestResync')).toBe(true);
  });

  it('denies the inline achievement:* handlers specifically', () => {
    expect(isAllowedViewerInbound(VIEWER, 'achievement:reset')).toBe(false);
    expect(isAllowedViewerInbound(VIEWER, 'achievement:setEnabled')).toBe(false);
  });
});

// --- Integration: drive the real ws.on('message') gate ---------------------

interface FakeWs {
  readyState: number;
  send: ReturnType<typeof vi.fn>;
  on: (event: string, cb: (...args: unknown[]) => void) => void;
  handlers: Record<string, (...args: unknown[]) => void>;
}

function makeFakeWs(): FakeWs {
  const handlers: Record<string, (...args: unknown[]) => void> = {};
  return {
    readyState: 1,
    send: vi.fn(),
    handlers,
    on(event, cb) {
      handlers[event] = cb;
    },
  };
}

const achievementWatcher = {
  reset: vi.fn(async () => {}),
  setEnabled: vi.fn(() => {}),
  check: vi.fn(() => {}),
  recordResolution: vi.fn(() => {}),
};

function makeDeps(): WsConnectionDeps {
  return {
    achievementWatcher,
    broadcastToAll: vi.fn(),
    broadcastProjectSummaries: vi.fn(),
    githubStateStore: {
      getTaskIdsWithReferences: () => [],
      getTaskState: () => ({ prs: [], issues: [] }),
      getReferences: () => [],
    },
    // The remaining deps are only consumed by the (mocked) MessageRouter and
    // initial-burst helpers, so stubs/undefined are sufficient here.
  } as unknown as WsConnectionDeps;
}

const registrar = { register: vi.fn(), unregister: vi.fn() };

function dispatch(ws: FakeWs, msg: object): Promise<void> {
  return (ws.handlers.message as (data: unknown) => Promise<void>)(
    Buffer.from(JSON.stringify(msg)),
  );
}

describe('handleWsConnection read-only gate (integration)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('viewer achievement:reset is rejected with no state change and no router call', async () => {
    const ws = makeFakeWs();
    const deps = makeDeps();
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER);
    ws.send.mockClear();

    await dispatch(ws, { type: 'achievement:reset' });

    expect(achievementWatcher.reset).not.toHaveBeenCalled();
    expect(handleMessageSafe).not.toHaveBeenCalled();
    // The real "no state change" guarantee: rejection must NOT propagate a
    // snapshot to other clients (achievement:reset's mutation path rebroadcasts).
    expect(deps.broadcastToAll).not.toHaveBeenCalled();
    expect(deps.broadcastProjectSummaries).not.toHaveBeenCalled();
    const sent = ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    expect(sent.some((m) => m.type === 'alert' && /read-only/i.test(m.summary))).toBe(true);
  });

  it('owner requestResync re-bases only the requester with a fresh snapshot (#1754)', async () => {
    const ws = makeFakeWs();
    const deps = makeDeps();
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    ws.send.mockClear();

    await dispatch(ws, { type: 'requestResync', reason: 'seq_gap', haveSeq: 3 });

    // A resync must re-base ONLY the requesting socket — never a fleet-wide
    // rebroadcast — and must not run any router mutation path.
    expect(handleMessageSafe).not.toHaveBeenCalled();
    expect(deps.broadcastToAll).not.toHaveBeenCalled();
    expect(deps.broadcastProjectSummaries).not.toHaveBeenCalled();
    const sent = ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    const snap = sent.find((m) => m.type === 'snapshot');
    expect(snap).toBeTruthy();
    // Stamped with the current stream position from buildConnectSnapshot.
    expect(snap.epoch).toBe('E1');
    expect(snap.seq).toBe(7);
  });

  it('projects viewer requestResync re-bases with a scope-filtered stamped snapshot (#1754)', async () => {
    const ws = makeFakeWs();
    const buildScopedSnapshot = vi.fn((scope: { kind: string }) => ({
      type: 'snapshot', agents: [], serverCwd: '/repo', scopeMark: scope.kind,
    }));
    const deps = {
      ...makeDeps(),
      buildScopedSnapshot,
      getStreamPosition: () => ({ epoch: 'E2', seq: 11 }),
    } as unknown as WsConnectionDeps;
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER_PROJECTS);
    ws.send.mockClear();

    await dispatch(ws, { type: 'requestResync', reason: 'epoch_change', haveSeq: 0 });

    expect(handleMessageSafe).not.toHaveBeenCalled();
    expect(deps.broadcastToAll).not.toHaveBeenCalled();
    const sent = ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    const snap = sent.find((m) => m.type === 'snapshot');
    expect(snap).toBeTruthy();
    // Built from the viewer's OWN scope (scope authority preserved) and stamped.
    expect(buildScopedSnapshot).toHaveBeenCalledWith(VIEWER_PROJECTS.scope);
    expect(snap.epoch).toBe('E2');
    expect(snap.seq).toBe(11);
  });

  it('viewer achievement:setEnabled is rejected (no watcher mutation, alert sent)', async () => {
    const ws = makeFakeWs();
    const deps = makeDeps();
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER);
    ws.send.mockClear();

    await dispatch(ws, { type: 'achievement:setEnabled', enabled: false });

    expect(achievementWatcher.setEnabled).not.toHaveBeenCalled();
    expect(handleMessageSafe).not.toHaveBeenCalled();
    expect(deps.broadcastToAll).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('Read-only'));
  });

  it('viewer mutation (deleteTask) is rejected before the router runs, no broadcast', async () => {
    const ws = makeFakeWs();
    const deps = makeDeps();
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER);
    ws.send.mockClear();

    await dispatch(ws, { type: 'deleteTask', taskId: 't1' });

    expect(handleMessageSafe).not.toHaveBeenCalled();
    expect(deps.broadcastToAll).not.toHaveBeenCalled();
    expect(deps.broadcastProjectSummaries).not.toHaveBeenCalled();
    expect(ws.send).toHaveBeenCalledWith(expect.stringContaining('Read-only'));
  });

  it('owner achievement:setEnabled reaches the inline handler (gate is owner-transparent)', async () => {
    const ws = makeFakeWs();
    handleWsConnection(ws as unknown as WebSocket, registrar, makeDeps(), OWNER);

    await dispatch(ws, { type: 'achievement:setEnabled', enabled: true });

    expect(achievementWatcher.setEnabled).toHaveBeenCalledWith(true);
  });

  it('owner mutation reaches the router (gate is owner-transparent)', async () => {
    const ws = makeFakeWs();
    handleWsConnection(ws as unknown as WebSocket, registrar, makeDeps(), OWNER);

    await dispatch(ws, { type: 'deleteTask', taskId: 't1' });

    expect(handleMessageSafe).toHaveBeenCalledTimes(1);
  });

  it('defaults to owner when no actor is supplied (back-compat)', async () => {
    const ws = makeFakeWs();
    handleWsConnection(ws as unknown as WebSocket, registrar, makeDeps());

    await dispatch(ws, { type: 'deleteTask', taskId: 't1' });

    expect(handleMessageSafe).toHaveBeenCalledTimes(1);
  });

  it('tees lucy_* telemetry events to the Lucy log while the normal telemetry path still runs (#3605)', async () => {
    const ws = makeFakeWs();
    const recordUi = vi.fn();
    const deps = { ...makeDeps(), lucyInteractionLog: { recordSaid: vi.fn(), recordUi, flush: vi.fn() } } as unknown as WsConnectionDeps;
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    const base = { timestamp: '2026-11-11T10:00:00.000Z', sessionId: 's1', platform: 'linux' };
    const ended = { ...base, type: 'lucy_clip_ended', clipId: 'c1', endedBy: 'user_stop', playedMs: 100, totalMs: 1000 };

    await dispatch(ws, { type: 'telemetry', events: [{ ...base, type: 'agent_clicked' }, ended] });

    expect(recordUi).toHaveBeenCalledTimes(1);
    expect(recordUi).toHaveBeenCalledWith('s1', ended);
    expect(handleMessageSafe).toHaveBeenCalledTimes(1);
    expect(achievementWatcher.check).toHaveBeenCalledTimes(2);
  });

  it('records at most 20 lucy_* events per telemetry message', async () => {
    const ws = makeFakeWs();
    const recordUi = vi.fn();
    const deps = { ...makeDeps(), lucyInteractionLog: { recordSaid: vi.fn(), recordUi, flush: vi.fn() } } as unknown as WsConnectionDeps;
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    const base = { timestamp: '2026-11-11T10:00:00.000Z', sessionId: 's1', platform: 'linux' };
    const events = Array.from({ length: 150 }, (_, i) => ({ ...base, type: 'lucy_panel_action', action: 'move', clipId: `c${i}` }));

    await dispatch(ws, { type: 'telemetry', events });

    expect(recordUi).toHaveBeenCalledTimes(20);
    expect(recordUi.mock.calls[19][1]).toMatchObject({ clipId: 'c19' });
    expect(handleMessageSafe).toHaveBeenCalledTimes(1);
  });

  it('a viewer sending lucy_* telemetry writes nothing', async () => {
    const ws = makeFakeWs();
    const recordUi = vi.fn();
    const deps = { ...makeDeps(), lucyInteractionLog: { recordSaid: vi.fn(), recordUi, flush: vi.fn() } } as unknown as WsConnectionDeps;
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER);
    const base = { timestamp: 't', sessionId: 's1', platform: 'linux' };

    await dispatch(ws, { type: 'telemetry', events: [{ ...base, type: 'lucy_panel_action', action: 'move' }] });

    expect(recordUi).not.toHaveBeenCalled();
    expect(handleMessageSafe).not.toHaveBeenCalled();
  });

  it('a recordUi that throws does not break normal telemetry handling', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ws = makeFakeWs();
    const recordUi = vi.fn(() => { throw new Error('disk on fire'); });
    const deps = { ...makeDeps(), lucyInteractionLog: { recordSaid: vi.fn(), recordUi, flush: vi.fn() } } as unknown as WsConnectionDeps;
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    const base = { timestamp: 't', sessionId: 's1', platform: 'linux' };

    await expect(dispatch(ws, {
      type: 'telemetry',
      events: [{ ...base, type: 'lucy_panel_action', action: 'move' }, { ...base, type: 'lucy_panel_action', action: 'enable' }],
    })).resolves.toBeUndefined();

    expect(recordUi).toHaveBeenCalledTimes(2);
    expect(handleMessageSafe).toHaveBeenCalledTimes(1);
  });

  it('a telemetry message with no lucy_* events never calls recordUi', async () => {
    const ws = makeFakeWs();
    const recordUi = vi.fn();
    const deps = { ...makeDeps(), lucyInteractionLog: { recordSaid: vi.fn(), recordUi, flush: vi.fn() } } as unknown as WsConnectionDeps;
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    const base = { timestamp: 't', sessionId: 's1', platform: 'linux' };

    await dispatch(ws, { type: 'telemetry', events: [{ ...base, type: 'agent_clicked' }] });
    await dispatch(ws, { type: 'telemetry', events: [] });

    expect(recordUi).not.toHaveBeenCalled();
    expect(handleMessageSafe).toHaveBeenCalledTimes(2);
  });

  it('telemetry without a Lucy log wired does not throw', async () => {
    const ws = makeFakeWs();
    handleWsConnection(ws as unknown as WebSocket, registrar, makeDeps(), OWNER);
    await expect(dispatch(ws, {
      type: 'telemetry',
      events: [{ type: 'lucy_panel_action', action: 'move', timestamp: 't', sessionId: 's', platform: 'linux' }],
    })).resolves.toBeUndefined();
    expect(handleMessageSafe).toHaveBeenCalledTimes(1);
  });
});

describe('handleWsConnection initial burst (#809 actor-aware)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('owner burst goes through router.handleConnect (unchanged)', () => {
    const ws = makeFakeWs();
    handleWsConnection(ws as unknown as WebSocket, registrar, makeDeps(), OWNER);
    expect(handleConnect).toHaveBeenCalledTimes(1);
  });

  it('viewer burst serves the scoped snapshot from buildScopedSnapshot with the exact projects scope, not handleConnect', () => {
    const ws = makeFakeWs();
    const scoped = { type: 'snapshot', agents: [], serverCwd: '/repo' };
    const buildScopedSnapshot = vi.fn(() => scoped);
    const deps = { ...makeDeps(), buildScopedSnapshot } as unknown as WsConnectionDeps;

    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER_PROJECTS);

    // Single owner of scope filtering — the viewer never goes through the
    // owner's whole-world handleConnect path, and the viewer's exact projects
    // scope is threaded into the factory (not collapsed to `all`).
    expect(handleConnect).not.toHaveBeenCalled();
    expect(buildScopedSnapshot).toHaveBeenCalledWith({
      kind: 'projects',
      projectIds: ['github.com/acme/alpha'],
    });
    const sent = ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    expect(sent).toContainEqual(scoped);
  });

  it('viewer burst threads the viewer scope into getProjectSummaries', () => {
    const ws = makeFakeWs();
    const buildScopedSnapshot = vi.fn(() => ({ type: 'snapshot', agents: [], serverCwd: '/repo' }));
    const deps = { ...makeDeps(), buildScopedSnapshot } as unknown as WsConnectionDeps;

    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER_PROJECTS);

    // The summaries the viewer receives must be built with its scope, never the
    // unscoped owner list.
    expect(getProjectSummaries).toHaveBeenCalledWith(
      expect.objectContaining({ scope: { kind: 'projects', projectIds: ['github.com/acme/alpha'] } }),
    );
  });

  it('viewer without a buildScopedSnapshot factory fails closed: no snapshot and no summaries served', () => {
    const ws = makeFakeWs();
    handleWsConnection(ws as unknown as WebSocket, registrar, makeDeps(), VIEWER);
    expect(handleConnect).not.toHaveBeenCalled();
    // Early-return before any data is built — no scoped snapshot, and the
    // summaries path is not even reached (would otherwise be unscoped/owner data).
    expect(getProjectSummaries).not.toHaveBeenCalled();
    const sent = ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    expect(sent.some((m) => m.type === 'snapshot' || m.type === 'projectSummaries')).toBe(false);
  });

  it('drops inactive /tmp local projects from the owner initial projectSummaries burst (R6-F2)', () => {
    getProjectSummaries.mockReturnValueOnce([
      { project: 'local/tmp', localPath: '/tmp', recentTasks: [] },
      { project: 'local/claude-1000', localPath: '/tmp/claude-1000', recentTasks: [] },
      { project: 'local/active-tmp', localPath: '/tmp/active', recentTasks: [{ taskId: 't1', name: 'n', status: 'inProgress' }] },
      { project: 'github.com/acme/alpha', localPath: null, recentTasks: [] },
    ]);
    const ws = makeFakeWs();
    handleWsConnection(ws as unknown as WebSocket, registrar, makeDeps(), OWNER);
    const sent = ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    const msg = sent.find((m) => m.type === 'projectSummaries');
    expect(msg?.projects.map((p: { project: string }) => p.project)).toEqual([
      'local/active-tmp',
      'github.com/acme/alpha',
    ]);
  });

  it('owner initial snapshot is observed and warned below the hard payload cap', () => {
    const ws = makeFakeWs();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const observations: SnapshotPayloadSizeObservation[] = [];
    const deps = {
      ...makeDeps(),
      snapshotPayloadSizePolicy: {
        warnBytes: 1,
        maxBytes: 1_000_000,
        observe: (observation: SnapshotPayloadSizeObservation) => observations.push(observation),
      },
    } as unknown as WsConnectionDeps;

    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);

    const sent = ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    expect(sent.some((m) => m.type === 'snapshot')).toBe(true);
    expect(observations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        payloadType: 'snapshot',
        scopeKey: 'all',
        action: 'warned',
      }),
    ]));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('outbound snapshot payload exceeds warning threshold'),
      expect.objectContaining({
        payloadType: 'snapshot',
        scopeKey: 'all',
      }),
    );
  });

  it('viewer initial snapshot above the hard payload cap is observed and not sent', () => {
    const ws = makeFakeWs();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const observations: SnapshotPayloadSizeObservation[] = [];
    const scoped = { type: 'snapshot', agents: [], serverCwd: '/repo' };
    const deps = {
      ...makeDeps(),
      buildScopedSnapshot: vi.fn(() => scoped),
      snapshotPayloadSizePolicy: {
        warnBytes: 1,
        maxBytes: 1,
        observe: (observation: SnapshotPayloadSizeObservation) => observations.push(observation),
      },
    } as unknown as WsConnectionDeps;

    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER_PROJECTS);

    const sent = ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    expect(sent.some((m) => m.type === 'snapshot')).toBe(false);
    expect(observations).toEqual(expect.arrayContaining([
      expect.objectContaining({
        payloadType: 'snapshot',
        scopeKey: 'projects:github.com/acme/alpha',
        action: 'dropped',
        maxBytes: 1,
      }),
    ]));
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('outbound snapshot payload exceeds hard cap; dropping frame'),
      expect.objectContaining({
        payloadType: 'snapshot',
        scopeKey: 'projects:github.com/acme/alpha',
        maxBytes: 1,
      }),
    );
  });
});

describe('handleWsConnection — Lucy\'s permission cards on connect (issue #3932)', () => {
  const sentOf = (ws: FakeWs) => ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
  const card = { promptId: 'p1', taskId: 't1', agentId: 'kookr-t1', toolName: 'Bash', command: 'ls', since: 1 };

  it('sends an owner the current cards, with no sentence to say', () => {
    const ws = makeFakeWs();
    const deps = { ...makeDeps(), lucyPermissionCards: () => [card] } as unknown as WsConnectionDeps;
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    expect(sentOf(ws).filter((m) => m.type === 'lucyPermissionCards')).toEqual([{ type: 'lucyPermissionCards', cards: [card], serverNow: expect.any(Number) }]);
  });

  it('never sends them to a viewer', () => {
    const ws = makeFakeWs();
    const list = vi.fn(() => [card]);
    const deps = { ...makeDeps(), lucyPermissionCards: list } as unknown as WsConnectionDeps;
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER);
    expect(sentOf(ws).some((m) => m.type === 'lucyPermissionCards')).toBe(false);
    expect(list).not.toHaveBeenCalled();
  });
});

describe('handleWsConnection — Lucy\'s held launch and action cards on connect (issue #4149)', () => {
  const sentOf = (ws: FakeWs) => ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));
  const held = [{ type: 'lucy_action', conversationId: 'c1', proposal: { id: 'a1' } }];

  it('sends an owner the held cards, as the messages that showed them', () => {
    const ws = makeFakeWs();
    const deps = { ...makeDeps(), lucyHeldCards: () => held } as unknown as WsConnectionDeps;
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    expect(sentOf(ws).filter((m) => m.type === 'lucy_action')).toEqual(held);
  });

  it('never sends them to a viewer', () => {
    const ws = makeFakeWs();
    const list = vi.fn(() => held);
    const deps = { ...makeDeps(), lucyHeldCards: list } as unknown as WsConnectionDeps;
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER);
    expect(sentOf(ws).some((m) => m.type === 'lucy_action')).toBe(false);
    expect(list).not.toHaveBeenCalled();
  });

  it('a failing read of the held cards leaves the connection working', () => {
    const ws = makeFakeWs();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const deps = { ...makeDeps(), lucyHeldCards: () => { throw new Error('boom'); } } as unknown as WsConnectionDeps;
    expect(() => handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER)).not.toThrow();
    warn.mockRestore();
  });
});

describe('handleWsConnection — Claude account registry', () => {
  it('hands the registry loader to the router, which moves tasks between accounts with it (switchClaudeAccount)', () => {
    const loadClaudeAccounts = vi.fn();
    routerDeps.length = 0;
    handleWsConnection(makeFakeWs() as unknown as WebSocket, registrar, { ...makeDeps(), loadClaudeAccounts } as WsConnectionDeps, OWNER);
    expect(routerDeps.at(-1)?.loadClaudeAccounts).toBe(loadClaudeAccounts);
  });
});

describe('handleWsConnection — kookr ask in Lucy\'s panel (operatorAsks / answerAsk)', () => {
  const pendingAsk = {
    id: 'a1b2c3d4e5f6', taskId: 't1', question: 'Ship it?', options: ['Yes', 'No'], allowText: true,
    state: 'pending' as const, createdAt: 1, expiresAt: 2,
  };

  function depsWithAsks(answer = vi.fn(async () => ({ ok: true as const, ask: {} as never }))) {
    const operatorAsks = { list: vi.fn(() => [pendingAsk]), answer };
    return { deps: { ...makeDeps(), operatorAsks } as unknown as WsConnectionDeps, operatorAsks };
  }

  const sentOf = (ws: FakeWs) => ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends an owner the current questions on connect', () => {
    const ws = makeFakeWs();
    const { deps } = depsWithAsks();
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    const asks = sentOf(ws).filter((m) => m.type === 'operatorAsks');
    expect(asks).toEqual([{ type: 'operatorAsks', asks: [pendingAsk], serverNow: expect.any(Number) }]);
  });

  it('keeps wiring the message handlers when building the question list on connect throws', async () => {
    const ws = makeFakeWs();
    const { deps, operatorAsks } = depsWithAsks();
    operatorAsks.list.mockImplementationOnce(() => { throw new Error('damaged asks.json'); });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() => handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER)).not.toThrow();
    expect(sentOf(ws).some((m) => m.type === 'operatorAsks')).toBe(false);
    // The handlers are attached: an answer still gets its reply.
    ws.send.mockClear();
    await dispatch(ws, { type: 'answerAsk', askId: 'a1b2c3d4e5f6', optionIndex: 0 });
    expect(sentOf(ws).some((m) => m.type === 'operatorAskResult' && m.ok === true)).toBe(true);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('never sends the questions to a viewer, even an all-scope one', () => {
    for (const viewer of [VIEWER, VIEWER_PROJECTS]) {
      const ws = makeFakeWs();
      const { deps, operatorAsks } = depsWithAsks();
      handleWsConnection(ws as unknown as WebSocket, registrar, deps, viewer);
      expect(sentOf(ws).some((m) => m.type === 'operatorAsks')).toBe(false);
      expect(operatorAsks.list).not.toHaveBeenCalled();
    }
  });

  it('records an owner\'s answer through the ask service, without the router or a snapshot broadcast', async () => {
    const ws = makeFakeWs();
    const { deps, operatorAsks } = depsWithAsks();
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    ws.send.mockClear();

    // The first button: index 0 must not be mistaken for "no option".
    await dispatch(ws, { type: 'answerAsk', askId: 'a1b2c3d4e5f6', optionIndex: 0 });

    expect(operatorAsks.answer).toHaveBeenCalledWith({ askId: 'a1b2c3d4e5f6', optionIndex: 0 });
    expect(handleMessageSafe).not.toHaveBeenCalled();
    expect(deps.broadcastToAll).not.toHaveBeenCalled();
    expect(sentOf(ws)).toEqual([{ type: 'operatorAskResult', askId: 'a1b2c3d4e5f6', ok: true }]);
  });

  it('passes typed text through and reports a refusal with a fresh list', async () => {
    const ws = makeFakeWs();
    const answer = vi.fn(async () => ({ ok: false as const, reason: 'already_answered' as const }));
    const { deps } = depsWithAsks(answer as never);
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    ws.send.mockClear();

    await dispatch(ws, { type: 'answerAsk', askId: 'a1b2c3d4e5f6', text: 'do both' });

    expect(answer).toHaveBeenCalledWith({ askId: 'a1b2c3d4e5f6', text: 'do both' });
    expect(sentOf(ws)).toEqual([
      { type: 'operatorAskResult', askId: 'a1b2c3d4e5f6', ok: false, reason: 'already_answered' },
      { type: 'operatorAsks', asks: [pendingAsk], serverNow: expect.any(Number) },
    ]);
  });

  it('passes "Don\'t answer" (decline) through to the ask service', async () => {
    const ws = makeFakeWs();
    const answer = vi.fn(async () => ({ ok: true as const, ask: pendingAsk }));
    const { deps } = depsWithAsks(answer as never);
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    ws.send.mockClear();

    await dispatch(ws, { type: 'answerAsk', askId: 'a1b2c3d4e5f6', decline: true });

    expect(answer).toHaveBeenCalledWith({ askId: 'a1b2c3d4e5f6', decline: true });
    expect(sentOf(ws)[0]).toEqual({ type: 'operatorAskResult', askId: 'a1b2c3d4e5f6', ok: true });
  });

  it('refuses a viewer\'s answer before it reaches the ask service', async () => {
    const ws = makeFakeWs();
    const { deps, operatorAsks } = depsWithAsks();
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER);
    ws.send.mockClear();

    await dispatch(ws, { type: 'answerAsk', askId: 'a1b2c3d4e5f6', optionIndex: 0 });

    expect(operatorAsks.answer).not.toHaveBeenCalled();
    expect(sentOf(ws).some((m) => m.type === 'alert' && /read-only/i.test(m.summary))).toBe(true);
    expect(isAllowedViewerInbound(VIEWER, 'answerAsk')).toBe(false);
  });

  it('still replies when recording the answer throws, so the card does not wait for nothing', async () => {
    const ws = makeFakeWs();
    const { deps } = depsWithAsks(vi.fn(async () => { throw new Error('store exploded'); }) as never);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    ws.send.mockClear();

    await dispatch(ws, { type: 'answerAsk', askId: 'a1b2c3d4e5f6', optionIndex: 1 });

    expect(sentOf(ws)).toEqual([
      { type: 'operatorAskResult', askId: 'a1b2c3d4e5f6', ok: false, reason: 'failed' },
      { type: 'operatorAsks', asks: [pendingAsk], serverNow: expect.any(Number) },
    ]);
    warn.mockRestore();
  });

  it('answers "unavailable" when asks are not configured, and rejects a malformed ask id', async () => {
    const ws = makeFakeWs();
    handleWsConnection(ws as unknown as WebSocket, registrar, makeDeps(), OWNER);
    ws.send.mockClear();

    await dispatch(ws, { type: 'answerAsk', askId: 'a1b2c3d4e5f6', optionIndex: 0 });
    expect(sentOf(ws)).toEqual([{ type: 'operatorAskResult', askId: 'a1b2c3d4e5f6', ok: false, reason: 'unavailable' }]);

    ws.send.mockClear();
    await dispatch(ws, { type: 'answerAsk', askId: '../../etc', optionIndex: 0 });
    expect(sentOf(ws).some((m) => m.type === 'alert' && /schema validation/.test(m.summary))).toBe(true);
  });
});

describe('handleWsConnection — the monthly wisdom review (wisdomReview / wisdomReviewRate)', () => {
  const view = { month: '2026-12', state: 'open' as const, items: [{ item: '0123456789abcdef', claim: 'c', applies_when: 'a', fails_when: 'f' }], rated: 0, total: 1 };
  const sentOf = (ws: FakeWs) => ws.send.mock.calls.map((c) => JSON.parse(c[0] as string));

  function depsWithReview(rate = vi.fn(async () => ({ ok: true as const, view }))) {
    const wisdomReview = {
      currentView: vi.fn(() => view),
      rateFromDashboard: rate,
      submitFromDashboard: vi.fn(async () => ({ ok: true as const, view })),
      commentFromDashboard: vi.fn(async () => ({ ok: true as const, view })),
    };
    return { deps: { ...makeDeps(), wisdomReview } as unknown as WsConnectionDeps, wisdomReview };
  }

  beforeEach(() => { vi.clearAllMocks(); });

  it('sends an owner the blind review on connect, and never a viewer', () => {
    const ws = makeFakeWs();
    handleWsConnection(ws as unknown as WebSocket, registrar, depsWithReview().deps, OWNER);
    expect(sentOf(ws).filter((m) => m.type === 'wisdomReview')).toEqual([{ type: 'wisdomReview', review: view }]);
    for (const viewer of [VIEWER, VIEWER_PROJECTS]) {
      const vws = makeFakeWs();
      const { deps, wisdomReview } = depsWithReview();
      handleWsConnection(vws as unknown as WebSocket, registrar, deps, viewer);
      expect(sentOf(vws).some((m) => m.type === 'wisdomReview')).toBe(false);
      expect(wisdomReview.currentView).not.toHaveBeenCalled();
    }
  });

  it('records an owner’s rating, submission and comment without the router', async () => {
    const ws = makeFakeWs();
    const { deps, wisdomReview } = depsWithReview();
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    ws.send.mockClear();
    await dispatch(ws, { type: 'wisdomReviewRate', item: '0123456789abcdef', rating: 'wrong' });
    await dispatch(ws, { type: 'wisdomReviewSubmit', comment: 'ok' });
    await dispatch(ws, { type: 'wisdomReviewComment', comment: 'later thought' });
    expect(wisdomReview.rateFromDashboard).toHaveBeenCalledWith('0123456789abcdef', 'wrong');
    expect(wisdomReview.submitFromDashboard).toHaveBeenCalledWith('ok');
    expect(wisdomReview.commentFromDashboard).toHaveBeenCalledWith('later thought');
    expect(handleMessageSafe).not.toHaveBeenCalled();
    expect(sentOf(ws)).toEqual([
      { type: 'wisdomReviewResult', ok: true },
      { type: 'wisdomReviewResult', ok: true },
      { type: 'wisdomReviewResult', ok: true },
    ]);
  });

  it('reports a refusal with a fresh view', async () => {
    const ws = makeFakeWs();
    const { deps } = depsWithReview(vi.fn(async () => ({ ok: false as const, reason: 'already_rated' as const })) as never);
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, OWNER);
    ws.send.mockClear();
    await dispatch(ws, { type: 'wisdomReviewRate', item: '0123456789abcdef', rating: 'helpful' });
    expect(sentOf(ws)).toEqual([
      { type: 'wisdomReviewResult', ok: false, reason: 'already_rated' },
      { type: 'wisdomReview', review: view },
    ]);
  });

  it('refuses a viewer’s rating before it reaches the review', async () => {
    const ws = makeFakeWs();
    const { deps, wisdomReview } = depsWithReview();
    handleWsConnection(ws as unknown as WebSocket, registrar, deps, VIEWER);
    ws.send.mockClear();
    await dispatch(ws, { type: 'wisdomReviewRate', item: '0123456789abcdef', rating: 'helpful' });
    expect(wisdomReview.rateFromDashboard).not.toHaveBeenCalled();
    expect(isAllowedViewerInbound(VIEWER, 'wisdomReviewRate')).toBe(false);
  });
});
